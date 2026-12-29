import { createHash } from 'node:crypto';
import { projects } from '@desk/database/schemas/projects.ts';
import { releaseEnvironments } from '@desk/database/schemas/release-environments.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import {
  type BoardVisibility,
  type WorkflowCategory,
  type WorkflowLifecycleRole,
  workflowStatuses,
} from '@desk/database/schemas/workflow-statuses.ts';
import { workflowTransitions } from '@desk/database/schemas/workflow-transitions.ts';
import { type ClosedTickets, NAMED_TICKETS } from '@desk/domain/closing-tickets.ts';
import { personNamed } from '@desk/domain/person-name.ts';
import { type ProjectAccess, seesEveryProject } from '@desk/domain/project-access.ts';
import type { ReleaseEnvironmentView } from '@desk/domain/release-environments.ts';
import { untrackedTicketKeys } from '@desk/domain/release-tracking.ts';
import {
  actorLabel,
  buildTicketHistoryRow,
  type DbExecutor,
  type DeskTx,
  type StatusChangedEvent,
  type TicketActor,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import { oneSpaced } from '@desk/utilities/spaces.ts';
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, type SQL, sql } from 'drizzle-orm';

export type WorkflowStatusView = {
  id: string;
  key: string;
  name: string;
  position: number;
  category: WorkflowCategory;
  color: string;
  isInitial: boolean;
  isTerminal: boolean;
  lifecycleRole: WorkflowLifecycleRole | null;
  boardVisibility: BoardVisibility;
};

export type WorkflowTransitionView = {
  id: string;
  from: string;
  to: string;
  name: string;
};

export type WorkflowView = {
  statuses: WorkflowStatusView[];
  transitions: WorkflowTransitionView[];
  revision: string;
};

export type DeletedStatus = { key: string; name: string };

export type TransitionCheck =
  | { allowed: true; transition: WorkflowTransitionView }
  | { allowed: false; reason: 'unknown_status' | 'same_status' | 'no_transition' };

export const STATUS_KEY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const WORKFLOW_LOCK = 'desk.workflow';

export async function lockWorkflowShared(tx: DeskTx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtext(${WORKFLOW_LOCK}))`);
}

export async function lockWorkflowExclusive(tx: DeskTx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${WORKFLOW_LOCK}))`);
}

export function canTransition(
  statuses: readonly WorkflowStatusView[],
  transitions: readonly WorkflowTransitionView[],
  from: string,
  to: string,
): TransitionCheck {
  const known = new Set(statuses.map((status) => status.key));
  if (!known.has(from) || !known.has(to)) return { allowed: false, reason: 'unknown_status' };
  if (from === to) return { allowed: false, reason: 'same_status' };
  const transition = transitions.find((candidate) => candidate.from === from && candidate.to === to);
  return transition === undefined ? { allowed: false, reason: 'no_transition' } : { allowed: true, transition };
}

export function allowedTargets(workflow: WorkflowView, from: string): string[] {
  const targets = new Set(workflow.transitions.filter((transition) => transition.from === from).map((t) => t.to));
  return workflow.statuses.filter((status) => targets.has(status.key)).map((status) => status.key);
}

