import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { ignoreRules } from '@desk/database/schemas/ignore-rules.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { sourceTokens } from '@desk/database/schemas/source-tokens.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { hashToken } from '@desk/domain/auth.ts';
import { createIgnoreTally } from '@desk/domain/ignore-tally.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { recordDeployment } from '@desk/domain/release-rollout.ts';
import type { TriageJob } from '@desk/domain/triage-queue.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { MAX_PUSH_BODY_BYTES } from '@desk/http/routes/push.ts';
import { PUSH_ERRORS_PER_MINUTE, PUSH_REQUESTS_PER_MINUTE } from '@desk/http/routes/sender.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { createScope } from '@pumped-fn/lite';
import { type LoggedLine, recordingLog, silentLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { refuseEvents } from '@tests/fixtures/refused-events.ts';
import { type ReleaseHarness, shaOf, withRelease } from '@tests/fixtures/release-harness.ts';
import { liveRoutes } from '@tests/fixtures/routes.ts';
import { addKiosk } from '@tests/fixtures/two-projects.ts';
import { insertUser, mintTokenFor } from '@tests/foundation.ts';
import { asc, count, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'https://desk.example.test';
const ENDPOINT = '/api/ingest/errors';
const SOURCES = '/api/projects/DESK/error-sources';
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const Issued = z.object({ id: z.string().nonempty(), prefix: z.string(), token: z.string(), curl: z.string() });
const Created = z.object({ errorSource: z.object({ key: z.string() }), issued: Issued });
const Listed = z.object({
  errorSources: z.array(
    z
      .object({
        key: z.string(),
        health: z.string(),
        ignored: z.strictObject({ count: z.number(), lastAt: z.string(), reason: z.string() }).nullish(),
        tokens: z
          .array(
            z.strictObject({
              id: z.string().nonempty(),
              prefix: z.string(),
              createdAt: z.string(),
              expiresAt: z.string().nullable(),
              lastUsedAt: z.string().nullable(),
            }),
          )
          .nullish(),
        settings: z.record(z.string(), z.unknown()),
      })
      .loose(),
  ),
});

type Answer = { status: number; body: unknown; headers: Headers };

type CreateOptions = { origins?: string; environment?: string; kindSettings?: Record<string, unknown> };

type Desk = {
  h: ReleaseHarness;
  lines: LoggedLine[];
  jobs: TriageJob[];
  routes: string[];
  adminToken: string;
  admin(path: string, init?: { method?: string; body?: unknown }): Promise<Answer>;
  request(path: string, init?: RequestInit): Promise<Response>;
  create(key: string, options?: CreateOptions): Promise<z.output<typeof Issued>>;
  push(token: string | null, body: unknown, headers?: Record<string, string>): Promise<Answer>;
  send(token: string | null, raw: string, headers?: Record<string, string>): Promise<Answer>;
  ticketRows(): Promise<{ key: string; title: string; environments: string[]; occurrences: number; excerpt: string }[]>;
  eventCount(): Promise<number>;
};

async function answerOf(response: Response): Promise<Answer> {
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : JSON.parse(text), headers: response.headers };
}

async function withDesk(run: (desk: Desk) => Promise<void>, newTicketsPerHour?: number): Promise<void> {
  await withRelease(async (h) => {
    const scope = createScope();
    try {
      const auth = { ...h.auth, clock: h.clock };
      const recorded = recordingLog();
      const jobs: TriageJob[] = [];
      const app = createApp({
        login: UNUSED_LOGIN,
        ...auth,
        version: 'test',
        publicUrl: PUBLIC_URL,
        bootstrapToken: null,
        resolveSession: noSession,
        ticketEvents: h.ticketDeps.events,
        deskTickets: { redact: h.redact },
        ingest: {
          redact: h.redact,
          fingerprint: await scope.resolve(fingerprintUtility),
          log: recorded.log,
          ignoreTally: createIgnoreTally(MINUTE),
          warnedEnvironments: new Set(),
          limitNotices: new Map(),
          ...(newTicketsPerHour === undefined ? {} : { newTicketsPerHour }),
        },
        triage: {
          enabled: true,
          enqueue: (queued) => {
            jobs.push(...queued);
            return queued.length;
          },
          holds: () => false,
          drain: async () => undefined,
        },
        mcp: (ticketDeps) =>
          createDeskMcpEndpoint({
            auth,
            tickets: ticketDeps,
            version: 'test',
            sourceKinds: SOURCE_KINDS,
            redact: h.redact,
            log: silentLog,
            github: null,
            projectAccess: everyProject,
          }),
        authRateLimit: { limit: 100_000, windowSeconds: 60 },
        oauthRateLimit: { limit: 100_000, windowSeconds: 60 },
        projectAccess: everyProject,
      });
      const adminId = await insertUser(auth, { login: 'alice', role: 'admin' });
      const adminToken = await mintTokenFor(auth, adminId);
      const request = async (path: string, init?: RequestInit) => app.request(path, init);
      const admin: Desk['admin'] = async (path, init = {}) =>
        answerOf(
          await request(path, {
            method: init.method ?? (init.body === undefined ? 'GET' : 'POST'),
            headers: { authorization: `Bearer ${adminToken}`, 'content-type': 'application/json' },
            ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
          }),
        );
      const send: Desk['send'] = async (token, raw, headers = {}) =>
        answerOf(
          await request(ENDPOINT, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(token === null ? {} : { authorization: `Bearer ${token}` }),
              ...headers,
            },
            body: raw,
          }),
        );

      await run({
        h,
        lines: recorded.lines,
        jobs,
        routes: liveRoutes(app),
        adminToken,
        admin,
        request,
        create: async (key, options = {}) => {
          const created = await admin(SOURCES, {
            body: {
              key,
              displayName: key,
              kind: 'http',
              environment: options.environment ?? 'production',
              settings: { origins: options.origins ?? '', ...options.kindSettings },
            },
          });
          if (created.status !== 201) throw new Error(`create: ${created.status} ${JSON.stringify(created.body)}`);
          return Created.parse(created.body).issued;
        },
        push: async (token, body, headers) => send(token, JSON.stringify(body), headers),
        send,
        ticketRows: async () => {
          const rows = await h.db
            .select({
              key: tickets.key,
              title: tickets.title,
              environments: tickets.environments,
              evidence: tickets.evidence,
              occurrences: count(errorEvents.id),
            })
            .from(tickets)
            .leftJoin(errorEvents, eq(errorEvents.fingerprintId, tickets.fingerprintId))
            .groupBy(tickets.id)
            .orderBy(asc(tickets.createdAt), asc(tickets.id));
          return rows.map(({ evidence, ...row }) => ({ ...row, excerpt: evidence?.excerpt ?? '' }));
        },
        eventCount: async () => (await h.db.select({ id: errorEvents.id }).from(errorEvents)).length,
      });
    } finally {
      await scope.dispose();
    }
  });
}

