import { releaseContainmentCache } from '@desk/database/schemas/release-containment-cache.ts';
import { releaseEnvironments } from '@desk/database/schemas/release-environments.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { ticketEnvironmentStates } from '@desk/database/schemas/ticket-environment-states.ts';
import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { completeEnvironmentIds, loadCoverage } from '@desk/domain/fix-coverage.ts';
import { notifyFromDesk } from '@desk/domain/notifications.ts';
import { type ProjectAccess, visibleTickets } from '@desk/domain/project-access.ts';
import { cacheRepoKey } from '@desk/domain/release-containment.ts';
import { listReleaseEnvironments, type ReleaseEnvironmentView } from '@desk/domain/release-environments.ts';
import {
  loadTrackingRules,
  lockRulesShared,
  releaseTrackingOf,
  subjectOf,
  trackedCondition,
} from '@desk/domain/release-tracking.ts';
import {
  actorLabel,
  buildTicketHistoryRow,
  createTicketEvents,
  type DbExecutor,
  type StatusChangedEvent,
  SYSTEM_JOB_ACTOR,
} from '@desk/domain/ticket-context.ts';
import { fixRef, liveFixes, type TicketFixView } from '@desk/domain/ticket-fixes.ts';
import { addComment, moveTicket } from '@desk/domain/tickets.ts';
import {
  hasResolvedRole,
  lifecycleOf,
  loadWorkflow,
  lockWorkflowShared,
  type WorkflowLifecycle,
  type WorkflowStatusView,
} from '@desk/domain/workflow.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import { and, asc, eq, gte, inArray, isNotNull, isNull, notExists, notInArray, sql } from 'drizzle-orm';

export const ENVIRONMENT_STATE_HISTORY_FIELD = 'environment_state';
export const RELEASE_COMPLETED_FIELD = 'release_completed';

export type RolloutDeps = { db: DbExecutor; clock: DateUtility; ids: IdUtility; access: ProjectAccess };

export type PendingCheck = { ticketId: string; fixId: string; prNumber: number; mergeSha: string };

export type PendingScope =
  | { kind: 'lifecycle' }
  | { kind: 'ticket'; ticketId: string }
  | { kind: 'closed_recent'; closedSince: Date };

function scopeCondition(scope: PendingScope) {
  switch (scope.kind) {
    case 'ticket':
      return eq(ticketFixes.ticketId, scope.ticketId);
    case 'lifecycle':
      return inArray(workflowStatuses.lifecycleRole, ['fix_merged', 'deployed']);
    case 'closed_recent':
      return and(
        eq(workflowStatuses.category, 'done'),
        isNotNull(tickets.closedAt),
        gte(tickets.closedAt, scope.closedSince),
      );
    default:
      return scope satisfies never;
  }
}

export async function listPendingChecks(
  db: DbExecutor,
  access: ProjectAccess,
  input: {
    environmentId: string;
    repo: string;
    version: string;
    limit: number;
    scope: PendingScope;
    excludedShas?: readonly string[];
  },
): Promise<PendingCheck[]> {
  const repoKey = cacheRepoKey(input.repo);
  const excludedShas = input.excludedShas ?? [];
  const rules = await loadTrackingRules(db);
  const rows = await db
    .select({
      ticketId: ticketFixes.ticketId,
      fixId: ticketFixes.id,
      prNumber: ticketFixes.prNumber,
      mergeSha: ticketFixes.mergeSha,
    })
    .from(ticketFixes)
    .innerJoin(tickets, eq(tickets.id, ticketFixes.ticketId))
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(
      and(
        isNull(ticketFixes.deletedAt),
        isNull(ticketFixes.supersededAt),
        isNotNull(ticketFixes.mergeSha),
        isNull(ticketFixes.excludedAt),
        sql`lower(${ticketFixes.repo}) = ${repoKey}`,
        isNull(tickets.deletedAt),
        visibleTickets(access),
        inArray(
          tickets.projectId,
          db
            .select({ id: releaseEnvironments.projectId })
            .from(releaseEnvironments)
            .where(eq(releaseEnvironments.id, input.environmentId)),
        ),
        isNull(workflowStatuses.deletedAt),
        trackedCondition(rules),
        scopeCondition(input.scope),
        excludedShas.length === 0 ? undefined : notInArray(ticketFixes.mergeSha, [...excludedShas]),
        notExists(
          db
            .select({ one: sql`1` })
            .from(ticketEnvironmentStates)
            .where(
              and(
                eq(ticketEnvironmentStates.ticketId, ticketFixes.ticketId),
                eq(ticketEnvironmentStates.fixId, ticketFixes.id),
                eq(ticketEnvironmentStates.releaseEnvironmentId, input.environmentId),
                isNull(ticketEnvironmentStates.deletedAt),
              ),
            ),
        ),
        notExists(
          db
            .select({ one: sql`1` })
            .from(releaseContainmentCache)
            .where(
              and(
                eq(releaseContainmentCache.repo, repoKey),
                eq(releaseContainmentCache.sha, ticketFixes.mergeSha),
                eq(releaseContainmentCache.version, input.version),
                eq(releaseContainmentCache.contained, false),
                isNull(releaseContainmentCache.deletedAt),
              ),
            ),
        ),
      ),
    )
    .orderBy(asc(tickets.createdAt), asc(tickets.id), asc(ticketFixes.createdAt), asc(ticketFixes.prNumber))
    .limit(input.limit);
  return rows.flatMap((row) => (row.mergeSha === null ? [] : [{ ...row, mergeSha: row.mergeSha }]));
}

