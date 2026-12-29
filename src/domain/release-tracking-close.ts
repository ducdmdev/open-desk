import type { GithubIssueState } from '@desk/database/schemas/github-sync-state.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { type ClosedTickets, NAMED_TICKETS } from '@desk/domain/closing-tickets.ts';
import { untrackedCloseComment } from '@desk/domain/desk-comments.ts';
import { privacyOfTicket } from '@desk/domain/privacy.ts';
import { type ProjectAccess, visibleTickets } from '@desk/domain/project-access.ts';
import { repoVisibility } from '@desk/domain/projects.ts';
import {
  loadOverrideAuthors,
  loadTrackingRules,
  lockRulesShared,
  releaseTrackingOf,
  ruleInWords,
  subjectOf,
  type TrackingRule,
  type TrackingVerdict,
  untrackedCondition,
} from '@desk/domain/release-tracking.ts';
import { sameRepo } from '@desk/domain/repo-routing.ts';
import {
  buildTicketHistoryRow,
  type DbExecutor,
  type DeskTx,
  type StatusChangedEvent,
  SYSTEM_JOB_ACTOR,
  type TicketActor,
  type TicketDeps,
  type TrackingInputsChangedListener,
} from '@desk/domain/ticket-context.ts';
import { ticketKeyOrder } from '@desk/domain/ticket-key.ts';
import { moveTicketInTx } from '@desk/domain/tickets.ts';
import {
  doneStatusOf,
  hasResolvedRole,
  loadWorkflow,
  lockWorkflowShared,
  RESOLVED_LIFECYCLE_ROLES,
} from '@desk/domain/workflow.ts';
import { redactRules } from '@desk/utilities/redact.ts';
import { and, asc, eq, gt, inArray, isNull, type SQL } from 'drizzle-orm';

export const RELEASE_TRACKING_CLOSE_FIELD = 'release_tracking_close';
export const RELEASE_CLOSE_FIELD = 'release_close';

export type CloseUntrackedInput = {
  ticketId: string;
  actor: TicketActor;
  issueState?: GithubIssueState | null | undefined;
};

export type CloseUntrackedSkip = 'not_found' | 'not_in_lifecycle' | 'tracked' | 'no_close_target';

export type CloseUntrackedResult =
  | { status: 'closed'; from: string; to: string; event: StatusChangedEvent }
  | { status: 'unchanged'; reason: CloseUntrackedSkip };

type OverrideOrRuleVerdict = Exclude<TrackingVerdict, { by: 'default' }>;

type Said = (typed: string) => string;

function asClause(sentence: string): string {
  const said = sentence.trim().replace(/[.!?]+$/, '');
  return /^\p{Lu}(\p{Ll}|\s)/u.test(said) && !said.startsWith('I ')
    ? `${said.charAt(0).toLowerCase()}${said.slice(1)}`
    : said;
}

async function ruleReason(
  tx: DeskTx,
  row: typeof tickets.$inferSelect,
  rule: TrackingRule,
  said: Said,
): Promise<string> {
  const note = asClause(said(rule.note ?? ''));
  if (note !== '') return note;
  const shows = await repoVisibility(tx, { kind: 'projects', projectIds: new Set([row.projectId]) });
  const repos = rule.repos.filter((repo) => shows(repo) || sameRepo(repo, row.githubRepo));
  return ruleInWords({ ...rule, labels: rule.labels.map(said), repos });
}

async function overrideReason(deps: Pick<TicketDeps, 'clock'>, tx: DeskTx, ticketId: string): Promise<string> {
  const author = (await loadOverrideAuthors(deps, tx, [ticketId])).get(ticketId);
  if (author === undefined) return 'somebody turned it off';
  const [person] = await tx
    .select({ displayName: users.displayName })
    .from(users)
    .where(eq(users.handle, author.handle))
    .limit(1);
  return `${person?.displayName?.trim() || author.handle} turned it off`;
}

async function reasonOf(
  deps: Pick<TicketDeps, 'clock'>,
  tx: DeskTx,
  row: typeof tickets.$inferSelect,
  input: { rules: readonly TrackingRule[]; verdict: OverrideOrRuleVerdict; said: Said },
): Promise<string> {
  const { verdict, rules, said } = input;
  if (verdict.by !== 'rule') return overrideReason(deps, tx, row.id);
  const rule = rules.find((candidate) => candidate.position === verdict.position);
  return rule === undefined ? 'a rule says so' : ruleReason(tx, row, rule, said);
}

