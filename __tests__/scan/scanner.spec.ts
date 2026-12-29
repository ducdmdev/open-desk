import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { sourceCursors } from '@desk/database/schemas/source-cursors.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import {
  type ErrorSourceScanReport,
  findScanTarget,
  type ScanLoopState,
  type SourceReport,
} from '@desk/domain/error-sources.ts';
import type { IngestDeps, TriageRequest } from '@desk/domain/ingest.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import type { ScanTimer } from '@desk/resources/scan-timer.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { dbCursorStore } from '@desk/scan/cursor.ts';
import { createScanLoop, type ScannerDeps, SOURCE_TIME_LIMIT_MS, scanErrorSource } from '@desk/scan/scanner.ts';
import { dbSink, type EventSink } from '@desk/scan/sink.ts';
import { DEFAULT_SCAN_LIMITS } from '@desk/scan/source.ts';
import { dbScanTargets, staticScanTargets } from '@desk/scan/targets.ts';
import { type DateUtility, dateUtility } from '@desk/utilities/date.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { recordingLog } from '@tests/fixtures/log.ts';
import { defaultProjectId, insertProjects } from '@tests/fixtures/projects.ts';
import { devScanTarget, FAKE_LOGS_URL, fixtureVictoria, victoriaFixtureData } from '@tests/fixtures/victoria.ts';
import { createTestDatabase, type ErrorSourceOptions, resolveAuthDeps, testSourceColumns } from '@tests/foundation.ts';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';

const SERVICES = ['shop-backend', 'shop-frontend', 'shop-worker'];
const INTERVAL_MS = 60_000;
const WAIT = { timeout: 10_000 };
const BACKFILL_BOUNDARY = '2026-11-12T08:10:00.000Z';

type MutableClock = DateUtility & { set(iso: string): void };

function mutableClock(base: DateUtility, iso: string): MutableClock {
  let now = base.parseIso(iso);
  return {
    ...base,
    now: () => now,
    nowMs: () => now.epochMilliseconds,
    nowIso: () => now.toString(),
    nowDate: () => base.toDate(now),
    set: (next) => {
      now = base.parseIso(next);
    },
  };
}

type ManualTimer = { timer: ScanTimer; pending: { ms: number; run: () => void }[]; armed(): number[]; fire(): void };

function manualTimer(): ManualTimer {
  const pending: { ms: number; run: () => void }[] = [];
  return {
    pending,
    timer: {
      after: (ms, run) => {
        const entry = { ms, run };
        pending.push(entry);
        return () => {
          const index = pending.indexOf(entry);
          if (index >= 0) pending.splice(index, 1);
        };
      },
    },
    armed: () => pending.map((entry) => entry.ms),
    fire: () => pending.shift()?.run(),
  };
}

type Harness = {
  clock: MutableClock;
  ingest: IngestDeps;
  scanner: ScannerDeps;
  fake: ReturnType<typeof fixtureVictoria>['fake'];
  addErrorSource(key: string, options?: ErrorSourceOptions & { projectId?: string }): Promise<string>;
  cursor(key: string, source: 'logs' | 'traces'): Promise<typeof sourceCursors.$inferSelect | undefined>;
  ticketCount(): Promise<number>;
};