const boom = { message: 'Basket total failed', type: 'BasketError', operation: 'checkout.total' };

type Ignored = { index: number; reason: 'level' | 'ignore_rule' };

function ok(
  changes: Partial<{
    accepted: number;
    duplicates: number;
    ignored: number;
    ignoredReasons: Ignored[];
    rejected: unknown[];
  }> = {},
) {
  return { accepted: 0, duplicates: 0, ignored: 0, rejected: [], ...changes };
}

function belowError(...positions: number[]): Ignored[] {
  return positions.map((index) => ({ index, reason: 'level' }));
}

function curlParts(curl: string): { url: string; headers: Record<string, string>; body: string } {
  const url = /-X POST '([^']+)'/.exec(curl)?.[1];
  const body = / -d '([^']+)'/.exec(curl)?.[1];
  const headers = [...curl.matchAll(/-H '([^:']+): ([^']+)'/g)].map((match) => [match[1] ?? '', match[2] ?? '']);
  if (url === undefined || body === undefined) throw new Error(`not a curl line: ${curl}`);
  return { url, body, headers: Object.fromEntries(headers) };
}

function kindName(index: number): string {
  const letter = (value: number) => String.fromCharCode('a'.charCodeAt(0) + value);
  return `Kind${letter(Math.floor(index / 26))}${letter(index % 26)}Error`;
}

function distinct(from: number, amount: number) {
  return Array.from({ length: amount }, (_, offset) => ({
    message: 'A different failure',
    type: kindName(from + offset),
    operation: 'jobs.run',
  }));
}

