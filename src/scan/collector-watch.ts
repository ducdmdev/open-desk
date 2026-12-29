import { listWatchedCollectors, type WatchedCollector } from '@desk/domain/collector.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import type { SourceKind } from '@desk/domain/source-kinds.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import type { WatchTimer } from '@desk/resources/watch-timer.ts';
import { causeCode } from '@desk/utilities/cause-code.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { LogUtility } from '@desk/utilities/log.ts';

export const COLLECTOR_WATCH_INTERVAL_MS = 60_000;
const READ_FAILURES_BEFORE_ERROR = 3;

export type CollectorWatchDeps = {
  db: DbExecutor;
  clock: DateUtility;
  log: LogUtility;
  timer: WatchTimer;
  sourceKinds: readonly SourceKind[];
};
export type CollectorWatchOptions = { intervalMs: number; observedSinceMs?: number };

export type CollectorWatch = {
  start(): void;
  stop(): Promise<void>;
  tick(): Promise<void>;
};

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'non-error thrown';
}

export function createCollectorWatch(deps: CollectorWatchDeps, options: CollectorWatchOptions): CollectorWatch {
  const open = new Set<string>();
  let current: Promise<void> | null = null;
  let cancelTimer: (() => void) | null = null;
  let stopped = true;
  let readFailures = 0;

  const flip = (episode: string, active: boolean): 'opened' | 'closed' | null => {
    if (active) {
      if (open.has(episode)) return null;
      open.add(episode);
      return 'opened';
    }
    return open.delete(episode) ? 'closed' : null;
  };

  const judgeSilence = ({ key, verdict, lastSeenAt }: WatchedCollector): void => {
    const change = flip(`silent:${key}`, verdict.silent);
    if (change === 'opened') {
      deps.log.error('desk collector is silent', {
        'error.source': 'collector.watch',
        code: 'collector_silent',
        errorSourceKey: key,
        silentAfterMs: verdict.silentAfterMs,
        lastSeenAt,
      });
    }
    if (change === 'closed') deps.log.info('desk collector is heard again', { errorSourceKey: key });
  };

  const judgeSources = ({ key, verdict }: WatchedCollector): void => {
    if (verdict.silent) return;
    const prefix = `source:${key}:`;
    const reported = verdict.sources.map((candidate) => candidate.source);
    const failing = [...open]
      .filter((episode) => episode.startsWith(prefix))
      .map((episode) => episode.slice(prefix.length));
    for (const source of new Set([...reported, ...failing])) {
      const entry = verdict.sources.find((candidate) => candidate.source === source);
      const change = flip(`source:${key}:${source}`, entry !== undefined && !entry.healthy);
      if (change === 'opened' && entry !== undefined) {
        deps.log.error('desk collector source is failing', {
          'error.source': 'collector.watch',
          code: 'collector_source_failing',
          errorSourceKey: key,
          source,
          failures: entry.failures,
          stale: entry.stale,
        });
      }
      if (change === 'closed') deps.log.info('desk collector source recovered', { errorSourceKey: key, source });
    }
  };

  const readFailed = (error: unknown): void => {
    readFailures += 1;
    if (readFailures > READ_FAILURES_BEFORE_ERROR) return;
    const dbCode = causeCode(error);
    const attributes = {
      failures: readFailures,
      'exception.type': errorName(error),
      ...(dbCode === null ? {} : { dbCode }),
    };
    if (readFailures < READ_FAILURES_BEFORE_ERROR) {
      deps.log.warn('desk collector watch could not read error sources, will retry', attributes);
      return;
    }
    deps.log.error('desk collector watch could not read error sources', {
      'error.source': 'collector.watch',
      code: 'collector_watch_read_failed',
      ...attributes,
    });
  };

  const readSucceeded = (): void => {
    if (readFailures >= READ_FAILURES_BEFORE_ERROR) deps.log.info('desk collector watch reads error sources again');
    readFailures = 0;
  };

  const inspect = async (): Promise<void> => {
    let collectors: WatchedCollector[];
    try {
      collectors = await listWatchedCollectors({
        ...deps,
        access: SYSTEM_ACCESS,
        ...(options.observedSinceMs === undefined ? {} : { observedSinceMs: options.observedSinceMs }),
      });
    } catch (error) {
      readFailed(error);
      return;
    }
    readSucceeded();
    for (const collector of collectors) {
      judgeSilence(collector);
      judgeSources(collector);
    }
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
