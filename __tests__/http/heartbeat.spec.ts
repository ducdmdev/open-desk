import { collectorStates } from '@desk/database/schemas/collector-states.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { ensureCollectorUser } from '@desk/domain/auth.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { type LoggedLine, recordingLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { mutableClock } from '@tests/fixtures/mutable-clock.ts';
import {
  createTestDatabase,
  type ErrorSourceOptions,
  insertErrorSource,
  insertUser,
  mintTokenFor,
  resolveAuthDeps,
} from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const START = '2026-11-22T10:00:00Z';

type Harness = {
  stagingToken: string;
  prodToken: string;
  adminToken: string;
  lines: LoggedLine[];
  post(body: unknown, bearer?: string): Promise<Response>;
  states(): Promise<(typeof collectorStates.$inferSelect)[]>;
  advance(ms: number): void;
  disable(key: string): Promise<void>;
};

function heartbeat(overrides: Record<string, unknown> = {}) {
  return {
    errorSourceKey: 'staging',
    collectorVersion: '1.117.0',
    environmentTag: 'development',
    payload: 'redacted',
    intervalMs: 60_000,
    sources: [{ source: 'logs', watermarkAt: '2026-11-22T09:59:00.000Z', failures: 0, lastError: null }],
    ...overrides,
  };
}

async function withApp(run: (harness: Harness) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const clock = mutableClock(auth.clock, auth.clock.parseIso(START));
    const deps = { ...auth, clock, access: SYSTEM_ACCESS };
    const recorded = recordingLog();
    const app = createApp({
      login: UNUSED_LOGIN,
      ...deps,
      version: 'test',
      publicUrl: 'http://localhost:3600',
      bootstrapToken: null,
      resolveSession: noSession,
      ingest: {
        redact: await scope.resolve(redactUtility),
        fingerprint: await scope.resolve(fingerprintUtility),
        log: recorded.log,
      },
      projectAccess: everyProject,
    });
    const addCollector = async (key: string, options: ErrorSourceOptions): Promise<string> => {
      await insertErrorSource(deps, key, options);
      const collector = await ensureCollectorUser(deps, { errorSourceKey: key, actor: 'test' });
      if (collector.status !== 'ok') throw new Error(`no collector for ${key}`);
      return mintTokenFor(deps, collector.userId, { errorSourceId: collector.errorSourceId });
    };
    const stagingToken = await addCollector('staging', {
      environmentTag: 'development',
      environment: 'staging',
      payload: 'redacted',
    });
    const prodToken = await addCollector('production', { environmentTag: 'production', payload: 'structured' });
    await run({
      stagingToken,
      prodToken,
      adminToken: await mintTokenFor(deps, await insertUser(deps, { login: 'alice', role: 'admin' })),
      lines: recorded.lines,
      post: async (body, bearer) => {
        const headers = new Headers({ 'content-type': 'application/json' });
        if (bearer !== undefined) headers.set('authorization', `Bearer ${bearer}`);
        return app.request('/api/ingest/heartbeat', {
          method: 'POST',
          headers,
          body: typeof body === 'string' ? body : JSON.stringify(body),
        });
      },
      states: () => deps.db.select().from(collectorStates),
      advance: (ms) => clock.advance(ms),
      disable: async (key) => {
        await deps.db.update(errorSources).set({ enabled: false }).where(eq(errorSources.key, key));
      },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

describe('POST /api/ingest/heartbeat', () => {
  test.concurrent('stores the state of the token error source and a second heartbeat replaces it', async () => {
    await withApp(async ({ stagingToken, post, states, advance }) => {
      const first = await post(heartbeat(), stagingToken);
      advance(60_000);
      const second = await post(
        heartbeat({
          collectorVersion: '1.118.0',
          intervalMs: 30_000,
          sources: [
            {
              source: 'logs',
              watermarkAt: '2026-11-22T10:00:30+00:00',
              failures: 2,
              lastError: 'victoria_network_error',
            },
            { source: 'traces', watermarkAt: null, failures: 0, lastError: null },
          ],
        }),
        stagingToken,
      );

      expect([first.status, await first.json()]).toEqual([200, { ok: true, privacy: 'standard' }]);
      expect([second.status, await second.json()]).toEqual([200, { ok: true, privacy: 'standard' }]);
      const rows = await states();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        lastSeenAt: new Date('2026-11-22T10:01:00.000Z'),
        collectorVersion: '1.118.0',
        intervalMs: 30_000,
        sources: [
          { source: 'logs', watermarkAt: '2026-11-22T10:00:30Z', failures: 2, lastError: 'victoria_network_error' },
          { source: 'traces', watermarkAt: null, failures: 0, lastError: null },
        ],
        createdAt: new Date('2026-11-22T10:00:00.000Z'),
        updatedAt: new Date('2026-11-22T10:01:00.000Z'),
        deletedAt: null,
      });
    });
  });

  test.concurrent('the token must be a collector token of the very error source it reports for', async () => {
    await withApp(async ({ stagingToken, prodToken, adminToken, post, states, disable }) => {
      const body = heartbeat();

      const otherErrorSource = await post(body, prodToken);
      const unknownErrorSource = await post(heartbeat({ errorSourceKey: 'nowhere' }), stagingToken);
      const anonymous = await post(body);
      const admin = await post(body, adminToken);
      await disable('staging');
      const disabled = await post(body, stagingToken);

      expect([otherErrorSource.status, await otherErrorSource.json()]).toEqual([
        403,
        { error: 'error_source_mismatch' },
      ]);
      expect([unknownErrorSource.status, await unknownErrorSource.json()]).toEqual([
        403,
        { error: 'error_source_mismatch' },
      ]);
      expect(anonymous.status).toBe(401);
      expect(admin.status).toBe(403);
      expect([disabled.status, await disabled.json()]).toEqual([403, { error: 'error_source_disabled' }]);
      expect(await states()).toEqual([]);
    });
  });

  test.concurrent(
    'a differing environment tag or payload gets 409 with the field names and stores nothing',
    async () => {
      await withApp(async ({ stagingToken, prodToken, post, states }) => {
        const tag = await post(heartbeat({ environmentTag: 'production' }), stagingToken);
        const payload = await post(heartbeat({ payload: 'structured' }), stagingToken);
        const both = await post(heartbeat({ environmentTag: 'production', payload: 'structured' }), stagingToken);
        const prod = await post(
          heartbeat({ errorSourceKey: 'production', environmentTag: 'production', payload: 'redacted' }),
          prodToken,
        );

        expect([tag.status, await tag.json()]).toEqual([
          409,
          { error: 'collector_config_mismatch', fields: ['environmentTag'] },
        ]);
        expect(await payload.json()).toEqual({ error: 'collector_config_mismatch', fields: ['payload'] });
        expect(await both.json()).toEqual({
          error: 'collector_config_mismatch',
          fields: ['environmentTag', 'payload'],
        });
        expect([prod.status, await prod.json()]).toEqual([
          409,
          { error: 'collector_config_mismatch', fields: ['payload'] },
        ]);
        expect(await states()).toEqual([]);
      });
    },
  );

  test.concurrent('logs one error per error source until a heartbeat is accepted again', async () => {
    await withApp(async ({ stagingToken, prodToken, post, lines }) => {
      const wrong = heartbeat({ payload: 'structured' });

      await post(wrong, stagingToken);
      await post(wrong, stagingToken);
      await post(
        heartbeat({ errorSourceKey: 'production', environmentTag: 'elsewhere', payload: 'structured' }),
        prodToken,
      );
      const afterTwo = lines.length;
      await post(heartbeat(), stagingToken);
      await post(wrong, stagingToken);

      expect(lines.slice(0, afterTwo)).toEqual([
        {
          level: 'error',
          msg: 'desk collector heartbeat does not match its error source',
          attributes: {
            'error.source': 'collector.heartbeat',
            code: 'collector_config_mismatch',
            errorSourceKey: 'staging',
            fields: ['payload'],
          },
        },
        {
          level: 'error',
          msg: 'desk collector heartbeat does not match its error source',
          attributes: {
            'error.source': 'collector.heartbeat',
            code: 'collector_config_mismatch',
            errorSourceKey: 'production',
            fields: ['environmentTag'],
          },
        },
      ]);
      expect(lines.slice(afterTwo).map((line) => [line.level, line.attributes?.errorSourceKey])).toEqual([
        ['error', 'staging'],
      ]);
    });
  });

  test.concurrent.each([
    ['a body that is not JSON', '{'],
    ['no sources list', { ...heartbeat(), sources: undefined }],
    [
      'more sources than a heartbeat carries',
      heartbeat({ sources: Array.from({ length: 9 }, (_, index) => ({ source: `stream-${index}`, failures: 0 })) }),
    ],
    ['one source twice', { ...heartbeat(), sources: ['logs', 'logs'].map((source) => ({ source, failures: 0 })) }],
    ['a source that is not a stream name', heartbeat({ sources: [{ source: 'Erika Mustermann', failures: 0 }] })],
    ['a negative failure count', heartbeat({ sources: [{ source: 'logs', failures: -1 }] })],
    [
      'a watermark that is not an ISO instant',
      heartbeat({ sources: [{ source: 'logs', failures: 0, watermarkAt: 'yesterday' }] }),
    ],
    [
      'an error text instead of a code',
      heartbeat({ sources: [{ source: 'logs', failures: 1, lastError: 'GET /select failed: 500' }] }),
    ],
    [
      'an error code over 200 characters',
      heartbeat({ sources: [{ source: 'logs', failures: 1, lastError: 'e'.repeat(201) }] }),
    ],
    ['an interval under ten seconds', heartbeat({ intervalMs: 9_999 })],
    ['an interval over one hour', heartbeat({ intervalMs: 3_600_001 })],
    ['a payload profile that does not exist', heartbeat({ payload: 'full' })],
    ['no payload profile', { ...heartbeat(), payload: undefined }],
    ['a version that is free text', heartbeat({ collectorVersion: 'build of today' })],
    ['an environment tag with a quote', heartbeat({ environmentTag: 'dev"elopment' })],
  ])('answers 400 for %s and stores nothing', async (_name, body) => {
    await withApp(async ({ stagingToken, post, states }) => {
      const response = await post(body, stagingToken);

      expect(response.status).toBe(400);
      expect(await states()).toEqual([]);
    });
  });

  test.concurrent(
    'accepts the edges: no sources, a stream of its own name, a 200-character error code, a one-hour interval',
    async () => {
      await withApp(async ({ stagingToken, post, states }) => {
        const none = await post(heartbeat({ sources: [] }), stagingToken);
        const edge = await post(
          heartbeat({
            intervalMs: 3_600_000,
            sources: [
              { source: 'traces', failures: 7, watermarkAt: null, lastError: 'e'.repeat(200) },
              { source: 'outbox_rows', failures: 0 },
            ],
          }),
          stagingToken,
        );

        expect([none.status, edge.status]).toEqual([200, 200]);
        expect((await states())[0]).toMatchObject({
          intervalMs: 3_600_000,
          sources: [
            { source: 'traces', failures: 7 },
            { source: 'outbox_rows', failures: 0 },
          ],
        });
      });
    },
  );

  test.concurrent('refuses a body over 16 KB before reading it', async () => {
    await withApp(async ({ stagingToken, post, states }) => {
      const response = await post(heartbeat({ collectorVersion: '1', padding: 'x'.repeat(17_000) }), stagingToken);

      expect([response.status, await response.json()]).toEqual([413, { error: 'payload_too_large' }]);
      expect(await states()).toEqual([]);
    });
  });
});
