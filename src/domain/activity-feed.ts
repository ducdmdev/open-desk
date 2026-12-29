import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { ticketAttachments } from '@desk/database/schemas/ticket-attachments.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import {
  type HistoryActorKind,
  type HistoryVia,
  type JsonValue,
  ticketHistory,
} from '@desk/database/schemas/ticket-history.ts';
import { type TicketSeverity, type TicketSource, type TicketType, tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { type WorkflowCategory, workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import type { ActivityCursor } from '@desk/domain/activity-input.ts';
import { CANONICAL_FIELD } from '@desk/domain/canonical-tickets.ts';
import { FINGERPRINT_MUTED_FIELD } from '@desk/domain/fingerprints.ts';
import { presentCommentText, presentHistory } from '@desk/domain/github-visibility.ts';
import { MIRROR_LINK_FIELD } from '@desk/domain/issue-mirror.ts';
import { githubTitlesOfTickets } from '@desk/domain/moved-text.ts';
import { type ProjectAccess, visibleRecords, visibleTickets } from '@desk/domain/project-access.ts';
import { loadProjectRecords, PROJECT_HISTORY_FIELD } from '@desk/domain/projects.ts';
import { type PullChangeView, withPulls } from '@desk/domain/pull-changes.ts';
import { PR_LINK_STATE_FIELD } from '@desk/domain/pull-evidence.ts';
import { QUESTION_HISTORY_FIELD } from '@desk/domain/questions.ts';
import { ENVIRONMENT_STATE_HISTORY_FIELD, RELEASE_COMPLETED_FIELD } from '@desk/domain/release-rollout.ts';
import { RELEASE_TRACKING_HISTORY_FIELD } from '@desk/domain/release-tracking.ts';
import { RELEASE_CLOSE_FIELD, RELEASE_TRACKING_CLOSE_FIELD } from '@desk/domain/release-tracking-close.ts';
import { TAKE_BACK_HISTORY_FIELD } from '@desk/domain/take-back.ts';
import { ASSIGNEES_FIELD } from '@desk/domain/ticket-assignees.ts';
import { ATTACHMENT_ADDED_FIELD, ATTACHMENT_REMOVED_FIELD } from '@desk/domain/ticket-attachments.ts';
import type { DeskTx, TicketDeps } from '@desk/domain/ticket-context.ts';
import {
  FIX_COVERAGE_HISTORY_FIELD,
  FIX_REQUIRED_HISTORY_FIELD,
  FIXES_HISTORY_FIELD,
  RELEASE_REGRESSION_HISTORY_FIELD,
  RESTORED_FIXES_REASON,
} from '@desk/domain/ticket-fixes.ts';
import { RELATION_HISTORY_FIELD } from '@desk/domain/ticket-relations.ts';
import { loadTitleFacts } from '@desk/domain/ticket-rows.ts';
import {
  type HistoryView,
  type PatchableField,
  shownHistory,
  titleWithoutIssueNumber,
  withoutHiddenNames,
} from '@desk/domain/tickets.ts';
import { loadLastVisitEnd } from '@desk/domain/visits.ts';
import {
  and,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  max,
  ne,
  notExists,
  notInArray,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { type AnyPgColumn, alias } from 'drizzle-orm/pg-core';
import type { Temporal } from 'temporal-polyfill';

export const ACTIVITY_MAX_DAYS = 35;
export const ACTIVITY_PAGE = 50;
export const ACTIVITY_MAX_PAGE = 100;
const ACTIVITY_DEFAULT_HOURS = 24;
const CHANGES_PER_TICKET = 20;
const TEXT_LENGTH = 300;

export type FieldSide = 'change' | 'bookkeeping';

export const HISTORY_FIELD_SIDES = {
  created: 'change',
  status: 'change',
  [TAKE_BACK_HISTORY_FIELD]: 'change',
  title: 'change',
  summary: 'change',
  severity: 'change',
  priority: 'change',
  assigneeUserId: 'change',
  [ASSIGNEES_FIELD]: 'change',
  labels: 'change',
  environments: 'change',
  component: 'change',
  suspectedRootCause: 'change',
  reproduction: 'change',
  suggestedFix: 'change',
  expectedResult: 'change',
  acceptanceCriteria: 'change',
  confidence: 'change',
  [RELEASE_TRACKING_HISTORY_FIELD]: 'change',
  [PROJECT_HISTORY_FIELD]: 'change',
  comment: 'change',
  [QUESTION_HISTORY_FIELD]: 'change',
  comment_edited: 'change',
  [ATTACHMENT_ADDED_FIELD]: 'change',
  [ATTACHMENT_REMOVED_FIELD]: 'change',
  link: 'change',
  [PR_LINK_STATE_FIELD]: 'change',
  [FIXES_HISTORY_FIELD]: 'change',
  [FIX_REQUIRED_HISTORY_FIELD]: 'change',
  [RELATION_HISTORY_FIELD]: 'change',
  [CANONICAL_FIELD]: 'change',
  [FINGERPRINT_MUTED_FIELD]: 'change',
  regressed_at: 'change',
  [RELEASE_REGRESSION_HISTORY_FIELD]: 'change',
  [ENVIRONMENT_STATE_HISTORY_FIELD]: 'change',
  [RELEASE_COMPLETED_FIELD]: 'change',
  closedAt: 'bookkeeping',
  evidence: 'bookkeeping',
  triageModel: 'bookkeeping',
  [FIX_COVERAGE_HISTORY_FIELD]: 'bookkeeping',
  [MIRROR_LINK_FIELD]: 'bookkeeping',
  [RELEASE_CLOSE_FIELD]: 'bookkeeping',
  [RELEASE_TRACKING_CLOSE_FIELD]: 'bookkeeping',
} as const satisfies Record<PatchableField, FieldSide> & Record<string, FieldSide>;

const CHANGE_FIELDS = Object.entries(HISTORY_FIELD_SIDES).flatMap(([field, side]) =>
  side === 'change' ? [field] : [],
);
const COMMENT_FIELDS = ['comment', 'comment_edited', QUESTION_HISTORY_FIELD];
const FILE_FIELDS = [ATTACHMENT_ADDED_FIELD, ATTACHMENT_REMOVED_FIELD];
const GUESS_FIELDS = ['suspectedRootCause', 'suggestedFix'];

export type ActivityActor = { kind: HistoryActorKind; userId: string | null; name: string | null };

export type ActivityChange = {
  id: string;
  at: string;
  field: string;
  from: JsonValue;
  to: JsonValue;
  via: HistoryVia;
  forced: boolean;
  actor: ActivityActor;
  text?: string;
  textCut?: boolean;
  fileName?: string | null;
  pull?: PullChangeView;
  correctsGuess?: true;
};

export type ActivityTicket = {
  key: string;
  title: string;
  headline: string;
  project: { key: string; name: string };
  severity: TicketSeverity | null;
  status: { key: string; name: string; category: WorkflowCategory; color: string };
  source: TicketSource;
  type: TicketType | null;
  muted: boolean;
  lastAt: string;
  changes: ActivityChange[];
  omitted: number;
};

export type ActivityTotals = { changes: number; throughClients: number; tickets: number };

export type ActivityPage = {
  since: string;
  until: string;
  totals: ActivityTotals;
  tickets: ActivityTicket[];
  nextCursor: string | null;
};

export type ActivityRequest = {
  userId: string;
  since: Temporal.Instant | null;
  project: string | null;
  by: string | null;
  limit: number;
  cursor: ActivityCursor | null;
  githubVisible: boolean;
};

export type ActivityResult =
  | { status: 'ok'; page: ActivityPage }
  | { status: 'since_too_old' }
  | { status: 'unknown_project' };

type ActivityDeps = Pick<TicketDeps, 'db' | 'clock' | 'access'>;

type Window = { since: Temporal.Instant; until: Temporal.Instant };

type Reading = { tx: DeskTx; deps: ActivityDeps; window: Window; projectId: string | null };

const besideRegression = alias(ticketHistory, 'beside_regression');
const besideTakeBack = alias(ticketHistory, 'beside_take_back');
const besideRestore = alias(ticketHistory, 'beside_restore');

async function windowOf(tx: DeskTx, deps: ActivityDeps, request: ActivityRequest): Promise<Window | null> {
  const { cursor } = request;
  const until =
    cursor === null
      ? deps.clock.now().round({ smallestUnit: 'millisecond', roundingMode: 'floor' })
      : deps.clock.parseIso(cursor.until);
  const earliest = until.subtract({ hours: 24 * ACTIVITY_MAX_DAYS });
  const asked = cursor === null ? request.since : deps.clock.parseIso(cursor.since);
  if (asked !== null) return asked.epochMilliseconds < earliest.epochMilliseconds ? null : { since: asked, until };
  const ended =
    (await loadLastVisitEnd({ db: tx, clock: deps.clock }, request.userId)) ??
    until.subtract({ hours: ACTIVITY_DEFAULT_HOURS });
  return { since: ended.epochMilliseconds < earliest.epochMilliseconds ? earliest : ended, until };
}

async function projectIdOf(tx: DeskTx, access: ProjectAccess, key: string): Promise<string | null> {
  return (await loadProjectRecords(tx, access)).find((record) => record.key === key)?.id ?? null;
}

function standingComment(tx: DeskTx): SQL | undefined {
  const deleted = tx
    .select({ id: ticketComments.id })
    .from(ticketComments)
    .where(
      and(eq(ticketComments.id, sql`${ticketHistory.toValue} ->> 'commentId'`), isNotNull(ticketComments.deletedAt)),
    );
  return or(notInArray(ticketHistory.field, COMMENT_FIELDS), notExists(deleted));
}

function within({ deps, window }: Reading, at: AnyPgColumn): SQL | undefined {
  return and(gt(at, deps.clock.toDate(window.since)), lte(at, deps.clock.toDate(window.until)));
}

function ownStep(reading: Reading): SQL | undefined {
  const regression = reading.tx
    .select({ id: besideRegression.id })
    .from(besideRegression)
    .where(
      and(
        within(reading, besideRegression.createdAt),
        eq(besideRegression.ticketId, ticketHistory.ticketId),
        eq(besideRegression.createdAt, ticketHistory.createdAt),
        eq(besideRegression.field, 'regressed_at'),
      ),
    );
  const takenBack = reading.tx
    .select({ id: besideTakeBack.id })
    .from(besideTakeBack)
    .where(
      and(
        within(reading, besideTakeBack.createdAt),
        eq(besideTakeBack.ticketId, ticketHistory.ticketId),
        eq(besideTakeBack.createdAt, ticketHistory.createdAt),
        eq(besideTakeBack.field, TAKE_BACK_HISTORY_FIELD),
      ),
    );
  return and(
    or(ne(ticketHistory.field, 'labels'), notExists(regression)),
    or(ne(ticketHistory.field, 'status'), notExists(takenBack)),
    or(ne(ticketHistory.field, FIXES_HISTORY_FIELD), fixesThatStayed(reading)),
  );
}

function fixesThatStayed(reading: Reading): SQL | undefined {
  const restore = reading.tx
    .select({ id: besideRestore.id })
    .from(besideRestore)
    .where(
      and(
        within(reading, besideRestore.createdAt),
        eq(besideRestore.ticketId, ticketHistory.ticketId),
        eq(besideRestore.field, FIXES_HISTORY_FIELD),
        eq(sql`${besideRestore.toValue} ->> 'undoes'`, ticketHistory.id),
      ),
    );
  return and(sql`${ticketHistory.toValue} ->> 'reason' is distinct from ${RESTORED_FIXES_REASON}`, notExists(restore));
}

function counted(reading: Reading): SQL | undefined {
  const { tx, deps, projectId } = reading;
  return and(
    within(reading, ticketHistory.createdAt),
    inArray(ticketHistory.field, CHANGE_FIELDS),
    shownHistory(tx, deps.access),
    standingComment(tx),
    ownStep(reading),
    isNull(tickets.deletedAt),
    visibleTickets(deps.access),
    projectId === null ? undefined : eq(tickets.projectId, projectId),
  );
}

function madeBy(request: ActivityRequest): SQL | undefined {
  const { by } = request;
  if (by === null) return undefined;
  if (by === 'clients') return eq(ticketHistory.via, 'mcp');
  return eq(ticketHistory.actorUserId, by === 'me' ? request.userId : by);
}

async function totalsOf(reading: Reading): Promise<ActivityTotals> {
  const [totals] = await reading.tx
    .select({
      changes: count(),
      throughClients: sql<number>`count(*) filter (where ${eq(ticketHistory.via, 'mcp')})`.mapWith(Number),
      tickets: countDistinct(ticketHistory.ticketId),
    })
    .from(ticketHistory)
    .innerJoin(tickets, eq(tickets.id, ticketHistory.ticketId))
    .where(counted(reading));
  return totals ?? { changes: 0, throughClients: 0, tickets: 0 };
}

type PageRow = { ticketId: string; lastAt: Date };

async function ticketPage(reading: Reading, request: ActivityRequest): Promise<PageRow[]> {
  const lastAt = max(ticketHistory.createdAt);
  const { cursor } = request;
  const at =
    cursor === null
      ? null
      : sql.param(reading.deps.clock.toDate(reading.deps.clock.parseIso(cursor.lastAt)), ticketHistory.createdAt);
  const older =
    cursor === null || at === null
      ? undefined
      : or(lt(lastAt, at), and(eq(lastAt, at), lt(ticketHistory.ticketId, cursor.ticketId)));
  const rows = await reading.tx
    .select({ ticketId: ticketHistory.ticketId, lastAt })
    .from(ticketHistory)
    .innerJoin(tickets, eq(tickets.id, ticketHistory.ticketId))
    .where(and(counted(reading), madeBy(request)))
    .groupBy(ticketHistory.ticketId)
    .having(older)
    .orderBy(desc(lastAt), desc(ticketHistory.ticketId))
    .limit(request.limit + 1);
  return rows.flatMap((row) => (row.lastAt === null ? [] : [{ ticketId: row.ticketId, lastAt: row.lastAt }]));
}

type Entry = HistoryView & { ticketId: string; pull?: PullChangeView };

async function newestEntries(
  reading: Reading,
  request: ActivityRequest,
  ticketIds: readonly string[],
): Promise<{ entries: Entry[]; names: Map<string, string>; held: Map<string, number> }> {
  const newest = reading.tx
    .select({
      id: ticketHistory.id,
      ticketId: ticketHistory.ticketId,
      actorKind: ticketHistory.actorKind,
      actorUserId: ticketHistory.actorUserId,
      field: ticketHistory.field,
      fromValue: ticketHistory.fromValue,
      toValue: ticketHistory.toValue,
      via: ticketHistory.via,
      forced: ticketHistory.forced,
      createdAt: ticketHistory.createdAt,
      place:
        sql<number>`row_number() over (partition by ${ticketHistory.ticketId} order by ${ticketHistory.createdAt} desc, ${ticketHistory.id} desc)`
          .mapWith(Number)
          .as('place'),
      held: sql<number>`count(*) over (partition by ${ticketHistory.ticketId})`.mapWith(Number).as('held'),
    })
    .from(ticketHistory)
    .innerJoin(tickets, eq(tickets.id, ticketHistory.ticketId))
    .where(and(counted(reading), madeBy(request), inArray(ticketHistory.ticketId, [...ticketIds])))
    .as('newest');
  const rows = await reading.tx
    .select({
      id: newest.id,
      ticketId: newest.ticketId,
      actorKind: newest.actorKind,
      actorUserId: newest.actorUserId,
      field: newest.field,
      fromValue: newest.fromValue,
      toValue: newest.toValue,
      via: newest.via,
      forced: newest.forced,
      createdAt: newest.createdAt,
      held: newest.held,
      handle: users.handle,
      displayName: users.displayName,
    })
    .from(newest)
    .leftJoin(users, eq(users.id, newest.actorUserId))
    .where(lte(newest.place, CHANGES_PER_TICKET))
    .orderBy(asc(newest.createdAt), asc(newest.id));
  const names = new Map<string, string>();
  for (const row of rows) {
    const name = row.displayName?.trim() || row.handle;
    if (row.actorUserId !== null && name !== null) names.set(row.actorUserId, name);
  }
  return {
    names,
    held: new Map(rows.map((row) => [row.ticketId, row.held])),
    entries: rows.map((row) => ({
      id: row.id,
      ticketId: row.ticketId,
      field: row.field,
      from: row.fromValue ?? null,
      to: row.toValue ?? null,
      via: row.via,
      forced: row.forced,
      actor: { kind: row.actorKind, userId: row.actorUserId, handle: row.handle },
      createdAt: reading.deps.clock.fromDate(row.createdAt).toString(),
    })),
  };
}

function property(value: JsonValue, name: string): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const held = value[name];
  return typeof held === 'string' ? held : null;
}

function commentOf(entry: Entry): string | null {
  return COMMENT_FIELDS.includes(entry.field) ? property(entry.to, 'commentId') : null;
}

function fileOf(entry: Entry): string | null {
  return FILE_FIELDS.includes(entry.field) ? property(entry.to ?? entry.from, 'id') : null;
}

type Comment = typeof ticketComments.$inferSelect;

async function commentsOf(tx: DeskTx, entries: readonly Entry[]): Promise<Map<string, Comment>> {
  const ids = [...new Set(entries.flatMap((entry) => commentOf(entry) ?? []))];
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select()
    .from(ticketComments)
    .where(and(inArray(ticketComments.id, ids), isNull(ticketComments.deletedAt)));
  return new Map(rows.map((row) => [row.id, row]));
}

async function fileNamesOf(tx: DeskTx, entries: readonly Entry[]): Promise<Map<string, string | null>> {
  const ids = [...new Set(entries.flatMap((entry) => fileOf(entry) ?? []))];
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select({ id: ticketAttachments.id, fileName: ticketAttachments.fileName })
    .from(ticketAttachments)
    .where(inArray(ticketAttachments.id, ids));
  return new Map(rows.map((row) => [row.id, row.fileName]));
}

function cutText(body: string): { text: string; textCut: boolean } {
  const characters = [...body];
  return characters.length > TEXT_LENGTH
    ? { text: characters.slice(0, TEXT_LENGTH).join(''), textCut: true }
    : { text: body, textCut: false };
}

function withoutOldBody(entry: Entry): Entry {
  if (entry.field !== 'comment_edited') return entry;
  const commentId = property(entry.from, 'commentId');
  return { ...entry, from: commentId === null ? null : { commentId } };
}

async function correctedGuesses(reading: Reading, entries: readonly Entry[]): Promise<Set<string>> {
  const byPeople = entries.filter((entry) => entry.actor.kind === 'user' && GUESS_FIELDS.includes(entry.field));
  if (byPeople.length === 0) return new Set();
  const written = await reading.tx
    .select({
      id: ticketHistory.id,
      ticketId: ticketHistory.ticketId,
      field: ticketHistory.field,
      actorKind: ticketHistory.actorKind,
    })
    .from(ticketHistory)
    .where(
      and(
        inArray(ticketHistory.ticketId, [...new Set(byPeople.map((entry) => entry.ticketId))]),
        inArray(ticketHistory.field, GUESS_FIELDS),
      ),
    )
    .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id));
  const asked = new Set(byPeople.map((entry) => entry.id));
  const lastWriter = new Map<string, HistoryActorKind>();
  const corrected = new Set<string>();
  for (const row of written) {
    const place = `${row.ticketId} ${row.field}`;
    if (asked.has(row.id) && lastWriter.get(place) === 'agent') corrected.add(row.id);
    lastWriter.set(place, row.actorKind);
  }
  return corrected;
}

