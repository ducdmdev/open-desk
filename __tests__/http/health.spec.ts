import { collectorStates } from '@desk/database/schemas/collector-states.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { HeartbeatSchema, recordHeartbeat } from '@desk/domain/collector.ts';
import type { ScanControl, ScanLoopState, ScanSourceState } from '@desk/domain/error-sources.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { createCollectorApp } from '@desk/http/collector-app.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { dbCursorStore } from '@desk/scan/cursor.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { recordingLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { defaultProjectId } from '@tests/fixtures/projects.ts';
import {
  clockAt,
  createTestDatabase,
  type ErrorSourceOptions,
  insertUser,
  mintTokenFor,
  resolveAuthDeps,
  testSourceColumns,
} from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const NOW = '2026-11-17T10:00:00Z';
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const LOGS_URL = 'http://victoria-logs:9428';
const TRACES_URL = 'http://victoria-traces:10428';
const PUSH_SOURCE = { kind: 'collector', payload: 'redacted' } as const;
const NOW_MS = Date.parse(NOW);

function loopState(sources: ScanSourceState[]): ScanLoopState {
  return { running: false, lastStartedAt: null, lastFinishedAt: null, sources };
}

function scanControl(states: Record<string, ScanLoopState>): ScanControl {
  return {
    scanNow: async () => ({ status: 'not_found' }),
    state: (errorSourceKey) => states[errorSourceKey] ?? null,
  };
}

type HealthHarness = {
  get(): Promise<Response>;
  request(path: string): Promise<Response>;
  status(errorSourceKey: string): Promise<Response>;
  addErrorSource(key: string, options?: ErrorSourceOptions & { createdAt?: Date }): Promise<void>;
  setWatermark(key: string, source: string, ageMs: number): Promise<void>;
  heartbeat(key: string, overrides?: Record<string, unknown>): Promise<void>;
  lastHeardAgo(key: string, ageMs: number): Promise<void>;
  disable(key: string): Promise<void>;
  addHttpSource(key: string): Promise<void>;
};

type HealthOptions = { scan?: ScanControl; scanIntervalMs?: number; log?: LogUtility; observedSinceMs?: number };