export function workflowRevision(workflow: Pick<WorkflowView, 'statuses' | 'transitions'>): string {
  const canonical = {
    statuses: workflow.statuses.map((status) => ({
      key: status.key,
      name: status.name,
      position: status.position,
      category: status.category,
      color: status.color,
      isInitial: status.isInitial,
      isTerminal: status.isTerminal,
      lifecycleRole: status.lifecycleRole,
      boardVisibility: status.boardVisibility,
    })),
    transitions: workflow.transitions.map(({ from, to, name }) => ({ from, to, name })),
  };
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

async function readWorkflow(db: DbExecutor): Promise<WorkflowView> {
  const statusRows = await db
    .select()
    .from(workflowStatuses)
    .where(isNull(workflowStatuses.deletedAt))
    .orderBy(asc(workflowStatuses.position), asc(workflowStatuses.key));
  const statuses = statusRows.map((row) => ({
    id: row.id,
    key: row.key,
    name: row.name,
    position: row.position,
    category: row.category,
    color: row.color,
    isInitial: row.isInitial,
    isTerminal: row.isTerminal,
    lifecycleRole: row.lifecycleRole,
    boardVisibility: row.boardVisibility,
  }));
  const keyOf = new Map(statuses.map((status) => [status.id, status.key]));
  const rank = new Map(statuses.map((status, index) => [status.key, index]));
  const transitionRows = await db.select().from(workflowTransitions).where(isNull(workflowTransitions.deletedAt));
  const transitions = transitionRows
    .flatMap((row) => {
      const from = keyOf.get(row.fromStatusId);
      const to = keyOf.get(row.toStatusId);
      return from === undefined || to === undefined ? [] : [{ id: row.id, from, to, name: row.name }];
    })
    .sort(
      (left, right) =>
        (rank.get(left.from) ?? 0) - (rank.get(right.from) ?? 0) ||
        (rank.get(left.to) ?? 0) - (rank.get(right.to) ?? 0),
    );
  return { statuses, transitions, revision: workflowRevision({ statuses, transitions }) };
}

export async function loadWorkflow(db: DbExecutor): Promise<WorkflowView> {
  return db.transaction(async (tx) => {
    await lockWorkflowShared(tx);
    return readWorkflow(tx);
  });
}

export async function loadWorkflowWithDeleted(
  db: DbExecutor,
): Promise<{ workflow: WorkflowView; deleted: DeletedStatus[] }> {
  return db.transaction(async (tx) => {
    await lockWorkflowShared(tx);
    const deleted = await tx
      .select({ key: workflowStatuses.key, name: workflowStatuses.name })
      .from(workflowStatuses)
      .where(isNotNull(workflowStatuses.deletedAt))
      .orderBy(asc(workflowStatuses.key));
    return { workflow: await readWorkflow(tx), deleted };
  });
}

export type WorkflowLifecycle = {
  fixMerged: WorkflowStatusView | null;
  inReview: WorkflowStatusView | null;
  released: WorkflowStatusView | null;
  deployedByEnvironment: Map<string, WorkflowStatusView>;
  done: WorkflowStatusView | null;
  configured: boolean;
};

export const RESOLVED_LIFECYCLE_ROLES: readonly WorkflowLifecycleRole[] = ['fix_merged', 'deployed'];

type Placed = Pick<WorkflowStatusView, 'category' | 'lifecycleRole' | 'boardVisibility'>;

function isShelf({ category, lifecycleRole, boardVisibility }: Placed): boolean {
  return category === 'done' && lifecycleRole === null && boardVisibility === 'archive';
}

export function isPuttingAway(from: Placed, to: Placed): boolean {
  return from.category === 'done' && to.category === 'done' && (isShelf(from) || isShelf(to));
}

export function notPuttingAway(): SQL {
  const { key, category, lifecycleRole, boardVisibility } = workflowStatuses;
  const done = sql`(select ${key} from ${workflowStatuses} where ${category} = 'done')`;
  const shelves = sql`(select ${key} from ${workflowStatuses} where ${category} = 'done' and ${lifecycleRole} is null and ${boardVisibility} = 'archive')`;
  const from = sql`${ticketHistory.fromValue} #>> '{}'`;
  const to = sql`${ticketHistory.toValue} #>> '{}'`;
  return sql`not coalesce(${from} in ${done} and ${to} in ${done} and (${from} in ${shelves} or ${to} in ${shelves}), false)`;
}

export function shelfStatusOf(statuses: readonly WorkflowStatusView[]): WorkflowStatusView | null {
  return statuses.filter(isShelf).sort((left, right) => left.position - right.position)[0] ?? null;
}

export function hasResolvedRole(status: { lifecycleRole: WorkflowLifecycleRole | null }): boolean {
  return status.lifecycleRole !== null && RESOLVED_LIFECYCLE_ROLES.includes(status.lifecycleRole);
}

export function isResolved(status: {
  category: WorkflowCategory;
  lifecycleRole: WorkflowLifecycleRole | null;
}): boolean {
  return status.category === 'done' || hasResolvedRole(status);
}

export function isCloseTarget(
  status: Pick<WorkflowStatusView, 'category' | 'lifecycleRole' | 'boardVisibility'>,
): boolean {
  return status.category === 'done' && status.lifecycleRole === null && status.boardVisibility === 'column';
}

export function doneStatusOf(statuses: readonly WorkflowStatusView[]): WorkflowStatusView | null {
  const targets = statuses.filter(isCloseTarget).sort((a, b) => a.position - b.position);
  return targets.find((status) => status.isTerminal) ?? targets[0] ?? null;
}

export function lifecycleOf(
  workflow: Pick<WorkflowView, 'statuses'>,
  environments: readonly Pick<ReleaseEnvironmentView, 'key' | 'statusKey'>[],
): WorkflowLifecycle {
  const { statuses } = workflow;
  const fixMerged = statuses.find((status) => status.lifecycleRole === 'fix_merged') ?? null;
  const inReview = statuses.find((status) => status.lifecycleRole === 'in_review') ?? null;
  const released = statuses.find((status) => status.lifecycleRole === 'released') ?? null;
  const deployedByEnvironment = new Map<string, WorkflowStatusView>();
  for (const environment of environments) {
    const status = statuses.find(
      (candidate) => candidate.lifecycleRole === 'deployed' && candidate.key === environment.statusKey,
    );
    if (status !== undefined) deployedByEnvironment.set(environment.key, status);
  }
  return {
    fixMerged,
    inReview,
    released,
    deployedByEnvironment,
    done: doneStatusOf(statuses),
    configured: fixMerged !== null,
  };
}

export type UntrackedTicketLookup = (tx: DeskTx, statusIds: readonly string[]) => Promise<string[]>;

export type WorkflowDeps = Pick<TicketDeps, 'db' | 'clock' | 'ids' | 'access'> & {
  untrackedTicketKeys?: UntrackedTicketLookup | undefined;
};

export type StatusInput = {
  key: string;
  name: string;
  category: WorkflowCategory;
  color: string;
  isInitial: boolean;
  isTerminal: boolean;
  lifecycleRole: WorkflowLifecycleRole | null;
  boardVisibility?: BoardVisibility | undefined;
};

type ResolvedStatus = Omit<StatusInput, 'boardVisibility'> & { boardVisibility: BoardVisibility };

type LifecycleRefusal =
  | 'released_not_done'
  | 'lifecycle_on_done'
  | 'fix_merged_count'
  | 'in_review_count'
  | 'released_count';

export type StatusUse = {
  status: string;
  project: string;
  environment: string;
  projectName: string;
  environmentName: string;
};

type LayoutRefusal = 'initial_invalid' | 'released_must_archive' | 'close_target_missing';

type StatusesInvalidReason =
  | 'empty'
  | 'duplicate_key'
  | 'duplicate_name'
  | 'initial_count'
  | 'invalid_key'
  | LifecycleRefusal
  | LayoutRefusal;

export type ReplaceStatusesResult =
  | { status: 'ok'; workflow: WorkflowView }
  | { status: 'forbidden' }
  | { status: 'invalid'; reason: StatusesInvalidReason }
  | { status: 'status_in_use'; uses: StatusUse[] }
  | { status: 'status_removed'; keys: string[] }
  | { status: 'role_on_occupied_status'; keys: string[] }
  | { status: 'role_on_untracked_tickets'; keys: string[] }
  | ({ status: 'closes_tickets' } & ClosedTickets);

type StatusesRefusal = Exclude<ReplaceStatusesResult, { status: 'ok' }>;

function lifecycleRefusal(
  statuses: readonly Pick<StatusInput, 'category' | 'isTerminal' | 'lifecycleRole'>[],
): LifecycleRefusal | null {
  if (statuses.some((status) => status.lifecycleRole === 'released' && status.category !== 'done')) {
    return 'released_not_done';
  }
  if (
    statuses.some(
      (status) =>
        status.lifecycleRole !== null &&
        status.lifecycleRole !== 'released' &&
        (status.isTerminal || status.category === 'done'),
    )
  ) {
    return 'lifecycle_on_done';
  }
  if (statuses.filter((status) => status.lifecycleRole === 'fix_merged').length > 1) return 'fix_merged_count';
  if (statuses.filter((status) => status.lifecycleRole === 'in_review').length > 1) return 'in_review_count';
  if (statuses.filter((status) => status.lifecycleRole === 'released').length > 1) return 'released_count';
  return null;
}

function layoutRefusal(statuses: readonly ResolvedStatus[]): LayoutRefusal | null {
  const initial = statuses.find((status) => status.isInitial);
  if (
    initial === undefined ||
    initial.category === 'done' ||
    initial.lifecycleRole !== null ||
    initial.boardVisibility !== 'column'
  ) {
    return 'initial_invalid';
  }
  if (statuses.some((status) => status.lifecycleRole === 'released' && status.boardVisibility !== 'archive')) {
    return 'released_must_archive';
  }
  if (statuses.some((status) => status.lifecycleRole !== null) && !statuses.some(isCloseTarget)) {
    return 'close_target_missing';
  }
  return null;
}

function invalidStatuses(statuses: readonly StatusInput[]): StatusesRefusal | null {
  if (statuses.length === 0) return { status: 'invalid', reason: 'empty' };
  if (statuses.some((status) => !STATUS_KEY_PATTERN.test(status.key)))
    return { status: 'invalid', reason: 'invalid_key' };
  if (new Set(statuses.map((status) => status.key)).size !== statuses.length) {
    return { status: 'invalid', reason: 'duplicate_key' };
  }
  if (statuses.filter((status) => status.isInitial).length !== 1) return { status: 'invalid', reason: 'initial_count' };
  const refusal = lifecycleRefusal(statuses);
  return refusal === null ? null : { status: 'invalid', reason: refusal };
}

const TICKETS_PER_STATEMENT = 1_000;

function inTurns<T>(items: readonly T[]): T[][] {
  return Array.from({ length: Math.ceil(items.length / TICKETS_PER_STATEMENT) }, (_, turn) =>
    items.slice(turn * TICKETS_PER_STATEMENT, (turn + 1) * TICKETS_PER_STATEMENT),
  );
}

async function reconcileClosedAt(
  tx: DeskTx,
  deps: WorkflowDeps,
  input: { statusId: string; nowDone: boolean; actor: TicketActor; now: Date },
): Promise<void> {
  const { now } = input;
  const affected = await tx
    .select({ id: tickets.id, closedAt: tickets.closedAt })
    .from(tickets)
    .where(
      and(
        eq(tickets.statusId, input.statusId),
        isNull(tickets.deletedAt),
        input.nowDone ? isNull(tickets.closedAt) : isNotNull(tickets.closedAt),
      ),
    )
    .for('no key update');
  const closedAt = input.nowDone ? now : null;
  const iso = (value: Date | null): string | null => (value === null ? null : deps.clock.fromDate(value).toString());
  for (const turn of inTurns(affected)) {
    await tx
      .update(tickets)
      .set({ closedAt, updatedAt: now, updatedBy: actorLabel(input.actor) })
      .where(
        inArray(
          tickets.id,
          turn.map((ticket) => ticket.id),
        ),
      );
    await tx.insert(ticketHistory).values(
      turn.map((ticket) =>
        buildTicketHistoryRow(deps, {
          ticketId: ticket.id,
          actor: input.actor,
          change: { field: 'closedAt', from: iso(ticket.closedAt), to: iso(closedAt), forced: true },
          now,
        }),
      ),
    );
  }
}

type StatusRow = typeof workflowStatuses.$inferSelect;

function takesAName(existing: readonly StatusRow[], statuses: readonly StatusInput[]): boolean {
  const spelled = (name: string) => oneSpaced(name).toLowerCase();
  const before = new Map(existing.filter((row) => row.deletedAt === null).map((row) => [row.key, spelled(row.name)]));
  return statuses.some((status) => {
    const name = spelled(status.name);
    const taken = statuses.some((other) => other.key !== status.key && spelled(other.name) === name);
    return taken && before.get(status.key) !== name;
  });
}

async function closingOnceClosable(
  tx: DeskTx,
  access: ProjectAccess,
  input: { existing: readonly StatusRow[]; statuses: readonly ResolvedStatus[] },
): Promise<ClosedTickets> {
  const live = input.existing.filter((row) => row.deletedAt === null);
  if (live.some(isCloseTarget) || !input.statuses.some(isCloseTarget)) return { count: 0, tickets: [] };
  const idOf = new Map(input.existing.map((row) => [row.key, row.id]));
  const waiting = input.statuses.flatMap((status) => (hasResolvedRole(status) ? (idOf.get(status.key) ?? []) : []));
  const keys = await untrackedTicketKeys(tx, access, waiting);
  return { count: keys.length, tickets: keys.slice(0, NAMED_TICKETS) };
}

function newlyBoundRows(
  statuses: readonly StatusInput[],
  byKey: ReadonlyMap<string, StatusRow>,
  roles: readonly WorkflowLifecycleRole[],
): StatusRow[] {
  return statuses.flatMap((status) => {
    const row = byKey.get(status.key);
    if (row === undefined || status.lifecycleRole === null || !roles.includes(status.lifecycleRole)) return [];
    return row.deletedAt === null && row.lifecycleRole === status.lifecycleRole ? [] : [row];
  });
}

async function statusUses(tx: DeskTx, statusIds: readonly string[]): Promise<StatusUse[]> {
  if (statusIds.length === 0) return [];
  return tx
    .select({
      status: workflowStatuses.key,
      project: projects.key,
      environment: releaseEnvironments.key,
      projectName: projects.name,
      environmentName: releaseEnvironments.name,
    })
    .from(releaseEnvironments)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, releaseEnvironments.statusId))
    .innerJoin(projects, eq(projects.id, releaseEnvironments.projectId))
    .where(and(isNull(releaseEnvironments.deletedAt), inArray(releaseEnvironments.statusId, [...statusIds])))
    .orderBy(asc(workflowStatuses.position), asc(projects.key), asc(releaseEnvironments.position));
}