describe('HTTP push', () => {
  test.concurrent('the curl line of a new source opens a ticket, and sending it again counts twice', async () => {
    await withDesk(async (desk) => {
      const issued = await desk.create('shop-api');
      expect(issued.token).toMatch(/^dsp_[A-Za-z0-9_-]{43}$/);
      const line = curlParts(issued.curl);
      expect(line.url).toBe(`${PUBLIC_URL}${ENDPOINT}`);
      expect(line.headers.Authorization).toBe(`Bearer ${issued.token}`);

      const run = async () =>
        answerOf(await desk.request(ENDPOINT, { method: 'POST', headers: line.headers, body: line.body }));
      const first = await run();
      const second = await run();

      expect([first.status, second.status]).toEqual([202, 202]);
      expect(first.body).toEqual(ok({ accepted: 1 }));
      expect(second.body).toEqual(ok({ accepted: 1 }));
      const rows = await desk.ticketRows();
      expect(rows).toEqual([expect.objectContaining({ occurrences: 2, environments: ['production'] })]);
      expect(JSON.stringify([first.body, second.body])).not.toContain(rows[0]?.key);
      expect(desk.jobs.map((job) => job.trigger)).toEqual(['new']);
    });
  });

  test.concurrent('a number inside a name sets two failures apart, a duration does not', async () => {
    await withDesk(async (desk) => {
      const issued = await desk.create('shop-api');
      const failed = (operation: string, message: string) =>
        desk.push(issued.token, { type: 'LockError', operation, message });

      await failed('flow.step11', 'Lock lost');
      await failed('flow.step12', 'Lock lost');
      await failed('flow.lock', 'Lock lost in step11');
      await failed('flow.lock', 'Lock lost in step12');
      await failed('flow.wait', 'Gave up after 5ms');
      await failed('flow.wait', 'Gave up after 950ms');
      await failed('flow.wait', 'Gave up after 1.5s');

      const rows = await desk.ticketRows();
      expect(rows.map((row) => [row.title, row.excerpt, row.occurrences]).sort()).toEqual([
        ['flow.lock: LockError', 'Lock lost in step11', 1],
        ['flow.lock: LockError', 'Lock lost in step12', 1],
        ['flow.step11: LockError', 'Lock lost', 1],
        ['flow.step12: LockError', 'Lock lost', 1],
        ['flow.wait: LockError', 'Gave up after 5ms', 3],
      ]);
    });
  });

  test.concurrent('the same id from the same source is counted once', async () => {
    await withDesk(async (desk) => {
      const one = await desk.create('shop-api');
      const other = await desk.create('shop-worker');

      const first = await desk.push(one.token, { ...boom, id: 'order-7' });
      const retried = await desk.push(one.token, { ...boom, id: 'order-7' });
      const changed = await desk.push(one.token, { ...boom, message: 'Basket total failed again', id: 'order-7' });
      const elsewhere = await desk.push(other.token, { ...boom, id: 'order-7' });

      expect(first.body).toEqual(ok({ accepted: 1 }));
      expect(retried.body).toEqual(ok({ duplicates: 1 }));
      expect(changed.body).toEqual(ok({ duplicates: 1 }));
      expect(elsewhere.body).toEqual(ok({ accepted: 1 }));
      expect(await desk.eventCount()).toBe(2);
    });
  });

  test.concurrent('stores what the request says and fills in the rest from the source', async () => {
    await withDesk(async (desk) => {
      const issued = await desk.create('shop-api', { environment: 'staging' });
      await desk.push(issued.token, { message: 'bare' });
      await desk.push(issued.token, {
        message: 'full',
        type: 'PaymentError',
        code: 'card.declined',
        operation: 'POST /pay',
        service: 'payments',
        environment: 'canary',
        level: 'FATAL',
        occurredAt: '2026-11-25T09:30:00+02:00',
        version: '1.4.0',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
      });

      const stored = await desk.h.db
        .select()
        .from(errorEvents)
        .orderBy(asc(errorEvents.createdAt), asc(errorEvents.id));
      const bare = stored.find((event) => event.messageRedacted === 'bare');
      const full = stored.find((event) => event.messageRedacted === 'full');
      expect(bare).toMatchObject({ service: 'shop-api', environment: 'staging', level: 'error', source: 'http' });
      expect(bare?.occurredAt.toISOString()).toBe('2026-11-25T08:00:00.000Z');
      expect(full).toMatchObject({
        service: 'payments',
        environment: 'canary',
        level: 'fatal',
        serviceVersion: '1.4.0',
        errorCode: 'card.declined',
        exceptionType: 'PaymentError',
        operation: 'POST /pay',
        traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
        spanId: '00f067aa0ba902b7',
      });
      expect(full?.occurredAt.toISOString()).toBe('2026-11-25T07:30:00.000Z');
    });
  });

  test.concurrent('refuses every broken field by name and with a reason, and unknown fields by name', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');
      const cases: [Record<string, unknown>, string, string][] = [
        [{}, 'message', 'is required'],
        [{ message: 7 }, 'message', 'must be a text'],
        [{ message: '   ' }, 'message', 'must not be empty'],
        [{ message: 'x'.repeat(16_001) }, 'message', 'is longer than 16000 characters'],
        [{ message: 'm', type: 'two words' }, 'type', 'must be a class name of at most 200 characters, without spaces'],
        [
          { message: 'm', code: '!' },
          'code',
          'must start with a letter or digit and hold at most 120 of letters, digits and _ . : -',
        ],
        [{ message: 'm', operation: 'o'.repeat(301) }, 'operation', 'is longer than 300 characters'],
        [{ message: 'm', service: 'a b' }, 'service', 'must hold at most 120 of letters, digits and _ . : / -'],
        [
          { message: 'm', environment: 'e'.repeat(65) },
          'environment',
          'must start with a letter or digit and hold at most 64 of letters, digits and _ . : -',
        ],
        [{ message: 'm', level: 'loud' }, 'level', 'must be error or fatal; a level below error is ignored'],
        [{ message: 'm', level: 3 }, 'level', 'must be a text'],
        [{ message: 'm', occurredAt: '2026-11-25T08:00:00' }, 'occurredAt', 'must be an ISO 8601 time with an offset'],
        [{ message: 'm', occurredAt: '2026-11-18T07:59:59Z' }, 'occurredAt', 'is more than 7 days back'],
        [{ message: 'm', occurredAt: '2026-11-25T08:05:01Z' }, 'occurredAt', 'is more than 5 minutes ahead'],
        [{ message: 'm', version: 'v 2' }, 'version', 'must hold at most 120 of letters, digits and _ . : / -'],
        [{ message: 'm', traceId: 'not-hex' }, 'traceId', 'must be 8 to 32 hexadecimal characters'],
        [{ message: 'm', spanId: 'abc' }, 'spanId', 'must be 8 to 32 hexadecimal characters'],
        [{ message: 'm', stacktrace: 's'.repeat(32_001) }, 'stacktrace', 'is longer than 32000 characters'],
        [{ message: 'm', stacktrace: ['at a'] }, 'stacktrace', 'must be a text'],
        [{ message: 'm', id: '' }, 'id', 'must not be empty'],
        [{ message: 'm', id: 'i'.repeat(201) }, 'id', 'is longer than 200 characters'],
        [{ message: 'm', stackTrace: 'at a' }, 'stackTrace', 'unknown field'],
      ];

      for (const [body, field, reason] of cases) {
        const answer = await desk.push(token, body);
        expect([field, answer.status, answer.body]).toEqual([
          field,
          400,
          { error: 'invalid_request', issues: [{ field, reason }] },
        ]);
      }
      expect((await desk.push(token, 'text')).body).toEqual({
        error: 'invalid_request',
        issues: [{ field: 'error', reason: 'must be a JSON object' }],
      });
      expect(await desk.eventCount()).toBe(0);
    });
  });

  test.concurrent('accepts the longest message and both ends of the time window', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');

      const answer = await desk.push(token, {
        errors: [
          { message: 'x'.repeat(16_000) },
          { message: 'old', occurredAt: '2026-11-18T08:00:00Z' },
          { message: 'ahead', occurredAt: '2026-11-25T08:05:00Z' },
          { message: 'nothing set', type: null, occurredAt: null, level: null, id: null },
        ],
      });

      expect(answer.body).toEqual(ok({ accepted: 4 }));
    });
  });

  test.concurrent('answers a level below error as ignored and stores nothing', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');
      const levels = ['trace', 'debug', 'info', 'information', 'notice', 'warn', 'WARNING'];

      const listed = await desk.push(token, { errors: levels.map((level) => ({ message: 'quiet', level })) });
      const single = await desk.push(token, { message: 'quiet', level: 'info' });

      const everyPosition = belowError(...levels.keys());
      expect(listed.body).toEqual(ok({ ignored: levels.length, ignoredReasons: everyPosition }));
      expect(single.status).toBe(202);
      expect(single.body).toEqual(ok({ ignored: 1, ignoredReasons: belowError(0) }));
      expect(await desk.eventCount()).toBe(0);
    });
  });

  test.concurrent('stores the good entries of a list and names the bad ones with their index', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');

      const answer = await desk.push(token, {
        errors: [{ message: 'first' }, { msg: 'typo' }, { message: 'quiet', level: 'debug' }, 5, { message: 'last' }],
      });

      expect(answer.status).toBe(202);
      expect(answer.body).toEqual(
        ok({
          accepted: 2,
          ignored: 1,
          ignoredReasons: belowError(2),
          rejected: [
            {
              index: 1,
              issues: [
                { field: 'message', reason: 'is required' },
                { field: 'msg', reason: 'unknown field' },
              ],
            },
            { index: 3, issues: [{ field: 'error', reason: 'must be a JSON object' }] },
          ],
        }),
      );
      expect(await desk.eventCount()).toBe(2);
    });
  });

  test.concurrent('says why each entry was ignored, and the source says what it drops', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');
      const rule = await desk.admin('/api/projects/DESK/ignore-rules', {
        body: { field: 'operation', pattern: 'import.*', reason: 'noisy' },
      });
      expect(rule.status).toBe(201);
      const ignoredOf = async () => Listed.parse((await desk.admin(SOURCES)).body).errorSources[0]?.ignored ?? null;
      expect(await ignoredOf()).toBeNull();

      const answer = await desk.push(token, {
        errors: [
          { message: 'quiet', level: 'warn' },
          { message: 'import failed', operation: 'import.articles' },
          { message: 'loud' },
        ],
      });

      expect(answer.body).toEqual(
        ok({ accepted: 1, ignored: 2, ignoredReasons: [...belowError(0), { index: 1, reason: 'ignore_rule' }] }),
      );
      expect(await ignoredOf()).toMatchObject({ count: 2, reason: 'ignore_rule' });
      expect(await desk.h.db.select({ summary: tickets.summary }).from(tickets)).toEqual([
        { summary: 'Created by ingest from an error that shop-api sent over HTTP push on production.' },
      ]);

      desk.h.clock.advance(SECOND);
      await desk.push(token, { message: 'quiet', level: 'debug' });

      expect(await ignoredOf()).toEqual({
        count: 3,
        lastAt: desk.h.clock.fromDate(desk.h.clock.nowDate()).toString(),
        reason: 'level',
      });
      const rules = await desk.admin('/api/projects/DESK/ignore-rules');
      expect(rules.body).toMatchObject({ rules: [{ droppedCount: 1 }] });
    });
  });

  test.concurrent('refuses a list that is empty, too long, or has more next to it', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');
      const entry = { message: 'm' };
      const refusals: [unknown, string, string][] = [
        [{ errors: [] }, 'errors', 'must not be empty'],
        [{ errors: Array.from({ length: 101 }, () => entry) }, 'errors', 'holds more than 100 errors'],
        [{ errors: entry }, 'errors', 'must be a list'],
        [{ errors: [entry], source: 'x' }, 'source', 'unknown field'],
      ];

      for (const [body, field, reason] of refusals) {
        const answer = await desk.push(token, body);
        expect([answer.status, answer.body]).toEqual([400, { error: 'invalid_request', issues: [{ field, reason }] }]);
      }
      const full = await desk.push(token, { errors: Array.from({ length: 100 }, () => entry) });
      expect(full.body).toEqual(ok({ accepted: 100 }));
    });
  });

  test.concurrent('refuses a body over 1 MB and one that is no JSON', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');

      const large = await desk.push(token, { message: 'm', stacktrace: 'x'.repeat(MAX_PUSH_BODY_BYTES) });
      const broken = await desk.send(token, '{"message":');

      expect([large.status, large.body]).toEqual([413, { error: 'payload_too_large' }]);
      expect([broken.status, broken.body]).toEqual([400, { error: 'invalid_json' }]);
      expect(await desk.eventCount()).toBe(0);
    });
  });
});

