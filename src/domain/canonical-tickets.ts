import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { type TicketSource, tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { amongMany } from '@desk/domain/among-many.ts';
import { type ProjectAccess, visibleRecords, visibleTickets } from '@desk/domain/project-access.ts';
import { inRetriedTransaction } from '@desk/domain/retried-transaction.ts';
import {
  actorLabel,
  buildTicketHistoryRow,
  type DbExecutor,
  type HistoryChange,
  type TicketActor,
} from '@desk/domain/ticket-context.ts';
import { ticketKeyCondition } from '@desk/domain/ticket-key.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import { and, asc, desc, eq, isNull, ne, or } from 'drizzle-orm';
import { z } from 'zod';

export const CANONICAL_FIELD = 'canonical_ticket';
export const MOVED_PROJECT_REASON = 'moved_project';
const MAX_GROUPED_LISTED = 1_000;

export type CanonicalDeps = { db: DbExecutor; clock: DateUtility; ids: IdUtility; access: ProjectAccess };

export type AttachInput = { ticketId: string; canonicalTicketId: string; reason: string; actor: TicketActor };

export type AttachResult =
  | { status: 'attached'; ticketKey: string; canonicalKey: string; movedKeys: string[] }
  | { status: 'unchanged'; ticketKey: string; canonicalKey: string }
  | { status: 'not_found' }
  | { status: 'canonical_not_found' }
  | { status: 'not_an_error_ticket' }
  | { status: 'canonical_not_an_error_ticket' }
  | { status: 'self' }
  | { status: 'cycle' }
  | { status: 'different_project' }
  | { status: 'canonical_attached'; rootTicketId: string }
  | { status: 'already_attached'; canonicalTicketId: string };

export type DetachInput = { ticketId: string; reason: string; actor: TicketActor };

export type DetachResult =
  | { status: 'detached'; ticketKey: string }
  | { status: 'not_attached' }
  | { status: 'not_found' };

type LockedTicket = {
  id: string;
  key: string;
  projectId: string;
  source: TicketSource;
  canonicalTicketId: string | null;
};

async function lockById(tx: DbExecutor, id: string, access: ProjectAccess): Promise<LockedTicket | undefined> {
  const [row] = await tx
    .select({
      id: tickets.id,
      key: tickets.key,
      projectId: tickets.projectId,
      source: tickets.source,
      canonicalTicketId: tickets.canonicalTicketId,
    })
    .from(tickets)
    .where(and(eq(tickets.id, id), isNull(tickets.deletedAt), visibleTickets(access)))
    .limit(1)
    .for('no key update');
  return row;
}

export async function lockWithCanonicals(tx: DbExecutor, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  const linked = await tx
    .select({ canonicalTicketId: tickets.canonicalTicketId })
    .from(tickets)
    .where(amongMany(tickets.id, ids));
  const family = [...new Set([...ids, ...linked.flatMap((row) => row.canonicalTicketId ?? [])])];
  await tx
    .select({ id: tickets.id })
    .from(tickets)
    .where(amongMany(tickets.id, family))
    .orderBy(asc(tickets.id))
    .for('no key update');
}

export async function lockWithGrouped(tx: DbExecutor, ...ticketIds: readonly string[]): Promise<void> {
  if (ticketIds.length === 0) return;
  const grouped = await tx
    .select({ id: tickets.id })
    .from(tickets)
    .where(amongMany(tickets.canonicalTicketId, ticketIds));
  await lockWithCanonicals(tx, [...ticketIds, ...grouped.map((row) => row.id)]);
}

async function keyOf(tx: DbExecutor, id: string): Promise<string | null> {
  const [row] = await tx.select({ key: tickets.key }).from(tickets).where(eq(tickets.id, id)).limit(1);
  return row?.key ?? null;
}

export async function ticketIdByKey(db: DbExecutor, key: string, access: ProjectAccess): Promise<string | null> {
  const [row] = await db
    .select({ id: tickets.id })
    .from(tickets)
    .where(and(ticketKeyCondition(key), isNull(tickets.deletedAt), visibleTickets(access)))
    .limit(1);
  return row?.id ?? null;
}

export async function ticketKeyById(db: DbExecutor, id: string, access: ProjectAccess): Promise<string | null> {
  const [row] = await db
    .select({ key: tickets.key })
    .from(tickets)
    .where(and(eq(tickets.id, id), visibleTickets(access)))
    .limit(1);
  return row?.key ?? null;
}

function pointer(ticket: string | null, reason: string | null): HistoryChange['to'] {
  if (ticket === null) return reason === null ? null : { ticket: null, reason };
  return reason === null ? { ticket } : { ticket, reason };
}

const Pointer = z.object({ ticket: z.string().nullable(), reason: z.string().nullish() });

export async function ungroupedByPerson(db: DbExecutor, ticketId: string): Promise<{ from: string | null } | null> {
  const [latest] = await db
    .select({ kind: ticketHistory.actorKind, from: ticketHistory.fromValue, to: ticketHistory.toValue })
    .from(ticketHistory)
    .where(and(eq(ticketHistory.ticketId, ticketId), eq(ticketHistory.field, CANONICAL_FIELD)))
    .orderBy(desc(ticketHistory.createdAt), desc(ticketHistory.id))
    .limit(1);
  if (latest?.kind !== 'user') return null;
  const to = Pointer.safeParse(latest.to).data;
  if (to === undefined || to.ticket !== null || to.reason === MOVED_PROJECT_REASON) return null;
  return { from: Pointer.safeParse(latest.from).data?.ticket ?? null };
}

async function writeReference(
  tx: DbExecutor,
  deps: CanonicalDeps,
  input: { ticketId: string; fromKey: string | null; to: string; toKey: string; reason: string; actor: TicketActor },
): Promise<void> {
  const now = deps.clock.nowDate();
  await tx
    .update(tickets)
    .set({ canonicalTicketId: input.to, updatedAt: now, updatedBy: actorLabel(input.actor) })
    .where(eq(tickets.id, input.ticketId));
  await tx.insert(ticketHistory).values(
    buildTicketHistoryRow(deps, {
      ticketId: input.ticketId,
      actor: input.actor,
      change: { field: CANONICAL_FIELD, from: pointer(input.fromKey, null), to: pointer(input.toKey, input.reason) },
      now,
    }),
  );
}

export async function attachTicket(deps: CanonicalDeps, input: AttachInput): Promise<AttachResult> {
  if (input.ticketId === input.canonicalTicketId) return { status: 'self' };
  return inRetriedTransaction(deps.db, async (tx): Promise<AttachResult> => {
    const below = await tx
      .select({ id: tickets.id })
      .from(tickets)
      .where(eq(tickets.canonicalTicketId, input.ticketId));
    const family = [input.ticketId, input.canonicalTicketId, ...below.map((child) => child.id)];
    for (const id of [...new Set(family)].sort()) await lockById(tx, id, deps.access);
    const ticket = await lockById(tx, input.ticketId, deps.access);
    if (ticket === undefined) return { status: 'not_found' };
    const canonical = await lockById(tx, input.canonicalTicketId, deps.access);
    if (canonical === undefined) return { status: 'canonical_not_found' };
    if (ticket.source !== 'error') return { status: 'not_an_error_ticket' };
    if (canonical.source !== 'error') return { status: 'canonical_not_an_error_ticket' };
    if (ticket.projectId !== canonical.projectId) return { status: 'different_project' };
    if (ticket.canonicalTicketId === canonical.id) {
      return { status: 'unchanged', ticketKey: ticket.key, canonicalKey: canonical.key };
    }
    if (ticket.canonicalTicketId !== null) {
      return { status: 'already_attached', canonicalTicketId: ticket.canonicalTicketId };
    }
    if (canonical.canonicalTicketId === ticket.id) return { status: 'cycle' };
    if (canonical.canonicalTicketId !== null) {
      return { status: 'canonical_attached', rootTicketId: canonical.canonicalTicketId };
    }
    const children = await tx
      .select({ id: tickets.id, key: tickets.key })
      .from(tickets)
      .where(and(eq(tickets.canonicalTicketId, ticket.id), isNull(tickets.deletedAt)))
      .orderBy(asc(tickets.createdAt), asc(tickets.id));
    await writeReference(tx, deps, {
      ticketId: ticket.id,
      fromKey: null,
      to: canonical.id,
      toKey: canonical.key,
      reason: input.reason,
      actor: input.actor,
    });
    for (const child of children) {
      await writeReference(tx, deps, {
        ticketId: child.id,
        fromKey: ticket.key,
        to: canonical.id,
        toKey: canonical.key,
        reason: input.reason,
        actor: input.actor,
      });
    }
    return {
      status: 'attached',
      ticketKey: ticket.key,
      canonicalKey: canonical.key,
      movedKeys: children.map((child) => child.key),
    };
  });
}

export type GroupedTicket = {
  key: string;
  title: string;
  status: { key: string; name: string; color: string };
  count: number | null;
  lastSeenAt: string | null;
  muted: boolean;
};

export async function listGroupedUnder(
  deps: Pick<CanonicalDeps, 'db' | 'clock' | 'access'>,
  ticketId: string,
): Promise<GroupedTicket[]> {
  const rows = await deps.db
    .select({
      key: tickets.key,
      title: tickets.title,
      statusKey: workflowStatuses.key,
      statusName: workflowStatuses.name,
      statusColor: workflowStatuses.color,
      count: fingerprints.count,
      lastSeenAt: fingerprints.lastSeenAt,
      muted: fingerprints.muted,
    })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .leftJoin(fingerprints, and(eq(fingerprints.id, tickets.fingerprintId), visibleRecords(deps.access, fingerprints)))
    .where(and(eq(tickets.canonicalTicketId, ticketId), isNull(tickets.deletedAt), visibleTickets(deps.access)))
    .orderBy(desc(tickets.createdAt), desc(tickets.id))
    .limit(MAX_GROUPED_LISTED);
  return rows.reverse().map((row) => ({
    key: row.key,
    title: row.title,
    status: { key: row.statusKey, name: row.statusName, color: row.statusColor },
    count: row.count,
    lastSeenAt: row.lastSeenAt === null ? null : deps.clock.fromDate(row.lastSeenAt).toString(),
    muted: row.muted ?? false,
  }));
}

export async function detachOtherProjects(
  deps: CanonicalDeps,
  input: { ticketId: string; projectId: string; actor: TicketActor },
): Promise<void> {
  const own = { id: tickets.id, canonicalTicketId: tickets.canonicalTicketId };
  const [moved] = await deps.db.select(own).from(tickets).where(eq(tickets.id, input.ticketId)).limit(1);
  if (moved === undefined) return;
  const linked = await deps.db
    .select({ id: tickets.id })
    .from(tickets)
    .where(
      and(
        isNull(tickets.deletedAt),
        ne(tickets.projectId, input.projectId),
        or(
          eq(tickets.canonicalTicketId, moved.id),
          moved.canonicalTicketId === null ? undefined : eq(tickets.id, moved.canonicalTicketId),
        ),
      ),
    )
    .orderBy(asc(tickets.createdAt), asc(tickets.id));
  for (const other of linked) {
    const ticketId = other.id === moved.canonicalTicketId ? moved.id : other.id;
    await detachTicket(deps, { ticketId, reason: MOVED_PROJECT_REASON, actor: input.actor });
  }
}

export async function detachTicket(deps: CanonicalDeps, input: DetachInput): Promise<DetachResult> {
  return deps.db.transaction(async (tx): Promise<DetachResult> => {
    const ticket = await lockById(tx, input.ticketId, deps.access);
    if (ticket === undefined) return { status: 'not_found' };
    if (ticket.canonicalTicketId === null) return { status: 'not_attached' };
    const now = deps.clock.nowDate();
    const previousKey = await keyOf(tx, ticket.canonicalTicketId);
    await tx
      .update(tickets)
      .set({ canonicalTicketId: null, updatedAt: now, updatedBy: actorLabel(input.actor) })
      .where(eq(tickets.id, ticket.id));
    await tx.insert(ticketHistory).values(
      buildTicketHistoryRow(deps, {
        ticketId: ticket.id,
        actor: input.actor,
        change: { field: CANONICAL_FIELD, from: pointer(previousKey, null), to: pointer(null, input.reason) },
        now,
      }),
    );
    return { status: 'detached', ticketKey: ticket.key };
  });
}