async function applyStatuses(
  tx: DeskTx,
  deps: WorkflowDeps,
  input: { statuses: readonly StatusInput[]; actor: TicketActor; closeTickets?: boolean | undefined },
): Promise<StatusesRefusal | null> {
  const { statuses } = input;
  const actor = actorLabel(input.actor);
  const existing = await tx.select().from(workflowStatuses);
  const requested = new Set(statuses.map((status) => status.key));
  const removed = existing
    .filter((row) => row.deletedAt === null && !requested.has(row.key))
    .sort((left, right) => left.position - right.position)
    .map((row) => row.key);
  if (removed.length > 0) return { status: 'status_removed', keys: removed };
  if (takesAName(existing, statuses)) return { status: 'invalid', reason: 'duplicate_name' };

  const byKey = new Map(existing.map((row) => [row.key, row]));
  const losing = statuses.flatMap((status) => {
    const row = byKey.get(status.key);
    return row?.lifecycleRole === 'deployed' && status.lifecycleRole !== 'deployed' ? [row.id] : [];
  });
  const uses = await statusUses(tx, losing);
  if (uses.length > 0) return { status: 'status_in_use', uses };
  const resolved = statuses.map((status): ResolvedStatus => {
    const row = byKey.get(status.key);
    const kept = row !== undefined && row.deletedAt === null ? row.boardVisibility : 'column';
    return { ...status, boardVisibility: status.boardVisibility ?? kept };
  });
  const layout = layoutRefusal(resolved);
  if (layout !== null) return { status: 'invalid', reason: layout };

  const toReleased = newlyBoundRows(statuses, byKey, ['released']);
  if (toReleased.length > 0) {
    const held = await tx
      .select({ statusId: tickets.statusId })
      .from(tickets)
      .where(
        and(
          inArray(
            tickets.statusId,
            toReleased.map((row) => row.id),
          ),
          isNull(tickets.deletedAt),
        ),
      )
      .groupBy(tickets.statusId);
    const occupied = new Set(held.map((row) => row.statusId));
    const keys = toReleased.filter((row) => occupied.has(row.id)).map((row) => row.key);
    if (keys.length > 0) return { status: 'role_on_occupied_status', keys };
  }
  const toResolved = newlyBoundRows(statuses, byKey, RESOLVED_LIFECYCLE_ROLES);
  if (toResolved.length > 0) {
    const lookup: UntrackedTicketLookup =
      deps.untrackedTicketKeys ?? ((db, statusIds) => untrackedTicketKeys(db, deps.access, statusIds));
    const keys = await lookup(
      tx,
      toResolved.map((row) => row.id),
    );
    if (keys.length > 0) return { status: 'role_on_untracked_tickets', keys };
  }
  if (input.closeTickets !== true) {
    const closing = await closingOnceClosable(tx, deps.access, { existing, statuses: resolved });
    if (closing.count > 0) return { status: 'closes_tickets', ...closing };
  }

  const now = deps.clock.nowDate();
  const initialRow = existing.find((row) => row.isInitial && row.deletedAt === null);
  if (initialRow !== undefined) {
    await tx
      .update(workflowStatuses)
      .set({ isInitial: false, updatedAt: now, updatedBy: actor })
      .where(eq(workflowStatuses.id, initialRow.id));
  }
  const bound = existing.filter((row) => row.deletedAt === null && row.lifecycleRole !== null).map((row) => row.id);
  if (bound.length > 0) {
    await tx
      .update(workflowStatuses)
      .set({ lifecycleRole: null, updatedAt: now, updatedBy: actor })
      .where(inArray(workflowStatuses.id, bound));
  }
  for (const [position, status] of resolved.entries()) {
    const fields = {
      name: status.name,
      position,
      category: status.category,
      color: status.color,
      isInitial: status.isInitial,
      isTerminal: status.isTerminal,
      lifecycleRole: status.lifecycleRole,
      boardVisibility: status.boardVisibility,
    };
    const row = byKey.get(status.key);
    if (row === undefined) {
      await tx
        .insert(workflowStatuses)
        .values({ id: deps.ids.generate(), key: status.key, ...fields, createdAt: now, createdBy: actor });
    } else {
      await tx
        .update(workflowStatuses)
        .set({ ...fields, deletedAt: null, deletedBy: null, updatedAt: now, updatedBy: actor })
        .where(eq(workflowStatuses.id, row.id));
      if (row.deletedAt === null && (row.category === 'done') !== (status.category === 'done')) {
        await reconcileClosedAt(tx, deps, {
          statusId: row.id,
          nowDone: status.category === 'done',
          actor: input.actor,
          now,
        });
      }
    }
  }
  return null;
}