async function withScanner(run: (harness: Harness) => Promise<void>, startAt = '2026-11-13T08:10:00Z'): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const clock = mutableClock(await scope.resolve(dateUtility), startAt);
    const ingest: IngestDeps = {
      db: auth.db,
      clock,
      ids: auth.ids,
      events: createTicketEvents({ onListenerError: () => undefined }),
      redact: await scope.resolve(redactUtility),
      fingerprint: await scope.resolve(fingerprintUtility),
      access: SYSTEM_ACCESS,
      sourceKinds: SOURCE_KINDS,
    };
    const { fake, fetch } = fixtureVictoria(clock);
    const scanner: ScannerDeps = {
      fetch,
      clock,
      redact: ingest.redact,
      cursors: dbCursorStore({ db: auth.db, clock, ids: auth.ids }),
      sink: dbSink(ingest),
      limits: { ...DEFAULT_SCAN_LIMITS, backfillMs: 24 * 3_600_000 },
    };
    const addErrorSource: Harness['addErrorSource'] = async (key, { projectId, ...options } = {}) => {
      const id = auth.ids.generate();
      await auth.db.insert(errorSources).values({
        id,
        projectId: projectId ?? (await defaultProjectId(auth.db)),
        key,
        displayName: key,
        ...testSourceColumns(key, {
          kind: 'victoria',
          environmentTag: 'development',
          services: SERVICES,
          ...options,
        }),
        createdAt: clock.nowDate(),
        createdBy: 'test',
      });
      return id;
    };
    await addErrorSource('dev');
    await run({
      clock,
      ingest,
      scanner,
      fake,
      addErrorSource,
      cursor: async (key, source) => {
        const rows = await auth.db
          .select({ cursor: sourceCursors })
          .from(sourceCursors)
          .innerJoin(errorSources, eq(errorSources.id, sourceCursors.errorSourceId))
          .where(eq(errorSources.key, key));
        return rows.map((row) => row.cursor).find((cursor) => cursor.source === source);
      },
      ticketCount: async () => (await auth.db.select({ id: tickets.id }).from(tickets)).length,
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

const DEV_TARGET = devScanTarget();

function sourceOf(report: ErrorSourceScanReport, source: 'logs' | 'traces'): SourceReport {
  const found = report.sources.find((candidate) => candidate.source === source);
  if (found === undefined) throw new Error(`no ${source} report`);
  return found;
}

describe('scanErrorSource of sources in two projects', () => {
  test.concurrent(
    'the same errors get their own tickets per project, and one project counts both of its sources',
    async () => {
      await withScanner(async ({ scanner, ingest, addErrorSource }) => {
        await insertProjects(ingest, [{ key: 'KIOSK', name: 'kiosk', isDefault: false, repos: [] }]);
        const [kiosk] = await ingest.db.select({ id: projects.id }).from(projects).where(eq(projects.key, 'KIOSK'));
        await addErrorSource('dev-production', { environment: 'production' });
        await addErrorSource('kiosk-dev', { projectId: kiosk?.id ?? '' });

        for (const key of ['dev', 'dev-production', 'kiosk-dev']) {
          const found = await findScanTarget(ingest.db, key, SYSTEM_ACCESS, SOURCE_KINDS);
          if (found.status !== 'ok') throw new Error(`${key} target: ${found.status}`);
          await scanErrorSource(scanner, found.target);
        }

        const filed = await ingest.db
          .select({ project: projects.key, hash: fingerprints.hash, count: fingerprints.count })
          .from(tickets)
          .innerJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId))
          .innerJoin(projects, eq(projects.id, tickets.projectId))
          .orderBy(asc(fingerprints.hash));
        const countsOf = (project: string) =>
          filed.filter((row) => row.project === project).map((row) => [row.hash, row.count] as const);
        expect(countsOf('KIOSK')).toHaveLength(6);
        expect(countsOf('DESK')).toEqual(countsOf('KIOSK').map(([hash, count]) => [hash, count * 2]));
      });
    },
  );
});