async function withHealthApp(options: HealthOptions, run: (harness: HealthHarness) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const deps = await resolveAuthDeps(scope);
    const clock = clockAt(deps.clock, deps.clock.parseIso(NOW));
    const cursors = dbCursorStore({ db: deps.db, clock, ids: deps.ids });
    let adminToken: string | undefined;
    const app = createApp({
      login: UNUSED_LOGIN,
      ...deps,
      clock,
      version: '1.2.3',
      publicUrl: 'http://localhost:3600',
      bootstrapToken: null,
      resolveSession: noSession,
      ...(options.scan === undefined ? {} : { scan: options.scan }),
      ...(options.scanIntervalMs === undefined ? {} : { scanIntervalMs: options.scanIntervalMs }),
      ...(options.log === undefined ? {} : { log: options.log }),
      ...(options.observedSinceMs === undefined ? {} : { observedSinceMs: options.observedSinceMs }),
      projectAccess: everyProject,
    });
    await run({
      get: async () => app.request('/health'),
      request: async (path) => app.request(path),
      status: async (errorSourceKey) => {
        adminToken ??= await mintTokenFor(deps, await insertUser(deps, { login: 'alice', role: 'admin' }));
        return app.request(`/api/projects/DESK/error-sources/${errorSourceKey}/status`, {
          headers: { authorization: `Bearer ${adminToken}` },
        });
      },
      addErrorSource: async (key, { createdAt, kind = 'victoria', settings, ...options } = {}) => {
        const urls = kind === 'victoria' ? { logsUrl: LOGS_URL, tracesUrl: TRACES_URL } : {};
        await deps.db.insert(errorSources).values({
          id: deps.ids.generate(),
          projectId: await defaultProjectId(deps.db),
          key,
          displayName: key,
          ...testSourceColumns(key, {
            environmentTag: 'development',
            ...options,
            kind,
            settings: { ...urls, ...settings },
          }),
          createdAt: createdAt ?? clock.nowDate(),
          createdBy: 'test',
        });
      },
      setWatermark: async (key, source, ageMs) => {
        const at = clock.now();
        await cursors.advance(key, source, {
          watermarkAt: at.subtract({ milliseconds: ageMs }),
          seenKeys: [],
          at,
        });
      },
      heartbeat: async (key, overrides = {}) => {
        const result = await recordHeartbeat(
          { db: deps.db, clock, ids: deps.ids, access: SYSTEM_ACCESS, sourceKinds: deps.sourceKinds },
          {
            errorSourceKey: key,
            actor: 'test',
            heartbeat: HeartbeatSchema.parse({
              errorSourceKey: key,
              collectorVersion: '1.117.0',
              environmentTag: 'development',
              payload: 'redacted',
              intervalMs: MINUTE_MS,
              sources: [],
              ...overrides,
            }),
          },
        );
        expect(result).toEqual({ status: 'ok', privacy: 'standard' });
      },
      lastHeardAgo: async (key, ageMs) => {
        const [errorSource] = await deps.db
          .select({ id: errorSources.id })
          .from(errorSources)
          .where(eq(errorSources.key, key));
        await deps.db
          .update(collectorStates)
          .set({ lastSeenAt: new Date(NOW_MS - ageMs) })
          .where(eq(collectorStates.errorSourceId, errorSource?.id ?? ''));
      },
      disable: async (key) => {
        await deps.db.update(errorSources).set({ enabled: false }).where(eq(errorSources.key, key));
      },
      addHttpSource: async (key) => {
        await deps.db.insert(errorSources).values({
          id: deps.ids.generate(),
          projectId: await defaultProjectId(deps.db),
          key,
          displayName: key,
          kind: 'http',
          settings: {},
          environment: 'production',
          createdAt: clock.nowDate(),
          createdBy: 'test',
        });
      },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function withStaleness(
  scanIntervalMs: number,
  watermarkAgeMs: number,
  run: (response: Response) => Promise<void>,
): Promise<void> {
  await withHealthApp({ scan: scanControl({}), scanIntervalMs }, async ({ get, addErrorSource, setWatermark }) => {
    await addErrorSource('dev', { settings: { tracesUrl: null } });
    await setWatermark('dev', 'logs', watermarkAgeMs);
    await run(await get());
  });
}

describe('GET /health', () => {
  test.concurrent('answers ok with the running version, no scan section and no credentials', async () => {
    await withHealthApp({}, async ({ get }) => {
      const response = await get();

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true, name: 'desk', version: '1.2.3', scan: null });
    });
  });

  test.concurrent('stays 200 with scan healthy while no source reached three failures', async () => {
    const control = scanControl({
      dev: loopState([
        { source: 'logs', failures: 0, nextAttemptAt: null, lastError: null },
        { source: 'traces', failures: 2, nextAttemptAt: '2026-11-17T10:04:00Z', lastError: 'victoria_http_error_500' },
      ]),
    });
    await withHealthApp({ scan: control, scanIntervalMs: MINUTE_MS }, async ({ get, addErrorSource, setWatermark }) => {
      await addErrorSource('dev');
      await setWatermark('dev', 'logs', MINUTE_MS);
      await setWatermark('dev', 'traces', 2 * MINUTE_MS);

      const response = await get();

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        name: 'desk',
        version: '1.2.3',
        scan: { healthy: true },
      });
    });
  });

  test.concurrent('a source that nothing can send to does not turn the desk unhealthy', async ({ expect }) => {
    await withHealthApp(
      { scan: scanControl({}), scanIntervalMs: MINUTE_MS },
      async ({ get, addHttpSource, status }) => {
        await addHttpSource('shop-web');

        const response = await get();

        expect(await (await status('shop-web')).json()).toMatchObject({ state: 'no_token' });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ ok: true, scan: { healthy: true } });
      },
    );
  });

  test.concurrent('/health/version answers the version and nothing else, without a sign-in', async ({ expect }) => {
    await withHealthApp({}, async ({ request }) => {
      const response = await request('/health/version');

      expect([response.status, await response.json()]).toEqual([200, { version: '1.2.3' }]);
    });
  });

  test.concurrent('/health/version stays 200 while /health answers 503', async ({ expect }) => {
    const control = scanControl({
      dev: loopState([
        { source: 'logs', failures: 3, nextAttemptAt: '2026-11-17T10:08:00Z', lastError: 'victoria_network_error' },
      ]),
    });
    await withHealthApp({ scan: control, scanIntervalMs: MINUTE_MS }, async (harness) => {
      await harness.addErrorSource('dev', { settings: { tracesUrl: null } });
      await harness.setWatermark('dev', 'logs', MINUTE_MS);

      expect((await harness.get()).status).toBe(503);
      const response = await harness.request('/health/version');
      expect([response.status, await response.json()]).toEqual([200, { version: '1.2.3' }]);
    });
  });

  test.concurrent('a collector answers its version while it is not healthy', async ({ expect }) => {
    const collector = createCollectorApp({ version: '1.2.3', health: () => ({ healthy: false }) });

    const version = await collector.request('/health/version');

    expect((await collector.request('/health')).status).toBe(503);
    expect([version.status, await version.json()]).toEqual([200, { version: '1.2.3' }]);
  });

  test.concurrent('answers 503 with ok false once a source reached three failures', async () => {
    const control = scanControl({
      dev: loopState([
        { source: 'logs', failures: 3, nextAttemptAt: '2026-11-17T10:08:00Z', lastError: 'victoria_network_error' },
      ]),
    });
    await withHealthApp({ scan: control, scanIntervalMs: MINUTE_MS }, async ({ get, addErrorSource, setWatermark }) => {
      await addErrorSource('dev', { settings: { tracesUrl: null } });
      await setWatermark('dev', 'logs', MINUTE_MS);

      const response = await get();

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        ok: false,
        name: 'desk',
        version: '1.2.3',
        scan: { healthy: false },
      });
    });
  });

  test.concurrent('the public body carries no error source key, source, error code or watermark', async () => {
    const control = scanControl({
      'acme-kiosks': loopState([
        { source: 'logs', failures: 5, nextAttemptAt: '2026-11-17T10:08:00Z', lastError: 'victoria_network_error' },
      ]),
    });
    await withHealthApp({ scan: control, scanIntervalMs: MINUTE_MS }, async ({ get, addErrorSource, setWatermark }) => {
      await addErrorSource('acme-kiosks', { settings: { tracesUrl: null } });
      await setWatermark('acme-kiosks', 'logs', MINUTE_MS);

      const text = await (await get()).text();

      expect(Object.keys(JSON.parse(text))).toEqual(['ok', 'name', 'version', 'scan']);
      for (const detail of ['acme-kiosks', 'victoria_network_error', 'logs', '2026-11-17T09:59:00Z', LOGS_URL]) {
        expect(text).not.toContain(detail);
      }
    });
  });

  test.concurrent('the authenticated error source status carries the verdict behind a failing /health', async () => {
    const control = scanControl({
      dev: loopState([
        { source: 'logs', failures: 3, nextAttemptAt: '2026-11-17T10:08:00Z', lastError: 'victoria_network_error' },
        { source: 'traces', failures: 0, nextAttemptAt: null, lastError: null },
      ]),
    });
    await withHealthApp(
      { scan: control, scanIntervalMs: MINUTE_MS },
      async ({ status, addErrorSource, setWatermark }) => {
        await addErrorSource('dev');
        await setWatermark('dev', 'logs', MINUTE_MS);
        await setWatermark('dev', 'traces', 16 * MINUTE_MS);

        const response = await status('dev');

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          loop: {
            sources: [{ source: 'logs', failures: 3, lastError: 'victoria_network_error' }, { source: 'traces' }],
          },
          health: {
            healthy: false,
            staleAfterMs: 15 * MINUTE_MS,
            sources: [
              { source: 'logs', failures: 3, stale: false, healthy: false },
              { source: 'traces', failures: 0, stale: true, healthy: false },
            ],
          },
        });
      },
    );
  });

  test.concurrent('the status of an error source the desk reads has no verdict without a scanner', async () => {
    await withHealthApp({}, async ({ status, addErrorSource }) => {
      await addErrorSource('dev');

      expect(await (await status('dev')).json()).toMatchObject({ health: null });
    });
  });

  test.concurrent('answers 503 when a watermark is older than 15 minutes at a one-minute scan interval', async () => {
    await withStaleness(MINUTE_MS, 15 * MINUTE_MS + 1_000, async (response) => {
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ ok: false });
    });
  });

  test.concurrent('stays 200 for a watermark just inside 15 minutes at a one-minute scan interval', async () => {
    await withStaleness(MINUTE_MS, 14 * MINUTE_MS, async (response) => {
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true });
    });
  });

  test.concurrent('stays 200 for a nine-hour-old watermark at a one-hour scan interval (10 x interval)', async () => {
    await withStaleness(HOUR_MS, 9 * HOUR_MS, async (response) => {
      expect(response.status).toBe(200);
    });
  });

  test.concurrent(
    'answers 503 for an eleven-hour-old watermark at a one-hour scan interval (10 x interval)',
    async () => {
      await withStaleness(HOUR_MS, 11 * HOUR_MS, async (response) => {
        expect(response.status).toBe(503);
      });
    },
  );

  test.concurrent('does not judge staleness when the loop does not poll (no scan interval passed)', async () => {
    await withHealthApp({ scan: scanControl({}) }, async ({ get, addErrorSource, setWatermark }) => {
      await addErrorSource('dev', { settings: { tracesUrl: null } });
      await setWatermark('dev', 'logs', 24 * HOUR_MS);

      const response = await get();

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, scan: { healthy: true } });
    });
  });

  test.concurrent(
    'an unexpected failure answers 500 and logs one error line with the route and the exception type',
    async () => {
      const recorded = recordingLog();
      const broken: ScanControl = {
        scanNow: async () => ({ status: 'not_found' }),
        state: () => {
          throw new TypeError('patient Jane Doe');
        },
      };
      await withHealthApp({ scan: broken, log: recorded.log }, async ({ get, addErrorSource }) => {
        await addErrorSource('dev');

        const response = await get();

        expect([response.status, await response.json()]).toEqual([500, { error: 'internal_error' }]);
        expect(recorded.lines).toEqual([
          {
            level: 'error',
            msg: 'desk request failed',
            attributes: {
              'error.source': 'http.request',
              method: 'GET',
              route: '/health',
              'exception.type': 'TypeError',
            },
          },
        ]);
      });
    },
  );

  test.concurrent('a failure whose cause carries a code logs that code beside the exception type', async () => {
    const recorded = recordingLog();
    const broken: ScanControl = {
      scanNow: async () => ({ status: 'not_found' }),
      state: () => {
        throw new TypeError('patient Jane Doe', { cause: { code: 'ECONNRESET' } });
      },
    };
    await withHealthApp({ scan: broken, log: recorded.log }, async ({ get, addErrorSource }) => {
      await addErrorSource('dev');

      await get();

      expect(recorded.lines).toEqual([
        {
          level: 'error',
          msg: 'desk request failed',
          attributes: {
            'error.source': 'http.request',
            method: 'GET',
            route: '/health',
            'exception.type': 'TypeError',
            code: 'ECONNRESET',
          },
        },
      ]);
    });
  });

  test.concurrent('stays 200 while a collector error source is silent or reports failing sources', async () => {
    await withHealthApp(
      { scan: scanControl({}), scanIntervalMs: MINUTE_MS },
      async ({ get, addErrorSource, heartbeat }) => {
        await addErrorSource('dev', { settings: { tracesUrl: null } });
        await addErrorSource('never-heard', { ...PUSH_SOURCE, createdAt: new Date(NOW_MS - 2 * HOUR_MS) });
        await addErrorSource('failing', PUSH_SOURCE);
        await heartbeat('failing', {
          sources: [
            { source: 'logs', watermarkAt: '2026-11-16T10:00:00Z', failures: 9, lastError: 'victoria_network_error' },
          ],
        });

        const response = await get();

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          ok: true,
          name: 'desk',
          version: '1.2.3',
          scan: { healthy: true },
        });
      },
    );
  });

  test.concurrent(
    'stays 200 with no scan section when only collector error sources exist and one is silent',
    async () => {
      await withHealthApp({}, async ({ get, addErrorSource }) => {
        await addErrorSource('never-heard', { ...PUSH_SOURCE, createdAt: new Date(NOW_MS - 2 * HOUR_MS) });

        const response = await get();

        expect([response.status, await response.json()]).toEqual([
          200,
          { ok: true, name: 'desk', version: '1.2.3', scan: null },
        ]);
      });
    },
  );

  test.concurrent(
    'judges only enabled error sources the desk reads: a failing disabled or collector error source is ignored',
    async () => {
      const failing = loopState([
        { source: 'logs', failures: 9, nextAttemptAt: null, lastError: 'victoria_network_error' },
      ]);
      const control = scanControl({ disabled: failing, pushed: failing });
      await withHealthApp({ scan: control, scanIntervalMs: MINUTE_MS }, async ({ get, addErrorSource }) => {
        await addErrorSource('disabled', { enabled: false });
        await addErrorSource('pushed', PUSH_SOURCE);
        await addErrorSource('fresh', { settings: { tracesUrl: null } });

        const response = await get();

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ ok: true, scan: { healthy: true } });
      });
    },
  );
});