export type DeploymentMode = 'apply' | 'record_only';

export type DeploymentInput = {
  ticketId: string;
  environmentId: string;
  version: string;
  deployedAt: Date;
  fixIds: readonly string[];
  mode: DeploymentMode;
  closedOnly?: boolean | undefined;
};

export type DeploymentSkip =
  | 'ticket_gone'
  | 'environment_unknown'
  | 'unconfigured'
  | 'not_in_lifecycle'
  | 'not_closed'
  | 'no_live_fix'
  | 'untracked';

export type DeploymentRecorded = {
  status: 'recorded';
  statesRecorded: number;
  newlyFixed: boolean;
  movedTo: string | null;
  commented: boolean;
  event: StatusChangedEvent | null;
};

export type DeploymentOutcome = { status: 'skipped'; reason: DeploymentSkip } | DeploymentRecorded;

const NOT_RECORDED: DeploymentRecorded = {
  status: 'recorded',
  statesRecorded: 0,
  newlyFixed: false,
  movedTo: null,
  commented: false,
  event: null,
};

export async function completeEnvironments(db: DbExecutor, ticketId: string): Promise<Set<string>> {
  return completeEnvironmentIds((await loadCoverage(db, [ticketId], 'history')).get(ticketId));
}

export type ColumnTarget = { status: WorkflowStatusView; rank: number };

export function columnTargetOf(
  lifecycle: WorkflowLifecycle,
  environments: readonly ReleaseEnvironmentView[],
  fixed: ReadonlySet<string>,
): ColumnTarget | null {
  const enabled = environments.filter((environment) => environment.enabled);
  const closing = enabled.find((environment) => environment.isClosing);
  if (closing !== undefined && fixed.has(closing.id)) {
    const target = lifecycle.released ?? lifecycle.done;
    return target === null ? null : { status: target, rank: Number.POSITIVE_INFINITY };
  }
  const run: ReleaseEnvironmentView[] = [];
  for (const environment of enabled) {
    if (!fixed.has(environment.id)) break;
    run.push(environment);
  }
  for (const environment of [...run].reverse()) {
    const status = lifecycle.deployedByEnvironment.get(environment.key);
    if (status !== undefined) return { status, rank: environment.position };
  }
  return null;
}

function rankOf(status: WorkflowStatusView, environments: readonly ReleaseEnvironmentView[]): number | null {
  if (status.lifecycleRole === 'fix_merged') return -1;
  if (status.lifecycleRole !== 'deployed') return null;
  return environments.find((environment) => environment.statusKey === status.key)?.position ?? -1;
}

export type CompletionInput = {
  ticket: { id: string; key: string };
  current: WorkflowStatusView | undefined;
  lifecycle: WorkflowLifecycle;
  environments: readonly ReleaseEnvironmentView[];
  completeBefore: ReadonlySet<string>;
  completeAfter: ReadonlySet<string>;
  lineOf(completed: readonly ReleaseEnvironmentView[]): string | null;
  versionOf(environment: ReleaseEnvironmentView): string | null;
};

