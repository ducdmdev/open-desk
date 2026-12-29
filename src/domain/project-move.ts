import { createHash } from 'node:crypto';
import { type HistoryVia, ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { type WorkflowCategory, workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { detachOtherProjects, lockWithGrouped } from '@desk/domain/canonical-tickets.ts';
import { cleanGithubTextInTx, isStricter } from '@desk/domain/moved-text.ts';
import { PROJECT_MOVE_VIA, type ProjectChoice, personChosenProjects } from '@desk/domain/person-changes.ts';
import { canSee, type ProjectAccess, SYSTEM_ACCESS, visibleTickets } from '@desk/domain/project-access.ts';
import {
  loadProjectRecords,
  lockProjectsShared,
  PROJECT_HISTORY_FIELD,
  type ProjectRecord,
} from '@desk/domain/projects.ts';
import {
  followingIn,
  followProjectInTx,
  HELD_COLUMNS,
  type HeldTicket,
  loadFollowContext,
} from '@desk/domain/release-follow.ts';
import { lockRulesShared } from '@desk/domain/release-tracking.ts';
import { inRepos } from '@desk/domain/repo-queries.ts';
import { projectOfIssue } from '@desk/domain/repo-routing.ts';
import { inRetriedTransaction } from '@desk/domain/retried-transaction.ts';
import { type AssigneeView, loadAssigneeViews } from '@desk/domain/ticket-assignees.ts';
import {
  actorLabel,
  buildTicketHistoryRow,
  type DbExecutor,
  type DeskTx,
  type StatusChangedEvent,
  type TicketActor,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import { lockWorkflowShared, type WorkflowStatusView } from '@desk/domain/workflow.ts';
import { and, asc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';

export const MOVE_LISTED = 10;
export const MOVE_PAGE_MAX = 200;
const MOVE_LOCK = 'desk.project-move';
const BATCH_WEIGHT = 200;
const CLEAN_WEIGHT = 3;
const FOLLOW_WEIGHT = 30;

export type ProjectMoveDeps = Pick<TicketDeps, 'db' | 'clock' | 'ids' | 'events' | 'access'>;

export type MoveQuestion = { project: string; includeFinished: boolean };

export type MoveOrder = MoveQuestion & { digest: string; closeTickets: boolean; actor: TicketActor };

type Named = { key: string; name: string };

export type Counted<T = string> = { count: number; tickets: T[] };

export type SkippedTicket = { key: string; title: string; by: string | null; via: HistoryVia };

export type MovePage = { offset: number; limit: number };

export type MoveRow = {
  key: string;
  title: string;
  from: string;
  status: { key: string; name: string };
  assignees: AssigneeView[];
  outcome: 'moves' | 'closes' | 'finished' | 'chosen';
  to: { key: string; name: string } | null;
  cleaned: boolean;
  chosenBy: ProjectChoice | null;
};

export type MovePreview = {
  project: Named;
  includeFinished: boolean;
  count: number;
  from: (Named & { count: number })[];
  tickets: { key: string; title: string; from: string }[];
  statusChanges: Counted<{ key: string; from: string; to: string }>;
  closes: Counted;
  finished: Counted;
  skipped: Counted<SkippedTicket>;
  rows: MovePage & { total: number; tickets: MoveRow[] };
  stricter: boolean;
  digest: string;
};

export type PreviewMoveResult = { status: 'ok'; preview: MovePreview } | { status: 'unknown_project' };

export type MoveResult =
  | { status: 'moved'; project: Named; moved: number; statusChanged: number; closed: number; left: Counted }
  | { status: 'preview_changed'; preview: MovePreview }
  | ({ status: 'closes_tickets' } & Counted)
  | { status: 'move_in_progress' }
  | { status: 'unknown_project' };

type Matched = HeldTicket & {
  title: string;
  category: WorkflowCategory;
  statusKey: string;
  statusName: string;
  assigneeUserId: string | null;
};

type Moving = { ticket: Matched; from: ProjectRecord; to: WorkflowStatusView | null; cleaned: boolean };

type Plan = {
  target: ProjectRecord;
  records: readonly ProjectRecord[];
  moving: Moving[];
  finished: Matched[];
  skipped: { ticket: Matched; choice: ProjectChoice }[];
};

type PlanDeps = Pick<TicketDeps, 'clock' | 'access'>;

async function matching(
  tx: DbExecutor,
  access: ProjectAccess,
  input: { records: readonly ProjectRecord[]; target: ProjectRecord; only: readonly string[] | null },
): Promise<Matched[]> {
  const { records, target, only } = input;
  const repos = target.repos.filter((setting) => setting.issues !== 'off').map((setting) => setting.repo);
  if (repos.length === 0) return [];
  const rows = await tx
    .select({
      ...HELD_COLUMNS,
      title: tickets.title,
      category: workflowStatuses.category,
      statusKey: workflowStatuses.key,
      statusName: workflowStatuses.name,
      assigneeUserId: tickets.assigneeUserId,
    })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(
      and(
        isNull(tickets.deletedAt),
        eq(tickets.source, 'github'),
        ne(tickets.projectId, target.id),
        inRepos(tickets.githubRepo, repos),
        only === null ? undefined : inArray(tickets.id, [...only]),
        visibleTickets(access),
      ),
    )
    .orderBy(asc(tickets.createdAt), asc(tickets.id));
  return rows.filter(
    (row) =>
      row.githubRepo !== null &&
      projectOfIssue(records, { repo: row.githubRepo, labels: row.githubLabels })?.id === target.id,
  );
}

async function planMove(
  tx: DeskTx,
  deps: PlanDeps,
  question: MoveQuestion,
  only: readonly string[] | null,
): Promise<Plan | null> {
  const records = await loadProjectRecords(tx, SYSTEM_ACCESS);
  const target = records.find((record) => record.key === question.project && canSee(deps.access, record.id));
  if (target === undefined) return null;
  const matched = await matching(tx, deps.access, { records, target, only });
  const chosen = await personChosenProjects(
    tx,
    matched.map((ticket) => ticket.id),
  );
  const context = await loadFollowContext(tx, deps, target.id);
  const plan: Plan = { target, records, moving: [], finished: [], skipped: [] };
  for (const ticket of matched) {
    const choice = chosen.get(ticket.id);
    if (choice !== undefined) {
      plan.skipped.push({ ticket, choice });
      continue;
    }
    if (ticket.category === 'done') {
      plan.finished.push(ticket);
      if (!question.includeFinished) continue;
    }
    const from = records.find((record) => record.id === ticket.projectId);
    if (from === undefined) continue;
    const following = await followingIn(tx, context, ticket);
    plan.moving.push({
      ticket,
      from,
      to: following?.standing.to ?? null,
      cleaned: isStricter(target.privacy, from.privacy),
    });
  }
  return plan;
}

function changesStatus(moving: Moving): moving is Moving & { to: WorkflowStatusView } {
  return moving.to !== null;
}

function closes(moving: Moving): boolean {
  return moving.to?.category === 'done';
}

function counted<T, V>(items: readonly T[], view: (item: T) => V): Counted<V> {
  return { count: items.length, tickets: items.slice(0, MOVE_LISTED).map(view) };
}

function sourcesOf(moving: readonly Moving[]): { record: ProjectRecord; count: number }[] {
  const found = new Map<string, { record: ProjectRecord; count: number }>();
  for (const { from } of moving) {
    found.set(from.key, { record: from, count: (found.get(from.key)?.count ?? 0) + 1 });
  }
  return [...found.values()].sort((left, right) => (left.record.key < right.record.key ? -1 : 1));
}

function digestOf(plan: Plan, includeFinished: boolean): string {
  const ids = (list: readonly { id: string }[]) => list.map((entry) => entry.id).sort();
  const content = [
    plan.target.key,
    plan.target.revision,
    includeFinished,
    sourcesOf(plan.moving).map(({ record }) => [record.key, record.revision]),
    [...plan.moving]
      .sort((left, right) => (left.ticket.id < right.ticket.id ? -1 : 1))
      .map(({ ticket, from, to }) => [
        ticket.id,
        from.key,
        ticket.statusId,
        ticket.title,
        ticket.githubLabels,
        to?.key ?? null,
      ]),
    ids(plan.finished),
    ids(plan.skipped.map((entry) => entry.ticket)),
  ];
  return createHash('sha256').update(JSON.stringify(content), 'utf8').digest('hex');
}

type Row = Omit<MoveRow, 'assignees'> & { ticket: Matched };

function rowOf(plan: Plan, ticket: Matched, found: Pick<MoveRow, 'outcome' | 'to' | 'cleaned' | 'chosenBy'>): Row {
  return {
    ticket,
    key: ticket.key,
    title: ticket.title,
    from: plan.records.find((record) => record.id === ticket.projectId)?.key ?? '',
    status: { key: ticket.statusKey, name: ticket.statusName },
    ...found,
  };
}

function rowsOf(plan: Plan, includeFinished: boolean): Row[] {
  const moving = plan.moving.map((entry) =>
    rowOf(plan, entry.ticket, {
      outcome: closes(entry) ? 'closes' : 'moves',
      to: entry.to === null ? null : { key: entry.to.key, name: entry.to.name },
      cleaned: entry.cleaned,
      chosenBy: null,
    }),
  );
  const stays = { to: null, cleaned: false };
  const finished = includeFinished
    ? []
    : plan.finished.map((ticket) => rowOf(plan, ticket, { ...stays, outcome: 'finished', chosenBy: null }));
  const chosen = plan.skipped.map(({ ticket, choice }) =>
    rowOf(plan, ticket, { ...stays, outcome: 'chosen', chosenBy: choice }),
  );
  return [...moving, ...finished, ...chosen];
}

async function pageOfRows(db: DbExecutor, rows: readonly Row[], page: MovePage): Promise<MovePreview['rows']> {
  const shown = rows.slice(page.offset, page.offset + page.limit);
  const assignees = await loadAssigneeViews(
    db,
    shown.map(({ ticket }) => ({ id: ticket.id, primary: ticket.assigneeUserId })),
  );
  return {
    ...page,
    total: rows.length,
    tickets: shown.map(({ ticket, ...row }) => ({ ...row, assignees: assignees.get(ticket.id) ?? [] })),
  };
}

async function previewOf(db: DbExecutor, plan: Plan, includeFinished: boolean, page: MovePage): Promise<MovePreview> {
  const { target, moving } = plan;
  return {
    project: { key: target.key, name: target.name },
    includeFinished,
    count: moving.length,
    from: sourcesOf(moving).map(({ record, count }) => ({ key: record.key, name: record.name, count })),
    tickets: moving
      .slice(0, MOVE_LISTED)
      .map(({ ticket, from }) => ({ key: ticket.key, title: ticket.title, from: from.key })),
    statusChanges: counted(moving.filter(changesStatus), ({ ticket, to }) => ({
      key: ticket.key,
      from: ticket.statusName,
      to: to.name,
    })),
    closes: counted(moving.filter(closes), ({ ticket }) => ticket.key),
    finished: counted(plan.finished, (ticket) => ticket.key),
    skipped: counted(plan.skipped, ({ ticket, choice }) => ({
      key: ticket.key,
      title: ticket.title,
      by: choice.by,
      via: choice.via,
    })),
    rows: await pageOfRows(db, rowsOf(plan, includeFinished), page),
    stricter: moving.some((entry) => entry.cleaned),
    digest: digestOf(plan, includeFinished),
  };
}

const FIRST_PAGE: MovePage = { offset: 0, limit: MOVE_LISTED };

function readPreview(
  deps: Pick<TicketDeps, 'db' | 'clock' | 'access'>,
  question: MoveQuestion,
  page: MovePage,
): Promise<{ plan: Plan; preview: MovePreview } | null> {
  return deps.db.transaction(
    async (tx) => {
      const plan = await planMove(tx, deps, question, null);
      return plan === null ? null : { plan, preview: await previewOf(tx, plan, question.includeFinished, page) };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

export async function previewMatchingMove(
  deps: Pick<TicketDeps, 'db' | 'clock' | 'access'>,
  question: MoveQuestion,
  page: MovePage = FIRST_PAGE,
): Promise<PreviewMoveResult> {
  const read = await readPreview(deps, question, page);
  return read === null ? { status: 'unknown_project' } : { status: 'ok', preview: read.preview };
}

export async function countMatching(db: DbExecutor, access: ProjectAccess, project: string): Promise<number> {
  const records = await loadProjectRecords(db, SYSTEM_ACCESS);
  const target = records.find((record) => record.key === project && canSee(access, record.id));
  if (target === undefined) return 0;
  const matched = await matching(db, access, { records, target, only: null });
  const chosen = await personChosenProjects(
    db,
    matched.map((ticket) => ticket.id),
  );
  return matched.filter((ticket) => !chosen.has(ticket.id)).length;
}

function weightOf(moving: Moving): number {
  return 1 + (moving.cleaned ? CLEAN_WEIGHT : 0) + (moving.to === null ? 0 : FOLLOW_WEIGHT);
}

function batchesOf(moving: readonly Moving[]): Moving[][] {
  const batches: Moving[][] = [];
  let weight = BATCH_WEIGHT;
  for (const entry of moving) {
    if (weight >= BATCH_WEIGHT) {
      batches.push([]);
      weight = 0;
    }
    batches.at(-1)?.push(entry);
    weight += weightOf(entry);
  }
  return batches;
}

async function linkedAmong(tx: DeskTx, ids: readonly string[]): Promise<string[]> {
  const grouped = await tx
    .select({ id: tickets.id })
    .from(tickets)
    .where(and(inArray(tickets.id, [...ids]), isNotNull(tickets.canonicalTicketId)));
  const above = await tx
    .selectDistinct({ id: tickets.canonicalTicketId })
    .from(tickets)
    .where(inArray(tickets.canonicalTicketId, [...ids]));
  return [...new Set([...grouped.map((row) => row.id), ...above.flatMap((row) => row.id ?? [])])];
}

type Batch = { moved: string[]; events: StatusChangedEvent[]; told: Set<string> };

async function moveBatch(
  tx: DeskTx,
  deps: ProjectMoveDeps,
  order: MoveOrder,
  input: { approved: readonly Moving[]; told: ReadonlySet<string> },
): Promise<Batch> {
  await lockWorkflowShared(tx);
  await lockRulesShared(tx);
  await lockProjectsShared(tx);
  const ids = input.approved.map((entry) => entry.ticket.id);
  await lockWithGrouped(tx, ...ids);
  const told = new Set(input.told);
  const plan = await planMove(tx, deps, order, ids);
  const approved = new Map(input.approved.map((entry) => [entry.ticket.id, entry]));
  const moving = (plan?.moving ?? []).filter((entry) => {
    const shown = approved.get(entry.ticket.id);
    return shown !== undefined && shown.from.id === entry.from.id && (!closes(entry) || closes(shown));
  });
  if (plan === null || moving.length === 0) return { moved: [], events: [], told };

  const { target } = plan;
  const actor: TicketActor = { ...order.actor, via: PROJECT_MOVE_VIA };
  const moved = moving.map((entry) => entry.ticket.id);
  const now = deps.clock.nowDate();
  await tx
    .update(tickets)
    .set({ projectId: target.id, updatedAt: now, updatedBy: actorLabel(actor) })
    .where(inArray(tickets.id, moved));
  await tx.insert(ticketHistory).values(
    moving.map((entry) =>
      buildTicketHistoryRow(deps, {
        ticketId: entry.ticket.id,
        actor,
        change: { field: PROJECT_HISTORY_FIELD, from: entry.from.key, to: target.key },
        now,
      }),
    ),
  );
  await cleanGithubTextInTx(tx, {
    ticketIds: moving.filter((entry) => entry.cleaned).map((entry) => entry.ticket.id),
    privacy: target.privacy,
  });
  const outbox = { db: tx, clock: deps.clock, ids: deps.ids, access: deps.access };
  for (const ticketId of await linkedAmong(tx, moved)) {
    await detachOtherProjects(outbox, { ticketId, projectId: target.id, actor });
  }
  const events: StatusChangedEvent[] = [];
  for (const { ticket } of moving.filter(changesStatus)) {
    const event = await followProjectInTx(tx, deps, { ticketId: ticket.id, actor, told });
    if (event !== null) events.push(event);
  }
  return { moved, events, told };
}

async function runMove(deps: ProjectMoveDeps, order: MoveOrder, plan: Plan): Promise<MoveResult> {
  const moved = new Set<string>();
  let told: ReadonlySet<string> = new Set();
  let statusChanged = 0;
  let closed = 0;
  for (const approved of batchesOf(plan.moving)) {
    const batch = await inRetriedTransaction(deps.db, (tx) => moveBatch(tx, deps, order, { approved, told }));
    told = batch.told;
    for (const id of batch.moved) moved.add(id);
    statusChanged += batch.events.length;
    closed += batch.events.filter((event) => event.to.category === 'done').length;
    for (const event of batch.events) await deps.events.emitStatusChanged(event);
  }
  const left = plan.moving.filter((entry) => !moved.has(entry.ticket.id));
  return {
    status: 'moved',
    project: { key: plan.target.key, name: plan.target.name },
    moved: moved.size,
    statusChanged,
    closed,
    left: counted(left, ({ ticket }) => ticket.key),
  };
}

export async function moveMatchingTickets(deps: ProjectMoveDeps, order: MoveOrder): Promise<MoveResult> {
  return deps.db.transaction(async (guard): Promise<MoveResult> => {
    const [lock] = await guard.execute<{ held: boolean }>(
      sql`SELECT pg_try_advisory_xact_lock(hashtext(${MOVE_LOCK})) AS held`,
    );
    if (lock?.held !== true) return { status: 'move_in_progress' };
    const read = await readPreview(deps, order, FIRST_PAGE);
    if (read === null) return { status: 'unknown_project' };
    const { plan, preview } = read;
    if (preview.digest !== order.digest) return { status: 'preview_changed', preview };
    if (preview.closes.count > 0 && !order.closeTickets) return { status: 'closes_tickets', ...preview.closes };
    return runMove(deps, order, plan);
  });
}