export async function replaceStatuses(
  deps: WorkflowDeps,
  input: { statuses: readonly StatusInput[]; actor: TicketActor; closeTickets?: boolean | undefined },
): Promise<ReplaceStatusesResult> {
  if (!seesEveryProject(deps.access)) return { status: 'forbidden' };
  const invalid = invalidStatuses(input.statuses);
  if (invalid !== null) return invalid;
  return deps.db.transaction(async (tx): Promise<ReplaceStatusesResult> => {
    await lockWorkflowExclusive(tx);
    const refusal = await applyStatuses(tx, deps, input);
    return refusal ?? { status: 'ok', workflow: await readWorkflow(tx) };
  });
}

export type TransitionInput = { from: string; to: string; name: string | null };

type TransitionsInvalidReason = 'self_transition' | 'duplicate_transition';

export type ReplaceTransitionsResult =
  | { status: 'ok'; workflow: WorkflowView }
  | { status: 'forbidden' }
  | { status: 'invalid'; reason: TransitionsInvalidReason }
  | { status: 'unknown_status'; keys: string[] };

type TransitionsRefusal = Exclude<ReplaceTransitionsResult, { status: 'ok' }>;

function invalidTransitions(transitions: readonly TransitionInput[]): TransitionsRefusal | null {
  if (transitions.some((transition) => transition.from === transition.to)) {
    return { status: 'invalid', reason: 'self_transition' };
  }
  const pairs = transitions.map((transition) => `${transition.from}\u0000${transition.to}`);
  if (new Set(pairs).size !== pairs.length) return { status: 'invalid', reason: 'duplicate_transition' };
  return null;
}

