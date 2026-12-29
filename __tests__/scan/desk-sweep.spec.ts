import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { CANONICAL_FIELD } from '@desk/domain/canonical-tickets.ts';
import type { WatchTimer } from '@desk/resources/watch-timer.ts';
import { type AgentRunSweepPort, createDeskSweep } from '@desk/scan/desk-sweep.ts';
import { logCaptures, spanCaptures, traceIds } from '@tests/fixtures/correlated-events.ts';
import { githubWrites, seedHeldIssue, type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { and, eq, isNotNull, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const RECHECK_MS = 10 * 60_000;
const OPTIONS = { correlateRecheckMs: RECHECK_MS };

async function canonicalKeyOf(h: WatcherHarness, key: string): Promise<string | null> {
  const [row] = await h.db.select({ id: tickets.canonicalTicketId }).from(tickets).where(eq(tickets.key, key));
  if (row === undefined || row.id === null) return null;
  const [canonical] = await h.db.select({ key: tickets.key }).from(tickets).where(eq(tickets.id, row.id));
  return canonical?.key ?? null;
}

async function checkedAtOf(h: WatcherHarness, key: string): Promise<Date | null> {
  const [row] = await h.db.select({ at: tickets.correlationCheckedAt }).from(tickets).where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row.at;
}

async function checkedCount(h: WatcherHarness): Promise<number> {
  const rows = await h.db.select({ id: tickets.id }).from(tickets).where(isNotNull(tickets.correlationCheckedAt));
  return rows.length;
}

type Pair = { service: string; prefix: string };

async function ingestPair(h: WatcherHarness, pair: Pair, traces = 1): Promise<void> {
  const ids = traceIds(pair.prefix, traces);
  await h.ingest([...logCaptures(ids, { service: pair.service }), ...spanCaptures(ids, { service: pair.service })]);
}

async function shareMoreTraces(h: WatcherHarness, pair: Pair): Promise<void> {
  const more = traceIds(`${pair.prefix}f`, 3);
  await h.ingest([...logCaptures(more, { service: pair.service }), ...spanCaptures(more, { service: pair.service })]);
}

async function noGithubTraffic(h: WatcherHarness): Promise<void> {
  expect(h.fake.calls).toEqual([]);
  expect(h.kiosk.calls).toEqual([]);
  expect(await h.db.select().from(issuePublications)).toEqual([]);
}

const BACKEND: Pair = { service: 'shop-backend', prefix: 'a' };
const WORKER: Pair = { service: 'shop-worker', prefix: 'c' };

describe('the correlation pass of the desk sweep groups tickets that have no issue', () => {
  test.concurrent(
    'a log ticket and a span ticket of one failure are grouped by one tick, stamped as checked, with no GitHub call',
    async () => {
      await withWatcher(async (h) => {
        await ingestPair(h, BACKEND, 4);
        const sweep = h.deskSweep({ options: OPTIONS });
        expect(await canonicalKeyOf(h, 'DESK-1')).toBeNull();
        expect(await checkedAtOf(h, 'DESK-1')).toBeNull();

        await sweep.tick();

        expect(await canonicalKeyOf(h, 'DESK-1')).toBe('DESK-2');
        expect(await canonicalKeyOf(h, 'DESK-2')).toBeNull();
        expect(await checkedAtOf(h, 'DESK-1')).toEqual(h.clock.nowDate());
        expect(await checkedAtOf(h, 'DESK-2')).toEqual(h.clock.nowDate());
        const [attached] = await h.db
          .select({ to: ticketHistory.toValue })
          .from(ticketHistory)
          .where(and(eq(ticketHistory.field, CANONICAL_FIELD), eq(ticketHistory.actorKind, 'system')));
        expect(attached?.to).toMatchObject({
          ticket: 'DESK-2',
          reason: 'trace-correlation: 4 shared traces, 100% overlap',
        });
        expect(
          h.logs.filter((line) => line.msg === 'desk tickets grouped under a canonical ticket by trace correlation'),
        ).not.toEqual([]);
        await noGithubTraffic(h);
      });
    },
  );

  test.concurrent('a pair below the overlap threshold is left alone, though both tickets are stamped', async () => {
    await withWatcher(async (h) => {
      await ingestPair(h, BACKEND);
      const sweep = h.deskSweep({ options: OPTIONS });

      await sweep.tick();

      expect(await canonicalKeyOf(h, 'DESK-1')).toBeNull();
      expect(await canonicalKeyOf(h, 'DESK-2')).toBeNull();
      expect(await checkedCount(h)).toBe(2);
      await noGithubTraffic(h);
    });
  });

  test.concurrent('a log and a span of different services are left alone', async () => {
    await withWatcher(async (h) => {
      const ids = traceIds('a', 4);
      await h.ingest([...logCaptures(ids, { service: 'shop-frontend' }), ...spanCaptures(ids)]);

      await h.deskSweep({ options: OPTIONS }).tick();

      expect(await canonicalKeyOf(h, 'DESK-1')).toBeNull();
      expect(await canonicalKeyOf(h, 'DESK-2')).toBeNull();
    });
  });

  test.concurrent('a ticket that holds an issue is grouped like any other, and its issue is not touched', async () => {
    await withWatcher(async (h) => {
      await ingestPair(h, BACKEND, 4);
      const first = await seedHeldIssue(h, 'DESK-1');
      const second = await seedHeldIssue(h, 'DESK-2');

      await h.deskSweep({ options: OPTIONS }).tick();

      expect(await canonicalKeyOf(h, 'DESK-1')).toBe('DESK-2');
      expect(githubWrites(h)).toEqual([]);
      for (const issue of [first, second]) {
        expect(h.fake.issues.get(issue.number)).toMatchObject({ state: 'open', comments: [] });
      }
      expect(h.fake.calls).toEqual([]);
    });
  });

  test.concurrent('maxCorrelatePerTick caps the tickets one tick checks', async () => {
    await withWatcher(async (h) => {
      await ingestPair(h, BACKEND, 4);
      await ingestPair(h, WORKER, 4);
      const sweep = h.deskSweep({ options: { ...OPTIONS, maxCorrelatePerTick: 1 } });
      const groupedPairs = async () =>
        [await canonicalKeyOf(h, 'DESK-1'), await canonicalKeyOf(h, 'DESK-3')].filter((key) => key !== null).length;

      await sweep.tick();
      expect(await checkedCount(h)).toBe(1);
      expect(await groupedPairs()).toBe(1);

      await sweep.tick();
      expect(await checkedCount(h)).toBe(2);
      expect(await groupedPairs()).toBe(1);

      await sweep.tick();
      await sweep.tick();
      expect(await checkedCount(h)).toBe(4);
      expect(await canonicalKeyOf(h, 'DESK-1')).toBe('DESK-2');
      expect(await canonicalKeyOf(h, 'DESK-3')).toBe('DESK-4');
    });
  });

  test.concurrent('maxCorrelatePerTick 0 turns the pass off: nothing is grouped or stamped', async () => {
    await withWatcher(async (h) => {
      await ingestPair(h, BACKEND, 4);
      const sweep = h.deskSweep({ options: { ...OPTIONS, maxCorrelatePerTick: 0 } });

      await sweep.tick();
      h.clock.advance(RECHECK_MS * 2);
      await sweep.tick();

      expect(await canonicalKeyOf(h, 'DESK-1')).toBeNull();
      expect(await checkedCount(h)).toBe(0);
    });
  });

  test.concurrent('a ticket is not checked again before its interval has passed', async () => {
    await withWatcher(async (h) => {
      await ingestPair(h, BACKEND);
      const sweep = h.deskSweep({ options: OPTIONS });
      await sweep.tick();
      expect(await canonicalKeyOf(h, 'DESK-1')).toBeNull();
      const checked = await checkedAtOf(h, 'DESK-1');
      expect(checked).toEqual(h.clock.nowDate());

      await shareMoreTraces(h, BACKEND);
      h.clock.advance(RECHECK_MS / 2);
      await sweep.tick();
      expect(await canonicalKeyOf(h, 'DESK-1')).toBeNull();
      expect(await checkedAtOf(h, 'DESK-1')).toEqual(checked);

      h.clock.advance(RECHECK_MS);
      await sweep.tick();
      expect(await canonicalKeyOf(h, 'DESK-1')).toBe('DESK-2');
      expect(await checkedAtOf(h, 'DESK-1')).toEqual(h.clock.nowDate());
    });
  });

  test.concurrent('a grouped ticket and a ticket mirrored from GitHub are never candidates', async () => {
    await withWatcher(async (h) => {
      await ingestPair(h, BACKEND, 4);
      const sweep = h.deskSweep({ options: OPTIONS });
      await sweep.tick();
      expect(await canonicalKeyOf(h, 'DESK-1')).toBe('DESK-2');
      const grouped = await checkedAtOf(h, 'DESK-1');
      h.fake.seedIssue({ title: 'Reported by a person', body: 'Something broke.', labels: ['bug'] });
      await h.mirror().pass();

      h.clock.advance(RECHECK_MS * 2);
      await sweep.tick();

      expect(await checkedAtOf(h, 'DESK-1')).toEqual(grouped);
      const [mirrored] = await h.db.select({ source: tickets.source }).from(tickets).where(eq(tickets.key, 'DESK-3'));
      expect(mirrored?.source).toBe('github');
      expect(await checkedAtOf(h, 'DESK-3')).toBeNull();
    });
  });

  test.concurrent('the sweep needs no GitHub and still groups', async () => {
    await withWatcher(async (h) => {
      await ingestPair(h, BACKEND, 4);

      await h.deskSweep({ options: OPTIONS }).tick();

      expect(await canonicalKeyOf(h, 'DESK-1')).toBe('DESK-2');
      await noGithubTraffic(h);
    });
  });

  test.concurrent(
    'the sweep is independent of the issue watcher: it groups while GitHub rate limits the installation',
    async () => {
      await withWatcher(async (h) => {
        h.fake.rateLimitOwner('acme', 600);
        const watcher = h.watcher({ mirror: h.mirror(), options: { mirrorIntervalMs: 1_000 } });
        await watcher.tick();
        const asked = h.fake.calls.length;

        await ingestPair(h, BACKEND, 4);
        h.clock.advance(5_000);
        await h.deskSweep({ options: OPTIONS }).tick();

        expect(await canonicalKeyOf(h, 'DESK-1')).toBe('DESK-2');
        expect(h.fake.calls).toHaveLength(asked);
      });
    },
  );

  test.concurrent('a sweep of runs that throws is one error line, and the correlation pass still runs', async () => {
    await withWatcher(async (h) => {
      await ingestPair(h, BACKEND, 4);
      const swept: string[] = [];
      const sweep = h.deskSweep({
        options: OPTIONS,
        agentRunSweep: {
          sweep: async () => {
            swept.push('sweep');
            throw new Error('boom');
          },
        },
      });

      await sweep.tick();

      expect(swept).toEqual(['sweep']);
      expect(await canonicalKeyOf(h, 'DESK-1')).toBe('DESK-2');
      expect(h.logs.filter((line) => line.level === 'error')).toEqual([
        {
          level: 'error',
          msg: 'AI agent run sweep threw',
          attributes: expect.objectContaining({ 'error.source': 'agent.run', 'exception.type': 'Error' }),
        },
      ]);
    });
  });

  test.concurrent(
    'a failed read of the candidates is one error line with the database code, never the text',
    async () => {
      await withWatcher(async (h) => {
        await ingestPair(h, BACKEND, 4);
        await h.db.execute(sql`ALTER TABLE fingerprints RENAME TO fingerprints_gone`);

        await h.deskSweep({ options: OPTIONS }).tick();
        await h.db.execute(sql`ALTER TABLE fingerprints_gone RENAME TO fingerprints`);

        expect(h.logs.filter((line) => line.level === 'error')).toEqual([
          {
            level: 'error',
            msg: 'desk trace correlation pass failed',
            attributes: expect.objectContaining({
              'error.source': 'tickets.correlation',
              'exception.type': expect.any(String),
              dbCode: '42P01',
            }),
          },
        ]);
        await h.deskSweep({ options: OPTIONS }).tick();
        expect(await canonicalKeyOf(h, 'DESK-1')).toBe('DESK-2');
      });
    },
  );

  test.concurrent('a pair of the kiosk service is grouped like any other', async () => {
    await withWatcher(async (h) => {
      await ingestPair(h, { service: 'kiosk', prefix: 'a' }, 4);

      await h.deskSweep({ options: OPTIONS }).tick();

      expect(await canonicalKeyOf(h, 'DESK-1')).toBe('DESK-2');
      await noGithubTraffic(h);
    });
  });
});

describe('time correlation by the desk sweep', () => {
  test.concurrent(
    'a traceless log ticket is grouped under the coincident span ticket by the periodic sweep',
    async () => {
      await withWatcher(async (h) => {
        const ids = traceIds('a', 5);
        await h.ingest(logCaptures(ids, { traceId: null, spanId: null }));
        await h.ingest(spanCaptures(ids));

        await h.deskSweep({ options: OPTIONS }).tick();

        expect(await canonicalKeyOf(h, 'DESK-1')).toBe('DESK-2');
        const [attached] = await h.db
          .select({ to: ticketHistory.toValue })
          .from(ticketHistory)
          .where(eq(ticketHistory.field, CANONICAL_FIELD));
        expect(attached?.to).toMatchObject({ reason: expect.stringMatching(/^time-correlation:/) });
        await noGithubTraffic(h);
      });
    },
  );
});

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

function counting(): { port: AgentRunSweepPort; sweeps: () => number } {
  let sweeps = 0;
  return {
    sweeps: () => sweeps,
    port: {
      sweep: async () => {
        sweeps += 1;
        return { ticketRuns: 0 };
      },
    },
  };
}

type LoopOptions = { maxCorrelatePerTick?: number };

function loopOf(h: WatcherHarness, counted: ReturnType<typeof counting>, timer: WatchTimer, options: LoopOptions = {}) {
  return createDeskSweep(
    { db: h.db, clock: h.clock, ids: h.ids, log: h.log, timer, agentRunSweep: counted.port },
    { intervalMs: 60_000, maxCorrelatePerTick: options.maxCorrelatePerTick ?? 20, correlateRecheckMs: RECHECK_MS },
  );
}

describe('the desk sweep loop', () => {
  test.concurrent('settles abandoned agent runs once per tick, whatever the GitHub configuration', async () => {
    await withWatcher(async (h) => {
      const counted = counting();
      const sweep = loopOf(h, counted, manualTimer().timer);

      await sweep.tick();
      await sweep.tick();

      expect(counted.sweeps()).toBe(2);
      expect(h.fake.calls).toEqual([]);
    });
  });

  test.concurrent('two ticks that overlap share one run', async () => {
    await withWatcher(async (h) => {
      const counted = counting();
      const sweep = loopOf(h, counted, manualTimer().timer);

      await Promise.all([sweep.tick(), sweep.tick()]);

      expect(counted.sweeps()).toBe(1);
    });
  });

  test.concurrent('starts at once, repeats after each interval and stops with nothing left on the timer', async () => {
    await withWatcher(async (h) => {
      const counted = counting();
      const timers = manualTimer();
      const sweep = loopOf(h, counted, timers.timer);

      sweep.start();
      expect(timers.pending.map((entry) => entry.ms)).toEqual([0]);
      timers.pending[0]?.run();
      await sweep.tick();
      expect(counted.sweeps()).toBe(1);
      expect(timers.pending.map((entry) => entry.ms)).toEqual([60_000]);

      await sweep.stop();

      expect(timers.pending).toEqual([]);
    });
  });

  test.concurrent('maxCorrelatePerTick 0 leaves the correlation off and the sweep of runs on', async () => {
    await withWatcher(async (h) => {
      const counted = counting();
      await ingestPair(h, BACKEND, 4);
      const sweep = loopOf(h, counted, manualTimer().timer, { maxCorrelatePerTick: 0 });

      await sweep.tick();

      expect(counted.sweeps()).toBe(1);
      expect(await checkedCount(h)).toBe(0);
    });
  });
});
