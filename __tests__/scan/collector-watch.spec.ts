import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { HeartbeatSchema, recordHeartbeat } from '@desk/domain/collector.ts';
import { updateErrorSource } from '@desk/domain/error-sources.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import type { WatchTimer } from '@desk/resources/watch-timer.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { type CollectorWatch, createCollectorWatch } from '@desk/scan/collector-watch.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { type LoggedLine, recordingLog } from '@tests/fixtures/log.ts';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { createTestDatabase, type ErrorSourceOptions, insertErrorSource, resolveAuthDeps } from '@tests/foundation.ts';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';

const START = '2026-11-22T10:00:00Z';
const MINUTE_MS = 60_000;
const INTERVAL_MS = MINUTE_MS;

type Reading = { source: 'logs' | 'traces'; watermarkAgeMin: number | null; failures: number };

type ManualTimer = { timer: WatchTimer; pending: { ms: number; run: () => void }[] };

function manualTimer(): ManualTimer {
  const pending: { ms: number; run: () => void }[] = [];
  return {
    pending,
    timer: {
      after: (ms, run) => {
        const remove = () => {
          const index = pending.indexOf(entry);
          if (index >= 0) pending.splice(index, 1);
        };
        const entry = {
          ms,
          run: () => {
            remove();
            run();
          },
        };
        pending.push(entry);
        return remove;
      },
    },
  };
}

type Harness = {
  clock: MutableClock;
  lines: LoggedLine[];
  watch: CollectorWatch;
  startDesk(): CollectorWatch;
  timers: ManualTimer;
  addErrorSource(key: string, options?: ErrorSourceOptions): Promise<void>;
  beat(key: string, options?: { intervalMs?: number; sources?: Reading[] }): Promise<void>;
  setEnabled(key: string, enabled: boolean): Promise<void>;
  disableByPatch(key: string): Promise<void>;
  breakTable(): Promise<void>;
  restoreTable(): Promise<void>;
};