describe('scanErrorSource', () => {
  test.concurrent(
    'a first scan backfills, opens tickets for the fixture errors and moves both watermarks',
    async () => {
      await withScanner(async ({ scanner, cursor, ticketCount }) => {
        const report = await scanErrorSource(scanner, DEV_TARGET);

        expect(sourceOf(report, 'logs')).toMatchObject({
          status: 'ok',
          read: 4,
          sent: 4,
          accepted: 4,
          duplicates: 0,
          watermarkAt: '2026-11-13T08:10:00Z',
          error: null,
        });
        expect(sourceOf(report, 'traces')).toMatchObject({ status: 'ok', read: 3, sent: 3, accepted: 3 });
        expect(await ticketCount()).toBe(6);
        expect(report.needsTriage).toHaveLength(6);
        expect(report.needsTriage.every((request) => request.trigger === 'new')).toBe(true);
        expect((await cursor('dev', 'logs'))?.watermarkAt?.toISOString()).toBe('2026-11-13T08:10:00.000Z');
        expect((await cursor('dev', 'traces'))?.watermarkAt?.toISOString()).toBe('2026-11-13T08:10:00.000Z');
      });
    },
  );

  test.concurrent('a named error source queries on its tag and records the events under its name', async () => {
    await withScanner(async ({ scanner, fake, ingest, addErrorSource }) => {
      await addErrorSource('stage', { environment: 'staging' });
      const found = await findScanTarget(ingest.db, 'stage', SYSTEM_ACCESS, SOURCE_KINDS);
      if (found.status !== 'ok') throw new Error(`stage target: ${found.status}`);

      const report = await scanErrorSource(scanner, found.target);

      expect(sourceOf(report, 'logs')).toMatchObject({ status: 'ok', accepted: 4 });
      expect(sourceOf(report, 'traces')).toMatchObject({ status: 'ok', accepted: 3 });
      const logQueries = fake.requests.filter((request) => request.source === 'logs');
      const traceQueries = fake.requests.filter((request) => request.source === 'traces');
      expect(logQueries.length).toBeGreaterThan(0);
      expect(traceQueries.length).toBeGreaterThan(0);
      for (const request of logQueries) {
        expect(request.params.query).toContain('deployment.environment:="development"');
      }
      for (const request of traceQueries) {
        expect(JSON.parse(request.params.tags ?? '{}')).toMatchObject({
          'resource_attr:deployment.environment': 'development',
        });
      }
      const events = await ingest.db.select({ environment: errorEvents.environment }).from(errorEvents);
      expect(new Set(events.map((event) => event.environment))).toEqual(new Set(['staging']));
      const rows = await ingest.db.select({ environments: fingerprints.environments }).from(fingerprints);
      expect(new Set(rows.flatMap((row) => row.environments))).toEqual(new Set(['staging']));
      const ticketRows = await ingest.db.select({ environments: tickets.environments }).from(tickets);
      expect(new Set(ticketRows.flatMap((row) => row.environments))).toEqual(new Set(['staging']));
    });
  });

  test.concurrent('the overlap re-reads recent records but never sends one twice', async () => {
    await withScanner(async ({ scanner, clock, cursor, ticketCount, ingest }) => {
      const first = await scanErrorSource(scanner, DEV_TARGET);
      expect(sourceOf(first, 'logs')).toMatchObject({ read: 2, accepted: 2 });
      expect(sourceOf(first, 'traces')).toMatchObject({ read: 3, accepted: 3 });

      clock.set('2026-11-13T08:03:00Z');
      const second = await scanErrorSource(scanner, DEV_TARGET);
      expect(sourceOf(second, 'logs')).toMatchObject({ read: 4, sent: 2, accepted: 2, duplicates: 0 });
      expect(sourceOf(second, 'traces')).toMatchObject({ read: 3, sent: 0, accepted: 0 });
      expect(await ticketCount()).toBe(6);

      const logsCursor = await cursor('dev', 'logs');
      if (logsCursor === undefined) throw new Error('no logs cursor');
      await ingest.db.update(sourceCursors).set({ seenKeysWindow: [] }).where(eq(sourceCursors.id, logsCursor.id));
      clock.set('2026-11-13T08:03:30Z');
      const third = await scanErrorSource(scanner, DEV_TARGET);
      expect(sourceOf(third, 'logs')).toMatchObject({ read: 3, sent: 3, accepted: 0, duplicates: 3 });
      expect(await ticketCount()).toBe(6);
    }, '2026-11-13T08:01:30Z');
  });

  test.concurrent('a failing logs source keeps its cursor and error while traces still advance', async () => {
    await withScanner(async ({ scanner, fake, cursor, clock }) => {
      fake.failWith('logs', 500);
      const failed = await scanErrorSource(scanner, DEV_TARGET);
      expect(sourceOf(failed, 'logs')).toMatchObject({ status: 'error', error: 'victoria_http_error_500' });
      expect(sourceOf(failed, 'traces')).toMatchObject({ status: 'ok', accepted: 3 });
      expect(await cursor('dev', 'logs')).toMatchObject({ lastError: 'victoria_http_error_500' });
      expect((await cursor('dev', 'logs'))?.watermarkAt?.toISOString()).toBe(BACKFILL_BOUNDARY);
      expect((await cursor('dev', 'traces'))?.watermarkAt?.toISOString()).toBe('2026-11-13T08:10:00.000Z');

      fake.failWith('logs', null);
      clock.set('2026-11-13T08:11:00Z');
      const recovered = await scanErrorSource(scanner, DEV_TARGET, { sources: ['logs'] });
      expect(recovered.sources.map((source) => source.source)).toEqual(['logs']);
      expect(sourceOf(recovered, 'logs')).toMatchObject({ status: 'ok', accepted: 4 });
      expect(await cursor('dev', 'logs')).toMatchObject({ lastError: null });
    });
  });

  test.concurrent('events that fail to store keep the cursor where it was', async () => {
    await withScanner(async ({ scanner, cursor }) => {
      const flaky: EventSink = {
        push: async (_errorSourceKey, events) => ({
          status: 'ok',
          accepted: 0,
          duplicates: 0,
          ignored: 0,
          rejected: 0,
          failed: events.length,
          needsTriage: [],
        }),
      };
      const report = await scanErrorSource({ ...scanner, sink: flaky }, DEV_TARGET);
      expect(sourceOf(report, 'logs')).toMatchObject({ status: 'error', error: 'ingest_failed_4', failed: 4 });
      expect(await cursor('dev', 'logs')).toMatchObject({ lastError: 'ingest_failed_4' });
      expect((await cursor('dev', 'logs'))?.watermarkAt?.toISOString()).toBe(BACKFILL_BOUNDARY);
      expect((await cursor('dev', 'logs'))?.seenKeysWindow).toEqual([]);

      const refusing: EventSink = { push: async () => ({ status: 'error', reason: 'error_source_disabled' }) };
      const refused = await scanErrorSource({ ...scanner, sink: refusing }, DEV_TARGET);
      expect(sourceOf(refused, 'traces')).toMatchObject({ status: 'error', error: 'sink_error_source_disabled' });

      const retried = await scanErrorSource(scanner, DEV_TARGET);
      expect(sourceOf(retried, 'logs')).toMatchObject({ status: 'ok', accepted: 4 });
    });
  });

  test.concurrent(
    'a first scan that fails keeps its backfill boundary, so a later retry still reads the oldest event',
    async () => {
      await withScanner(async ({ scanner, fake, clock, cursor }) => {
        const oldest = { ...victoriaFixtureData().logs[1], _time: '2026-11-12T08:11:00Z' };
        fake.setLogs([oldest]);
        const failing: EventSink = {
          push: async (_errorSourceKey, events) => ({
            status: 'ok',
            accepted: 0,
            duplicates: 0,
            ignored: 0,
            rejected: 0,
            failed: events.length,
            needsTriage: [],
          }),
        };
        const failed = await scanErrorSource({ ...scanner, sink: failing }, DEV_TARGET, { sources: ['logs'] });
        expect(sourceOf(failed, 'logs')).toMatchObject({ status: 'error', error: 'ingest_failed_1' });
        expect((await cursor('dev', 'logs'))?.watermarkAt?.toISOString()).toBe(BACKFILL_BOUNDARY);

        clock.set('2026-11-13T08:12:30Z');
        const retried = await scanErrorSource(scanner, DEV_TARGET, { sources: ['logs'] });
        expect(sourceOf(retried, 'logs')).toMatchObject({ status: 'ok', read: 1, accepted: 1 });
        expect((await cursor('dev', 'logs'))?.watermarkAt?.toISOString()).toBe('2026-11-13T08:12:30.000Z');
      });
    },
  );

  test.concurrent('a burst denser than the page budget inside the overlap does not stall the logs cursor', async () => {
    await withScanner(async ({ scanner, fake, clock, cursor }) => {
      const base = victoriaFixtureData().logs[1] ?? {};
      const burst = [0, 1, 2, 3, 4, 5].map((index) => ({
        ...base,
        _msg: `burst ${index}`,
        _time: `2026-11-13T08:00:00.00${index}Z`,
      }));
      const later = ['08:05', '08:06', '08:07'].map((time) => ({
        ...base,
        _msg: `later ${time}`,
        _time: `2026-11-13T${time}:00Z`,
      }));
      fake.setLogs([...burst, ...later]);
      const dense: ScannerDeps = { ...scanner, limits: { ...scanner.limits, backfillMs: 15 * 60_000 } };
      const paged = devScanTarget({ limits: { logPageLimit: 2, logMaxPages: 2, logReplayMaxPages: 1 } });

      let accepted = 0;
      for (const now of [
        '2026-11-13T08:10:00Z',
        '2026-11-13T08:11:00Z',
        '2026-11-13T08:12:00Z',
        '2026-11-13T08:13:00Z',
      ]) {
        clock.set(now);
        const report = sourceOf(await scanErrorSource(dense, paged, { sources: ['logs'] }), 'logs');
        expect(report).toMatchObject({ status: 'ok', failed: 0, rejected: 0 });
        accepted += report.accepted;
      }
      expect(accepted).toBe(9);
      expect((await cursor('dev', 'logs'))?.watermarkAt?.toISOString()).toBe('2026-11-13T08:13:00.000Z');
    });
  });

  test.concurrent(
    'traces left unread by a saturated scan are read by later scans before the cursor passes them',
    async () => {
      await withScanner(async ({ scanner, clock, cursor, addErrorSource }) => {
        await addErrorSource('ref');
        const backendOnly = { ...DEV_TARGET, services: ['shop-backend'] };
        const shortBackfill = { ...scanner.limits, backfillMs: 15 * 60_000 };
        const reference = await scanErrorSource(
          { ...scanner, limits: shortBackfill },
          { ...backendOnly, key: 'ref' },
          {
            sources: ['traces'],
          },
        );
        const expected = sourceOf(reference, 'traces').accepted;
        expect(expected).toBeGreaterThan(1);

        const starved: ScannerDeps = { ...scanner, limits: shortBackfill };
        const sparing = devScanTarget({
          services: ['shop-backend'],
          limits: { traceLimit: 2, traceMaxRequests: 3, traceReplayMaxRequests: 2 },
        });
        let accepted = 0;
        let scans = 0;
        let at = clock.now();
        for (let scan = 0; scan < 20; scan += 1) {
          const report = sourceOf(await scanErrorSource(starved, sparing, { sources: ['traces'] }), 'traces');
          expect(report).toMatchObject({ status: 'ok', failed: 0 });
          accepted += report.accepted;
          scans += 1;
          const watermark = (await cursor('dev', 'traces'))?.watermarkAt?.getTime();
          if (watermark === at.epochMilliseconds) break;
          at = at.add({ seconds: 10 });
          clock.set(at.toString());
        }
        expect((await cursor('dev', 'traces'))?.watermarkAt?.getTime()).toBe(at.epochMilliseconds);
        expect(accepted).toBe(expected);
        expect(scans).toBeGreaterThan(1);
      });
    },
  );

  test.concurrent(
    'a source that throws logs one error line with the error source, source and code, never the message',
    async () => {
      await withScanner(async ({ scanner, cursor }) => {
        const recorded = recordingLog();
        const throwing: EventSink = {
          push: async () => {
            throw new Error('sink exploded for patient Jane Doe');
          },
        };

        const report = await scanErrorSource({ ...scanner, sink: throwing, log: recorded.log }, DEV_TARGET, {
          sources: ['logs'],
        });

        expect(sourceOf(report, 'logs')).toMatchObject({ status: 'error', error: 'scan_exception' });
        expect((await cursor('dev', 'logs'))?.lastError).toBe('scan_exception');
        expect(recorded.lines).toEqual([
          {
            level: 'error',
            msg: 'desk scan source threw',
            attributes: {
              'error.source': 'scan.logs',
              errorSourceKey: 'dev',
              source: 'logs',
              code: 'scan_exception',
              'exception.type': 'Error',
            },
          },
        ]);
        expect(JSON.stringify(recorded.lines)).not.toContain('Jane Doe');
      });
    },
  );

  test.concurrent('a malformed Victoria response keeps both cursors and records invalid_response', async () => {
    await withScanner(async ({ scanner, cursor }) => {
      const html = async () => new Response('<html><body>proxy login</body></html>');
      const report = await scanErrorSource({ ...scanner, fetch: html }, DEV_TARGET);
      expect(sourceOf(report, 'logs')).toMatchObject({ status: 'error', error: 'victoria_invalid_response' });
      expect(sourceOf(report, 'traces')).toMatchObject({ status: 'error', error: 'victoria_invalid_response' });
      for (const source of ['logs', 'traces'] as const) {
        const row = await cursor('dev', source);
        expect(row?.watermarkAt?.toISOString()).toBe(BACKFILL_BOUNDARY);
        expect(row?.lastError).toBe('victoria_invalid_response');
      }
    });
  });
});

