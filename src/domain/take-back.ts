import { ticketEnvironmentStates } from '@desk/database/schemas/ticket-environment-states.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import { and, eq, gt, gte, isNull, lt, not, notExists, or, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

export const TAKE_BACK_HISTORY_FIELD = 'status_taken_back';

const takeBackMark = alias(ticketHistory, 'take_back_mark');
const moveBetween = alias(ticketHistory, 'move_between');

export function stillCounts(db: DbExecutor): SQL {
  const between = db
    .select({ id: moveBetween.id })
    .from(moveBetween)
    .where(
      and(
        eq(moveBetween.ticketId, ticketHistory.ticketId),
        eq(moveBetween.field, 'status'),
        gt(moveBetween.createdAt, ticketHistory.createdAt),
        lt(moveBetween.createdAt, takeBackMark.createdAt),
      ),
    );
  const mark = db
    .select({ id: takeBackMark.id })
    .from(takeBackMark)
    .where(
      and(
        eq(takeBackMark.ticketId, ticketHistory.ticketId),
        eq(takeBackMark.field, TAKE_BACK_HISTORY_FIELD),
        gte(takeBackMark.createdAt, ticketHistory.createdAt),
        notExists(between),
      ),
    );
  return notExists(mark);
}

export async function wasTakenBack(db: DbExecutor, move: { ticketId: string; at: Date }): Promise<boolean> {
  const [taken] = await db
    .select({ id: ticketHistory.id })
    .from(ticketHistory)
    .where(
      and(
        eq(ticketHistory.ticketId, move.ticketId),
        eq(ticketHistory.field, 'status'),
        eq(ticketHistory.createdAt, move.at),
        not(stillCounts(db)),
      ),
    )
    .limit(1);
  return taken !== undefined;
}

export async function dropSightingsSince(
  db: DbExecutor,
  input: { ticketId: string; since: Date; by: string; now: Date },
): Promise<void> {
  await db
    .update(ticketEnvironmentStates)
    .set({ deletedAt: input.now, deletedBy: input.by })
    .where(
      and(
        eq(ticketEnvironmentStates.ticketId, input.ticketId),
        isNull(ticketEnvironmentStates.deletedAt),
        or(gte(ticketEnvironmentStates.createdAt, input.since), gte(ticketEnvironmentStates.updatedAt, input.since)),
      ),
    );
}