describe('source tokens', () => {
  test.concurrent('are stored as a hash, listed by their first letters and never expire by default', async () => {
    await withDesk(async (desk) => {
      const issued = await desk.create('shop-api');

      const [row] = await desk.h.db.select().from(sourceTokens);
      expect(row?.tokenHash).toBe(hashToken(issued.token));
      expect(row?.expiresAt).toBeNull();
      expect(JSON.stringify(row)).not.toContain(issued.token);
      const listed = await desk.admin(SOURCES);
      expect(JSON.stringify(listed.body)).not.toContain(issued.token);
      expect(Listed.parse(listed.body).errorSources[0]?.tokens).toEqual([
        expect.objectContaining({ id: issued.id, prefix: issued.token.slice(0, 8), expiresAt: null }),
      ]);

      desk.h.clock.advance(3 * 365 * DAY);

      expect((await desk.push(issued.token, boom)).status).toBe(202);
    });
  });

  test.concurrent('a request without a usable token is refused', async () => {
    await withDesk(async (desk) => {
      await desk.create('shop-api');
      await desk.h.addErrorSource('collected', { environmentTag: 'lab' });

      const none = await desk.push(null, boom);
      expect([none.status, none.body]).toEqual([401, { error: 'unauthenticated' }]);
      expect(none.headers.get('www-authenticate')).toBe('Bearer');
      for (const token of ['nonsense', `dsp_${'a'.repeat(43)}`, `dsk_${'a'.repeat(43)}`, desk.adminToken]) {
        const answer = await desk.push(token, boom);
        expect([answer.status, answer.body]).toEqual([401, { error: 'invalid_token' }]);
      }
      expect(await desk.eventCount()).toBe(0);
    });
  });

  test.concurrent('a second token works beside the first, a third is refused, a revoked one stops', async () => {
    await withDesk(async (desk) => {
      const first = await desk.create('shop-api');
      const tokens = `${SOURCES}/shop-api/tokens`;

      const added = await desk.admin(tokens, { body: {} });
      const second = z.object({ issued: Issued }).parse(added.body).issued;
      expect(added.status).toBe(201);
      expect(added.headers.get('cache-control')).toBe('no-store');
      const third = await desk.admin(tokens, { body: {} });
      expect([third.status, third.body]).toEqual([409, { error: 'too_many_source_tokens' }]);
      expect((await desk.push(first.token, boom)).status).toBe(202);
      expect((await desk.push(second.token, boom)).status).toBe(202);

      const revoked = await desk.admin(`${tokens}/${first.id}`, { method: 'DELETE' });
      const again = await desk.admin(`${tokens}/${first.id}`, { method: 'DELETE' });

      expect(revoked.body).toEqual({ revoked: true });
      expect([again.status, again.body]).toEqual([404, { error: 'token_not_found' }]);
      expect((await desk.push(first.token, boom)).body).toEqual({ error: 'invalid_token' });
      expect((await desk.push(second.token, boom)).status).toBe(202);
      expect(await desk.eventCount()).toBe(3);
    });
  });

  test.concurrent('a token with an end date stops at that time and makes room for a new one', async () => {
    await withDesk(async (desk) => {
      await desk.create('shop-api');
      const tokens = `${SOURCES}/shop-api/tokens`;
      const past = await desk.admin(tokens, { body: { expiresAt: '2026-11-25T08:00:00Z' } });
      expect([past.status, past.body]).toEqual([
        400,
        { error: 'invalid_request', issues: [{ path: ['expiresAt'], code: 'not_in_the_future' }] },
      ]);
      const added = await desk.admin(tokens, { body: { expiresAt: '2026-11-26T08:00:00Z' } });
      const ending = z.object({ issued: Issued }).parse(added.body).issued;

      desk.h.clock.advance(DAY - SECOND);
      expect((await desk.push(ending.token, boom)).status).toBe(202);
      desk.h.clock.advance(SECOND);
      expect((await desk.push(ending.token, boom)).body).toEqual({ error: 'invalid_token' });

      expect((await desk.admin(tokens, { body: {} })).status).toBe(201);
    });
  });

  test.concurrent('a token writes only into its own source and project', async () => {
    await withDesk(async (desk) => {
      await addKiosk(desk.h);
      const shop = await desk.create('shop-api');
      const added = await desk.admin('/api/projects/KIOSK/error-sources', {
        body: { key: 'kiosk-app', displayName: 'Kiosk', kind: 'http', environment: 'production', settings: {} },
      });
      const kiosk = Created.parse(added.body).issued;

      await desk.push(kiosk.token, boom);
      await desk.push(shop.token, boom);

      await desk.push(shop.token, boom);
      const counted = (await desk.ticketRows()).map((row) => [row.key.split('-')[0], row.occurrences]);
      expect(counted.sort()).toEqual([
        ['DESK', 2],
        ['KIOSK', 1],
      ]);
      const foreign = await desk.admin(`/api/projects/DESK/error-sources/kiosk-app/tokens`, { body: {} });
      expect([foreign.status, foreign.body]).toEqual([404, { error: 'error_source_not_found' }]);
      const revoke = await desk.admin(`${SOURCES}/shop-api/tokens/${kiosk.id}`, { method: 'DELETE' });
      expect(revoke.body).toEqual({ error: 'token_not_found' });
    });
  });

  test.concurrent('are revoked with their source and when it becomes another kind', async () => {
    await withDesk(async (desk) => {
      const removed = await desk.create('removed');
      const changed = await desk.create('changed');

      await desk.admin(`${SOURCES}/removed?revision=1`, { method: 'DELETE' });
      await desk.admin(`${SOURCES}/changed`, {
        method: 'PATCH',
        body: { revision: 1, kind: 'collector', settings: { environmentTag: 'lab', payload: 'redacted' } },
      });

      expect((await desk.push(removed.token, boom)).body).toEqual({ error: 'invalid_token' });
      expect((await desk.push(changed.token, boom)).body).toEqual({ error: 'invalid_token' });
      const rows = await desk.h.db.select({ revokedAt: sourceTokens.revokedAt }).from(sourceTokens);
      expect(rows.map((row) => row.revokedAt === null)).toEqual([false, false]);
      const other = await desk.admin(`${SOURCES}/changed/tokens`, { body: {} });
      expect([other.status, other.body]).toMatchObject([201, { issued: { token: expect.stringMatching(/^dsk_/) } }]);
    });
  });

  test.concurrent('a switched-off source refuses, and a broken one says so in its status too', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');
      await desk.admin(`${SOURCES}/shop-api`, { method: 'PATCH', body: { revision: 1, enabled: false } });
      const off = await desk.push(token, boom);
      expect([off.status, off.body]).toEqual([403, { error: 'error_source_disabled' }]);

      await desk.h.db
        .update(errorSources)
        .set({ enabled: true, settings: { origins: 'everything' } })
        .where(eq(errorSources.key, 'shop-api'));
      const broken = await desk.push(token, boom);
      const status = await desk.admin(`${SOURCES}/shop-api/status`);
      const listed = await desk.admin(SOURCES);

      expect([broken.status, broken.body]).toEqual([409, { error: 'error_source_broken' }]);
      expect(status.body).toMatchObject({ state: 'broken', health: null });
      expect(Listed.parse(listed.body).errorSources[0]?.health).toBe('broken');
    });
  });

  test.concurrent('a source token opens no other route and no MCP tool', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');
      const open = new Set(['POST /api/ingest/errors', 'OPTIONS /api/ingest/errors']);
      const protectedRoutes = desk.routes.filter((route) => !open.has(route));

      const answered: string[] = [];
      for (const route of protectedRoutes) {
        const [method = 'GET', path = '/'] = route.split(' ');
        const concrete = path
          .replace(/:source/g, 'shop-api')
          .replace(/:key/g, 'DESK')
          .replace(/:[A-Za-z]+/g, 'x');
        const verb = method === 'ALL' ? 'POST' : method;
        const call = async (authorization: string | null) =>
          (
            await desk.request(concrete, {
              method: verb,
              headers: {
                'content-type': 'application/json',
                host: 'desk.example.test',
                ...(authorization === null ? {} : { authorization }),
              },
              ...(verb === 'GET' || verb === 'HEAD' ? {} : { body: '{}' }),
            })
          ).status;
        const withToken = await call(`Bearer ${token}`);
        const without = await call(null);
        if (withToken < 300 && without >= 300) answered.push(`${route} ${withToken}`);
      }

      expect(protectedRoutes.length).toBeGreaterThan(60);
      expect(answered).toEqual([]);
      for (const path of ['/api/tickets', '/api/projects/DESK/error-sources', '/api/me/queue', '/mcp']) {
        const response = await desk.request(`${PUBLIC_URL}${path}`, {
          method: path === '/mcp' ? 'POST' : 'GET',
          headers: { authorization: `Bearer ${token}`, host: 'desk.example.test' },
        });
        expect([path, response.status]).toEqual([path, 401]);
      }
      const events = await desk.request('/api/ingest/events', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      });
      expect(events.status).toBe(401);
    });
  });
});

