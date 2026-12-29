import type { DeskDb } from '@desk/database/schema.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import {
  applyTraceCorrelation,
  listCorrelationCandidates,
  markCorrelationChecked,
  TRACE_CORRELATION,
} from '@desk/domain/trace-correlation.ts';
import type { WatchTimer } from '@desk/resources/watch-timer.ts';
import { causeCode } from '@desk/utilities/cause-code.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import type { DeskErrorAttributes, DeskLogErrorSource, LogUtility } from '@desk/utilities/log.ts';

export const CORRELATE_BATCH = 20;
export const CORRELATE_RECHECK_MS = 10 * 60_000;

export type AgentRunSweepPort = { sweep(): Promise<unknown> };

export type DeskSweepDeps = {
  db: DeskDb;
  clock: DateUtility;
  ids: IdUtility;
  log: LogUtility;
  timer: WatchTimer;
  agentRunSweep: AgentRunSweepPort;
};

export type DeskSweepOptions = { intervalMs: number; maxCorrelatePerTick: number; correlateRecheckMs: number };

export type DeskSweep = {
  start(): void;
  stop(): Promise<void>;
  tick(): Promise<void>;
};

function errorAttributes(source: DeskLogErrorSource, error: unknown): DeskErrorAttributes {
  const dbCode = causeCode(error);
  return {
    'error.source': source,
    'exception.type': error instanceof Error ? error.name : 'non-error',
    ...(dbCode === null ? {} : { dbCode }),
  };
}

export function createDeskSweep(deps: DeskSweepDeps, options: DeskSweepOptions): DeskSweep {
  let current: Promise<void> | null = null;
  let cancelTimer: (() => void) | null = null;
  let stopped = true;

  const sweepRuns = async (): Promise<void> => {
    try {
      await deps.agentRunSweep.sweep();
    } catch (error) {
      deps.log.error('AI agent run sweep threw', errorAttributes('agent.run', error));
    }
  };

  const correlate = async (): Promise<void> => {
    if (options.maxCorrelatePerTick <= 0) return;
    try {
      const now = deps.clock.now();
      const candidates = await listCorrelationCandidates(deps.db, SYSTEM_ACCESS, {
        activeSince: deps.clock.toDate(now.subtract({ milliseconds: TRACE_CORRELATION.windowMs })),
        checkedBefore: deps.clock.toDate(now.subtract({ milliseconds: options.correlateRecheckMs })),
        limit: options.maxCorrelatePerTick,
      });
      for (const candidate of candidates) {
        await markCorrelationChecked({ ...deps, access: SYSTEM_ACCESS }, { ticketId: candidate.ticketId });
        const correlation = await applyTraceCorrelation(
          { db: deps.db, clock: deps.clock, ids: deps.ids, access: SYSTEM_ACCESS },
          candidate.ticketId,
        );
        if (correlation.attachedTo === null && correlation.absorbed.length === 0) continue;
        deps.log.info('desk tickets grouped under a canonical ticket by trace correlation', {
          ticketId: candidate.ticketId,
          canonicalTicketId: correlation.attachedTo,
          absorbed: correlation.absorbed.length,
        });
      }
    } catch (error) {
      deps.log.error('desk trace correlation pass failed', errorAttributes('tickets.correlation', error));
    }
  };

  const work = async (): Promise<void> => {
    await sweepRuns();
    await correlate();
  };

  const tick = (): Promise<void> => {
    if (current !== null) return current;
    const run = work().finally(() => {
      current = null;
    });
    current = run;
    return run;
  };

  const schedule = (ms: number): void => {
    if (stopped) return;
    cancelTimer = deps.timer.after(ms, () => {
      cancelTimer = null;
      void tick().then(() => schedule(options.intervalMs));
    });
  };

  return {
    tick,
    start: () => {
      if (!stopped) return;
      stopped = false;
      schedule(0);
    },
    stop: async () => {
      stopped = true;
      cancelTimer?.();
      cancelTimer = null;
      if (current !== null) await current;
    },
  };
}
