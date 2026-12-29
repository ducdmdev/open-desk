import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { completeEnvironmentIds, environmentCoverage, loadCoverage } from '@desk/domain/fix-coverage.ts';
import { type ProjectAccess, visibleTickets } from '@desk/domain/project-access.ts';
import { projectIdOfTicket } from '@desk/domain/projects.ts';
import { parseGithubPullUrl } from '@desk/domain/pull-url.ts';
import { listReleaseEnvironments } from '@desk/domain/release-environments.ts';
import {
  advanceCompletedEnvironments,
  type CompletionOutcome,
  completeEnvironments,
  NOTHING_COMPLETED,
  type RolloutDeps,
} from '@desk/domain/release-rollout.ts';
import { loadTrackingRules, lockRulesShared, releaseTrackingOf, subjectOf } from '@desk/domain/release-tracking.ts';
import {
  actorLabel,
  buildTicketHistoryRow,
  type DbExecutor,
  type TicketActor,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import {
  FIX_REQUIRED_HISTORY_FIELD,
  fixRef,
  isRequiredFix,
  liveFixes,
  type TicketFixView,
} from '@desk/domain/ticket-fixes.ts';
import { TICKET_KEY_PATTERN, ticketKeyCondition } from '@desk/domain/ticket-key.ts';
import { lifecycleOf, loadWorkflow, lockWorkflowShared } from '@desk/domain/workflow.ts';
import { and, eq, isNull } from 'drizzle-orm';

export type SystemExclusionReason = 'not_merged' | 'not_on_main' | 'backport' | 'unreadable';

export type PullRef = { repo: string; number: number };

export function parsePullUrl(url: string): PullRef | null {
  const pull = parseGithubPullUrl(url);
  return pull === null ? null : { repo: `${pull.owner}/${pull.repo}`, number: pull.number };
}

export type SetFixRequiredInput = {
  key: string;
  url: string;
  required: boolean;
  reason: string | null;
  actor: TicketActor;
};

export type SetFixRequiredResult =
  | { status: 'unchanged'; fix: TicketFixView; required: number }
  | { status: 'updated'; fix: TicketFixView; required: number; advance: CompletionOutcome }
  | { status: 'not_found' | 'invalid_url' | 'fix_not_found' | 'backport_not_required' | 'reason_required' }
  | { status: 'last_required' };

type LockedTicket = Pick<typeof tickets.$inferSelect, 'id' | 'key' | 'statusId'> &
  Pick<typeof tickets.$inferSelect, 'releaseTracking' | 'labels' | 'githubLabels' | 'source' | 'type' | 'githubRepo'>;

async function findTicketRow(db: DbExecutor, key: string, access: ProjectAccess): Promise<LockedTicket | undefined> {
  if (!TICKET_KEY_PATTERN.test(key)) return undefined;
  const [row] = await db
    .select({
      id: tickets.id,
      key: tickets.key,
      statusId: tickets.statusId,
      releaseTracking: tickets.releaseTracking,
      labels: tickets.labels,
      githubLabels: tickets.githubLabels,
      source: tickets.source,
      type: tickets.type,
      githubRepo: tickets.githubRepo,
    })
    .from(tickets)
    .where(and(ticketKeyCondition(key), isNull(tickets.deletedAt), visibleTickets(access)))
    .limit(1)
    .for('no key update');
  return row;
}

const NAMES = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });

async function advanceAfterExclusion(
  deps: RolloutDeps,
  input: { ticket: LockedTicket; prNumber: number; completeBefore: ReadonlySet<string> },
): Promise<CompletionOutcome> {
  const workflow = await loadWorkflow(deps.db);
  const projectId = await projectIdOfTicket(deps.db, input.ticket.id);
  const environments = await listReleaseEnvironments(deps, projectId);
  const coverage = (await loadCoverage(deps.db, [input.ticket.id], 'history')).get(input.ticket.id);
  return advanceCompletedEnvironments(deps, {
    ticket: { id: input.ticket.id, key: input.ticket.key },
    current: workflow.statuses.find((status) => status.id === input.ticket.statusId),
    lifecycle: lifecycleOf(workflow, environments),
    environments,
    completeBefore: input.completeBefore,
    completeAfter: completeEnvironmentIds(coverage),
    lineOf: (completed) =>
      `Fix #${input.prNumber} does not count. The rest runs on ${NAMES.format(completed.map((environment) => environment.name))}.`,
    versionOf: (environment) => (coverage === undefined ? null : environmentCoverage(coverage, environment.id).version),
  });
}

