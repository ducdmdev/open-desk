import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { closeUntrackedTicket, listUntrackedInLifecycle } from '@desk/domain/release-tracking-close.ts';
import { SYSTEM_JOB_ACTOR, type TicketPorts } from '@desk/domain/ticket-context.ts';
import type { WatchTimer } from '@desk/resources/watch-timer.ts';
import type { LogUtility } from '@desk/utilities/log.ts';

export const TRACKING_SWEEP_INTERVAL_MS = 300_000;
export const TRACKING_SWEEP_BATCH = 100;

export type TrackingSweepDeps = TicketPorts & { log: LogUtility; timer: WatchTimer };
export type TrackingSweepOptions = { intervalMs: number; batchSize: number };

export type TrackingSweep = {
  start(): void;
  stop(): Promise<void>;
  tick(): Promise<void>;
};

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'non-error thrown';
}

export function createTrackingSweep(ports: TrackingSweepDeps, options: TrackingSweepOptions): TrackingSweep {
  const deps = { ...ports, access: SYSTEM_ACCESS };
  const failing = new Set<string>();
  let afterId = '';
  let current: Promise<void> | null = null;
  let cancelTimer: (() => void) | null = null;
  let stopped = true;

  const sweepOne = async (ticket: { id: string; key: string }): Promise<void> => {
    try {
      await closeUntrackedTicket(deps, { ticketId: ticket.id, actor: SYSTEM_JOB_ACTOR });
      failing.delete(ticket.key);
    } catch (error) {
      if (failing.has(ticket.key)) return;
      failing.add(ticket.key);
      deps.log.error('desk tracking sweep could not close an untracked ticket', {
        'error.source': 'release.tracking-sweep',
        'exception.type': errorName(error),
        ticketKey: ticket.key,
      });
    }
  };

  const inspect = async (): Promise<void> => {
    let page: Awaited<ReturnType<typeof listUntrackedInLifecycle>>;
    try {
      page = await listUntrackedInLifecycle(deps.db, deps.access, { afterId, limit: options.batchSize });
    } catch (error) {
      deps.log.error('desk tracking sweep could not read untracked tickets', {
        'error.source': 'release.tracking-sweep',
        'exception.type': errorName(error),
      });
      return;
    }
    for (const ticket of page) await sweepOne(ticket);
    const last = page.at(-1);
    afterId = page.length < options.batchSize || last === undefined ? '' : last.id;
  };

  const tick = (): Promise<void> => {
    if (current !== null) return current;
    const run = inspect().finally(() => {
      current = null;
    });
    current = run;
    return run;
  };

  const schedule = (): void => {
    if (stopped) return;
    cancelTimer = deps.timer.after(options.intervalMs, () => {
      cancelTimer = null;
      void tick().then(schedule);
    });
  };

  return {
    tick,
    start: () => {
      stopped = false;
      schedule();
    },
    stop: async () => {
      stopped = true;
      cancelTimer?.();
      cancelTimer = null;
      if (current !== null) await current;
    },
  };
}
