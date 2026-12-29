import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type CentralRequest,
  COLLECTOR_VERSION,
  eventsPath,
  heartbeatPath,
  INTERVAL_MS,
  type Run,
  START,
  withCollector,
} from '@tests/fixtures/collector-harness.ts';
import { describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

const SentEventsSchema = z.object({
  events: z.array(z.object({ naturalKey: z.string(), source: z.string(), service: z.string() })),
});
const AnswerSchema = z.object({ accepted: z.number(), duplicates: z.number() });

function sentEvents(request: CentralRequest): z.infer<typeof SentEventsSchema>['events'] {
  return SentEventsSchema.parse(request.body).events;
}

function sentKeys(requests: readonly CentralRequest[]): string[] {
  return requests.flatMap((request) => sentEvents(request).map((event) => event.naturalKey));
}

function errorCodes(run: Run): unknown[] {
  return run.lines.filter((line) => line.level === 'error').map((line) => line.attributes?.code);
}

const WAIT = { timeout: 20_000 };

const networkDown = async (): Promise<Response> => {
  throw new TypeError('fetch failed');
};

describe('collector end to end', () => {
  test.concurrent(
    'fixture errors become events, fingerprints and tickets on the central desk under the error source environment name',
    async () => {
      await withCollector(async (h) => {
        const seen: [string, number][] = [];
        h.intercept(async (forward, request) => {
          seen.push([request.path, h.fake.requests.length]);
          return forward();
        });
        const run = h.build();

        await run.collector.tick();

        expect(await h.counts()).toEqual({ events: 7, fingerprints: 6, tickets: 6 });
        expect(await h.environments()).toEqual({
          events: new Set(['staging']),
          fingerprints: new Set(['staging']),
          tickets: new Set(['staging']),
        });
        expect(h.requests[0]).toMatchObject({ path: heartbeatPath, status: 200, answer: { ok: true } });
        expect(seen[0]).toEqual([heartbeatPath, 0]);
        expect(seen.filter(([path]) => path === eventsPath).every(([, victoria]) => victoria > 0)).toBe(true);
        expect(h.heartbeatRequests().at(-1)?.body).toEqual({
          errorSourceKey: 'staging',
          collectorVersion: COLLECTOR_VERSION,
          environmentTag: 'development',
          payload: 'redacted',
          intervalMs: INTERVAL_MS,
          sources: [
            { source: 'logs', watermarkAt: START, failures: 0, lastError: null },
            { source: 'traces', watermarkAt: START, failures: 0, lastError: null },
          ],
        });
        expect(await run.health()).toEqual({
          status: 200,
          body: { ok: true, name: 'desk-collector', version: COLLECTOR_VERSION, scan: { healthy: true } },
        });
        expect(run.lines.filter((line) => line.level !== 'info')).toEqual([]);
      });
    },
  );

  test.concurrent('the loop is scheduled through the timer atom and stop cancels it', async () => {
    await withCollector(async (h) => {
      const run = h.build();

      run.collector.start();
      await vi.waitFor(() => expect(run.timers.pending.map((entry) => entry.ms)).toEqual([INTERVAL_MS]), WAIT);
      expect(await h.counts()).toMatchObject({ events: 7 });

      run.timers.pending[0]?.run();
      await vi.waitFor(() => expect(h.heartbeatRequests()).toHaveLength(3), WAIT);
      await vi.waitFor(() => expect(run.timers.pending).toHaveLength(1), WAIT);

      await run.collector.stop();
      expect(run.timers.pending).toEqual([]);
    });
  });
});

describe('collector handshake gate', () => {
  test.concurrent(
    'a refused handshake keeps Victoria and the events route untouched, answers 503 and logs once',
    async () => {
      await withCollector(async (h) => {
        const run = h.build({ environmentTag: 'production' });

        await run.collector.tick();
        expect(await run.health()).toMatchObject({ status: 503, body: { ok: false, scan: { healthy: false } } });
        await run.tickAfter(INTERVAL_MS);
        await run.tickAfter(INTERVAL_MS);

        expect(h.fake.requests).toEqual([]);
        expect(h.eventsRequests()).toEqual([]);
        expect(h.heartbeatRequests().map((request) => request.status)).toEqual([409, 409, 409]);
        expect(await h.counts()).toEqual({ events: 0, fingerprints: 0, tickets: 0 });
        expect(run.lines).toEqual([
          {
            level: 'error',
            msg: 'desk collector configuration does not match its error source on the central desk',
            attributes: {
              'error.source': 'collector.heartbeat',
              code: 'collector_config_mismatch',
              httpStatus: 409,
              fields: ['environmentTag'],
            },
          },
        ]);
        expect(JSON.stringify(run.lines)).not.toContain('production');

        await h.changeSettings({ environmentTag: 'production' });
        await run.tickAfter(INTERVAL_MS);

        expect(await run.health()).toMatchObject({ status: 200 });
        expect(h.fake.requests.length).toBeGreaterThan(0);
        expect(run.lines.at(-1)).toMatchObject({
          level: 'info',
          msg: 'desk collector is accepted by the central desk',
        });
      });
    },
  );

  test.concurrent(
    'a 409 from the events route puts an accepted collector back, and it reads nothing until a heartbeat is accepted',
    async () => {
      await withCollector(async (h) => {
        const run = h.build();
        await run.collector.tick();
        expect(await h.counts()).toMatchObject({ events: 7 });

        h.addLog({ _time: '2026-11-13T08:10:30Z', _msg: 'late failure' });
        await h.changeSettings({ payload: 'structured' });
        await run.tickAfter(INTERVAL_MS);

        expect(h.eventsRequests().at(-1)).toMatchObject({ status: 409, answer: { error: 'payload_mismatch' } });
        expect(await run.health()).toMatchObject({ status: 503 });
        expect(errorCodes(run)).toEqual(['http_409', 'collector_config_mismatch']);

        const readsBefore = h.fake.requests.length;
        const pushesBefore = h.eventsRequests().length;
        await run.tickAfter(INTERVAL_MS);
        await run.tickAfter(INTERVAL_MS);
        expect(h.fake.requests).toHaveLength(readsBefore);
        expect(h.eventsRequests()).toHaveLength(pushesBefore);
        expect(h.heartbeatRequests().at(-1)).toMatchObject({ status: 409, answer: { fields: ['payload'] } });
        expect(errorCodes(run)).toEqual(['http_409', 'collector_config_mismatch']);

        await h.changeSettings({ payload: 'redacted' });
        await run.tickAfter(4 * INTERVAL_MS);

        expect(await run.health()).toMatchObject({ status: 200 });
        expect(await h.counts()).toMatchObject({ events: 8 });
      });
    },
  );

  test.concurrent(
    'a refusal inside one tick stops the second source from reading Victoria and a 401 or 403 is logged once',
    async () => {
      await withCollector(async (h) => {
        h.intercept(async (forward, request) => {
          if (request.path === eventsPath) return Response.json({ error: 'invalid_token' }, { status: 401 });
          return forward();
        });
        const run = h.build();

        await run.collector.tick();

        expect(h.fake.requests.filter((request) => request.source === 'logs').length).toBeGreaterThan(0);
        expect(h.fake.requests.filter((request) => request.source === 'traces')).toEqual([]);
        expect(await run.health()).toMatchObject({ status: 503 });

        h.intercept(async (_forward, request) =>
          Response.json({ error: request.path === heartbeatPath ? 'error_source_mismatch' : 'x' }, { status: 403 }),
        );
        const readsBefore = h.fake.requests.length;
        await run.tickAfter(INTERVAL_MS);
        await run.tickAfter(INTERVAL_MS);

        expect(h.fake.requests).toHaveLength(readsBefore);
        expect(await run.health()).toMatchObject({ status: 503 });
        expect(errorCodes(run)).toEqual(['http_401', 'collector_refused']);

        h.intercept(null);
        await run.tickAfter(8 * INTERVAL_MS);
        expect(await run.health()).toMatchObject({ status: 200 });
        expect(await h.counts()).toMatchObject({ events: 7 });
      });
    },
  );

  test.concurrent('the token of another error source is refused with 403 and nothing is read', async () => {
    await withCollector(async (h) => {
      const run = h.build({ token: h.otherToken });

      await run.collector.tick();

      expect(h.heartbeatRequests()).toMatchObject([{ status: 403, answer: { error: 'error_source_mismatch' } }]);
      expect(h.fake.requests).toEqual([]);
      expect(await run.health()).toMatchObject({ status: 503 });
    });
  });
});

describe('what a collector sends', () => {
  test.concurrent(
    'a 503 keeps the watermark, the next tick sends the batch again and the central desk stores each event once',
    async () => {
      await withCollector(async (h) => {
        h.intercept(async (forward, request) => {
          if (request.path !== eventsPath) return forward();
          await forward();
          const batch = SentEventsSchema.parse(request.body).events.length;
          return Response.json(
            { accepted: 0, duplicates: 0, ignored: 0, failed: batch, rejected: [], results: [] },
            { status: 503 },
          );
        });
        const run = h.build();

        await run.collector.tick();

        const first = sentKeys(h.eventsRequests());
        expect(first).toHaveLength(6);
        expect(await h.counts()).toMatchObject({ events: 6 });
        expect(await run.cursors.cursorViews('staging')).toMatchObject([
          { source: 'logs', watermarkAt: '2026-11-12T08:10:00Z', lastError: 'ingest_failed_4' },
          { source: 'traces', watermarkAt: '2026-11-12T08:10:00Z', lastError: 'ingest_failed_2' },
        ]);
        expect(h.heartbeatRequests().at(-1)?.body).toMatchObject({
          sources: [
            { source: 'logs', watermarkAt: '2026-11-12T08:10:00Z', failures: 1, lastError: 'ingest_failed_4' },
            { source: 'traces', watermarkAt: '2026-11-12T08:10:00Z', failures: 1, lastError: 'ingest_failed_2' },
          ],
        });

        h.intercept(null);
        await run.tickAfter(2 * INTERVAL_MS);

        const again = h.eventsRequests().slice(2);
        expect(sentKeys(again).slice(0, first.length)).toEqual(first);
        expect(again.map((request) => AnswerSchema.parse(request.answer))).toEqual([
          { accepted: 0, duplicates: 4 },
          { accepted: 0, duplicates: 2 },
          { accepted: 1, duplicates: 0 },
        ]);
        expect(await h.counts()).toEqual({ events: 7, fingerprints: 6, tickets: 6 });
        expect(await run.cursors.cursorViews('staging')).toMatchObject([
          { source: 'logs', lastError: null },
          { source: 'traces', lastError: null },
        ]);
        expect((await run.cursors.cursorViews('staging')).map((view) => view.watermarkAt)).toEqual([
          '2026-11-13T08:12:00Z',
          '2026-11-13T08:12:00Z',
        ]);
      });
    },
  );

  test.concurrent('a 413 is retried in halves and every event still arrives once', async () => {
    await withCollector(async (h) => {
      h.intercept(async (forward, request) =>
        request.path === eventsPath && SentEventsSchema.parse(request.body).events.length > 2
          ? Response.json({ error: 'payload_too_large' }, { status: 413 })
          : forward(),
      );
      const run = h.build();

      await run.collector.tick();

      const sizes = h.eventsRequests().map((request) => sentEvents(request).length);
      expect(sizes).toEqual([4, 2, 2, 2, 1]);
      expect(h.eventsRequests().map((request) => request.status)).toEqual([413, 200, 200, 200, 200]);
      expect(await h.counts()).toMatchObject({ events: 7 });
      expect((await run.cursors.cursorViews('staging')).map((view) => view.watermarkAt)).toEqual([START, START]);
      expect(run.lines.filter((line) => line.level !== 'info')).toEqual([]);
    });
  });

  test.concurrent(
    'a single event that is still too large is counted rejected, the others arrive and the cursor moves on',
    async () => {
      await withCollector(async (h) => {
        h.intercept(async (forward, request) =>
          request.path === eventsPath &&
          SentEventsSchema.parse(request.body).events.some(
            (event) => event.source === 'logs' && event.service === 'shop-backend',
          )
            ? Response.json({ error: 'payload_too_large' }, { status: 413 })
            : forward(),
        );
        const run = h.build();

        await run.collector.tick();

        const refused = h.eventsRequests().filter((request) => request.status === 413);
        const dropped = refused.filter((request) => sentEvents(request).length === 1);
        expect(dropped).toHaveLength(1);
        expect(refused.map((request) => sentEvents(request).length)).toEqual([4, 2, 1]);
        expect(await h.counts()).toMatchObject({ events: 6 });
        expect((await run.cursors.cursorViews('staging')).map((view) => [view.watermarkAt, view.lastError])).toEqual([
          [START, null],
          [START, null],
        ]);
        expect(await run.health()).toMatchObject({ status: 200 });
        expect(run.lines.filter((line) => line.attributes?.code === 'event_too_large')).toHaveLength(dropped.length);
        expect(h.heartbeatRequests().at(-1)?.body).toMatchObject({
          sources: [
            { failures: 0, lastError: null },
            { failures: 0, lastError: null },
          ],
        });
      });
    },
  );
});

describe('collector with an unreachable central desk', () => {
  test.concurrent(
    'it reads nothing while it cannot shake hands, turns unhealthy after three failures and recovers without loss',
    async () => {
      await withCollector(async (h) => {
        h.intercept(networkDown);
        const run = h.build();

        await run.collector.tick();
        expect(await run.health()).toMatchObject({ status: 200 });
        await run.tickAfter(INTERVAL_MS);
        expect(await run.health()).toMatchObject({ status: 200 });
        await run.tickAfter(INTERVAL_MS);
        expect(await run.health()).toMatchObject({ status: 503, body: { scan: { healthy: false } } });
        expect(h.fake.requests).toEqual([]);
        expect(run.lines.map((line) => [line.level, line.attributes?.code])).toEqual([
          ['warn', 'network_error'],
          ['warn', 'network_error'],
          ['warn', 'network_error'],
        ]);

        h.intercept(null);
        await run.tickAfter(INTERVAL_MS);

        expect(await run.health()).toMatchObject({ status: 200 });
        expect(await h.counts()).toEqual({ events: 7, fingerprints: 6, tickets: 6 });
      });
    },
  );

  test.concurrent(
    'an accepted collector backs off a failing send, turns unhealthy at three failures and loses nothing when the desk returns',
    async () => {
      await withCollector(async (h) => {
        const run = h.build();
        await run.collector.tick();
        h.addLog({ _time: '2026-11-13T08:10:30Z', _msg: 'new failure while the desk is away' });
        h.intercept(networkDown);
        const logReads = () => h.fake.requests.filter((request) => request.source === 'logs').length;

        const heartbeats = () => h.results.filter((entry) => entry.path === heartbeatPath).length;
        const heartbeatsBefore = heartbeats();
        await run.tickAfter(INTERVAL_MS);
        const afterFirst = logReads();
        expect(await run.health()).toMatchObject({ status: 200 });
        await run.tickAfter(INTERVAL_MS);
        expect(logReads()).toBe(afterFirst);
        expect(heartbeats()).toBe(heartbeatsBefore + 2);
        await run.tickAfter(INTERVAL_MS);
        expect(logReads()).toBeGreaterThan(afterFirst);
        expect(await run.health()).toMatchObject({ status: 200 });
        await run.tickAfter(4 * INTERVAL_MS);
        expect(await run.health()).toMatchObject({ status: 503, body: { scan: { healthy: false } } });
        expect(await h.counts()).toMatchObject({ events: 7 });

        h.intercept(null);
        await run.tickAfter(8 * INTERVAL_MS);

        expect(await run.health()).toMatchObject({ status: 200 });
        expect(await h.counts()).toMatchObject({ events: 8 });
        expect(h.heartbeatRequests().at(-1)?.body).toMatchObject({ sources: [{ failures: 0 }, { failures: 0 }] });
      });
    },
  );
});

describe('collector restart', () => {
  test.concurrent(
    'a restart with its state file sends nothing twice that the central desk counted as accepted, and without it it would',
    async () => {
      await withCollector(async (h) => {
        const first = h.build();
        await first.collector.tick();
        const accepted = sentKeys(h.eventsRequests());
        expect(accepted).toHaveLength(7);
        const requestsBefore = h.eventsRequests().length;
        const requestsBeforeRestart = h.fake.requests.length;

        const restarted = h.build();
        await restarted.tickAfter(30_000);

        const resent = sentKeys(h.eventsRequests().slice(requestsBefore));
        expect(resent.filter((key) => accepted.includes(key))).toEqual([]);
        expect(await h.counts()).toMatchObject({ events: 7 });
        expect(h.fake.requests.length).toBeGreaterThan(requestsBeforeRestart);

        const emptyDirectory = await mkdtemp(join(tmpdir(), 'desk-collector-fresh-'));
        try {
          const forgetful = h.build({ stateDir: emptyDirectory });
          const beforeFresh = h.eventsRequests().length;
          await forgetful.tickAfter(30_000);

          const sentAgain = h.eventsRequests().slice(beforeFresh);
          expect(sentKeys(sentAgain).filter((key) => accepted.includes(key))).toHaveLength(7);
          expect(sentAgain.map((request) => AnswerSchema.parse(request.answer).accepted)).toEqual([0, 0, 0]);
        } finally {
          await rm(emptyDirectory, { recursive: true, force: true });
        }
        expect(await h.counts()).toMatchObject({ events: 7 });
      });
    },
  );
});

describe('collector secrets', () => {
  test.concurrent(
    'the token is in no log line, no cursor error, no heartbeat and no sink or heartbeat result, whatever the central desk does',
    async () => {
      await withCollector(async (h) => {
        const echo = (status: number) => async () => Response.json({ error: `rejected ${h.token}` }, { status });
        const scenarios: [string, (() => Promise<Response>) | null][] = [
          ['401', echo(401)],
          ['403', echo(403)],
          ['409', echo(409)],
          ['500', echo(500)],
          ['502', async () => new Response(`<html>${h.token}</html>`, { status: 502 })],
          ['200 with another body', async () => Response.json({ hello: h.token })],
          [
            'a network error that names the token',
            async () => {
              throw new TypeError(`connect ECONNREFUSED (Authorization: Bearer ${h.token})`);
            },
          ],
          [
            'a timeout',
            async () => {
              throw new DOMException(`The operation timed out. ${h.token}`, 'TimeoutError');
            },
          ],
        ];
        const lines: unknown[] = [];
        const states: unknown[] = [];
        for (const reachedBy of ['the handshake', 'the events route'] as const) {
          for (const [, reply] of scenarios) {
            h.intercept(async (forward, request) =>
              reply === null || (reachedBy === 'the events route' && request.path === heartbeatPath)
                ? forward()
                : reply(),
            );
            const run = h.build();
            await run.collector.tick();
            lines.push(...run.lines);
            states.push(await run.cursors.cursorViews('staging'));
          }
        }

        h.intercept(async (forward, request) =>
          request.path === eventsPath ? Response.json({ error: `too big ${h.token}` }, { status: 413 }) : forward(),
        );
        const oversize = h.build();
        await oversize.tickAfter(INTERVAL_MS);
        lines.push(...oversize.lines);

        const failures = h.results.filter(({ result }) => result.status === 'failed' || result.data === null);
        expect(failures.length).toBeGreaterThanOrEqual(2 * scenarios.length);
        expect(failures.some(({ path }) => path === eventsPath)).toBe(true);
        const codes = new Set(
          lines.flatMap((line) => {
            const code = z.object({ attributes: z.object({ code: z.string() }) }).safeParse(line);
            return code.success ? [code.data.attributes.code] : [];
          }),
        );
        for (const expected of [
          'collector_refused',
          'collector_config_mismatch',
          'http_401',
          'http_403',
          'http_409',
          'http_500',
          'http_502',
          'invalid_response',
          'network_error',
          'timeout',
        ]) {
          expect(codes).toContain(expected);
        }
        const everything = JSON.stringify({
          lines,
          states,
          results: h.results,
          heartbeats: h.heartbeatRequests().map((request) => request.body),
          pushes: h.eventsRequests().map((request) => request.body),
        });
        expect(everything).not.toContain(h.token);
        expect(everything).not.toContain('rejected dsk_');
        expect(h.requests.every((request) => request.authorization === `Bearer ${h.token}`)).toBe(true);
      });
    },
  );
});
