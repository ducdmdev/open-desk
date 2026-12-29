import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { ticketRelations } from '@desk/database/schemas/ticket-relations.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { visibleRecords, visibleTickets } from '@desk/domain/project-access.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { RELEASE_REGRESSION_HISTORY_FIELD } from '@desk/domain/ticket-fixes.ts';
import { ticketKeyOrder } from '@desk/domain/ticket-key.ts';
import { isResolved } from '@desk/domain/workflow.ts';
import { and, asc, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

export type ErrorsDay = { now: number; before: number };

export type ListFacts = { errorsDay: ErrorsDay | null; blockedBy: string[]; regressedIn: string | null };

type FactDeps = Pick<TicketDeps, 'db' | 'clock' | 'access'>;

type Subject = { id: string; fingerprintId: string | null; regressedAt: string | null };

const blocker = alias(tickets, 'blocker');

const SAME_RETURN_SECONDS = 600;

async function errorsOfTheLastDays(deps: FactDeps, fingerprintIds: readonly string[]): Promise<Map<string, ErrorsDay>> {
  if (fingerprintIds.length === 0) return new Map();
  const now = deps.clock.now();
  const dayAgo = deps.clock.toDate(now.subtract({ hours: 24 }));
  const twoDaysAgo = deps.clock.toDate(now.subtract({ hours: 48 }));
  const rows = await deps.db
    .select({
      fingerprintId: errorEvents.fingerprintId,
      now: sql<number>`count(*) filter (where ${gte(errorEvents.occurredAt, dayAgo)})`.mapWith(Number),
      before: sql<number>`count(*) filter (where ${lt(errorEvents.occurredAt, dayAgo)})`.mapWith(Number),
    })
    .from(errorEvents)
    .innerJoin(errorSources, eq(errorSources.id, errorEvents.errorSourceId))
    .where(
      and(
        inArray(errorEvents.fingerprintId, [...fingerprintIds]),
        gte(errorEvents.occurredAt, twoDaysAgo),
        eq(errorEvents.counted, true),
        isNull(errorEvents.deletedAt),
        visibleRecords(deps.access),
      ),
    )
    .groupBy(errorEvents.fingerprintId);
  return new Map(
    rows.flatMap(({ fingerprintId, ...counts }) => (fingerprintId === null ? [] : [[fingerprintId, counts] as const])),
  );
}

async function openBlockers(deps: FactDeps, ticketIds: readonly string[]): Promise<Map<string, string[]>> {
  const rows = await deps.db
    .select({
      ticketId: ticketRelations.ticketId,
      key: blocker.key,
      category: workflowStatuses.category,
      lifecycleRole: workflowStatuses.lifecycleRole,
    })
    .from(ticketRelations)
    .innerJoin(blocker, eq(blocker.id, ticketRelations.relatedTicketId))
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, blocker.statusId))
    .where(
      and(
        eq(ticketRelations.kind, 'blocked_by'),
        inArray(ticketRelations.ticketId, [...ticketIds]),
        isNull(ticketRelations.deletedAt),
        isNull(blocker.deletedAt),
        visibleTickets(deps.access, blocker),
      ),
    )
    .orderBy(...ticketKeyOrder(blocker), asc(ticketRelations.id));
  const found = new Map<string, string[]>();
  for (const row of rows) {
    if (isResolved(row)) continue;
    found.set(row.ticketId, [...(found.get(row.ticketId) ?? []), row.key]);
  }
  return found;
}

async function versionsBack(deps: FactDeps, ticketIds: readonly string[]): Promise<Map<string, string | null>> {
  if (ticketIds.length === 0) return new Map();
  const rows = await deps.db
    .select({
      ticketId: ticketHistory.ticketId,
      version: sql<string | null>`${ticketHistory.toValue} ->> 'serviceVersion'`,
    })
    .from(ticketHistory)
    .innerJoin(tickets, eq(tickets.id, ticketHistory.ticketId))
    .where(
      and(
        inArray(ticketHistory.ticketId, [...ticketIds]),
        eq(ticketHistory.field, RELEASE_REGRESSION_HISTORY_FIELD),
        sql`abs(extract(epoch from ${ticketHistory.createdAt} - ${tickets.regressedAt})) <= ${SAME_RETURN_SECONDS}`,
        visibleTickets(deps.access),
      ),
    )
    .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id));
  return new Map(rows.map((row) => [row.ticketId, row.version]));
}

export async function loadListFacts(deps: FactDeps, subjects: readonly Subject[]): Promise<Map<string, ListFacts>> {
  const facts = new Map<string, ListFacts>();
  if (subjects.length === 0) return facts;
  const [errors, blockers, versions] = await Promise.all([
    errorsOfTheLastDays(
      deps,
      subjects.flatMap((subject) => (subject.fingerprintId === null ? [] : [subject.fingerprintId])),
    ),
    openBlockers(
      deps,
      subjects.map((subject) => subject.id),
    ),
    versionsBack(
      deps,
      subjects.flatMap((subject) => (subject.regressedAt === null ? [] : [subject.id])),
    ),
  ]);
  for (const { id, fingerprintId } of subjects) {
    facts.set(id, {
      errorsDay: fingerprintId === null ? null : (errors.get(fingerprintId) ?? { now: 0, before: 0 }),
      blockedBy: blockers.get(id) ?? [],
      regressedIn: versions.get(id) ?? null,
    });
  }
  return facts;
}