async function reviseExclusionReason(
  tx: DbExecutor,
  deps: TicketDeps,
  input: { ticket: LockedTicket; target: TicketFixView; reason: string; actor: TicketActor; requiredFixes: number },
): Promise<SetFixRequiredResult> {
  const { ticket, target, actor } = input;
  const by = actorLabel(actor);
  const now = deps.clock.nowDate();
  await tx
    .update(ticketFixes)
    .set({ excludedReason: input.reason, excludedBy: by, updatedAt: now, updatedBy: by })
    .where(eq(ticketFixes.id, target.id));
  await tx.insert(ticketHistory).values(
    buildTicketHistoryRow(deps, {
      ticketId: ticket.id,
      actor,
      change: {
        field: FIX_REQUIRED_HISTORY_FIELD,
        from: { fix: fixRef(target), required: false, reason: target.excludedReason },
        to: { fix: fixRef(target), required: false, reason: input.reason },
      },
      now,
    }),
  );
  await tx.update(tickets).set({ updatedAt: now, updatedBy: by }).where(eq(tickets.id, ticket.id));
  const updated = (await liveFixes(tx, ticket.id)).find((fix) => fix.id === target.id);
  if (updated === undefined) throw new Error('fix vanished inside its transaction');
  return { status: 'updated', fix: updated, required: input.requiredFixes, advance: NOTHING_COMPLETED };
}

export async function setFixRequired(deps: TicketDeps, input: SetFixRequiredInput): Promise<SetFixRequiredResult> {
  const pull = parsePullUrl(input.url);
  if (pull === null) return { status: 'invalid_url' };
  const reason = input.reason?.trim() ?? '';
  if (!input.required && reason === '') return { status: 'reason_required' };
  const by = actorLabel(input.actor);
  const result = await deps.db.transaction(async (tx): Promise<SetFixRequiredResult> => {
    await lockWorkflowShared(tx);
    await lockRulesShared(tx);
    const ticket = await findTicketRow(tx, input.key, deps.access);
    if (ticket === undefined) return { status: 'not_found' };
    const tracked = releaseTrackingOf(subjectOf(ticket), await loadTrackingRules(tx)).tracked;
    const live = await liveFixes(tx, ticket.id);
    const target = live.find(
      (fix) => fix.repo.toLowerCase() === pull.repo.toLowerCase() && fix.prNumber === pull.number,
    );
    if (target === undefined) return { status: 'fix_not_found' };
    if (target.source === 'backport') return { status: 'backport_not_required' };
    const required = live.filter(isRequiredFix);
    if (input.required === isRequiredFix(target)) {
      if (input.required || reason === target.excludedReason) {
        return { status: 'unchanged', fix: target, required: required.length };
      }
      return reviseExclusionReason(tx, deps, {
        ticket,
        target,
        reason,
        actor: input.actor,
        requiredFixes: required.length,
      });
    }
    if (!input.required && required.length <= 1) return { status: 'last_required' };
    const completeBefore = input.required ? null : await completeEnvironments(tx, ticket.id);
    const now = deps.clock.nowDate();
    await tx
      .update(ticketFixes)
      .set(
        input.required
          ? { excludedAt: null, excludedBy: null, excludedReason: null, updatedAt: now, updatedBy: by }
          : { excludedAt: now, excludedBy: by, excludedReason: reason, updatedAt: now, updatedBy: by },
      )
      .where(eq(ticketFixes.id, target.id));
    await tx.insert(ticketHistory).values(
      buildTicketHistoryRow(deps, {
        ticketId: ticket.id,
        actor: input.actor,
        change: {
          field: FIX_REQUIRED_HISTORY_FIELD,
          from: { fix: fixRef(target), required: !input.required, reason: target.excludedReason },
          to: { fix: fixRef(target), required: input.required, reason: input.required ? null : reason },
        },
        now,
      }),
    );
    await tx.update(tickets).set({ updatedAt: now, updatedBy: by }).where(eq(tickets.id, ticket.id));
    const updated = (await liveFixes(tx, ticket.id)).find((fix) => fix.id === target.id);
    if (updated === undefined) throw new Error('fix vanished inside its transaction');
    const advance =
      completeBefore === null || !tracked
        ? NOTHING_COMPLETED
        : await advanceAfterExclusion(
            { db: tx, clock: deps.clock, ids: deps.ids, access: deps.access },
            { ticket, prNumber: target.prNumber, completeBefore },
          );
    return { status: 'updated', fix: updated, required: required.length + (input.required ? 1 : -1), advance };
  });
  if (result.status === 'updated' && result.advance.event !== null) {
    await deps.events.emitStatusChanged(result.advance.event);
  }
  return result;
}