describe('GET /api/projects/DESK/error-sources/:key/status of a collector error source', () => {
  const READING = { source: 'logs', watermarkAt: '2026-11-17T09:59:00Z', failures: 0, lastError: null };

  test.concurrent('shows the stored collector state and a healthy verdict while it reports', async () => {
    await withHealthApp({}, async ({ status, addErrorSource, heartbeat }) => {
      await addErrorSource('staging', PUSH_SOURCE);
      await heartbeat('staging', {
        sources: [READING, { source: 'traces', watermarkAt: null, failures: 1, lastError: 'victoria_network_error' }],
      });

      const response = await status('staging');

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        errorSource: { key: 'staging', kind: 'collector', settings: { payload: 'redacted' } },
        cursors: [],
        loop: null,
        collector: {
          lastSeenAt: '2026-11-17T10:00:00Z',
          collectorVersion: '1.117.0',
          intervalMs: MINUTE_MS,
          sources: [READING, { source: 'traces', watermarkAt: null, failures: 1, lastError: 'victoria_network_error' }],
        },
        health: {
          healthy: true,
          silent: false,
          silentAfterMs: 15 * MINUTE_MS,
          sources: [
            { source: 'logs', failures: 0, stale: false, healthy: true },
            { source: 'traces', failures: 1, stale: false, healthy: true },
          ],
        },
      });
    });
  });

  test.concurrent(
    'an error source that never sent a heartbeat has no collector block and is silent after 15 minutes',
    async () => {
      await withHealthApp({}, async ({ status, addErrorSource }) => {
        await addErrorSource('fresh', { ...PUSH_SOURCE, createdAt: new Date(NOW_MS - 14 * MINUTE_MS) });
        await addErrorSource('old', { ...PUSH_SOURCE, createdAt: new Date(NOW_MS - 16 * MINUTE_MS) });

        expect(await (await status('fresh')).json()).toMatchObject({
          collector: null,
          health: { healthy: true, silent: false, silentAfterMs: 15 * MINUTE_MS, sources: [] },
        });
        expect(await (await status('old')).json()).toMatchObject({
          collector: null,
          health: { healthy: false, silent: true, silentAfterMs: 15 * MINUTE_MS, sources: [] },
        });
      });
    },
  );

  test.concurrent(
    'a desk that has only just started does not call a collector silent for time before it ran',
    async () => {
      await withHealthApp({ observedSinceMs: NOW_MS - 14 * MINUTE_MS }, async ({ status, addErrorSource }) => {
        await addErrorSource('quiet', { ...PUSH_SOURCE, createdAt: new Date(NOW_MS - 600 * MINUTE_MS) });

        expect(await (await status('quiet')).json()).toMatchObject({ health: { healthy: true, silent: false } });
      });
      await withHealthApp({ observedSinceMs: NOW_MS - 16 * MINUTE_MS }, async ({ status, addErrorSource }) => {
        await addErrorSource('quiet', { ...PUSH_SOURCE, createdAt: new Date(NOW_MS - 600 * MINUTE_MS) });

        expect(await (await status('quiet')).json()).toMatchObject({ health: { healthy: false, silent: true } });
      });
    },
  );

  test.concurrent(
    'reported failures and a stale watermark make the source and the error source unhealthy',
    async () => {
      await withHealthApp({}, async ({ status, addErrorSource, heartbeat }) => {
        await addErrorSource('staging', PUSH_SOURCE);
        await heartbeat('staging', {
          sources: [
            { ...READING, failures: 3, lastError: 'victoria_http_error_500' },
            { source: 'traces', watermarkAt: '2026-11-17T09:44:00Z', failures: 0, lastError: null },
          ],
        });

        expect(await (await status('staging')).json()).toMatchObject({
          health: {
            healthy: false,
            silent: false,
            sources: [
              { source: 'logs', failures: 3, stale: false, healthy: false },
              { source: 'traces', failures: 0, stale: true, healthy: false },
            ],
          },
        });
      });
    },
  );

  test.concurrent(
    'a desk that restarted inside the threshold does not call the stored watermarks stale for time before it ran',
    async () => {
      const stored = [
        { source: 'logs', watermarkAt: '2026-11-17T09:44:00Z', failures: 0, lastError: null },
        { source: 'traces', watermarkAt: '2026-11-17T09:44:00Z', failures: 0, lastError: null },
      ];
      await withHealthApp(
        { observedSinceMs: NOW_MS - 10 * MINUTE_MS },
        async ({ status, addErrorSource, heartbeat, lastHeardAgo }) => {
          await addErrorSource('production', PUSH_SOURCE);
          await heartbeat('production', { sources: stored });
          await lastHeardAgo('production', 16 * MINUTE_MS);

          expect(await (await status('production')).json()).toMatchObject({
            health: {
              healthy: true,
              silent: false,
              sources: [
                { source: 'logs', failures: 0, stale: false, healthy: true },
                { source: 'traces', failures: 0, stale: false, healthy: true },
              ],
            },
          });
        },
      );
      await withHealthApp(
        { observedSinceMs: NOW_MS - 16 * MINUTE_MS },
        async ({ status, addErrorSource, heartbeat }) => {
          await addErrorSource('production', PUSH_SOURCE);
          await heartbeat('production', { sources: stored });

          expect(await (await status('production')).json()).toMatchObject({
            health: {
              healthy: false,
              silent: false,
              sources: [
                { source: 'logs', failures: 0, stale: true, healthy: false },
                { source: 'traces', failures: 0, stale: true, healthy: false },
              ],
            },
          });
        },
      );
    },
  );

  test.concurrent('a disabled collector error source shows its state but no verdict', async () => {
    await withHealthApp({}, async ({ status, addErrorSource, heartbeat, disable }) => {
      await addErrorSource('staging', PUSH_SOURCE);
      await heartbeat('staging', { sources: [READING] });
      await disable('staging');

      expect(await (await status('staging')).json()).toMatchObject({
        collector: { collectorVersion: '1.117.0' },
        health: null,
      });
    });
  });

  test.concurrent(
    'the status of an error source the desk reads keeps its shape and gains no collector block',
    async () => {
      const control = scanControl({
        dev: loopState([{ source: 'logs', failures: 0, nextAttemptAt: null, lastError: null }]),
      });
      await withHealthApp(
        { scan: control, scanIntervalMs: MINUTE_MS },
        async ({ status, addErrorSource, setWatermark }) => {
          await addErrorSource('dev', { settings: { tracesUrl: null } });
          await setWatermark('dev', 'logs', MINUTE_MS);

          const body = z.record(z.string(), z.unknown()).parse(await (await status('dev')).json());

          expect(Object.keys(body).sort()).toEqual([
            'cursors',
            'errorSource',
            'firstTicket',
            'health',
            'loop',
            'state',
            'ticketCount',
          ]);
          expect(body).toMatchObject({
            errorSource: { kind: 'victoria' },
            health: { healthy: true },
            ticketCount: 0,
            firstTicket: null,
          });
        },
      );
    },
  );
});