type Found = {
  names: Map<string, string>;
  comments: Map<string, Comment>;
  files: Map<string, string | null>;
  guesses: Set<string>;
  visible: boolean;
};

function toChange(entry: Entry, found: Found): ActivityChange {
  const { handle, ...actor } = entry.actor;
  const name = actor.userId === null ? null : (found.names.get(actor.userId) ?? handle);
  const change: ActivityChange = {
    id: entry.id,
    at: entry.createdAt,
    field: entry.field,
    from: entry.from,
    to: entry.to,
    via: entry.via,
    forced: entry.forced,
    actor: { ...actor, name },
    ...(entry.pull === undefined ? {} : { pull: entry.pull }),
    ...(found.guesses.has(entry.id) ? { correctsGuess: true } : {}),
  };
  const commentId = commentOf(entry);
  const comment = commentId === null ? undefined : found.comments.get(commentId);
  if (comment !== undefined) {
    return { ...change, ...cutText(presentCommentText(comment.authorKind, comment.body, found.visible)) };
  }
  const fileId = fileOf(entry);
  return fileId === null ? change : { ...change, fileName: found.files.get(fileId) ?? null };
}

async function ticketsOf(reading: Reading, ticketIds: readonly string[]) {
  const rows = await reading.tx
    .select({
      id: tickets.id,
      key: tickets.key,
      title: tickets.title,
      severity: tickets.severity,
      source: tickets.source,
      evidence: tickets.evidence,
      type: tickets.type,
      projectKey: projects.key,
      projectName: projects.name,
      privacy: projects.privacy,
      statusKey: workflowStatuses.key,
      statusName: workflowStatuses.name,
      statusCategory: workflowStatuses.category,
      statusColor: workflowStatuses.color,
      muted: fingerprints.muted,
    })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .leftJoin(
      fingerprints,
      and(eq(fingerprints.id, tickets.fingerprintId), visibleRecords(reading.deps.access, fingerprints)),
    )
    .where(inArray(tickets.id, [...ticketIds]));
  return new Map(rows.map((row) => [row.id, row]));
}