describe('a source that nothing can send to', () => {
  const Overview = z.object({
    projects: z.array(z.object({ sources: z.array(z.object({ key: z.string(), health: z.string() })) })),
  });
  const healthOfSources = async (desk: Desk) =>
    Listed.parse((await desk.admin(SOURCES)).body).errorSources.map((source) => [source.key, source.health]);
  const tokensOf = async (desk: Desk) => Listed.parse((await desk.admin(SOURCES)).body).errorSources[0]?.tokens ?? [];
  const revokeAll = async (desk: Desk) => {
    for (const token of await tokensOf(desk)) {
      await desk.admin(`${SOURCES}/shop-api/tokens/${token.id}`, { method: 'DELETE' });
    }
  };
  const McpState = z.object({
    result: z.object({ content: z.tuple([z.object({ text: z.string() })]).rest(z.unknown()) }),
  });
  const mcpState = async (desk: Desk) => {
    const response = await desk.request(`${PUBLIC_URL}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${desk.adminToken}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        host: 'desk.example.test',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_error_source_status', arguments: { key: 'shop-api' } },
      }),
    });
    const body = await response.text();
    const json = body.startsWith('{')
      ? body
      : (
          body
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .at(-1) ?? ''
        ).slice('data:'.length);
    const text = McpState.parse(JSON.parse(json)).result.content[0].text;
    return z.object({ state: z.string() }).parse(JSON.parse(text)).state;
  };

  test.concurrent('says so once its only token is revoked, in every place that names a state', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');
      await desk.push(token, boom);
      expect(await healthOfSources(desk)).toEqual([['shop-api', 'healthy']]);

      await revokeAll(desk);

      expect(await healthOfSources(desk)).toEqual([['shop-api', 'no_token']]);
      expect((await desk.admin(`${SOURCES}/shop-api/status`)).body).toMatchObject({ state: 'no_token' });
      expect(await mcpState(desk)).toBe('no_token');
      const overview = Overview.parse((await desk.admin('/api/project-overview')).body);
      expect(overview.projects.flatMap((project) => project.sources)).toEqual([
        { key: 'shop-api', health: 'no_token' },
      ]);
    });
  });

  test.concurrent('says so once its token has ended, and works again with a new one', async () => {
    await withDesk(async (desk) => {
      await desk.create('shop-api');
      await revokeAll(desk);
      const tokens = `${SOURCES}/shop-api/tokens`;
      const added = await desk.admin(tokens, { body: { expiresAt: '2026-11-25T11:00:00Z' } });
      expect(added.status).toBe(201);
      expect(await healthOfSources(desk)).toEqual([['shop-api', 'waiting']]);

      desk.h.clock.advance(3 * HOUR);
      expect(await healthOfSources(desk)).toEqual([['shop-api', 'no_token']]);

      await desk.admin(tokens, { body: {} });
      expect(await healthOfSources(desk)).toEqual([['shop-api', 'waiting']]);
    });
  });

  test.concurrent('keeps off and broken first, and comes before a limit', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');
      await desk.push(token, boom);
      await desk.push(token, { ...boom, operation: 'cart.add' });
      expect(await healthOfSources(desk)).toEqual([['shop-api', 'limited']]);
      await revokeAll(desk);
      expect(await healthOfSources(desk)).toEqual([['shop-api', 'no_token']]);

      await desk.admin(`${SOURCES}/shop-api`, { method: 'PATCH', body: { revision: 1, enabled: false } });
      expect(await healthOfSources(desk)).toEqual([['shop-api', 'off']]);

      await desk.h.db
        .update(errorSources)
        .set({ enabled: true, settings: { origins: 'everything' } })
        .where(eq(errorSources.key, 'shop-api'));
      expect(await healthOfSources(desk)).toEqual([['shop-api', 'broken']]);
    }, 1);
  });

  test.concurrent('leaves a kind the desk reads as it is', async () => {
    await withDesk(async (desk) => {
      await desk.h.addErrorSource('collected', { environmentTag: 'lab', kind: 'victoria' });

      expect(await healthOfSources(desk)).toEqual([['collected', 'unknown']]);
    });
  });
});

describe('errors sent by browsers', () => {
  const SHOP = 'https://shop.example.com';

  test.concurrent('the desk’s own pages may send with a token, whatever origins a source lists', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-web');
      const answer = await desk.push(token, { message: 'sent from the settings page' }, { origin: PUBLIC_URL });
      expect(answer.status).toBe(202);
      expect(answer.headers.get('access-control-allow-origin')).toBeNull();
      expect(await desk.eventCount()).toBe(1);
    });
  });

  test.concurrent('a source without origins refuses every request with an Origin header', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');

      const answer = await desk.push(token, boom, { origin: SHOP });
      const preflight = await desk.request(ENDPOINT, { method: 'OPTIONS', headers: { origin: SHOP } });

      expect([answer.status, answer.body]).toEqual([403, { error: 'origin_not_allowed' }]);
      expect(answer.headers.get('access-control-allow-origin')).toBeNull();
      expect(preflight.status).toBe(403);
      expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
      expect(await desk.eventCount()).toBe(0);
    });
  });

  test.concurrent('a source with origins answers CORS for exactly those', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-web', { origins: `${SHOP}/, http://localhost:5173` });

      const preflight = await desk.request(ENDPOINT, {
        method: 'OPTIONS',
        headers: { origin: SHOP, 'access-control-request-method': 'POST' },
      });
      const allowed = await desk.push(token, boom, { origin: SHOP });
      const local = await desk.push(token, boom, { origin: 'http://localhost:5173' });
      const server = await desk.push(token, boom);
      const refusedBody = await desk.push(token, { nope: 1 }, { origin: SHOP });

      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe(SHOP);
      expect(preflight.headers.get('access-control-allow-methods')).toBe('POST');
      expect(preflight.headers.get('access-control-allow-headers')).toBe('Authorization, Content-Type');
      expect(preflight.headers.get('access-control-allow-credentials')).toBeNull();
      expect([allowed.status, local.status, server.status]).toEqual([202, 202, 202]);
      expect(allowed.headers.get('access-control-allow-origin')).toBe(SHOP);
      expect(allowed.headers.get('vary')).toBe('Origin');
      expect(server.headers.get('access-control-allow-origin')).toBeNull();
      expect(refusedBody.status).toBe(400);
      expect(refusedBody.headers.get('access-control-allow-origin')).toBe(SHOP);
      for (const origin of ['https://other.example.com', 'http://shop.example.com', `${SHOP}.evil.test`, 'null']) {
        const refused = await desk.push(token, boom, { origin });
        expect([origin, refused.status, refused.headers.get('access-control-allow-origin')]).toEqual([
          origin,
          403,
          null,
        ]);
      }
    });
  });

  test.concurrent('an origin of one source does not open another', async () => {
    await withDesk(async (desk) => {
      await desk.create('shop-web', { origins: SHOP });
      const { token } = await desk.create('shop-api');

      const answer = await desk.push(token, boom, { origin: SHOP });

      expect(answer.status).toBe(403);
    });
  });

  test.concurrent('settings take only web origins', async () => {
    await withDesk(async (desk) => {
      for (const origins of ['*', 'https://*.example.com', 'https://shop.example.com/cart', 'ftp://shop.example.com']) {
        const answer = await desk.admin(SOURCES, {
          body: { key: 'web', displayName: 'Web', kind: 'http', environment: 'production', settings: { origins } },
        });
        expect([origins, answer.status, answer.body]).toEqual([
          origins,
          400,
          { error: 'invalid_request', issues: [{ path: ['settings', 'origins'], code: 'not_a_web_origin' }] },
        ]);
      }
      expect(await desk.h.db.select().from(errorSources)).toEqual([]);
    });
  });
});