export type CompletionOutcome = {
  completed: string[];
  movedTo: string | null;
  commented: boolean;
  event: StatusChangedEvent | null;
};

export const NOTHING_COMPLETED: CompletionOutcome = {
  completed: [],
  movedTo: null,
  commented: false,
  event: null,
};

export async function advanceCompletedEnvironments(
  deps: RolloutDeps,
  input: CompletionInput,
): Promise<CompletionOutcome> {
  const { lifecycle, current, environments } = input;
  if (!lifecycle.configured || current === undefined || !hasResolvedRole(current)) return NOTHING_COMPLETED;
  const completed = environments.filter(
    (environment) => !input.completeBefore.has(environment.id) && input.completeAfter.has(environment.id),
  );
  if (completed.length === 0) return NOTHING_COMPLETED;

  const ticketDeps = { ...deps, events: createTicketEvents({ onListenerError: () => undefined }) };
  const line = input.lineOf(completed);
  const target = columnTargetOf(lifecycle, environments, input.completeAfter);
  const currentRank = rankOf(current, environments);
  let event: StatusChangedEvent | null = null;
  if (target !== null && currentRank !== null && target.rank > currentRank && target.status.id !== current.id) {
    const moved = await moveTicket(ticketDeps, {
      key: input.ticket.key,
      to: target.status.key,
      force: true,
      comment: line,
      actor: SYSTEM_JOB_ACTOR,
    });
    if (moved.status === 'moved') event = moved.event;
  }
  if (event === null && line !== null) {
    await addComment(ticketDeps, { key: input.ticket.key, body: line, kind: 'comment', actor: SYSTEM_JOB_ACTOR });
  }
  const closing = completed.find((environment) => environment.isClosing);
  const version = closing === undefined ? null : input.versionOf(closing);
  if (event !== null && closing !== undefined) {
    await deps.db.insert(ticketHistory).values(
      buildTicketHistoryRow(deps, {
        ticketId: input.ticket.id,
        actor: SYSTEM_JOB_ACTOR,
        change: { field: RELEASE_COMPLETED_FIELD, from: null, to: { environment: closing.key, version } },
        now: deps.clock.nowDate(),
      }),
    );
    await notifyFromDesk(deps, {
      ticketId: input.ticket.id,
      outcome: { kind: 'released', environmentName: closing.name },
      now: deps.clock.nowDate(),
    });
  }
  return {
    completed: completed.map((environment) => environment.key),
    movedTo: event === null ? null : event.to.key,
    commented: line !== null,
    event,
  };
}

async function deskSaidOneOf(db: DbExecutor, ticketId: string, bodies: readonly string[]): Promise<boolean> {
  const [said] = await db
    .select({ id: ticketComments.id })
    .from(ticketComments)
    .where(
      and(
        eq(ticketComments.ticketId, ticketId),
        eq(ticketComments.authorKind, SYSTEM_JOB_ACTOR.kind),
        inArray(ticketComments.body, [...bodies]),
        isNull(ticketComments.deletedAt),
      ),
    )
    .limit(1);
  return said !== undefined;
}

