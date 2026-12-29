import { users } from '@desk/database/schemas/users.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { and, eq, isNull, lte, or, sql } from 'drizzle-orm';
import type { Temporal } from 'temporal-polyfill';

export const VISIT_GAP_HOURS = 4;
const VISIT_TOUCH_SECONDS = 60;

export type Visit = { visitLastAt: Date | null; previousVisitAt: Date | null };

export type Asked = { byPerson: boolean };

type VisitDeps = { db: DbExecutor; clock: DateUtility };

export function lastVisitEnd(clock: DateUtility, visit: Visit): Temporal.Instant | null {
  if (visit.visitLastAt !== null) {
    const seen = clock.fromDate(visit.visitLastAt);
    if (clock.now().since(seen).total('hours') >= VISIT_GAP_HOURS) return seen;
  }
  return visit.previousVisitAt === null ? null : clock.fromDate(visit.previousVisitAt);
}

export async function loadLastVisitEnd(deps: VisitDeps, userId: string): Promise<Temporal.Instant | null> {
  const [visit] = await deps.db
    .select({ visitLastAt: users.visitLastAt, previousVisitAt: users.previousVisitAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return visit === undefined ? null : lastVisitEnd(deps.clock, visit);
}

export async function keepVisit(deps: VisitDeps, userId: string, visit: Visit): Promise<void> {
  const now = deps.clock.now();
  const seen = visit.visitLastAt;
  if (seen !== null && now.since(deps.clock.fromDate(seen)).total('seconds') < VISIT_TOUCH_SECONDS) return;
  const ended = deps.clock.toDate(now.subtract({ hours: VISIT_GAP_HOURS }));
  const due = deps.clock.toDate(now.subtract({ seconds: VISIT_TOUCH_SECONDS }));
  await deps.db
    .update(users)
    .set({
      previousVisitAt: sql`case when ${lte(users.visitLastAt, ended)} then ${users.visitLastAt} else ${users.previousVisitAt} end`,
      visitLastAt: deps.clock.toDate(now),
    })
    .where(and(eq(users.id, userId), or(isNull(users.visitLastAt), lte(users.visitLastAt, due))));
}
