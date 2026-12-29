import type { DeskDb } from '@desk/database/schema.ts';
import { type GithubIssueState, githubSyncState } from '@desk/database/schemas/github-sync-state.ts';
import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { type ReleaseTracking, type TicketSource, type TicketType, tickets } from '@desk/database/schemas/tickets.ts';
import { type WorkflowLifecycleRole, workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import {
  closedComment,
  closedNotShippedComment,
  fixMergedComment,
  reopenedComment,
} from '@desk/domain/desk-comments.ts';
import { sanitizedGithubLabels, storeGithubLabels } from '@desk/domain/github-labels.ts';
import { personChanges } from '@desk/domain/person-changes.ts';
import { privacyOfTicket } from '@desk/domain/privacy.ts';
import { type ProjectAccess, SYSTEM_ACCESS, visibleTickets } from '@desk/domain/project-access.ts';
import { ownProjectLabel } from '@desk/domain/projects.ts';
import {
  loadTrackingRules,
  lockRulesShared,
  releaseTrackingOf,
  subjectOf,
  type TrackingVerdict,
} from '@desk/domain/release-tracking.ts';
import {
  closeUntrackedInTx,
  RELEASE_CLOSE_FIELD,
  RELEASE_TRACKING_CLOSE_FIELD,
} from '@desk/domain/release-tracking-close.ts';
import { inRepos, turnPerRepo } from '@desk/domain/repo-queries.ts';
import { type RepoRef, repoSlug } from '@desk/domain/repo-routing.ts';
import {
  actorLabel,
  buildTicketHistoryRow,
  createTicketEvents,
  type DbExecutor,
  type DeskTx,
  type StatusChangedEvent,
  SYSTEM_JOB_ACTOR,
  type TicketDeps,
  type TicketEvents,
} from '@desk/domain/ticket-context.ts';
import {
  type FixInput,
  linkedPullUrls,
  liveFixes,
  recordFixes,
  supersededPullNumbers,
  supersedeFixes,
} from '@desk/domain/ticket-fixes.ts';
import { TICKET_KEY_PATTERN, ticketKeyCondition } from '@desk/domain/ticket-key.ts';
import { lifecycleForRepo } from '@desk/domain/ticket-lifecycle.ts';
import { moveTicket, moveTicketInTx } from '@desk/domain/tickets.ts';
import {
  doneStatusOf,
  hasResolvedRole,
  isResolved,
  loadWorkflow,
  lockWorkflowShared,
  notPuttingAway,
} from '@desk/domain/workflow.ts';
import { type DetectedFix, detectFixes, type FixDetection, pullNumberOfUrl } from '@desk/github/fix-detection.ts';
import type { GithubAppTransport, GithubIssue, GithubResult } from '@desk/resources/github-app-transport.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import type { RedactUtility } from '@desk/utilities/redact.ts';
import { and, desc, eq, gt, isNull, type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';

export type IssueSyncDeps = {
  db: DeskDb;
  clock: DateUtility;
  ids: IdUtility;
  transport: GithubAppTransport;
  repo: RepoRef;
  redact: Pick<RedactUtility, 'forProfile'>;
  log: LogUtility;
  events?: TicketEvents | undefined;
};

const SYSTEM_ACTOR_LABEL = actorLabel(SYSTEM_JOB_ACTOR);

export type SyncTarget = {
  ticketId: string;
  ticketKey: string;
  issueNumber: number;
  repo: string;
  etag: string | null;
};

export type Mirrored = 'closed' | 'untracked_closed' | 'fix_merged' | 'reopened' | 'unchanged' | 'deferred' | 'stale';

const NOT_SHIPPED_REASONS: readonly string[] = ['not_planned', 'duplicate'];

const TrackingCloseMark = z.object({ issueState: z.enum(['open', 'closed']).nullish() });

export type SyncOutcome =
  | { status: 'not_modified' }
  | { status: 'synced'; issueState: 'open' | 'closed'; mirrored: Mirrored }
  | Exclude<GithubResult<never>, { status: 'ok' }>;

const targetColumns = {
  ticketId: issuePublications.ticketId,
  ticketKey: tickets.key,
  issueNumber: issuePublications.issueNumber,
  repo: issuePublications.repo,
  etag: githubSyncState.etag,
};

function syncTargets(db: DbExecutor, ...also: (SQL | undefined)[]) {
  return db
    .select(targetColumns)
    .from(issuePublications)
    .innerJoin(tickets, eq(tickets.id, issuePublications.ticketId))
    .leftJoin(githubSyncState, eq(githubSyncState.ticketId, issuePublications.ticketId))
    .where(
      and(
        isNull(issuePublications.lastError),
        isNull(issuePublications.deletedAt),
        isNull(tickets.deletedAt),
        isNull(tickets.canonicalTicketId),
        ...also,
      ),
    )
    .$dynamic();
}

export async function listSyncTargets(db: DbExecutor, limit: number, repos?: readonly string[]): Promise<SyncTarget[]> {
  const order = sql`${githubSyncState.lastPulledAt} asc nulls first, ${issuePublications.id}`;
  return syncTargets(db, repos === undefined ? undefined : inRepos(issuePublications.repo, repos))
    .orderBy(turnPerRepo(issuePublications.repo, order), order)
    .limit(limit);
}

export async function findSyncTarget(db: DbExecutor, access: ProjectAccess, key: string): Promise<SyncTarget | null> {
  if (!TICKET_KEY_PATTERN.test(key)) return null;
  const [row] = await syncTargets(db, ticketKeyCondition(key), visibleTickets(access)).limit(1);
  return row ?? null;
}

type LockedTicket = {
  id: string;
  projectId: string;
  key: string;
  category: string;
  closedAt: Date | null;
  lifecycleRole: WorkflowLifecycleRole | null;
  lastPulledAt: Date | null;
  lastSeenIssueState: GithubIssueState | null;
  issueNumber: number;
  releaseTracking: ReleaseTracking;
  labels: string[];
  githubLabels: string[];
  source: TicketSource;
  type: TicketType | null;
  githubRepo: string | null;
};

async function lockTicket(tx: DeskTx, ticketId: string): Promise<LockedTicket | undefined> {
  const [held] = await tx.select({ id: tickets.id }).from(tickets).where(eq(tickets.id, ticketId)).for('no key update');
  if (held === undefined) return undefined;
  const [row] = await tx
    .select({
      id: tickets.id,
      projectId: tickets.projectId,
      key: tickets.key,
      category: workflowStatuses.category,
      lifecycleRole: workflowStatuses.lifecycleRole,
      closedAt: tickets.closedAt,
      lastPulledAt: githubSyncState.lastPulledAt,
      lastSeenIssueState: githubSyncState.lastSeenIssueState,
      issueNumber: issuePublications.issueNumber,
      releaseTracking: tickets.releaseTracking,
      labels: tickets.labels,
      githubLabels: tickets.githubLabels,
      source: tickets.source,
      type: tickets.type,
      githubRepo: tickets.githubRepo,
    })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .innerJoin(issuePublications, eq(issuePublications.ticketId, tickets.id))
    .leftJoin(githubSyncState, eq(githubSyncState.ticketId, tickets.id))
    .where(eq(tickets.id, ticketId))
    .limit(1);
  return row;
}

async function initialStatusKey(tx: DeskTx): Promise<string | null> {
  const { statuses } = await loadWorkflow(tx);
  return statuses.find((candidate) => candidate.isInitial)?.key ?? null;
}

export function fixInputsOf(fixes: readonly DetectedFix[]): FixInput[] {
  return fixes.flatMap((fix) => [
    { prNumber: fix.prNumber, mergeSha: fix.mergeSha, mergedAt: fix.mergedAt, source: fix.source, backportOfPr: null },
    ...fix.backports.map((backport) => ({
      prNumber: backport.prNumber,
      mergeSha: backport.mergeSha,
      mergedAt: backport.mergedAt,
      source: 'backport' as const,
      backportOfPr: fix.prNumber,
    })),
  ]);
}

function fixComment(label: string, fixes: readonly DetectedFix[], issueNumber: number): string {
  const references = fixes.flatMap((fix) => [
    `#${fix.prNumber}`,
    ...fix.backports.map((backport) => `backport #${backport.prNumber}`),
  ]);
  return fixMergedComment(label, [...new Set(references)], issueNumber);
}

async function detectionNeeded(deps: IssueSyncDeps, ticketId: string, labels: readonly string[]): Promise<boolean> {
  const [row] = await deps.db
    .select({
      category: workflowStatuses.category,
      lifecycleRole: workflowStatuses.lifecycleRole,
      releaseTracking: tickets.releaseTracking,
      labels: tickets.labels,
      source: tickets.source,
      type: tickets.type,
      githubRepo: tickets.githubRepo,
    })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(eq(tickets.id, ticketId))
    .limit(1);
  if (row === undefined || isResolved(row)) return false;
  const verdict = releaseTrackingOf(subjectOf({ ...row, githubLabels: labels }), await loadTrackingRules(deps.db));
  if (!verdict.tracked) return false;
  const found = await lifecycleForRepo(
    { ...deps, access: SYSTEM_ACCESS },
    { ticketId, repo: repoSlug(deps.repo), tracked: true },
  );
  return found.configured;
}

async function detectFixesFor(
  deps: IssueSyncDeps,
  target: SyncTarget,
  issue: GithubIssue,
  labels: readonly string[],
): Promise<FixDetection | null> {
  if (issue.state !== 'closed' || !(await detectionNeeded(deps, target.ticketId, labels))) return null;
  const linkedPulls = (await linkedPullUrls(deps.db, target.ticketId)).flatMap((url) => {
    const number = pullNumberOfUrl(url, deps.repo);
    return number === null ? [] : [number];
  });
  return detectFixes(
    { transport: deps.transport, clock: deps.clock, repo: deps.repo },
    {
      issueNumber: issue.number,
      linkedPulls,
      excludedPulls: await supersededPullNumbers(deps.db, target.ticketId, repoSlug(deps.repo)),
    },
  );
}

function closeTime(deps: IssueSyncDeps, issue: GithubIssue): Date {
  const now = deps.clock.nowDate();
  if (issue.closedAt === null) return now;
  try {
    const closed = deps.clock.toDate(deps.clock.parseIso(issue.closedAt));
    return closed.getTime() > now.getTime() ? now : closed;
  } catch {
    return now;
  }
}

async function closedByTrackingOnOpenIssue(tx: DeskTx, ticket: LockedTicket): Promise<boolean> {
  if (ticket.lastSeenIssueState === 'closed') return false;
  const [mark] = await tx
    .select({ toValue: ticketHistory.toValue, createdAt: ticketHistory.createdAt })
    .from(ticketHistory)
    .where(and(eq(ticketHistory.ticketId, ticket.id), eq(ticketHistory.field, RELEASE_TRACKING_CLOSE_FIELD)))
    .orderBy(desc(ticketHistory.createdAt), desc(ticketHistory.id))
    .limit(1);
  if (mark === undefined || TrackingCloseMark.safeParse(mark.toValue).data?.issueState !== 'open') return false;
  const [later] = await tx
    .select({ id: ticketHistory.id })
    .from(ticketHistory)
    .where(
      and(
        eq(ticketHistory.ticketId, ticket.id),
        eq(ticketHistory.field, 'status'),
        notPuttingAway(),
        gt(ticketHistory.createdAt, mark.createdAt),
      ),
    )
    .limit(1);
  return later === undefined;
}

async function reopenedAfterFix(tx: DeskTx, ticket: LockedTicket): Promise<boolean> {
  if (ticket.category === 'done') return !(await closedByTrackingOnOpenIssue(tx, ticket));
  if (ticket.lifecycleRole === null) return false;
  return (await liveFixes(tx, ticket.id)).length > 0;
}

async function closeNotShipped(
  deps: IssueSyncDeps,
  tx: DeskTx,
  ticket: LockedTicket,
  issue: GithubIssue,
  pending: StatusChangedEvent[],
): Promise<Mirrored> {
  const done = doneStatusOf((await loadWorkflow(tx)).statuses);
  if (done === null) return 'unchanged';
  const reason = issue.stateReason ?? 'not_planned';
  const moved = await moveTicketInTx(
    tx,
    { ...deps, access: SYSTEM_ACCESS },
    {
      key: ticket.key,
      to: done.key,
      force: true,
      comment: closedNotShippedComment(
        await ownProjectLabel(tx, ticket.projectId, repoSlug(deps.repo)),
        reason === 'duplicate' ? 'duplicate' : 'not_planned',
        issue.number,
      ),
      actor: SYSTEM_JOB_ACTOR,
    },
  );
  if (moved.status !== 'moved') return 'unchanged';
  await supersedeFixes(
    { db: tx, clock: deps.clock, ids: deps.ids },
    { ticketId: ticket.id, actor: SYSTEM_JOB_ACTOR, reason: 'closed_not_shipped' },
  );
  await tx.insert(ticketHistory).values(
    buildTicketHistoryRow(deps, {
      ticketId: ticket.id,
      actor: SYSTEM_JOB_ACTOR,
      change: {
        field: RELEASE_CLOSE_FIELD,
        from: moved.event.from.key,
        to: { status: done.key, reason },
        forced: true,
      },
      now: deps.clock.nowDate(),
    }),
  );
  await tx
    .update(tickets)
    .set({ closedAt: closeTime(deps, issue) })
    .where(eq(tickets.id, ticket.id));
  pending.push(moved.event);
  return 'closed';
}

async function mirror(
  deps: IssueSyncDeps,
  tx: DeskTx,
  ticket: LockedTicket,
  issue: GithubIssue,
  detection: FixDetection | null,
  verdict: TrackingVerdict,
  pending: StatusChangedEvent[],
): Promise<Mirrored> {
  if (!verdict.tracked && hasResolvedRole(ticket)) {
    const closed = await closeUntrackedInTx(
      tx,
      { ...deps, access: SYSTEM_ACCESS },
      {
        ticketId: ticket.id,
        actor: SYSTEM_JOB_ACTOR,
        issueState: issue.state,
      },
    );
    if (closed.status === 'closed') {
      pending.push(closed.event);
      return 'untracked_closed';
    }
  }
  const byPerson = (await personChanges(tx, ticket.id, ['status'])).has('status');
  if (
    issue.state === 'closed' &&
    !(byPerson && ticket.lastSeenIssueState === 'closed') &&
    hasResolvedRole(ticket) &&
    issue.stateReason !== null &&
    NOT_SHIPPED_REASONS.includes(issue.stateReason)
  ) {
    return closeNotShipped(deps, tx, ticket, issue, pending);
  }
  const isDone = ticket.category === 'done';
  if (issue.state === 'open' && ticket.lastSeenIssueState !== 'closed' && byPerson) return 'unchanged';
  if (issue.state === 'open' && !(await reopenedAfterFix(tx, ticket))) return 'unchanged';
  if (issue.state === 'closed' && isDone) {
    const closedAt = closeTime(deps, issue);
    if (ticket.closedAt === null || closedAt.getTime() > ticket.closedAt.getTime()) {
      await tx.update(tickets).set({ closedAt }).where(eq(tickets.id, ticket.id));
    }
    return 'unchanged';
  }
  const lifecycle =
    issue.state === 'closed'
      ? await lifecycleForRepo(
          { db: tx, clock: deps.clock, access: SYSTEM_ACCESS },
          { ticketId: ticket.id, repo: repoSlug(deps.repo), tracked: verdict.tracked },
        )
      : null;
  if (lifecycle?.configured === true && hasResolvedRole(ticket)) return 'unchanged';
  if (issue.state === 'closed' && ticket.lastSeenIssueState === 'closed') return 'unchanged';
  const nested: TicketDeps = {
    db: tx,
    clock: deps.clock,
    ids: deps.ids,
    events: createTicketEvents({ onListenerError: () => undefined }),
    access: SYSTEM_ACCESS,
  };
  const outbox = { db: tx, clock: deps.clock, ids: deps.ids };
  if (issue.state === 'open') {
    const initial = await initialStatusKey(tx);
    if (initial === null) return 'unchanged';
    const moved = await moveTicket(nested, {
      key: ticket.key,
      to: initial,
      force: true,
      comment: reopenedComment(await ownProjectLabel(tx, ticket.projectId, repoSlug(deps.repo)), issue.number),
      actor: SYSTEM_JOB_ACTOR,
    });
    if (moved.status !== 'moved') return 'unchanged';
    await supersedeFixes(outbox, { ticketId: ticket.id, actor: SYSTEM_JOB_ACTOR, reason: 'reopened_on_github' });
    return 'reopened';
  }
  const closedAt = closeTime(deps, issue);
  const fixMerged = lifecycle?.fixMerged ?? null;
  if (fixMerged !== null && detection?.status === 'found') {
    await recordFixes(outbox, {
      ticketId: ticket.id,
      repo: repoSlug(deps.repo),
      fixes: fixInputsOf(detection.fixes),
      actor: SYSTEM_JOB_ACTOR,
    });
    const moved = await moveTicket(nested, {
      key: ticket.key,
      to: fixMerged.key,
      force: true,
      comment: fixComment(
        await ownProjectLabel(tx, ticket.projectId, repoSlug(deps.repo)),
        detection.fixes,
        issue.number,
      ),
      actor: SYSTEM_JOB_ACTOR,
    });
    return moved.status === 'moved' ? 'fix_merged' : 'unchanged';
  }
  if (lifecycle?.configured === true && detection === null) return 'deferred';
  const done = lifecycle?.done ?? doneStatusOf((await loadWorkflow(tx)).statuses);
  if (done === null) return 'unchanged';
  const moved = await moveTicket(nested, {
    key: ticket.key,
    to: done.key,
    force: true,
    comment: closedComment(await ownProjectLabel(tx, ticket.projectId, repoSlug(deps.repo)), issue.number),
    actor: SYSTEM_JOB_ACTOR,
  });
  if (moved.status !== 'moved') return 'unchanged';
  await tx.update(tickets).set({ closedAt }).where(eq(tickets.id, ticket.id));
  return 'closed';
}

async function saveSyncState(
  deps: IssueSyncDeps,
  tx: DeskTx,
  input: { ticketId: string; nodeId: string; etag: string | null; issueState: GithubIssueState },
): Promise<void> {
  const now = deps.clock.nowDate();
  await tx
    .insert(githubSyncState)
    .values({
      id: deps.ids.generate(),
      ticketId: input.ticketId,
      issueNodeId: input.nodeId,
      etag: input.etag,
      lastSeenIssueState: input.issueState,
      lastPulledAt: now,
      createdAt: now,
      createdBy: SYSTEM_ACTOR_LABEL,
    })
    .onConflictDoUpdate({
      target: githubSyncState.ticketId,
      set: {
        issueNodeId: input.nodeId,
        etag: input.etag,
        lastSeenIssueState: input.issueState,
        lastPulledAt: now,
        updatedAt: now,
        updatedBy: SYSTEM_ACTOR_LABEL,
      },
    });
}

async function forgetEtag(tx: DeskTx, ticketId: string): Promise<void> {
  await tx.update(githubSyncState).set({ etag: null }).where(eq(githubSyncState.ticketId, ticketId));
}

async function touchPulled(
  deps: Pick<IssueSyncDeps, 'db' | 'clock' | 'ids'>,
  ticketId: string,
  options: { forgetEtag: boolean },
): Promise<void> {
  const now = deps.clock.nowDate();
  await deps.db
    .insert(githubSyncState)
    .values({
      id: deps.ids.generate(),
      ticketId,
      issueNodeId: `unread:${ticketId}`,
      etag: null,
      lastPulledAt: now,
      createdAt: now,
      createdBy: SYSTEM_ACTOR_LABEL,
    })
    .onConflictDoUpdate({
      target: githubSyncState.ticketId,
      set: {
        lastPulledAt: now,
        updatedAt: now,
        updatedBy: SYSTEM_ACTOR_LABEL,
        ...(options.forgetEtag ? { etag: null } : {}),
      },
    });
}

export async function markSyncAttempted(
  deps: Pick<IssueSyncDeps, 'db' | 'clock' | 'ids'>,
  ticketId: string,
): Promise<void> {
  await touchPulled(deps, ticketId, { forgetEtag: false });
}

export async function syncIssue(deps: IssueSyncDeps, target: SyncTarget): Promise<SyncOutcome> {
  const fetchedAt = deps.clock.nowDate();
  const read = await deps.transport.getIssue(target.issueNumber, { etag: target.etag });
  if (read.status !== 'ok') {
    if (read.status === 'http_error') await touchPulled(deps, target.ticketId, { forgetEtag: false });
    return read;
  }
  if (read.data.kind === 'not_modified') {
    await touchPulled(deps, target.ticketId, { forgetEtag: false });
    return { status: 'not_modified' };
  }
  const { issue, etag } = read.data;
  const labelsFor = async (db: DbExecutor): Promise<string[]> => {
    const profile = await privacyOfTicket(db, SYSTEM_ACCESS, { id: target.ticketId });
    return sanitizedGithubLabels({ redact: deps.redact.forProfile(profile), log: deps.log }, issue.labels);
  };
  const detection = await detectFixesFor(deps, target, issue, await labelsFor(deps.db));
  if (detection?.status === 'rate_limited' || detection?.status === 'http_error') {
    await touchPulled(deps, target.ticketId, { forgetEtag: true });
    return detection;
  }
  const issueUpdatedAt = deps.clock.toDate(deps.clock.parseIso(issue.updatedAt));
  const pending: StatusChangedEvent[] = [];
  const mirrored = await deps.db.transaction(async (tx): Promise<Mirrored> => {
    await lockWorkflowShared(tx);
    await lockRulesShared(tx);
    const locked = await lockTicket(tx, target.ticketId);
    if (locked === undefined || locked.issueNumber !== issue.number) return 'stale';
    if (locked.lastPulledAt !== null && locked.lastPulledAt.getTime() > fetchedAt.getTime()) return 'stale';
    const labels = await labelsFor(tx);
    const stored = await storeGithubLabels(tx, locked.id, labels, issueUpdatedAt);
    if (!stored.applied) {
      await forgetEtag(tx, locked.id);
      return 'stale';
    }
    if (locked.source === 'github' && issue.authorLogin !== null) {
      await tx
        .update(tickets)
        .set({ githubAuthorLogin: issue.authorLogin })
        .where(and(eq(tickets.id, locked.id), sql`${tickets.githubAuthorLogin} is distinct from ${issue.authorLogin}`));
    }
    if (locked.source === 'github') {
      await tx
        .update(tickets)
        .set({ githubCreatedAt: deps.clock.toDate(deps.clock.parseIso(issue.createdAt)) })
        .where(and(eq(tickets.id, locked.id), isNull(tickets.githubCreatedAt)));
    }
    const ticket = { ...locked, githubLabels: labels };
    const verdict = releaseTrackingOf(subjectOf(ticket), await loadTrackingRules(tx));
    const outcome = await mirror(deps, tx, ticket, issue, detection, verdict, pending);
    await saveSyncState(deps, tx, {
      ticketId: ticket.id,
      nodeId: issue.nodeId,
      etag: outcome === 'deferred' ? null : etag,
      issueState: outcome === 'deferred' ? (locked.lastSeenIssueState ?? 'open') : issue.state,
    });
    return outcome;
  });
  for (const event of pending) await deps.events?.emitStatusChanged(event);
  return { status: 'synced', issueState: issue.state, mirrored };
}