async function listedTickets(
  reading: Reading,
  request: ActivityRequest,
  rows: readonly PageRow[],
): Promise<ActivityTicket[]> {
  const ticketIds = rows.map((row) => row.ticketId);
  const { entries, names, held } = await newestEntries(reading, request, ticketIds);
  const { tx, deps } = reading;
  const titled = await githubTitlesOfTickets(tx, entries);
  const named = await withoutHiddenNames(tx, deps.access, titled);
  const details = await ticketsOf(reading, ticketIds);
  const presented = presentHistory(named.map(withoutOldBody), request.githubVisible);
  const shown = request.githubVisible
    ? await withPulls(
        { db: tx, access: deps.access },
        presented,
        (entry) => details.get(entry.ticketId)?.privacy ?? null,
      )
    : presented;
  const found = {
    names,
    comments: await commentsOf(tx, shown),
    files: await fileNamesOf(tx, shown),
    guesses: await correctedGuesses(reading, shown),
    visible: request.githubVisible,
  };
  const titles = await loadTitleFacts({ db: tx, clock: deps.clock, access: deps.access }, [...details.values()]);
  const readable = (title: string) => (request.githubVisible ? title : titleWithoutIssueNumber(title));
  const changes = new Map<string, ActivityChange[]>();
  for (const entry of shown) {
    changes.set(entry.ticketId, [...(changes.get(entry.ticketId) ?? []), toChange(entry, found)]);
  }
  return rows.map(({ ticketId, lastAt }) => {
    const ticket = details.get(ticketId);
    if (ticket === undefined) throw new Error(`activity ticket ${ticketId} vanished inside its transaction`);
    const listed = changes.get(ticketId) ?? [];
    return {
      key: ticket.key,
      title: readable(ticket.title),
      headline: readable(titles.get(ticket.id)?.headline ?? ticket.title),
      project: { key: ticket.projectKey, name: ticket.projectName },
      severity: ticket.severity,
      status: {
        key: ticket.statusKey,
        name: ticket.statusName,
        category: ticket.statusCategory,
        color: ticket.statusColor,
      },
      source: ticket.source,
      type: ticket.type,
      muted: ticket.muted ?? false,
      lastAt: deps.clock.fromDate(lastAt).toString(),
      changes: listed,
      omitted: (held.get(ticketId) ?? listed.length) - listed.length,
    };
  });
}

export async function loadActivity(deps: ActivityDeps, request: ActivityRequest): Promise<ActivityResult> {
  return deps.db.transaction(
    async (tx): Promise<ActivityResult> => {
      const window = await windowOf(tx, deps, request);
      if (window === null) return { status: 'since_too_old' };
      const projectId = request.project === null ? null : await projectIdOf(tx, deps.access, request.project);
      if (request.project !== null && projectId === null) return { status: 'unknown_project' };
      const reading: Reading = { tx, deps, window, projectId };
      const totals = await totalsOf(reading);
      const rows = await ticketPage(reading, request);
      const shown = rows.slice(0, request.limit);
      const last = shown.at(-1);
      const nextCursor =
        rows.length > shown.length && last !== undefined
          ? [window.since, window.until, deps.clock.fromDate(last.lastAt), last.ticketId].join('_')
          : null;
      return {
        status: 'ok',
        page: {
          since: window.since.toString(),
          until: window.until.toString(),
          totals,
          tickets: shown.length === 0 ? [] : await listedTickets(reading, request, shown),
          nextCursor,
        },
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