describe('request limits', () => {
  test('a source may send 600 requests a minute', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');
      const other = await desk.create('shop-worker');

      const statuses: number[] = [];
      while (statuses.length < PUSH_REQUESTS_PER_MINUTE) {
        const batch = Array.from({ length: 20 }, () => desk.send(token, '{'));
        statuses.push(...(await Promise.all(batch)).map((answer) => answer.status));
      }
      expect(statuses).toEqual(Array.from({ length: PUSH_REQUESTS_PER_MINUTE }, () => 400));
      const over = await desk.push(token, boom);

      expect([over.status, over.body]).toEqual([429, { error: 'rate_limited' }]);
      expect(over.headers.get('retry-after')).toBe('60');
      expect((await desk.push(other.token, boom)).status).toBe(202);
      desk.h.clock.advance(MINUTE);
      expect((await desk.push(token, boom)).status).toBe(202);
    });
  });

  test.concurrent('a source may send 6,000 errors a minute', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');
      const quiet = { errors: Array.from({ length: 100 }, () => ({ message: 'quiet', level: 'debug' })) };

      for (let sent = 0; sent < PUSH_ERRORS_PER_MINUTE; sent += 100) {
        expect((await desk.push(token, quiet)).status).toBe(202);
      }
      desk.h.clock.advance(20 * SECOND);
      const over = await desk.push(token, boom);

      expect([over.status, over.body]).toEqual([429, { error: 'rate_limited' }]);
      expect(over.headers.get('retry-after')).toBe('40');
      desk.h.clock.advance(40 * SECOND);
      expect((await desk.push(token, boom)).status).toBe(202);
    });
  });
});