function unknownStatusKeys(transitions: readonly TransitionInput[], known: ReadonlySet<string>): string[] {
  return [...new Set(transitions.flatMap((t) => [t.from, t.to]).filter((key) => !known.has(key)))];
}

async function writeTransitions(
  tx: DeskTx,
  deps: Pick<WorkflowDeps, 'clock' | 'ids'>,
  input: {
    statuses: readonly Pick<WorkflowStatusView, 'id' | 'key' | 'name'>[];
    namedBefore: readonly Pick<WorkflowStatusView, 'key' | 'name'>[];
    transitions: readonly TransitionInput[];
    actor: string;
  },
): Promise<void> {
  const { transitions, actor } = input;
  const nameBefore = new Map(input.namedBefore.map((status) => [status.key, status.name]));
  const statusByKey = new Map(input.statuses.map((status) => [status.key, status]));
  const now = deps.clock.nowDate();
  const existing = await tx.select().from(workflowTransitions);
  const existingByPair = new Map(existing.map((row) => [`${row.fromStatusId}\u0000${row.toStatusId}`, row]));
  const keep = new Set<string>();
  for (const transition of transitions) {
    const from = statusByKey.get(transition.from);
    const to = statusByKey.get(transition.to);
    if (from === undefined || to === undefined) continue;
    const row = existingByPair.get(`${from.id}\u0000${to.id}`);
    const given = row?.deletedAt === null && row.name !== nameBefore.get(to.key) ? row.name : to.name;
    const name = transition.name ?? given;
    if (row === undefined) {
      const id = deps.ids.generate();
      keep.add(id);
      await tx
        .insert(workflowTransitions)
        .values({ id, fromStatusId: from.id, toStatusId: to.id, name, createdAt: now, createdBy: actor });
      continue;
    }
    keep.add(row.id);
    if (row.deletedAt !== null || row.name !== name) {
      await tx
        .update(workflowTransitions)
        .set({ name, deletedAt: null, deletedBy: null, updatedAt: now, updatedBy: actor })
        .where(eq(workflowTransitions.id, row.id));
    }
  }
  const dropped = existing.filter((row) => row.deletedAt === null && !keep.has(row.id)).map((row) => row.id);
  if (dropped.length > 0) {
    await tx
      .update(workflowTransitions)
      .set({ deletedAt: now, deletedBy: actor, updatedAt: now, updatedBy: actor })
      .where(inArray(workflowTransitions.id, dropped));
  }
}

