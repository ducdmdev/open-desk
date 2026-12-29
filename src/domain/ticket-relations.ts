import { type JsonValue, ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import {
  type TicketRelationKind,
  ticketRelationKindEnum,
  ticketRelations,
} from '@desk/database/schemas/ticket-relations.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import {
  type WorkflowCategory,
  type WorkflowLifecycleRole,
  workflowStatuses,
} from '@desk/database/schemas/workflow-statuses.ts';
import { type ProjectAccess, visibleTickets } from '@desk/domain/project-access.ts';
import {
  actorLabel,
  buildTicketHistoryRow,
  type DbExecutor,
  type DeskTx,
  type TicketActor,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import { TICKET_KEY_PATTERN, ticketKeyCondition, ticketKeyOrder } from '@desk/domain/ticket-key.ts';
import { isResolved } from '@desk/domain/workflow.ts';
import { and, asc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

export const RELATION_HISTORY_FIELD = 'relation';

export const TICKET_RELATION_KINDS = ticketRelationKindEnum.enumValues;

export type RelationDirection = 'outgoing' | 'incoming';

export type RelationPeer = {
  key: string;
  title: string;
  status: { key: string; name: string; category: WorkflowCategory; color: string };
};

export type TicketRelations = {
  parent: RelationPeer | null;
  subTickets: RelationPeer[];
  openSubTicketCount: number;
  blockedBy: RelationPeer[];
  blocks: RelationPeer[];
};

export type RelationChange = {
  key: string;
  kind: TicketRelationKind;
  relatedKey: string;
  actor: TicketActor;
  replace?: boolean | null | undefined;
};

export type AddRelationResult =
  | { status: 'added' }
  | { status: 'unchanged' }
  | { status: 'not_found' }
  | { status: 'relation_self' }
  | { status: 'relation_cycle' }
  | { status: 'parent_exists' }
  | { status: 'replace_needs_parent' };

export type RemoveRelationResult =
  | { status: 'removed' }
  | { status: 'unchanged' }
  | { status: 'not_found' }
  | { status: 'relation_self' };

type Endpoint = { id: string; key: string };

type Endpoints =
  | { status: 'locked'; dependent: Endpoint; related: Endpoint; replaced: Endpoint | null }
  | { status: 'not_found' }
  | { status: 'relation_self' };

const RELATIONS_LOCK = 'desk.ticket-relations';

const relationPeer = alias(tickets, 'relation_peer');

async function lockRelationGraph(tx: DeskTx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${RELATIONS_LOCK}))`);
}

async function findLiveTicket(tx: DbExecutor, key: string, access: ProjectAccess): Promise<Endpoint | undefined> {
  if (!TICKET_KEY_PATTERN.test(key)) return undefined;
  const [row] = await tx
    .select({ id: tickets.id, key: tickets.key })
    .from(tickets)
    .where(and(ticketKeyCondition(key), isNull(tickets.deletedAt), visibleTickets(access)))
    .limit(1);
  return row;
}

async function otherParent(tx: DbExecutor, dependentId: string, parentId: string): Promise<string | null> {
  const [row] = await tx
    .select({ id: ticketRelations.relatedTicketId })
    .from(ticketRelations)
    .where(
      and(
        eq(ticketRelations.kind, 'parent'),
        eq(ticketRelations.ticketId, dependentId),
        ne(ticketRelations.relatedTicketId, parentId),
        isNull(ticketRelations.deletedAt),
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

async function lockEndpoints(
  tx: DeskTx,
  input: RelationChange,
  access: ProjectAccess,
  replacing: boolean,
): Promise<Endpoints> {
  const dependent = await findLiveTicket(tx, input.key, access);
  const related = await findLiveTicket(tx, input.relatedKey, access);
  if (dependent === undefined || related === undefined) return { status: 'not_found' };
  if (dependent.id === related.id) return { status: 'relation_self' };
  const old = replacing ? await otherParent(tx, dependent.id, related.id) : null;
  const ids = [dependent.id, related.id, ...(old === null ? [] : [old])];
  const locked = await tx
    .select({ id: tickets.id, key: tickets.key })
    .from(tickets)
    .where(and(inArray(tickets.id, ids), or(eq(tickets.id, old ?? ''), isNull(tickets.deletedAt))))
    .orderBy(asc(tickets.id))
    .for('no key update');
  const lockedDependent = locked.find((row) => row.id === dependent.id);
  const lockedRelated = locked.find((row) => row.id === related.id);
  if (lockedDependent === undefined || lockedRelated === undefined) return { status: 'not_found' };
  const replaced = old === null ? null : await visibleEndpoint(tx, old, access);
  return { status: 'locked', dependent: lockedDependent, related: lockedRelated, replaced };
}

async function visibleEndpoint(tx: DbExecutor, id: string, access: ProjectAccess): Promise<Endpoint | null> {
  const [row] = await tx
    .select({ id: tickets.id, key: tickets.key })
    .from(tickets)
    .where(and(eq(tickets.id, id), visibleTickets(access)))
    .limit(1);
  return row ?? null;
}

async function reaches(tx: DbExecutor, kind: TicketRelationKind, from: string, target: string): Promise<boolean> {
  const seen = new Set<string>([from]);
  let frontier = [from];
  while (frontier.length > 0) {
    const rows = await tx
      .select({ id: ticketRelations.relatedTicketId })
      .from(ticketRelations)
      .where(
        and(
          eq(ticketRelations.kind, kind),
          inArray(ticketRelations.ticketId, frontier),
          isNull(ticketRelations.deletedAt),
        ),
      );
    const next: string[] = [];
    for (const { id } of rows) {
      if (id === target) return true;
      if (!seen.has(id)) {
        seen.add(id);
        next.push(id);
      }
    }
    frontier = next;
  }
  return false;
}

async function activeEdge(
  tx: DbExecutor,
  kind: TicketRelationKind,
  dependentId: string,
  relatedId: string,
): Promise<{ id: string } | undefined> {
  const [row] = await tx
    .select({ id: ticketRelations.id })
    .from(ticketRelations)
    .where(
      and(
        eq(ticketRelations.kind, kind),
        eq(ticketRelations.ticketId, dependentId),
        eq(ticketRelations.relatedTicketId, relatedId),
        isNull(ticketRelations.deletedAt),
      ),
    )
    .limit(1);
  return row;
}

async function hasParent(tx: DbExecutor, dependentId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: ticketRelations.id })
    .from(ticketRelations)
    .where(
      and(
        eq(ticketRelations.kind, 'parent'),
        eq(ticketRelations.ticketId, dependentId),
        isNull(ticketRelations.deletedAt),
      ),
    )
    .limit(1);
  return row !== undefined;
}

function historyEntry(kind: TicketRelationKind, direction: RelationDirection, peerKey: string): JsonValue {
  return { kind, direction, key: peerKey };
}

async function recordChange(
  deps: TicketDeps,
  tx: DeskTx,
  input: {
    dependent: Endpoint;
    related: Endpoint;
    kind: TicketRelationKind;
    actor: TicketActor;
    now: Date;
    added: boolean;
  },
): Promise<void> {
  const { dependent, related, kind, actor, now, added } = input;
  const outgoing = historyEntry(kind, 'outgoing', related.key);
  const incoming = historyEntry(kind, 'incoming', dependent.key);
  await tx.insert(ticketHistory).values([
    buildTicketHistoryRow(deps, {
      ticketId: dependent.id,
      actor,
      change: { field: RELATION_HISTORY_FIELD, from: added ? null : outgoing, to: added ? outgoing : null },
      now,
    }),
    buildTicketHistoryRow(deps, {
      ticketId: related.id,
      actor,
      change: { field: RELATION_HISTORY_FIELD, from: added ? null : incoming, to: added ? incoming : null },
      now,
    }),
  ]);
  await tx
    .update(tickets)
    .set({ updatedAt: now, updatedBy: actorLabel(actor) })
    .where(inArray(tickets.id, [dependent.id, related.id]));
}

async function dropEdge(tx: DeskTx, input: { id: string; actor: TicketActor; now: Date }): Promise<void> {
  const { actor, now } = input;
  await tx
    .update(ticketRelations)
    .set({ updatedAt: now, updatedBy: actorLabel(actor), deletedAt: now, deletedBy: actorLabel(actor) })
    .where(eq(ticketRelations.id, input.id));
}

export async function addTicketRelation(deps: TicketDeps, input: RelationChange): Promise<AddRelationResult> {
  const { kind, actor } = input;
  const replacing = input.replace === true;
  if (replacing && kind !== 'parent') return { status: 'replace_needs_parent' };
  return deps.db.transaction(async (tx): Promise<AddRelationResult> => {
    await lockRelationGraph(tx);
    const endpoints = await lockEndpoints(tx, input, deps.access, replacing);
    if (endpoints.status !== 'locked') return endpoints;
    const { dependent, related, replaced } = endpoints;
    if (await activeEdge(tx, kind, dependent.id, related.id)) return { status: 'unchanged' };
    if (await reaches(tx, kind, related.id, dependent.id)) return { status: 'relation_cycle' };
    if (kind === 'parent' && replaced === null && (await hasParent(tx, dependent.id)))
      return { status: 'parent_exists' };
    const now = deps.clock.nowDate();
    if (replaced !== null) {
      const edge = await activeEdge(tx, kind, dependent.id, replaced.id);
      if (edge !== undefined) await dropEdge(tx, { id: edge.id, actor, now });
      await recordChange(deps, tx, { dependent, related: replaced, kind, actor, now, added: false });
    }
    await tx.insert(ticketRelations).values({
      id: deps.ids.generate(),
      ticketId: dependent.id,
      relatedTicketId: related.id,
      kind,
      createdAt: now,
      createdBy: actorLabel(actor),
    });
    await recordChange(deps, tx, { dependent, related, kind, actor, now, added: true });
    return { status: 'added' };
  });
}

export async function removeTicketRelation(deps: TicketDeps, input: RelationChange): Promise<RemoveRelationResult> {
  const { kind, actor } = input;
  return deps.db.transaction(async (tx): Promise<RemoveRelationResult> => {
    await lockRelationGraph(tx);
    const endpoints = await lockEndpoints(tx, input, deps.access, false);
    if (endpoints.status !== 'locked') return endpoints;
    const { dependent, related } = endpoints;
    const edge = await activeEdge(tx, kind, dependent.id, related.id);
    if (edge === undefined) return { status: 'unchanged' };
    const now = deps.clock.nowDate();
    await dropEdge(tx, { id: edge.id, actor, now });
    await recordChange(deps, tx, { dependent, related, kind, actor, now, added: false });
    return { status: 'removed' };
  });
}

type EdgeRow = {
  kind: TicketRelationKind;
  key: string;
  title: string;
  statusKey: string;
  statusName: string;
  statusCategory: WorkflowCategory;
  statusColor: string;
  statusRole: WorkflowLifecycleRole | null;
};

async function readEdges(
  db: DbExecutor,
  ticketId: string,
  direction: RelationDirection,
  access: ProjectAccess,
): Promise<EdgeRow[]> {
  const mine = direction === 'outgoing' ? ticketRelations.ticketId : ticketRelations.relatedTicketId;
  const theirs = direction === 'outgoing' ? ticketRelations.relatedTicketId : ticketRelations.ticketId;
  return db
    .select({
      kind: ticketRelations.kind,
      key: relationPeer.key,
      title: relationPeer.title,
      statusKey: workflowStatuses.key,
      statusName: workflowStatuses.name,
      statusCategory: workflowStatuses.category,
      statusColor: workflowStatuses.color,
      statusRole: workflowStatuses.lifecycleRole,
    })
    .from(ticketRelations)
    .innerJoin(relationPeer, eq(relationPeer.id, theirs))
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, relationPeer.statusId))
    .where(
      and(
        eq(mine, ticketId),
        isNull(ticketRelations.deletedAt),
        isNull(relationPeer.deletedAt),
        visibleTickets(access, relationPeer),
      ),
    )
    .orderBy(...ticketKeyOrder(relationPeer), asc(ticketRelations.id));
}

function toPeer(row: EdgeRow): RelationPeer {
  return {
    key: row.key,
    title: row.title,
    status: { key: row.statusKey, name: row.statusName, category: row.statusCategory, color: row.statusColor },
  };
}

export async function loadTicketRelations(
  db: DbExecutor,
  ticketId: string,
  access: ProjectAccess,
): Promise<TicketRelations> {
  const outgoing = await readEdges(db, ticketId, 'outgoing', access);
  const incoming = await readEdges(db, ticketId, 'incoming', access);
  const parents = outgoing.filter((row) => row.kind === 'parent');
  const children = incoming.filter((row) => row.kind === 'parent');
  const first = parents[0];
  return {
    parent: first === undefined ? null : toPeer(first),
    subTickets: children.map(toPeer),
    openSubTicketCount: children.filter(
      (row) => !isResolved({ category: row.statusCategory, lifecycleRole: row.statusRole }),
    ).length,
    blockedBy: outgoing.filter((row) => row.kind === 'blocked_by').map(toPeer),
    blocks: incoming.filter((row) => row.kind === 'blocked_by').map(toPeer),
  };
}