describe('the limit of new tickets', () => {
  const Limited = z.object({
    error: z.literal('too_many_new_errors'),
    accepted: z.number(),
    duplicates: z.number(),
    ignored: z.number(),
    rejected: z.array(z.unknown()),
    limited: z.array(z.number()),
  });

  test.concurrent(
    'at the limit new kinds are held, known ones still count, after an hour new ones come',
    async ({ expect }) => {
      await withDesk(async (desk) => {
        const { token } = await desk.create('shop-api');
        const other = await desk.create('shop-worker');

        const first = await desk.push(token, { errors: distinct(0, 5) });
        const second = await desk.push(token, { errors: distinct(5, 5) });

        expect([first.status, second.status]).toEqual([429, 429]);
        expect(Limited.parse(first.body)).toMatchObject({ accepted: 3, rejected: [], limited: [3, 4] });
        expect(Limited.parse(second.body)).toMatchObject({ accepted: 0, limited: [0, 1, 2, 3, 4] });
        expect(first.headers.get('retry-after')).toBe('3600');
        expect((await desk.ticketRows()).map((row) => row.occurrences)).toEqual([1, 1, 1]);
        expect(await desk.eventCount()).toBe(3);
        expect(desk.jobs).toHaveLength(3);
        expect(desk.lines.filter((line) => line.level === 'warn')).toEqual([
          {
            level: 'warn',
            msg: 'desk error source reached its limit of new tickets; new kinds of error are not stored',
            attributes: { errorSourceKey: 'shop-api', code: 'too_many_new_errors', limitPerHour: 3 },
          },
        ]);
        const listed = Listed.parse((await desk.admin(SOURCES)).body).errorSources;
        expect(listed.map((source) => [source.key, source.health])).toEqual([
          ['shop-api', 'limited'],
          ['shop-worker', 'waiting'],
        ]);
        expect((await desk.admin(`${SOURCES}/shop-api/status`)).body).toMatchObject({ state: 'limited' });

        const known = await desk.push(token, distinct(0, 1)[0]);
        const unaffected = await desk.push(other.token, distinct(7, 1)[0]);
        desk.h.clock.advance(HOUR - SECOND);
        const early = await desk.push(token, { ...distinct(7, 1)[0], id: 'retry-1' });
        desk.h.clock.advance(SECOND);
        const later = await desk.push(token, { ...distinct(7, 1)[0], id: 'retry-1' });

        expect([known.status, known.body]).toEqual([202, ok({ accepted: 1 })]);
        expect(unaffected.status).toBe(202);
        expect(early.status).toBe(429);
        expect(early.headers.get('retry-after')).toBe('1');
        expect([later.status, later.body]).toEqual([202, ok({ accepted: 1 })]);
        expect((await desk.ticketRows()).map((row) => row.occurrences).sort()).toEqual([1, 1, 1, 1, 2]);
        expect(Listed.parse((await desk.admin(SOURCES)).body).errorSources[0]?.health).toBe('healthy');
      }, 3);
    },
  );
});

describe('text Postgres cannot store', () => {
  const NUL = String.fromCharCode(0);
  const HIGH = String.fromCharCode(0xd800);
  const OTHER_HIGH = String.fromCharCode(0xd801);
  const MARK = String.fromCharCode(0xfffd);

  test.concurrent('a NUL or half a surrogate pair is replaced in every text and the request is stored', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');

      const answer = await desk.push(token, {
        errors: [
          { message: `nul${NUL}here` },
          { message: `half ${HIGH} pair` },
          { message: 'operation', operation: `jobs${NUL}run${HIGH}` },
          { message: 'stack', stacktrace: `Error: x\n    at total (/app/bas${NUL}ket${HIGH}.js:1:2)` },
        ],
      });
      const single = await desk.push(token, { message: `again${NUL}` });

      expect([answer.status, answer.body]).toEqual([202, ok({ accepted: 4 })]);
      expect([single.status, single.body]).toEqual([202, ok({ accepted: 1 })]);
      const stored = await desk.h.db.select().from(errorEvents);
      expect(stored.map((event) => event.messageRedacted).sort()).toEqual(
        [`again${MARK}`, `half ${MARK} pair`, `nul${MARK}here`, 'operation', 'stack'].sort(),
      );
      expect(stored.find((event) => event.messageRedacted === 'operation')?.operation).toBe(`jobs${MARK}run${MARK}`);
    });
  });

  test.concurrent('two different ids stay different, and each is counted once', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');
      const ids = [`a${HIGH}`, `a${OTHER_HIGH}`, `a${NUL}`, `a${MARK}`];
      const errors = ids.map((id) => ({ ...boom, id }));

      const first = await desk.push(token, { errors });
      const repeated = await desk.push(token, { errors });

      expect([first.status, first.body]).toEqual([202, ok({ accepted: 4 })]);
      expect([repeated.status, repeated.body]).toEqual([202, ok({ duplicates: 4 })]);
    });
  });

  test.concurrent('a NUL cannot hide a secret or an e-mail address from redaction', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');
      const key = `ghp_${'q1W2e3R4t5'.repeat(4)}`;
      const split = (value: string, at: number) => `${value.slice(0, at)}${NUL}${value.slice(at)}`;

      const answer = await desk.push(token, {
        errors: [
          { message: `token ${split(key, 2)} refused` },
          { message: `token ${split(key, 20)}${HIGH} refused` },
          { message: `mail to ${split('erika.mustermann@web.de', 18)} failed` },
          { message: 'in a frame', stacktrace: `Error: ${split(key, 7)}\n    at run (/app/a.js:1:2)` },
          { message: 'in an operation', operation: `mail ${split('erika.mustermann@web.de', 6)}` },
        ],
      });

      expect(answer.body).toEqual(ok({ accepted: 5 }));
      const stored = JSON.stringify([await desk.h.db.select().from(errorEvents), await desk.ticketRows()]);
      for (const part of ['q1W2e3R4t5', 'mustermann', '@web', 'web.de']) expect(stored).not.toContain(part);
      expect(stored).toContain('<secret>');
      expect(stored).toContain('<email>');
    });
  });

  test.concurrent('a cut through an emoji leaves no half of it', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');

      const answer = await desk.push(token, {
        errors: [
          { message: `${'x'.repeat(1_999)}\u{1F600} tail` },
          { message: `${'y'.repeat(78)}${'\u{1F600}'.repeat(20)}` },
          { message: `z${'\u{1F600}'.repeat(3_000)}` },
        ],
      });

      expect([answer.status, answer.body]).toEqual([202, ok({ accepted: 3 })]);
      const stored = JSON.stringify([await desk.h.db.select().from(errorEvents), await desk.ticketRows()]);
      expect(stored).not.toContain(MARK);
    });
  });

  test.concurrent('a list says which entries failed, and repeating them with their id is safe', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');
      const allow = await refuseEvents(desk.h.db);
      const errors = [
        { message: 'quiet', level: 'debug', id: '0' },
        { msg: 'typo' },
        { ...boom, id: '2' },
        { message: 'flaky write', id: '3' },
        { message: 'fine too', id: '4' },
      ];

      const refused = await desk.push(token, { errors });
      await allow();
      const failed = z.object({ failed: z.array(z.number()) }).parse(refused.body).failed;
      const repeated = await desk.push(token, { errors: failed.map((index) => errors[index]) });
      const everything = await desk.push(token, { errors });

      expect(refused.status).toBe(503);
      expect(refused.body).toMatchObject({ error: 'not_stored', accepted: 2, ignored: 1, failed: [3] });
      expect(refused.body).not.toHaveProperty('limited');
      expect(refused.headers.get('retry-after')).toBeNull();
      expect([repeated.status, repeated.body]).toEqual([202, ok({ accepted: 1 })]);
      expect(everything.body).toMatchObject({ accepted: 0, duplicates: 3, ignored: 1 });
      expect(await desk.eventCount()).toBe(3);
    });
  });

  test.concurrent('a list with held and failed entries names both', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');
      await refuseEvents(desk.h.db);
      const [first, second, third] = distinct(0, 3);

      const answer = await desk.push(token, {
        errors: [first, { message: 'flaky write' }, second, third],
      });

      expect(answer.status).toBe(503);
      expect(answer.body).toMatchObject({ error: 'not_stored', accepted: 2, failed: [1], limited: [3] });
      expect(answer.headers.get('retry-after')).toBe('3600');
    }, 2);
  });

  test.concurrent('an entry Postgres refuses is rejected for good and the others are stored', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');
      await refuseEvents(desk.h.db);
      const issues = [{ field: 'event', reason: 'cannot_be_stored' }];

      const listed = await desk.push(token, { errors: [{ message: 'poison' }, boom] });
      const single = await desk.push(token, { message: 'poison' });

      expect([listed.status, listed.body]).toEqual([202, ok({ accepted: 1, rejected: [{ index: 0, issues }] })]);
      expect([single.status, single.body]).toEqual([400, { error: 'invalid_request', issues }]);
      expect(await desk.eventCount()).toBe(1);
    });
  });
});

