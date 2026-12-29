import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeskDb } from '@desk/database/schema.ts';
import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { ensureCollectorUser } from '@desk/domain/auth.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { createCollectorApp } from '@desk/http/collector-app.ts';
import {
  type CentralResult,
  type CentralTransport,
  createCentralTransport,
} from '@desk/resources/central-transport.ts';
import { collectorStateStorage } from '@desk/resources/collector-state-storage.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import type { ScanTimer } from '@desk/resources/scan-timer.ts';
import { type Collector, createCollector } from '@desk/scan/collector.ts';
import { type FileCursorStore, fileCursorStore } from '@desk/scan/file-cursor-store.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import { type RedactUtility, redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import type { FakeLogRecord, FakeVictoria } from '@scripts/fake-victoria.ts';
import { type LoggedLine, recordingLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { devScanTarget, fixtureVictoria, victoriaFixtureData } from '@tests/fixtures/victoria.ts';
import {
  changeSourceSettings,
  createTestDatabase,
  type ErrorSourceOptions,
  insertErrorSource,
  mintTokenFor,
  resolveAuthDeps,
} from '@tests/foundation.ts';

export const CENTRAL_URL = 'https://errors.example.test';
export const START = '2026-11-13T08:10:00Z';
export const INTERVAL_MS = 60_000;
export const COLLECTOR_VERSION = '1.117.0';
export const SERVICES = ['shop-backend', 'shop-frontend', 'shop-worker'];

export type CentralRequest = {
  path: string;
  status: number;
  body: unknown;
  raw: string;
  answer: unknown;
  authorization: string | null;
};

export type Intercept = (
  forward: () => Promise<Response> | Response,
  request: { path: string; body: unknown },
) => Promise<Response>;

export type ManualTimer = { timer: ScanTimer; pending: { ms: number; run: () => void }[] };

export type BuildOptions = {
  errorSourceKey?: string;
  token?: string;
  environmentTag?: string;
  payload?: 'redacted' | 'structured';
  stateDir?: string;
  tracesUrl?: string | null;
};

export type Run = {
  collector: Collector;
  cursors: FileCursorStore;
  lines: LoggedLine[];
  timers: ManualTimer;
  health(): Promise<{ status: number; body: unknown }>;
  tickAfter(ms: number): Promise<void>;
};

export type ExtraErrorSource = ErrorSourceOptions & { key: string };

export type CollectorHarness = {
  clock: MutableClock;
  desk: { db: DeskDb; ids: IdUtility; redact: RedactUtility };
  fake: FakeVictoria;
  token: string;
  otherToken: string;
  tokens: Record<string, string>;
  stateDir: string;
  requests: CentralRequest[];
  results: { path: string; result: CentralResult<unknown> }[];
  deskLines: LoggedLine[];
  intercept(fn: Intercept | null): void;
  build(options?: BuildOptions): Run;
  addLog(record: Partial<FakeLogRecord>): void;
  changeSettings(changes: Record<string, unknown>): Promise<void>;
  eventsRequests(): CentralRequest[];
  heartbeatRequests(): CentralRequest[];
  counts(): Promise<{ events: number; fingerprints: number; tickets: number }>;
  rows(): Promise<{
    events: (typeof errorEvents.$inferSelect)[];
    fingerprints: (typeof fingerprints.$inferSelect)[];
    tickets: (typeof tickets.$inferSelect)[];
  }>;
  environments(): Promise<{ events: Set<string | null>; fingerprints: Set<string>; tickets: Set<string> }>;
};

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

export const eventsPath = '/api/ingest/events';
export const heartbeatPath = '/api/ingest/heartbeat';

export async function withCollector(
  run: (harness: CollectorHarness) => Promise<void>,
  errorSource: ErrorSourceOptions = { environmentTag: 'development', environment: 'staging', payload: 'redacted' },
  extraErrorSources: readonly ExtraErrorSource[] = [],
  desk: { newTicketsPerHour?: number } = {},
): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  const stateDir = await mkdtemp(join(tmpdir(), 'desk-collector-'));
  try {
    const auth = await resolveAuthDeps(scope);
    const clock = mutableClock(auth.clock, auth.clock.parseIso(START));
    const deps = { ...auth, clock, access: SYSTEM_ACCESS };
    const redact = await scope.resolve(redactUtility);
    const fingerprint = await scope.resolve(fingerprintUtility);
    const deskLog = recordingLog();
    const app = createApp({
      login: UNUSED_LOGIN,
      ...deps,
      version: 'central-test',
      publicUrl: 'http://localhost:3600',
      bootstrapToken: null,
      resolveSession: noSession,
      ingest: {
        redact,
        fingerprint,
        log: deskLog.log,
        ...desk,
      },
      projectAccess: everyProject,
    });
    await insertErrorSource(deps, 'staging', errorSource);
    await insertErrorSource(deps, 'other', { environmentTag: 'other', payload: 'redacted' });
    for (const { key, ...options } of extraErrorSources) {
      await insertErrorSource(deps, key, options);
      await mkdir(join(stateDir, key));
    }
    const tokenOf = async (key: string): Promise<string> => {
      const collector = await ensureCollectorUser(deps, { errorSourceKey: key, actor: 'test' });
      if (collector.status !== 'ok') throw new Error(`no collector user for ${key}`);
      return mintTokenFor(deps, collector.userId, { errorSourceId: collector.errorSourceId });
    };
    const token = await tokenOf('staging');
    const otherToken = await tokenOf('other');
    const tokens: Record<string, string> = { staging: token, other: otherToken };
    for (const { key } of extraErrorSources) tokens[key] = await tokenOf(key);
    const { fake, fetch: victoriaFetch } = fixtureVictoria(clock);
    const storage = await scope.resolve(collectorStateStorage);
    const requests: CentralRequest[] = [];
    const results: CollectorHarness['results'] = [];
    let intercepted: Intercept | null = null;

    const seam = async (url: string, init: RequestInit): Promise<Response> => {
      const path = new URL(url).pathname;
      const raw = String(init.body);
      const body: unknown = JSON.parse(raw);
      const forward = async () => app.request(url, init);
      const response = intercepted === null ? await forward() : await intercepted(forward, { path, body });
      requests.push({
        path,
        status: response.status,
        body,
        raw,
        answer: await response
          .clone()
          .json()
          .catch(() => null),
        authorization: new Headers(init.headers).get('authorization'),
      });
      return response;
    };

    const harness: CollectorHarness = {
      clock,
      desk: { db: deps.db, ids: deps.ids, redact },
      fake,
      token,
      otherToken,
      tokens,
      stateDir,
      requests,
      results,
      deskLines: deskLog.lines,
      intercept: (fn) => {
        intercepted = fn;
      },
      build: (options = {}) => {
        const recorded = recordingLog();
        const timers = manualTimer();
        const errorSourceKey = options.errorSourceKey ?? 'staging';
        const cursors = fileCursorStore({
          storage,
          directory: options.stateDir ?? (errorSourceKey === 'staging' ? stateDir : join(stateDir, errorSourceKey)),
          clock,
          log: recorded.log,
        });
        const inner = createCentralTransport(
          { baseUrl: CENTRAL_URL, token: options.token ?? tokens[errorSourceKey] ?? token, version: COLLECTOR_VERSION },
          seam,
        );
        const transport: CentralTransport = {
          post: async (path, body, schema) => {
            const result = await inner.post(path, body, schema);
            results.push({ path, result });
            return result;
          },
        };
        const collector = createCollector({
          settings: {
            target: devScanTarget({
              key: errorSourceKey,
              environmentTag: options.environmentTag ?? 'development',
              services: SERVICES,
              ...(options.tracesUrl === undefined ? {} : { tracesUrl: options.tracesUrl }),
            }),
            environmentTag: options.environmentTag ?? 'development',
            payload: options.payload ?? 'redacted',
            version: COLLECTOR_VERSION,
            intervalMs: INTERVAL_MS,
            backfillMs: 24 * 3_600_000,
          },
          transport,
          fetch: victoriaFetch,
          cursors,
          clock,
          redact,
          fingerprint,
          timer: timers.timer,
          log: recorded.log,
        });
        const health = createCollectorApp({ version: COLLECTOR_VERSION, health: collector.health });
        return {
          collector,
          cursors,
          lines: recorded.lines,
          timers,
          health: async () => {
            const response = await health.request('/health');
            return { status: response.status, body: await response.json() };
          },
          tickAfter: async (ms) => {
            clock.advance(ms);
            await collector.tick();
          },
        };
      },
      addLog: (record) => {
        const base = victoriaFixtureData().logs[1] ?? {};
        fake.setLogs([...victoriaFixtureData().logs, { ...base, ...record }]);
      },
      changeSettings: (changes) => changeSourceSettings(deps.db, 'staging', changes),
      eventsRequests: () => requests.filter((request) => request.path === eventsPath),
      heartbeatRequests: () => requests.filter((request) => request.path === heartbeatPath),
      rows: async () => ({
        events: await deps.db.select().from(errorEvents),
        fingerprints: await deps.db.select().from(fingerprints),
        tickets: await deps.db.select().from(tickets),
      }),
      counts: async () => ({
        events: (await deps.db.select({ id: errorEvents.id }).from(errorEvents)).length,
        fingerprints: (await deps.db.select({ id: fingerprints.id }).from(fingerprints)).length,
        tickets: (await deps.db.select({ id: tickets.id }).from(tickets)).length,
      }),
      environments: async () => ({
        events: new Set(
          (await deps.db.select({ value: errorEvents.environment }).from(errorEvents)).map((row) => row.value),
        ),
        fingerprints: new Set(
          (await deps.db.select({ value: fingerprints.environments }).from(fingerprints)).flatMap((row) => row.value),
        ),
        tickets: new Set(
          (await deps.db.select({ value: tickets.environments }).from(tickets)).flatMap((row) => row.value),
        ),
      }),
    };
    await run(harness);
  } finally {
    await scope.dispose();
    await database.dispose();
    await rm(stateDir, { recursive: true, force: true });
  }
}