export async function replaceTransitions(
  deps: WorkflowDeps,
  input: { transitions: readonly TransitionInput[]; actor: string },
): Promise<ReplaceTransitionsResult> {
  const { transitions, actor } = input;
  if (!seesEveryProject(deps.access)) return { status: 'forbidden' };
  const invalid = invalidTransitions(transitions);
  if (invalid !== null) return invalid;

  return deps.db.transaction(async (tx): Promise<ReplaceTransitionsResult> => {
    await lockWorkflowExclusive(tx);
    const { statuses } = await readWorkflow(tx);
    const unknown = unknownStatusKeys(transitions, new Set(statuses.map((status) => status.key)));
    if (unknown.length > 0) return { status: 'unknown_status', keys: unknown };
    await writeTransitions(tx, deps, { statuses, namedBefore: statuses, transitions, actor });
    return { status: 'ok', workflow: await readWorkflow(tx) };
  });
}

export type ReplaceWorkflowInput = {
  revision: string;
  statuses: readonly StatusInput[];
  transitions: readonly TransitionInput[];
  actor: TicketActor;
  closeTickets?: boolean | undefined;
};

export type WorkflowStale = {
  status: 'workflow_changed';
  workflow: WorkflowView;
  changedBy: string | null;
  changedAt: string | null;
};