describe('the ticket of a sent error', () => {
  const PYTHON = [
    'Traceback (most recent call last):',
    '  File "/usr/local/lib/python3.12/site-packages/django/core/handlers/base.py", line 197, in _get_response',
    '  File "/app/shop/views/checkout.py", line 54, in post',
    '  File "/app/shop/models/basket.py", line 21, in total',
    "KeyError: 'price'",
  ].join('\n');

  const JAVA = [
    'java.lang.NullPointerException: Cannot invoke "Order.getTotal()" because "order" is null',
    '\tat com.acme.shop.orders.OrderService.total(OrderService.java:48)',
    '\tat com.acme.shop.web.OrderController.show(OrderController.java:22)',
    '\tat org.springframework.web.method.support.InvocableHandlerMethod.doInvoke(InvocableHandlerMethod.java:255)',
    '\tat java.base/java.lang.Thread.run(Thread.java:1583)',
  ].join('\n');

  test.concurrent('shows the own frames of a Python and of a Java stack trace', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');

      await desk.push(token, { message: "'price'", type: 'KeyError', stacktrace: PYTHON });
      await desk.push(token, { message: 'order is null', type: 'NullPointerException', stacktrace: JAVA });

      const [python, java] = await desk.ticketRows();
      const own = (excerpt: string) =>
        excerpt.split('\n').filter((line) => line.startsWith('  at ') && !line.endsWith('[dependency]'));
      expect(own(python?.excerpt ?? '')).toEqual([
        '  at total (shop/models/basket.py:21)',
        '  at post (shop/views/checkout.py:54)',
      ]);
      expect(own(java?.excerpt ?? '')).toEqual([
        '  at OrderService.total (com/acme/shop/orders/OrderService.java:48)',
        '  at OrderController.show (com/acme/shop/web/OrderController.java:22)',
      ]);
      const stored = await desk.h.db.select({ frames: errorEvents.frames }).from(errorEvents);
      expect(stored.every((event) => event.frames.some((frame) => frame.foreign !== true))).toBe(true);
    });
  });

  test.concurrent('follows the privacy of its project and its ignore rules', async () => {
    await withDesk(async (desk) => {
      await desk.h.db.update(projects).set({ privacy: 'healthcare-de' }).where(eq(projects.key, 'DESK'));
      await desk.h.db.insert(ignoreRules).values({
        id: desk.h.auth.ids.generate(),
        field: 'operation',
        pattern: 'health.check',
        reason: 'noise',
        createdAt: desk.h.clock.nowDate(),
        createdBy: 'test',
      });
      const { token } = await desk.create('shop-api');

      const answer = await desk.push(token, {
        errors: [
          { message: 'Patient Erika Mustermann, born 12.04.1980, was not found', type: 'LookupError' },
          { message: 'ping', operation: 'health.check' },
        ],
      });

      expect(answer.body).toEqual(
        ok({ accepted: 1, ignored: 1, ignoredReasons: [{ index: 1, reason: 'ignore_rule' }] }),
      );
      const stored = JSON.stringify([await desk.h.db.select().from(errorEvents), await desk.ticketRows()]);
      expect(stored).not.toContain('Mustermann');
      expect(stored).not.toContain('12.04.1980');
    });
  });

  test.concurrent('an off project keeps personal data and still hides a secret', async () => {
    await withDesk(async (desk) => {
      await desk.h.db.update(projects).set({ privacy: 'off' }).where(eq(projects.key, 'DESK'));
      const { token } = await desk.create('shop-api');
      const stripeKey = ['sk_live_', '4eC39HqLyjWDarjtT1zdp7dc'].join('');

      const answer = await desk.push(token, {
        message: `charge for anna@acme.test failed with key ${stripeKey}`,
        type: 'ChargeError',
        operation: `charge ${stripeKey}`,
      });

      expect(answer.body).toEqual(ok({ accepted: 1 }));
      const stored = JSON.stringify([await desk.h.db.select().from(errorEvents), await desk.ticketRows()]);
      expect(stored).not.toContain(stripeKey);
      expect(stored).toContain('charge for anna@acme.test failed with key <secret>');
    });
  });

  test.concurrent('counts the environment of the event for the release lifecycle', async () => {
    await withDesk(async (desk) => {
      await desk.h.configure({ staging: { graceMs: 0 } });
      const { token } = await desk.create('shop-api', { environment: 'dev' });
      await desk.push(token, boom);
      const [opened] = await desk.ticketRows();
      const ticket = await desk.h.adopt(opened?.key ?? '', {
        status: 'ready-on-staging',
        fixes: [{ prNumber: 100, mergeSha: shaOf(100) }],
      });
      const environmentId = desk.h.environmentIds.staging ?? '';
      await recordDeployment(
        { db: desk.h.db, clock: desk.h.clock, ids: desk.h.auth.ids, access: SYSTEM_ACCESS },
        {
          ticketId: ticket.id,
          environmentId,
          version: '1.116.1',
          deployedAt: desk.h.clock.nowDate(),
          fixIds: ticket.fixIds,
          mode: 'record_only',
        },
      );
      desk.h.clock.advance(MINUTE);

      await desk.push(token, boom);
      expect(await desk.h.statusOf(ticket.key)).toBe('ready-on-staging');
      await desk.push(token, { ...boom, environment: 'staging' });

      expect(await desk.h.statusOf(ticket.key)).toBe('backlog');
      expect((await desk.ticketRows())[0]?.environments).toEqual(['dev', 'staging']);
    });
  });

  test.concurrent('health says never heard, then healthy, and never silent', async () => {
    await withDesk(async (desk) => {
      const { token } = await desk.create('shop-api');
      const health = async () => Listed.parse((await desk.admin(SOURCES)).body).errorSources[0]?.health;
      expect(await health()).toBe('waiting');

      await desk.push(token, boom);
      expect(await health()).toBe('healthy');

      desk.h.clock.advance(60 * DAY);
      expect(await health()).toBe('healthy');
      expect((await desk.admin(`${SOURCES}/shop-api/status`)).body).toMatchObject({ state: 'healthy' });
    });
  });
});