describe('createScanLoop', () => {
  test.concurrent('never runs two scans at once and refuses scan-now while one is in flight', async () => {
    await withScanner(async ({ scanner, ingest, fake }) => {
      const manual = manualTimer();
      const loop = createScanLoop(
        { ...scanner, targets: dbScanTargets(ingest.db, SOURCE_KINDS), timer: manual.timer },
        { intervalMs: INTERVAL_MS, maxBackoffMs: 15 * INTERVAL_MS },
      );
      const release = fake.hold('logs');
      const first = loop.tick();
      await vi.waitFor(() => expect(fake.requests).toHaveLength(1));

      expect(loop.tick()).toBe(first);
      expect(await loop.scanNow('dev')).toEqual({ status: 'busy' });
      expect(loop.state('dev')?.running).toBe(true);
      release();
      await first;

      expect(fake.requests.map((request) => request.source)).toEqual(['logs', 'traces', 'traces', 'traces']);
      expect(loop.state('dev')).toMatchObject({ running: false, lastFinishedAt: '2026-11-13T08:10:00Z' });
      await loop.stop();
    });
  });

  test.concurrent('schedules the next run only after the current one finished, and stop cancels it', async () => {
    await withScanner(async ({ scanner, ingest, fake }) => {
      const manual = manualTimer();
      const loop = createScanLoop(
        { ...scanner, targets: dbScanTargets(ingest.db, SOURCE_KINDS), timer: manual.timer },
        { intervalMs: INTERVAL_MS, maxBackoffMs: 15 * INTERVAL_MS },
      );
      const release = fake.hold('logs');
      loop.start();
      await vi.waitFor(() => expect(fake.requests).toHaveLength(1), WAIT);
      expect(manual.armed()).toEqual([SOURCE_TIME_LIMIT_MS]);
      release();
      await vi.waitFor(() => expect(manual.armed()).toEqual([INTERVAL_MS]), WAIT);

      manual.fire();
      await vi.waitFor(() => expect(fake.requests).toHaveLength(8), WAIT);
      await vi.waitFor(() => expect(manual.armed()).toEqual([INTERVAL_MS]), WAIT);
      await loop.stop();
      expect(manual.pending).toHaveLength(0);
    });
  });

  test.concurrent(
    'isolates a broken error source, backs off its failing source, and reports triage needs',
    async () => {
      await withScanner(async ({ scanner, ingest, fake, addErrorSource, cursor }) => {
        await addErrorSource('broken', { settings: { logsUrl: `${FAKE_LOGS_URL}/nowhere`, tracesUrl: null } });
        await addErrorSource('quiet', { enabled: false });
        await addErrorSource('pushed', { kind: 'collector' });
        const manual = manualTimer();
        const triaged: { errorSourceKey: string; requests: TriageRequest[] }[] = [];
        const loop = createScanLoop(
          {
            ...scanner,
            targets: dbScanTargets(ingest.db, SOURCE_KINDS),
            timer: manual.timer,
            onNeedsTriage: (requests, errorSourceKey) => {
              triaged.push({ errorSourceKey, requests });
            },
          },
          { intervalMs: INTERVAL_MS, maxBackoffMs: 15 * INTERVAL_MS },
        );

        await loop.tick();
        expect(await cursor('broken', 'logs')).toMatchObject({ lastError: 'victoria_http_error_404' });
        expect((await cursor('dev', 'logs'))?.watermarkAt?.toISOString()).toBe('2026-11-13T08:10:00.000Z');
        expect(loop.state('broken')?.sources).toEqual([
          { source: 'logs', failures: 1, nextAttemptAt: '2026-11-13T08:12:00Z', lastError: 'victoria_http_error_404' },
        ]);
        expect(loop.state('quiet')).toBeNull();
        expect(triaged.map((entry) => [entry.errorSourceKey, entry.requests.length])).toEqual([['dev', 6]]);

        const before = fake.requests.length;
        await loop.tick();
        expect(fake.requests.length - before).toBe(4);
        expect(loop.state('broken')?.sources[0]).toMatchObject({ failures: 1, nextAttemptAt: '2026-11-13T08:12:00Z' });
        expect(await loop.scanNow('quiet')).toEqual({ status: 'disabled' });
        expect(await loop.scanNow('pushed')).toEqual({ status: 'not_supported', kind: 'collector' });
        expect(await loop.scanNow('missing')).toEqual({ status: 'not_found' });
        const forced = await loop.scanNow('broken');
        expect(forced.status === 'ok' && forced.report.sources.map((source) => source.status)).toEqual(['error']);
        expect(loop.state('broken')?.sources[0]).toMatchObject({ failures: 2, nextAttemptAt: '2026-11-13T08:14:00Z' });
        await loop.stop();
      });
    },
  );

  test.concurrent('a needs-triage hook that throws is logged as an error and does not undo the scan', async () => {
    await withScanner(async ({ scanner, ingest, cursor }) => {
      const recorded = recordingLog();
      const loop = createScanLoop(
        {
          ...scanner,
          targets: dbScanTargets(ingest.db, SOURCE_KINDS),
          timer: manualTimer().timer,
          log: recorded.log,
          onNeedsTriage: () => {
            throw new Error('queue refused for patient Jane Doe');
          },
        },
        { intervalMs: INTERVAL_MS, maxBackoffMs: 15 * INTERVAL_MS },
      );

      await loop.tick();

      expect(recorded.lines).toEqual([
        {
          level: 'error',
          msg: 'desk needs-triage hook failed',
          attributes: { 'error.source': 'scan.needs-triage-hook', errorSourceKey: 'dev', 'exception.type': 'Error' },
        },
      ]);
      expect((await cursor('dev', 'logs'))?.watermarkAt?.toISOString()).toBe('2026-11-13T08:10:00.000Z');
      await loop.stop();
    });
  });
});