async function withWatch(run: (harness: Harness) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const clock = mutableClock(auth.clock, auth.clock.parseIso(START));
    const deps = { ...auth, clock, access: SYSTEM_ACCESS };
    const recorded = recordingLog();
    const timers = manualTimer();
    const watch = createCollectorWatch(
      { db: deps.db, clock, log: recorded.log, timer: timers.timer, sourceKinds: SOURCE_KINDS },
      { intervalMs: INTERVAL_MS },
    );
    await run({
      clock,
      lines: recorded.lines,
      watch,
      startDesk: () =>
        createCollectorWatch(
          { db: deps.db, clock, log: recorded.log, timer: timers.timer, sourceKinds: SOURCE_KINDS },
          { intervalMs: INTERVAL_MS, observedSinceMs: clock.nowMs() },
        ),
      timers,
      addErrorSource: async (key, options = {}) => {
        await insertErrorSource(deps, key, { environmentTag: 'development', payload: 'redacted', ...options });
      },
      beat: async (key, options = {}) => {
        const sources = (options.sources ?? []).map((reading) => ({
          source: reading.source,
          watermarkAt:
            reading.watermarkAgeMin === null
              ? null
              : clock
                  .now()
                  .subtract({ milliseconds: reading.watermarkAgeMin * MINUTE_MS })
                  .toString(),
          failures: reading.failures,
          lastError: reading.failures > 0 ? 'victoria_network_error' : null,
        }));
        const result = await recordHeartbeat(deps, {
          errorSourceKey: key,
          actor: 'test',
          heartbeat: HeartbeatSchema.parse({
            errorSourceKey: key,
            collectorVersion: '1.117.0',
            environmentTag: 'development',
            payload: 'redacted',
            intervalMs: options.intervalMs ?? INTERVAL_MS,
            sources,
          }),
        });
        expect(result).toEqual({ status: 'ok', privacy: 'standard' });
      },
      setEnabled: async (key, enabled) => {
        await deps.db.update(errorSources).set({ enabled }).where(eq(errorSources.key, key));
      },
      disableByPatch: async (key) => {
        const result = await updateErrorSource(deps, {
          project: 'DESK',
          key,
          revision: 1,
          patch: { enabled: false },
          actor: 'alice',
        });
        expect(result.status).toBe('updated');
      },
      breakTable: async () => {
        await deps.db.execute(sql`alter table collector_states rename to collector_states_gone`);
      },
      restoreTable: async () => {
        await deps.db.execute(sql`alter table collector_states_gone rename to collector_states`);
      },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

function codes(lines: readonly LoggedLine[]): [string, unknown, unknown][] {
  return lines.map((line) => [line.level, line.attributes?.code ?? line.msg, line.attributes?.errorSourceKey]);
}

describe('collector watch: silence', () => {
  test.concurrent(
    'logs collector_silent once per episode, also for an error source that never sent a heartbeat, and info when heard again',
    async () => {
      await withWatch(async ({ clock, lines, watch, addErrorSource, beat }) => {
        await addErrorSource('never-heard');
        await addErrorSource('quiet-later');
        await beat('quiet-later');

        clock.advance(15 * MINUTE_MS);
        await watch.tick();
        expect(lines).toEqual([]);

        clock.advance(1);
        await watch.tick();
        expect(lines).toEqual([
          {
            level: 'error',
            msg: 'desk collector is silent',
            attributes: {
              'error.source': 'collector.watch',
              code: 'collector_silent',
              errorSourceKey: 'never-heard',
              silentAfterMs: 15 * MINUTE_MS,
              lastSeenAt: null,
            },
          },
          {
            level: 'error',
            msg: 'desk collector is silent',
            attributes: {
              'error.source': 'collector.watch',
              code: 'collector_silent',
              errorSourceKey: 'quiet-later',
              silentAfterMs: 15 * MINUTE_MS,
              lastSeenAt: '2026-11-22T10:00:00Z',
            },
          },
        ]);

        lines.length = 0;
        clock.advance(30 * MINUTE_MS);
        await watch.tick();
        await watch.tick();
        expect(lines).toEqual([]);

        await beat('quiet-later');
        await watch.tick();
        expect(lines).toEqual([
          { level: 'info', msg: 'desk collector is heard again', attributes: { errorSourceKey: 'quiet-later' } },
        ]);

        lines.length = 0;
        clock.advance(16 * MINUTE_MS);
        await watch.tick();
        expect(codes(lines)).toEqual([['error', 'collector_silent', 'quiet-later']]);
      });
    },
  );

  test.concurrent(
    'the threshold follows the reported interval: ten intervals when that is longer than 15 minutes',
    async () => {
      await withWatch(async ({ clock, lines, watch, addErrorSource, beat }) => {
        await addErrorSource('slow');
        await beat('slow', { intervalMs: 3 * MINUTE_MS });

        clock.advance(30 * MINUTE_MS);
        await watch.tick();
        expect(lines).toEqual([]);

        clock.advance(1);
        await watch.tick();
        expect(lines).toMatchObject([{ attributes: { code: 'collector_silent', silentAfterMs: 30 * MINUTE_MS } }]);
      });
    },
  );

  test.concurrent(
    'a desk that starts after a long outage does not report a collector silent until the threshold has passed since its own start',
    async () => {
      await withWatch(async ({ clock, lines, addErrorSource, beat, startDesk }) => {
        await addErrorSource('heard-once');
        await addErrorSource('never-heard');
        await beat('heard-once');

        clock.advance(3 * 60 * MINUTE_MS);
        const restarted = startDesk();
        await restarted.tick();
        expect(lines).toEqual([]);

        clock.advance(15 * MINUTE_MS);
        await restarted.tick();
        expect(lines).toEqual([]);

        clock.advance(1);
        await restarted.tick();
        expect(codes(lines)).toEqual([
          ['error', 'collector_silent', 'heard-once'],
          ['error', 'collector_silent', 'never-heard'],
        ]);
      });
    },
  );

  test.concurrent('a heartbeat after a restart counts from the heartbeat, not from the start', async () => {
    await withWatch(async ({ clock, lines, addErrorSource, beat, startDesk }) => {
      await addErrorSource('staging');
      clock.advance(3 * 60 * MINUTE_MS);
      const restarted = startDesk();
      clock.advance(10 * MINUTE_MS);
      await beat('staging');

      clock.advance(15 * MINUTE_MS);
      await restarted.tick();
      expect(lines).toEqual([]);

      clock.advance(1);
      await restarted.tick();
      expect(codes(lines)).toEqual([['error', 'collector_silent', 'staging']]);
    });
  });

  test.concurrent('watches only enabled collector error sources', async () => {
    await withWatch(async ({ clock, lines, watch, addErrorSource, setEnabled }) => {
      await addErrorSource('off');
      await setEnabled('off', false);
      await addErrorSource('watched');

      clock.advance(20 * MINUTE_MS);
      await watch.tick();

      expect(codes(lines)).toEqual([['error', 'collector_silent', 'watched']]);
    });
  });

  test.concurrent(
    'a collector error source disabled at runtime stays unwatched after a desk restart, and a silent enabled one is still reported',
    async () => {
      await withWatch(async ({ clock, lines, beat, startDesk, addErrorSource, disableByPatch }) => {
        await addErrorSource('retired');
        await addErrorSource('live-silent');
        await beat('retired');
        await disableByPatch('retired');
        clock.advance(3 * 60 * MINUTE_MS);

        const restarted = startDesk();
        clock.advance(15 * MINUTE_MS);
        await restarted.tick();
        expect(lines).toEqual([]);

        clock.advance(1);
        await restarted.tick();
        expect(codes(lines)).toEqual([['error', 'collector_silent', 'live-silent']]);
      });
    },
  );
});

describe('collector watch: failing sources', () => {
  test.concurrent(
    'logs collector_source_failing once per episode for reported failures, info on recovery',
    async () => {
      await withWatch(async ({ lines, watch, addErrorSource, beat }) => {
        await addErrorSource('staging');

        await beat('staging', { sources: [{ source: 'logs', watermarkAgeMin: 1, failures: 2 }] });
        await watch.tick();
        expect(lines).toEqual([]);

        await beat('staging', {
          sources: [
            { source: 'logs', watermarkAgeMin: 1, failures: 3 },
            { source: 'traces', watermarkAgeMin: 1, failures: 0 },
          ],
        });
        await watch.tick();
        await watch.tick();
        expect(lines).toEqual([
          {
            level: 'error',
            msg: 'desk collector source is failing',
            attributes: {
              'error.source': 'collector.watch',
              code: 'collector_source_failing',
              errorSourceKey: 'staging',
              source: 'logs',
              failures: 3,
              stale: false,
            },
          },
        ]);

        lines.length = 0;
        await beat('staging', {
          sources: [
            { source: 'logs', watermarkAgeMin: 1, failures: 4 },
            { source: 'traces', watermarkAgeMin: 1, failures: 5 },
          ],
        });
        await watch.tick();
        expect(lines.map((line) => [line.level, line.attributes?.source])).toEqual([['error', 'traces']]);

        lines.length = 0;
        await beat('staging', {
          sources: [
            { source: 'logs', watermarkAgeMin: 1, failures: 0 },
            { source: 'traces', watermarkAgeMin: 1, failures: 5 },
          ],
        });
        await watch.tick();
        expect(lines).toEqual([
          {
            level: 'info',
            msg: 'desk collector source recovered',
            attributes: { errorSourceKey: 'staging', source: 'logs' },
          },
        ]);
      });
    },
  );

  test.concurrent('logs collector_source_failing for a watermark older than the threshold', async () => {
    await withWatch(async ({ lines, watch, addErrorSource, beat }) => {
      await addErrorSource('staging');

      await beat('staging', { sources: [{ source: 'logs', watermarkAgeMin: 15, failures: 0 }] });
      await watch.tick();
      expect(lines).toEqual([]);

      await beat('staging', { sources: [{ source: 'logs', watermarkAgeMin: 16, failures: 0 }] });
      await watch.tick();
      await watch.tick();
      expect(lines).toEqual([
        {
          level: 'error',
          msg: 'desk collector source is failing',
          attributes: {
            'error.source': 'collector.watch',
            code: 'collector_source_failing',
            errorSourceKey: 'staging',
            source: 'logs',
            failures: 0,
            stale: true,
          },
        },
      ]);
    });
  });

  test.concurrent(
    'a desk restarted after its collector stopped files no source alert for time it did not run, then only collector_silent',
    async () => {
      await withWatch(async ({ clock, lines, addErrorSource, beat, startDesk }) => {
        await addErrorSource('production');
        await beat('production', {
          sources: [
            { source: 'logs', watermarkAgeMin: 0, failures: 0 },
            { source: 'traces', watermarkAgeMin: 0, failures: 0 },
          ],
        });

        clock.advance(6 * MINUTE_MS);
        const restarted = startDesk();
        clock.advance(10 * MINUTE_MS);
        await restarted.tick();
        expect(lines).toEqual([]);

        clock.advance(5 * MINUTE_MS);
        await restarted.tick();
        expect(lines).toEqual([]);

        clock.advance(1);
        await restarted.tick();
        await restarted.tick();
        expect(codes(lines)).toEqual([['error', 'collector_silent', 'production']]);
      });
    },
  );

  test.concurrent(
    'a collector that keeps reporting the same old watermark is failing once the desk has listened longer than the threshold',
    async () => {
      await withWatch(async ({ clock, lines, addErrorSource, beat, startDesk }) => {
        await addErrorSource('production');
        clock.advance(6 * MINUTE_MS);
        const restarted = startDesk();

        clock.advance(14 * MINUTE_MS);
        await beat('production', { sources: [{ source: 'logs', watermarkAgeMin: 20, failures: 0 }] });
        await restarted.tick();
        expect(lines).toEqual([]);

        clock.advance(2 * MINUTE_MS);
        await beat('production', { sources: [{ source: 'logs', watermarkAgeMin: 22, failures: 0 }] });
        await restarted.tick();
        expect(lines).toMatchObject([
          { level: 'error', attributes: { code: 'collector_source_failing', source: 'logs', stale: true } },
        ]);
      });
    },
  );

  test.concurrent(
    'a silent collector files only collector_silent, and a standing source episode is not repeated when it returns',
    async () => {
      await withWatch(async ({ clock, lines, watch, addErrorSource, beat }) => {
        await addErrorSource('staging');
        await addErrorSource('steady');
        await beat('staging', { sources: [{ source: 'logs', watermarkAgeMin: 1, failures: 3 }] });
        await beat('steady', { sources: [{ source: 'logs', watermarkAgeMin: 1, failures: 0 }] });
        await watch.tick();
        expect(codes(lines)).toEqual([['error', 'collector_source_failing', 'staging']]);

        lines.length = 0;
        clock.advance(20 * MINUTE_MS);
        await watch.tick();
        expect(codes(lines)).toEqual([
          ['error', 'collector_silent', 'staging'],
          ['error', 'collector_silent', 'steady'],
        ]);

        lines.length = 0;
        await beat('staging', { sources: [{ source: 'logs', watermarkAgeMin: 1, failures: 3 }] });
        await beat('steady', { sources: [{ source: 'logs', watermarkAgeMin: 1, failures: 0 }] });
        await watch.tick();
        expect(codes(lines)).toEqual([
          ['info', 'desk collector is heard again', 'staging'],
          ['info', 'desk collector is heard again', 'steady'],
        ]);
      });
    },
  );
});

describe('collector watch: loop', () => {
  test.concurrent('the first tick comes one interval after start, each tick re-arms it, stop cancels it', async () => {
    await withWatch(async ({ clock, lines, watch, timers, addErrorSource }) => {
      await addErrorSource('staging');
      clock.advance(20 * MINUTE_MS);

      watch.start();
      expect(timers.pending.map((entry) => entry.ms)).toEqual([INTERVAL_MS]);
      expect(lines).toEqual([]);

      timers.pending[0]?.run();
      await vi.waitFor(() => expect(codes(lines)).toEqual([['error', 'collector_silent', 'staging']]));
      await vi.waitFor(() => expect(timers.pending.map((entry) => entry.ms)).toEqual([INTERVAL_MS]));

      await watch.stop();
      expect(timers.pending).toEqual([]);
    });
  });

  test.concurrent('the third failed read in a row logs one coded error, and the next good read ends it', async () => {
    await withWatch(async ({ clock, lines, watch, timers, addErrorSource, breakTable, restoreTable }) => {
      await addErrorSource('staging');
      clock.advance(20 * MINUTE_MS);
      await breakTable();

      for (let tick = 0; tick < 4; tick += 1) await watch.tick();
      const cause = { 'exception.type': expect.any(String), dbCode: '42P01' };
      const retry = (failures: number) => ({
        level: 'warn',
        msg: 'desk collector watch could not read error sources, will retry',
        attributes: { failures, ...cause },
      });
      expect(lines).toEqual([
        retry(1),
        retry(2),
        {
          level: 'error',
          msg: 'desk collector watch could not read error sources',
          attributes: {
            'error.source': 'collector.watch',
            code: 'collector_watch_read_failed',
            failures: 3,
            ...cause,
          },
        },
      ]);

      await restoreTable();
      lines.length = 0;
      watch.start();
      timers.pending[0]?.run();
      await vi.waitFor(() =>
        expect(codes(lines)).toEqual([
          ['info', 'desk collector watch reads error sources again', undefined],
          ['error', 'collector_silent', 'staging'],
        ]),
      );
      await watch.stop();
    });
  });

  test.concurrent('failed reads with a good read between them are warnings only', async () => {
    await withWatch(async ({ lines, watch, addErrorSource, breakTable, restoreTable }) => {
      await addErrorSource('staging');
      const failOnce = async () => {
        await breakTable();
        await watch.tick();
        await restoreTable();
        await watch.tick();
      };

      await failOnce();
      await failOnce();
      await failOnce();

      expect(lines.map((line) => [line.level, line.attributes?.failures])).toEqual([
        ['warn', 1],
        ['warn', 1],
        ['warn', 1],
      ]);
    });
  });
});