export async function closeUntrackedInTx(
  tx: DeskTx,
  deps: Pick<TicketDeps, 'clock' | 'ids' | 'access'>,
  input: CloseUntrackedInput,
): Promise<CloseUntrackedResult> {
  await lockWorkflowShared(tx);
  await lockRulesShared(tx);
  const [row] = await tx
    .select()
    .from(tickets)
    .where(and(eq(tickets.id, input.ticketId), isNull(tickets.deletedAt), visibleTickets(deps.access)))
    .limit(1)
    .for('no key update');
  if (row === undefined) return { status: 'unchanged', reason: 'not_found' };
  const workflow = await loadWorkflow(tx);
  const current = workflow.statuses.find((status) => status.id === row.statusId);
  if (current === undefined || !hasResolvedRole(current)) return { status: 'unchanged', reason: 'not_in_lifecycle' };
  const rules = await loadTrackingRules(tx);
  const verdict = releaseTrackingOf(subjectOf(row), rules);
  if (verdict.by === 'default' || verdict.tracked) return { status: 'unchanged', reason: 'tracked' };
  const target = doneStatusOf(workflow.statuses);
  if (target === null) return { status: 'unchanged', reason: 'no_close_target' };

  const closer: TicketActor = { ...input.actor, canForce: true };
  const privacy = redactRules.forProfile(await privacyOfTicket(tx, deps.access, { id: row.id }));
  const reason = await reasonOf(deps, tx, row, { rules, verdict, said: privacy.redactText });
  const moved = await moveTicketInTx(tx, deps, {
    key: row.key,
    to: target.key,
    force: true,
    comment: untrackedCloseComment(reason, privacy.redactText(target.name)),
    commentBy: SYSTEM_JOB_ACTOR,
    actor: closer,
  });
  if (moved.status !== 'moved') throw new Error(`closing untracked ${row.key} was refused: ${moved.status}`);
  await tx.insert(ticketHistory).values(
    buildTicketHistoryRow(deps, {
      ticketId: row.id,
      actor: closer,
      change: {
        field: RELEASE_TRACKING_CLOSE_FIELD,
        from: current.key,
        to: {
          status: target.key,
          by: verdict.by,
          rulePosition: verdict.by === 'rule' ? verdict.position : null,
          issueState: input.issueState ?? null,
        },
        forced: true,
      },
      now: deps.clock.nowDate(),
    }),
  );
  return { status: 'closed', from: current.key, to: target.key, event: moved.event };
}

export async function closeUntrackedTicket(
  deps: TicketDeps,
  input: CloseUntrackedInput,
): Promise<CloseUntrackedResult> {
  const result = await deps.db.transaction((tx) => closeUntrackedInTx(tx, deps, input));
  if (result.status === 'closed') await deps.events.emitStatusChanged(result.event);
  return result;
}

export function closeOnTrackingInputsChanged(deps: TicketDeps): TrackingInputsChangedListener {
  return async (event) => {
    await closeUntrackedTicket(deps, { ticketId: event.ticketId, actor: event.actor });
  };
}

export type UntrackedInLifecycle = { id: string; key: string };

function waitingUntracked(access: ProjectAccess, rules: readonly TrackingRule[]): SQL | undefined {
  return and(
    isNull(tickets.deletedAt),
    isNull(workflowStatuses.deletedAt),
    inArray(workflowStatuses.lifecycleRole, [...RESOLVED_LIFECYCLE_ROLES]),
    visibleTickets(access),
    untrackedCondition(rules),
  );
}

export async function listUntrackedInLifecycle(
  db: DbExecutor,
  access: ProjectAccess,
  page: { afterId: string; limit: number },
): Promise<UntrackedInLifecycle[]> {
  const rules = await loadTrackingRules(db);
  return db
    .select({ id: tickets.id, key: tickets.key })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(and(waitingUntracked(access, rules), gt(tickets.id, page.afterId)))
    .orderBy(asc(tickets.id))
    .limit(page.limit);
}

export async function closingUnderRules(
  db: DbExecutor,
  access: ProjectAccess,
  rules: readonly TrackingRule[],
): Promise<ClosedTickets> {
  if (doneStatusOf((await loadWorkflow(db)).statuses) === null) return { count: 0, tickets: [] };
  const waiting = await db
    .select({ key: tickets.key })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(waitingUntracked(access, rules))
    .orderBy(...ticketKeyOrder(tickets));
  return { count: waiting.length, tickets: waiting.slice(0, NAMED_TICKETS).map((ticket) => ticket.key) };
}
