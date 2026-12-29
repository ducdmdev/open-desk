import { triageRuns } from '@desk/database/schemas/triage-runs.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { and, eq, gte, ne, or, type SQL, sql } from 'drizzle-orm';

export const STALE_RUNNING_RUN_MS = 3_600_000;

export const SPEND_LIMITS = ['daily_cap', 'project_cap', 'daily_cap_too_low', 'project_cap_too_low'] as const;

export type SpendLimit = (typeof SPEND_LIMITS)[number];

export function startOfUtcDay(clock: DateUtility): Date {
  return clock.toDate(clock.now().toZonedDateTimeISO('UTC').startOfDay().toInstant());
}

export function countsToday(clock: DateUtility): SQL | undefined {
  const inFlightSince = clock.toDate(clock.now().subtract({ milliseconds: STALE_RUNNING_RUN_MS }));
  return or(
    gte(triageRuns.startedAt, startOfUtcDay(clock)),
    and(eq(triageRuns.status, 'running'), gte(triageRuns.startedAt, inFlightSince)),
  );
}

export async function spentToday(
  db: DbExecutor,
  clock: DateUtility,
  only: { projectId?: string; excludeRunId?: string },
): Promise<number> {
  const [row] = await db
    .select({ spent: sql<string>`coalesce(sum(${triageRuns.costUsd}), 0)` })
    .from(triageRuns)
    .where(
      and(
        countsToday(clock),
        only.projectId === undefined ? undefined : eq(triageRuns.projectId, only.projectId),
        only.excludeRunId === undefined ? undefined : ne(triageRuns.id, only.excludeRunId),
      ),
    );
  return Number(row?.spent ?? 0);
}
