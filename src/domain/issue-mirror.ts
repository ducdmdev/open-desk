import type { DeskDb } from '@desk/database/schema.ts';
import {
  type GithubMirrorBootstrapState,
  type GithubMirrorResource,
  githubMirrorCursors,
} from '@desk/database/schemas/github-mirror-cursors.ts';
import { githubSyncState } from '@desk/database/schemas/github-sync-state.ts';
import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { lockWithCanonicals } from '@desk/domain/canonical-tickets.ts';
import { sameList, sanitizedGithubLabels, storeGithubLabels } from '@desk/domain/github-labels.ts';
import { isUniqueViolation, lockMirroredIssue } from '@desk/domain/issue-ownership.ts';
import { personChanges } from '@desk/domain/person-changes.ts';
import { privacyOfTicket } from '@desk/domain/privacy.ts';
import { type ProjectAccess, SYSTEM_ACCESS, visibleTickets } from '@desk/domain/project-access.ts';
import { loadProjectRecords, lockProjectsShared } from '@desk/domain/projects.ts';
import { closeUntrackedTicket } from '@desk/domain/release-tracking-close.ts';
import { inRepos, turnPerRepo } from '@desk/domain/repo-queries.ts';
import { projectOfIssue } from '@desk/domain/repo-routing.ts';
import {
  actorLabel,
  buildTicketHistoryRow,
  createTicketEvents,
  type DbExecutor,
  type DeskTx,
  GITHUB_MIRROR_ACTOR,
  SYSTEM_JOB_ACTOR,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import { createTicket, updateFields } from '@desk/domain/tickets.ts';
import { lockWorkflowShared } from '@desk/domain/workflow.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { type ExternalProseDeps, sanitizeExternalProse } from '@desk/utilities/external-prose.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import type { RedactUtility } from '@desk/utilities/redact.ts';
import { and, asc, eq, isNull, lt, ne, or, sql } from 'drizzle-orm';

export const MIRROR_LINK_FIELD = 'github_link';

export type MirrorLinkCode = 'issue_gone' | 'issue_moved';

export type MirrorDeps = {
  db: DeskDb;
  access: ProjectAccess;
  clock: DateUtility;
  ids: IdUtility;
  redact: Pick<RedactUtility, 'forProfile'>;
  log: LogUtility;
};

export type MirrorCursor = {
  id: string;
  repo: string;
  since: Date | null;
  etag: string | null;
  bootstrapState: GithubMirrorBootstrapState;
  bootstrapPage: number | null;
  lastRunAt: Date | null;
  lastError: string | null;
  createdAt: Date;
};

export type MirrorCursorPatch = {
  since?: Date | null;
  etag?: string | null;
  bootstrapState?: GithubMirrorBootstrapState;
  bootstrapPage?: number | null;
  lastRunAt?: Date;
  lastError?: string | null;
};

const cursorColumns = {
  id: githubMirrorCursors.id,
  repo: githubMirrorCursors.repo,
  since: githubMirrorCursors.since,
  etag: githubMirrorCursors.etag,
  bootstrapState: githubMirrorCursors.bootstrapState,
  bootstrapPage: githubMirrorCursors.bootstrapPage,
  lastRunAt: githubMirrorCursors.lastRunAt,
  lastError: githubMirrorCursors.lastError,
  createdAt: githubMirrorCursors.createdAt,
};

async function findCursor(db: DbExecutor, repo: string, resource: GithubMirrorResource): Promise<MirrorCursor | null> {
  const [row] = await db
    .select(cursorColumns)
    .from(githubMirrorCursors)
    .where(
      and(
        eq(githubMirrorCursors.repo, repo),
        eq(githubMirrorCursors.resource, resource),
        isNull(githubMirrorCursors.deletedAt),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function loadMirrorCursor(
  deps: Pick<MirrorDeps, 'db' | 'clock' | 'ids'>,
  repo: string,
  resource: GithubMirrorResource,
): Promise<MirrorCursor> {
  const existing = await findCursor(deps.db, repo, resource);
  if (existing !== null) return existing;
  await deps.db
    .insert(githubMirrorCursors)
    .values({
      id: deps.ids.generate(),
      repo,
      resource,
      createdAt: deps.clock.nowDate(),
      createdBy: actorLabel(GITHUB_MIRROR_ACTOR),
    })
    .onConflictDoNothing();
  const created = await findCursor(deps.db, repo, resource);
  if (created === null) throw new Error('mirror cursor vanished after insert');
  return created;
}

export async function saveMirrorCursor(
  deps: Pick<MirrorDeps, 'db' | 'clock'>,
  cursorId: string,
  patch: MirrorCursorPatch,
): Promise<void> {
  await deps.db
    .update(githubMirrorCursors)
    .set({ ...patch, updatedAt: deps.clock.nowDate(), updatedBy: actorLabel(GITHUB_MIRROR_ACTOR) })
    .where(eq(githubMirrorCursors.id, cursorId));
}

export async function saveMirrorCursorError(
  deps: Pick<MirrorDeps, 'db' | 'clock'>,
  cursor: Pick<MirrorCursor, 'id' | 'lastError'>,
  lastError: string,
  beforeCommit: () => void,
): Promise<void> {
  const now = deps.clock.nowDate();
  await deps.db.transaction(async (tx) => {
    const saved = await tx
      .update(githubMirrorCursors)
      .set({ lastRunAt: now, lastError, updatedAt: now, updatedBy: actorLabel(GITHUB_MIRROR_ACTOR) })
      .where(
        and(
          eq(githubMirrorCursors.id, cursor.id),
          isNull(githubMirrorCursors.deletedAt),
          cursor.lastError === null
            ? isNull(githubMirrorCursors.lastError)
            : eq(githubMirrorCursors.lastError, cursor.lastError),
        ),
      )
      .returning({ id: githubMirrorCursors.id });
    if (saved.length > 0) beforeCommit();
  });
}

export type MirrorIssue = {
  number: number;
  nodeId: string;
  url: string;
  state: 'open' | 'closed';
  title: string;
  labels: string[];
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  authorLogin: string | null;
};

export type MirrorIssueInput = {
  repo: string;
  issue: MirrorIssue;
  mode: 'import' | 'update_only';
  closedCutoff: Date | null;
};

export type MirrorIssueResult =
  | 'created'
  | 'updated'
  | 'unchanged'
  | 'not_held'
  | 'not_taken'
  | 'skipped_old'
  | 'deferred';

type Holder = {
  id: string;
  key: string;
  source: typeof tickets.$inferSelect.source;
  title: string;
  githubLabels: string[];
  githubAuthorLogin: string | null;
  githubUpdatedAt: Date | null;
  githubCreatedAt: Date | null;
  publicationId: string | null;
  linkError: string | null;
};

function lowered(value: string): string {
  return value.toLowerCase();
}

function placeholderTitle(number: number): string {
  return `Issue #${number}`;
}

function titleOf(prose: ExternalProseDeps, issue: MirrorIssue): string | null {
  const title = sanitizeExternalProse(prose, 'issue_title', issue.title);
  return title.status === 'ok' ? title.text : null;
}

async function proseOfTicket(deps: MirrorDeps, db: DbExecutor, ticketId: string): Promise<ExternalProseDeps> {
  const profile = await privacyOfTicket(db, SYSTEM_ACCESS, { id: ticketId });
  return { redact: deps.redact.forProfile(profile), log: deps.log };
}

async function holdersOf(
  tx: DbExecutor,
  access: ProjectAccess,
  input: Pick<MirrorIssueInput, 'repo' | 'issue'>,
): Promise<Holder[]> {
  const repo = lowered(input.repo);
  const number = input.issue.number;
  return tx
    .select({
      id: tickets.id,
      key: tickets.key,
      source: tickets.source,
      title: tickets.title,
      githubLabels: tickets.githubLabels,
      githubAuthorLogin: tickets.githubAuthorLogin,
      githubUpdatedAt: tickets.githubUpdatedAt,
      githubCreatedAt: tickets.githubCreatedAt,
      publicationId: issuePublications.id,
      linkError: issuePublications.lastError,
    })
    .from(tickets)
    .leftJoin(issuePublications, and(eq(issuePublications.ticketId, tickets.id), isNull(issuePublications.deletedAt)))
    .where(
      and(
        isNull(tickets.deletedAt),
        visibleTickets(access),
        or(
          and(sql`lower(${tickets.githubRepo}) = ${repo}`, eq(tickets.githubIssueNumber, number)),
          and(eq(issuePublications.issueNumber, number), sql`lower(${issuePublications.repo}) = ${repo}`),
        ),
      ),
    )
    .orderBy(asc(tickets.createdAt), asc(tickets.id));
}

function noopEvents(): TicketDeps['events'] {
  return createTicketEvents({ onListenerError: () => undefined });
}

export async function recordLinkState(
  deps: Pick<MirrorDeps, 'clock' | 'ids'>,
  tx: DbExecutor,
  input: { ticketId: string; publicationId: string; previous: string | null; code: MirrorLinkCode | null },
): Promise<boolean> {
  if (input.previous === input.code) return false;
  const now = deps.clock.nowDate();
  await tx
    .update(issuePublications)
    .set({ lastError: input.code, updatedAt: now, updatedBy: actorLabel(GITHUB_MIRROR_ACTOR) })
    .where(eq(issuePublications.id, input.publicationId));
  await tx.insert(ticketHistory).values(
    buildTicketHistoryRow(deps, {
      ticketId: input.ticketId,
      actor: GITHUB_MIRROR_ACTOR,
      change: {
        field: MIRROR_LINK_FIELD,
        from: input.previous === null ? { state: 'live' } : { state: 'stale', code: input.previous },
        to: input.code === null ? { state: 'live' } : { state: 'stale', code: input.code },
      },
      now,
    }),
  );
  return true;
}

export async function touchMirrorPublication(
  deps: Pick<MirrorDeps, 'db' | 'clock'>,
  publicationId: string,
): Promise<void> {
  await touchPublication(deps, deps.db, publicationId);
}

async function touchPublication(deps: Pick<MirrorDeps, 'clock'>, tx: DbExecutor, publicationId: string): Promise<void> {
  await tx
    .update(issuePublications)
    .set({ updatedAt: deps.clock.nowDate(), updatedBy: actorLabel(GITHUB_MIRROR_ACTOR) })
    .where(eq(issuePublications.id, publicationId));
}

type HolderUpdate = { result: 'updated' | 'unchanged'; labelsChanged: string[] };

async function titledByPerson(tx: DbExecutor, ticketId: string): Promise<boolean> {
  return (await personChanges(tx, ticketId, ['title'])).has('title');
}

async function updateHolders(
  deps: MirrorDeps,
  tx: DeskTx,
  holders: readonly Holder[],
  { issue }: Pick<MirrorIssueInput, 'issue'>,
): Promise<HolderUpdate> {
  await lockWithCanonicals(
    tx,
    holders.map((holder) => holder.id),
  );
  const updatedAt = deps.clock.toDate(deps.clock.parseIso(issue.updatedAt));
  const labelsChanged: string[] = [];
  let changed = false;
  for (const holder of holders) {
    const stored = holder.githubUpdatedAt;
    if (stored !== null && updatedAt.getTime() < stored.getTime()) continue;
    if (holder.source === 'github' && holder.githubCreatedAt === null) {
      await tx
        .update(tickets)
        .set({ githubCreatedAt: deps.clock.toDate(deps.clock.parseIso(issue.createdAt)) })
        .where(eq(tickets.id, holder.id));
    }
    const prose = await proseOfTicket(deps, tx, holder.id);
    const title = titleOf(prose, issue);
    const labels = sanitizedGithubLabels(prose, issue.labels);
    const retitle =
      holder.source === 'github' && title !== null && title !== holder.title && !(await titledByPerson(tx, holder.id));
    const authorChanged =
      holder.source === 'github' && issue.authorLogin !== null && issue.authorLogin !== holder.githubAuthorLogin;
    const unchanged =
      stored !== null &&
      updatedAt.getTime() === stored.getTime() &&
      sameList(labels, holder.githubLabels) &&
      !retitle &&
      !authorChanged &&
      (holder.publicationId === null || holder.linkError === null);
    if (unchanged) {
      if (holder.publicationId !== null) await touchPublication(deps, tx, holder.publicationId);
      continue;
    }
    const written = await storeGithubLabels(tx, holder.id, labels, updatedAt);
    if (!written.applied) continue;
    if (written.labelsChanged) labelsChanged.push(holder.id);
    if (authorChanged) {
      await tx.update(tickets).set({ githubAuthorLogin: issue.authorLogin }).where(eq(tickets.id, holder.id));
    }
    if (retitle && !(await titledByPerson(tx, holder.id))) {
      await updateFields(
        { db: tx, clock: deps.clock, ids: deps.ids, events: noopEvents(), access: deps.access },
        { key: holder.key, patch: { title }, actor: GITHUB_MIRROR_ACTOR },
      );
    }
    if (holder.publicationId !== null) {
      await touchPublication(deps, tx, holder.publicationId);
      await recordLinkState(deps, tx, {
        ticketId: holder.id,
        publicationId: holder.publicationId,
        previous: holder.linkError,
        code: null,
      });
      await tx
        .update(githubSyncState)
        .set({ lastPulledAt: null, etag: null })
        .where(eq(githubSyncState.ticketId, holder.id));
    }
    changed = true;
  }
  return { result: changed ? 'updated' : 'unchanged', labelsChanged };
}

async function createMirrored(deps: MirrorDeps, tx: DeskTx, input: MirrorIssueInput): Promise<'created' | 'not_taken'> {
  const { issue } = input;
  await lockWorkflowShared(tx);
  await lockProjectsShared(tx);
  const project = projectOfIssue(await loadProjectRecords(tx, SYSTEM_ACCESS), {
    repo: input.repo,
    labels: issue.labels,
  });
  if (project === null) return 'not_taken';
  const prose = { redact: deps.redact.forProfile(project.privacy), log: deps.log };
  const updatedAt = deps.clock.toDate(deps.clock.parseIso(issue.updatedAt));
  const created = await createTicket(
    { db: tx, clock: deps.clock, ids: deps.ids, events: noopEvents(), access: deps.access },
    {
      source: 'github',
      fields: { title: titleOf(prose, issue) ?? placeholderTitle(issue.number) },
      actor: GITHUB_MIRROR_ACTOR,
      project: { id: project.id },
      github: {
        repo: input.repo,
        issueNumber: issue.number,
        issueUrl: issue.url,
        labels: sanitizedGithubLabels(prose, issue.labels),
        updatedAt,
        createdAt: deps.clock.toDate(deps.clock.parseIso(issue.createdAt)),
        authorLogin: issue.authorLogin,
      },
    },
  );
  if (created.status !== 'created') throw new Error(`mirror could not create a ticket: ${created.status}`);
  const now = deps.clock.nowDate();
  await tx.insert(issuePublications).values({
    id: deps.ids.generate(),
    ticketId: created.ticket.id,
    issueNumber: issue.number,
    issueNodeId: issue.nodeId,
    repo: input.repo,
    createdAt: now,
    createdBy: actorLabel(GITHUB_MIRROR_ACTOR),
    updatedAt: now,
    updatedBy: actorLabel(GITHUB_MIRROR_ACTOR),
  });
  return 'created';
}

function importable(issue: MirrorIssue, cutoff: Date | null, clock: DateUtility): boolean {
  if (issue.state === 'open' || cutoff === null) return true;
  if (issue.closedAt === null) return false;
  return clock.parseIso(issue.closedAt).epochMilliseconds >= cutoff.getTime();
}

async function closeUntrackedAfterLabelChange(deps: MirrorDeps, ticketIds: readonly string[]): Promise<void> {
  for (const ticketId of ticketIds) {
    try {
      await closeUntrackedTicket(
        { db: deps.db, clock: deps.clock, ids: deps.ids, events: noopEvents(), access: deps.access },
        { ticketId, actor: SYSTEM_JOB_ACTOR },
      );
    } catch (error) {
      deps.log.error('desk mirror could not close a ticket that is not release-tracked', {
        'error.source': 'github.mirror',
        'exception.type': error instanceof Error ? error.name : 'non-error thrown',
        ticketId,
      });
    }
  }
}

export async function mirrorIssue(deps: MirrorDeps, input: MirrorIssueInput): Promise<MirrorIssueResult> {
  const { issue } = input;
  const settled = (
    result: MirrorIssueResult,
  ): HolderUpdate | { result: MirrorIssueResult; labelsChanged: string[] } => ({
    result,
    labelsChanged: [],
  });
  try {
    const outcome = await deps.db.transaction(async (tx) => {
      await lockMirroredIssue(tx, { repo: input.repo, issueNumber: issue.number });
      const holders = await holdersOf(tx, deps.access, input);
      if (holders.length > 0) return updateHolders(deps, tx, holders, input);
      if (input.mode === 'update_only') return settled('not_held');
      if (!importable(issue, input.closedCutoff, deps.clock)) return settled('skipped_old');
      return settled(await createMirrored(deps, tx, input));
    });
    await closeUntrackedAfterLabelChange(deps, outcome.labelsChanged);
    return outcome.result;
  } catch (error) {
    if (isUniqueViolation(error)) return 'deferred';
    throw error;
  }
}

export type ReconcileTarget = {
  ticketId: string;
  ticketKey: string;
  publicationId: string;
  repo: string;
  issueNumber: number;
  etag: string | null;
  linkError: string | null;
};

export async function listReconcileTargets(
  db: DbExecutor,
  access: ProjectAccess,
  input: { dueBefore: Date; limit: number; repos?: readonly string[] | undefined },
): Promise<ReconcileTarget[]> {
  const order = sql`${issuePublications.updatedAt} asc nulls first, ${issuePublications.id}`;
  return db
    .select({
      ticketId: tickets.id,
      ticketKey: tickets.key,
      publicationId: issuePublications.id,
      repo: issuePublications.repo,
      issueNumber: issuePublications.issueNumber,
      etag: githubSyncState.etag,
      linkError: issuePublications.lastError,
    })
    .from(issuePublications)
    .innerJoin(tickets, eq(tickets.id, issuePublications.ticketId))
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .leftJoin(githubSyncState, eq(githubSyncState.ticketId, tickets.id))
    .where(
      and(
        isNull(issuePublications.deletedAt),
        isNull(tickets.deletedAt),
        visibleTickets(access),
        ne(workflowStatuses.category, 'done'),
        input.repos === undefined ? undefined : inRepos(issuePublications.repo, input.repos),
        or(isNull(issuePublications.updatedAt), lt(issuePublications.updatedAt, input.dueBefore)),
      ),
    )
    .orderBy(turnPerRepo(issuePublications.repo, order), order)
    .limit(input.limit);
}

export async function recordMirrorLink(
  deps: Pick<MirrorDeps, 'db' | 'clock' | 'ids'>,
  target: ReconcileTarget,
  code: MirrorLinkCode | null,
): Promise<boolean> {
  return deps.db.transaction(async (tx) => {
    const changed = await recordLinkState(deps, tx, {
      ticketId: target.ticketId,
      publicationId: target.publicationId,
      previous: target.linkError,
      code,
    });
    if (!changed) await touchPublication(deps, tx, target.publicationId);
    return changed;
  });
}