export type ReplaceWorkflowResult =
  | { status: 'ok'; workflow: WorkflowView }
  | WorkflowStale
  | StatusesRefusal
  | TransitionsRefusal;

type Save = { at: Date; by: string };

async function lastSaveOf(
  db: DbExecutor,
  table: typeof workflowStatuses | typeof workflowTransitions,
): Promise<Save[]> {
  const rows = await db
    .select({
      createdAt: table.createdAt,
      createdBy: table.createdBy,
      updatedAt: table.updatedAt,
      updatedBy: table.updatedBy,
    })
    .from(table)
    .orderBy(desc(sql`coalesce(${table.updatedAt}, ${table.createdAt})`))
    .limit(1);
  return rows.map((row) => ({ at: row.updatedAt ?? row.createdAt, by: row.updatedBy ?? row.createdBy }));
}

async function changedSince(
  tx: DeskTx,
  deps: Pick<WorkflowDeps, 'clock'>,
  current: WorkflowView,
): Promise<WorkflowStale> {
  const saves = [...(await lastSaveOf(tx, workflowStatuses)), ...(await lastSaveOf(tx, workflowTransitions))];
  const [newest] = saves.sort((left, right) => right.at.getTime() - left.at.getTime());
  return {
    status: 'workflow_changed',
    workflow: current,
    changedBy: newest === undefined ? null : await personNamed(tx, newest.by),
    changedAt: newest === undefined ? null : deps.clock.fromDate(newest.at).toString(),
  };
}

export async function replaceWorkflow(deps: WorkflowDeps, input: ReplaceWorkflowInput): Promise<ReplaceWorkflowResult> {
  const { statuses, transitions } = input;
  if (!seesEveryProject(deps.access)) return { status: 'forbidden' };
  const invalid = invalidStatuses(statuses) ?? invalidTransitions(transitions);
  if (invalid !== null) return invalid;
  const unknown = unknownStatusKeys(transitions, new Set(statuses.map((status) => status.key)));
  if (unknown.length > 0) return { status: 'unknown_status', keys: unknown };

  return deps.db.transaction(async (tx): Promise<ReplaceWorkflowResult> => {
    await lockWorkflowExclusive(tx);
    const current = await readWorkflow(tx);
    if (current.revision !== input.revision) return changedSince(tx, deps, current);
    const { closeTickets, actor } = input;
    const refusal = await applyStatuses(tx, deps, { statuses, actor, closeTickets });
    if (refusal !== null) return refusal;
    const written = await readWorkflow(tx);
    await writeTransitions(tx, deps, {
      statuses: written.statuses,
      namedBefore: current.statuses,
      transitions,
      actor: actorLabel(actor),
    });
    return { status: 'ok', workflow: await readWorkflow(tx) };
  });
}