export async function recordDeployment(deps: RolloutDeps, input: DeploymentInput): Promise<DeploymentOutcome> {
  const by = actorLabel(SYSTEM_JOB_ACTOR);
  return deps.db.transaction(async (tx): Promise<DeploymentOutcome> => {
    await lockWorkflowShared(tx);
    await lockRulesShared(tx);
    const [ticket] = await tx
      .select({
        id: tickets.id,
        key: tickets.key,
        projectId: tickets.projectId,
        statusId: tickets.statusId,
        releaseTracking: tickets.releaseTracking,
        labels: tickets.labels,
        githubLabels: tickets.githubLabels,
        source: tickets.source,
        type: tickets.type,
        githubRepo: tickets.githubRepo,
      })
      .from(tickets)
      .where(and(eq(tickets.id, input.ticketId), isNull(tickets.deletedAt), visibleTickets(deps.access)))
      .limit(1)
      .for('no key update');
    if (ticket === undefined) return { status: 'skipped', reason: 'ticket_gone' };
    if (!releaseTrackingOf(subjectOf(ticket), await loadTrackingRules(tx)).tracked) {
      return { status: 'skipped', reason: 'untracked' };
    }
    const workflow = await loadWorkflow(tx);
    const environments = await listReleaseEnvironments(
      { db: tx, clock: deps.clock, access: deps.access },
      ticket.projectId,
    );
    const environment = environments.find((candidate) => candidate.id === input.environmentId);
    if (environment === undefined) return { status: 'skipped', reason: 'environment_unknown' };
    const lifecycle = lifecycleOf(workflow, environments);
    const current = workflow.statuses.find((status) => status.id === ticket.statusId);
    if (input.mode === 'apply') {
      if (!lifecycle.configured) return { status: 'skipped', reason: 'unconfigured' };
      if (current === undefined || !hasResolvedRole(current)) return { status: 'skipped', reason: 'not_in_lifecycle' };
    }
    if (input.closedOnly === true && current?.category !== 'done') return { status: 'skipped', reason: 'not_closed' };
    const live = await liveFixes(tx, ticket.id);
    const fixes = input.fixIds.flatMap((id) => live.filter((fix) => fix.id === id));
    const [firstFix] = fixes;
    if (firstFix === undefined) return { status: 'skipped', reason: 'no_live_fix' };

    const completeBefore = await completeEnvironments(tx, ticket.id);
    const now = deps.clock.nowDate();
    const written = await tx
      .insert(ticketEnvironmentStates)
      .values(
        fixes.map((fix) => ({
          id: deps.ids.generate(),
          ticketId: ticket.id,
          releaseEnvironmentId: environment.id,
          fixId: fix.id,
          version: input.version,
          deployedAt: input.deployedAt,
          createdAt: now,
          createdBy: by,
        })),
      )
      .onConflictDoUpdate({
        target: [
          ticketEnvironmentStates.ticketId,
          ticketEnvironmentStates.releaseEnvironmentId,
          ticketEnvironmentStates.fixId,
        ],
        set: { deletedAt: null, deletedBy: null, updatedAt: now, updatedBy: by },
        setWhere: isNotNull(ticketEnvironmentStates.deletedAt),
      })
      .returning({
        fixId: ticketEnvironmentStates.fixId,
        version: ticketEnvironmentStates.version,
        broughtBackAt: ticketEnvironmentStates.updatedAt,
      });
    if (written.length === 0) return NOT_RECORDED;
    const recordedFixes = fixes.filter((fix) => written.some((row) => row.fixId === fix.id));
    const firstSeen = recordedFixes.filter((fix) =>
      written.some((row) => row.fixId === fix.id && row.broughtBackAt === null),
    );
    if (firstSeen.length > 0) {
      await tx.insert(ticketHistory).values(
        firstSeen.map((fix) =>
          buildTicketHistoryRow(deps, {
            ticketId: ticket.id,
            actor: SYSTEM_JOB_ACTOR,
            change: {
              field: ENVIRONMENT_STATE_HISTORY_FIELD,
              from: null,
              to: { environment: environment.key, version: input.version, fix: fixRef(fix) },
            },
            now,
          }),
        ),
      );
    }
    const completeAfter = await completeEnvironments(tx, ticket.id);
    const newlyFixed = !completeBefore.has(environment.id) && completeAfter.has(environment.id);
    const base = { ...NOT_RECORDED, statesRecorded: written.length, newlyFixed };
    if (input.mode === 'record_only' || !newlyFixed) return base;

    const nested = { db: tx, clock: deps.clock, ids: deps.ids, access: deps.access };
    const versionOf = (fix: TicketFixView) => written.find((row) => row.fixId === fix.id)?.version ?? input.version;
    const lineOf = (fix: TicketFixView) =>
      `Deployed to ${environment.name} in v${versionOf(fix)} (fix #${fix.prNumber}).`;
    const named = firstSeen[0] ?? recordedFixes[0] ?? firstFix;
    const said = firstSeen.length === 0 && (await deskSaidOneOf(tx, ticket.id, recordedFixes.map(lineOf)));
    const advance = await advanceCompletedEnvironments(nested, {
      ticket: { id: ticket.id, key: ticket.key },
      current,
      lifecycle,
      environments,
      completeBefore,
      completeAfter,
      lineOf: () => (said ? null : lineOf(named)),
      versionOf: () => versionOf(named),
    });
    return { ...base, movedTo: advance.movedTo, commented: advance.commented, event: advance.event };
  });
}