describe('createScanLoop after-tick hook', () => {
  const OPTIONS = { intervalMs: INTERVAL_MS, maxBackoffMs: 15 * INTERVAL_MS };

  test.concurrent(
    'runs after every tick with the targets and the loop state, never after scan-now or a stop',
    async () => {
      await withScanner(async ({ scanner, fake }) => {
        const views: { targets: string[]; requests: number; state: ScanLoopState | null }[] = [];
        const loop = createScanLoop(
          {
            ...scanner,
            targets: staticScanTargets([DEV_TARGET]),
            timer: manualTimer().timer,
            afterTick: (view) => {
              views.push({
                targets: view.targets.map((target) => target.key),
                requests: fake.requests.length,
                state: view.state('dev'),
              });
            },
          },
          OPTIONS,
        );

        await loop.tick();
        expect(views).toEqual([
          {
            targets: ['dev'],
            requests: 4,
            state: {
              running: false,
              lastStartedAt: '2026-11-13T08:10:00Z',
              lastFinishedAt: '2026-11-13T08:10:00Z',
              sources: [
                { source: 'logs', failures: 0, nextAttemptAt: null, lastError: null },
                { source: 'traces', failures: 0, nextAttemptAt: null, lastError: null },
              ],
            },
          },
        ]);

        await loop.scanNow('dev');
        expect(views).toHaveLength(1);

        await loop.tick();
        expect(views).toHaveLength(2);

        await loop.stop();
        await loop.tick();
        expect(views).toHaveLength(2);
      });
    },
  );

  test.concurrent('runs on a tick in which every source is backing off and nothing is scanned', async () => {
    await withScanner(async ({ scanner, addErrorSource }) => {
      const settings = { logsUrl: `${FAKE_LOGS_URL}/nowhere`, tracesUrl: null };
      const broken = devScanTarget({ key: 'broken', ...settings });
      await addErrorSource('broken', { settings });
      const states: (ScanLoopState | null)[] = [];
      const loop = createScanLoop(
        {
          ...scanner,
          targets: staticScanTargets([broken]),
          timer: manualTimer().timer,
          afterTick: (view) => {
            states.push(view.state('broken'));
          },
        },
        OPTIONS,
      );

      await loop.tick();
      await loop.tick();

      expect(states).toHaveLength(2);
      expect(states[1]?.sources).toEqual([
        { source: 'logs', failures: 1, nextAttemptAt: '2026-11-13T08:12:00Z', lastError: 'victoria_http_error_404' },
      ]);
    });
  });

  test.concurrent('runs on a tick with no targets', async () => {
    await withScanner(async ({ scanner, fake }) => {
      const calls: { targets: number; state: ScanLoopState | null }[] = [];
      const loop = createScanLoop(
        {
          ...scanner,
          targets: staticScanTargets([]),
          timer: manualTimer().timer,
          afterTick: (view) => {
            calls.push({ targets: view.targets.length, state: view.state('dev') });
          },
        },
        OPTIONS,
      );

      await loop.tick();

      expect(calls).toEqual([{ targets: 0, state: null }]);
      expect(fake.requests).toHaveLength(0);
    });
  });

  test.concurrent('runs on a tick whose target listing failed, after logging the failure', async () => {
    await withScanner(async ({ scanner }) => {
      const recorded = recordingLog();
      const calls: number[] = [];
      const loop = createScanLoop(
        {
          ...scanner,
          targets: {
            list: async () => {
              throw new Error('database unreachable');
            },
            find: async () => ({ status: 'not_found' }),
          },
          timer: manualTimer().timer,
          log: recorded.log,
          afterTick: (view) => {
            calls.push(view.targets.length);
          },
        },
        OPTIONS,
      );

      await loop.tick();

      expect(calls).toEqual([0]);
      expect(recorded.lines.map((line) => line.attributes?.['error.source'])).toEqual(['scan.list-error-sources']);
    });
  });

  const THROWING_HOOKS: [string, () => void | Promise<void>][] = [
    [
      'throws synchronously',
      () => {
        throw new Error('heartbeat refused for patient Jane Doe');
      },
    ],
    [
      'rejects',
      async () => {
        throw new Error('heartbeat refused for patient Jane Doe');
      },
    ],
  ];

  test.concurrent.each(THROWING_HOOKS)(
    'a hook that %s is logged as an error and the loop keeps ticking',
    async (_name, hook) => {
      await withScanner(async ({ scanner }) => {
        const manual = manualTimer();
        const recorded = recordingLog();
        let calls = 0;
        const loop = createScanLoop(
          {
            ...scanner,
            targets: staticScanTargets([DEV_TARGET]),
            timer: manual.timer,
            log: recorded.log,
            afterTick: () => {
              calls += 1;
              return hook();
            },
          },
          OPTIONS,
        );

        loop.start();
        await vi.waitFor(() => expect(manual.armed()).toEqual([INTERVAL_MS]), WAIT);
        expect(calls).toBe(1);

        manual.fire();
        await vi.waitFor(() => expect(calls).toBe(2), WAIT);
        await vi.waitFor(() => expect(manual.armed()).toEqual([INTERVAL_MS]), WAIT);
        await loop.stop();

        expect(recorded.lines).toEqual([
          {
            level: 'error',
            msg: 'desk after-tick hook failed',
            attributes: { 'error.source': 'scan.after-tick-hook', 'exception.type': 'Error' },
          },
          {
            level: 'error',
            msg: 'desk after-tick hook failed',
            attributes: { 'error.source': 'scan.after-tick-hook', 'exception.type': 'Error' },
          },
        ]);
        expect(JSON.stringify(recorded.lines)).not.toContain('Jane Doe');
      });
    },
  );

  test.concurrent('a slow hook delays the next tick by its own duration and no more', async () => {
    await withScanner(async ({ scanner }) => {
      const manual = manualTimer();
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered = 0;
      const loop = createScanLoop(
        {
          ...scanner,
          targets: staticScanTargets([DEV_TARGET]),
          timer: manual.timer,
          afterTick: async () => {
            entered += 1;
            await gate;
          },
        },
        OPTIONS,
      );

      loop.start();
      await vi.waitFor(() => expect(entered).toBe(1), WAIT);
      expect(manual.pending).toHaveLength(0);

      release();
      await vi.waitFor(() => expect(manual.pending).toHaveLength(1), WAIT);
      expect(manual.pending[0]?.ms).toBe(INTERVAL_MS);
      await loop.stop();
    });
  });
});