export type DeleteStatusResult =
  | { status: 'deleted'; moved: number; workflow: WorkflowView }
  | { status: 'forbidden' }
  | { status: 'not_found' }
  | { status: 'initial_status' }
  | { status: 'move_target_required'; ticketCount: number }
  | { status: 'move_target_invalid' }
  | { status: 'move_target_has_role' }
  | { status: 'close_target_required' }
  | { status: 'status_in_use'; uses: StatusUse[] }
  | WorkflowStale;

type DeleteOutcome = { result: DeleteStatusResult; events: StatusChangedEvent[] };

export async function deleteStatus(
  deps: TicketDeps,
  input: { key: string; moveTo: string | null; actor: TicketActor; revision?: string | undefined },
): Promise<DeleteStatusResult> {
  const { actor } = input;
  if (!seesEveryProject(deps.access)) return { status: 'forbidden' };
  const by = actorLabel(actor);
  const outcome = await deps.db.transaction(async (tx): Promise<DeleteOutcome> => {
    await lockWorkflowExclusive(tx);
    const current = await readWorkflow(tx);
    if (input.revision !== undefined && input.revision !== current.revision) {
      return { result: await changedSince(tx, deps, current), events: [] };
    }
    const { statuses } = current;
    const doomed = statuses.find((status) => status.key === input.key);
    if (doomed === undefined) return { result: { status: 'not_found' }, events: [] };
    if (doomed.isInitial) return { result: { status: 'initial_status' }, events: [] };
    const remaining = statuses.filter((status) => status.id !== doomed.id);
    if (remaining.some((status) => status.lifecycleRole !== null) && !remaining.some(isCloseTarget)) {
      return { result: { status: 'close_target_required' }, events: [] };
    }

    const held = await tx
      .select({ id: tickets.id, key: tickets.key })
      .from(tickets)
      .where(and(eq(tickets.statusId, doomed.id), isNull(tickets.deletedAt)))
      .orderBy(asc(tickets.id))
      .for('no key update');
    const target = input.moveTo === null ? undefined : statuses.find((status) => status.key === input.moveTo);
    if (input.moveTo !== null && (target === undefined || target.id === doomed.id)) {
      return { result: { status: 'move_target_invalid' }, events: [] };
    }
    if (target !== undefined && target.lifecycleRole !== null) {
      return { result: { status: 'move_target_has_role' }, events: [] };
    }
    const uses = await statusUses(tx, [doomed.id]);
    if (uses.length > 0) return { result: { status: 'status_in_use', uses }, events: [] };
    if (held.length > 0 && target === undefined) {
      return { result: { status: 'move_target_required', ticketCount: held.length }, events: [] };
    }

    const now = deps.clock.nowDate();
    const events: StatusChangedEvent[] = [];
    if (target !== undefined && held.length > 0) {
      const closedAt = target.category === 'done' ? now : null;
      for (const turn of inTurns(held)) {
        await tx
          .update(tickets)
          .set({ statusId: target.id, statusSince: now, closedAt, updatedAt: now, updatedBy: by })
          .where(
            inArray(
              tickets.id,
              turn.map((ticket) => ticket.id),
            ),
          );
        await tx.insert(ticketHistory).values(
          turn.map((ticket) =>
            buildTicketHistoryRow(deps, {
              ticketId: ticket.id,
              actor,
              change: { field: 'status', from: doomed.key, to: target.key, forced: true },
              now,
            }),
          ),
        );
      }
      const at = deps.clock.fromDate(now).toString();
      for (const ticket of held) {
        events.push({
          ticketId: ticket.id,
          ticketKey: ticket.key,
          from: { id: doomed.id, key: doomed.key, name: doomed.name, category: doomed.category },
          to: { id: target.id, key: target.key, name: target.name, category: target.category },
          forced: true,
          actor,
          at,
        });
      }
    }
    await tx
      .update(workflowTransitions)
      .set({ deletedAt: now, deletedBy: by, updatedAt: now, updatedBy: by })
      .where(
        and(
          isNull(workflowTransitions.deletedAt),
          or(eq(workflowTransitions.fromStatusId, doomed.id), eq(workflowTransitions.toStatusId, doomed.id)),
        ),
      );
    await tx
      .update(workflowStatuses)
      .set({ deletedAt: now, deletedBy: by, updatedAt: now, updatedBy: by })
      .where(eq(workflowStatuses.id, doomed.id));
    const workflow = await readWorkflow(tx);
    return { result: { status: 'deleted', moved: held.length, workflow }, events };
  });
  for (const event of outcome.events) await deps.events.emitStatusChanged(event);
  return outcome.result;
}
