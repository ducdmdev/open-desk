import type { DeskDb } from '@desk/database/schema.ts';
import { triageRuns } from '@desk/database/schemas/triage-runs.ts';
import { STALE_RUNNING_RUN_MS } from '@desk/domain/agent-spend.ts';
import { actorLabel, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import { and, eq, lt } from 'drizzle-orm';

export const ABANDONED_RUN_CODE = 'run_abandoned';

export type AbandonedRunSweepDeps = { db: DeskDb; clock: DateUtility; log: LogUtility };

export type AbandonedRunSweepTally = { ticketRuns: number };

export type AbandonedRunSweep = { sweep(): Promise<AbandonedRunSweepTally> };

export function createAbandonedRunSweep(deps: AbandonedRunSweepDeps): AbandonedRunSweep {
  const { db, clock, log } = deps;
  const by = actorLabel(SYSTEM_JOB_ACTOR);

  return {
    async sweep() {
      const instant = clock.now();
      const now = clock.toDate(instant);
      const inFlightSince = clock.toDate(instant.subtract({ milliseconds: STALE_RUNNING_RUN_MS }));
      const settled = await db
        .update(triageRuns)
        .set({ status: 'failed', error: ABANDONED_RUN_CODE, finishedAt: now, updatedAt: now, updatedBy: by })
        .where(and(eq(triageRuns.status, 'running'), lt(triageRuns.startedAt, inFlightSince)))
        .returning({ id: triageRuns.id, trigger: triageRuns.trigger });
      for (const run of settled) {
        log.warn('AI agent run abandoned: left running past the in-flight limit, settled as failed', {
          runId: run.id,
          trigger: run.trigger,
          code: ABANDONED_RUN_CODE,
        });
      }
      return { ticketRuns: settled.length };
    },
  };
}
