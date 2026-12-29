import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { sourceCursors } from '@desk/database/schemas/source-cursors.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import type { SourceReport } from '@desk/domain/error-sources.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { dbCursorStore } from '@desk/scan/cursor.ts';
import { createScanLoop } from '@desk/scan/scanner.ts';
import { dbSink } from '@desk/scan/sink.ts';
import { DEFAULT_SCAN_LIMITS } from '@desk/scan/source.ts';
import { dbScanTargets } from '@desk/scan/targets.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createFakeVictoria, type FakeLogRecord, type FakeVictoria } from '@scripts/fake-victoria.ts';
import { type LoggedLine, recordingLog } from '@tests/fixtures/log.ts';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { createTestDatabase, insertErrorSource, resolveAuthDeps, type TestDeps } from '@tests/foundation.ts';
import { asc } from 'drizzle-orm';
import { Temporal } from 'temporal-polyfill';

export const SCAN_NOW = '2026-11-13T08:10:00Z';

export type ScanPass = {
  logs: SourceReport | undefined;
  opened: number;
  stored: { message: string }[];
  cursor: typeof sourceCursors.$inferSelect | undefined;
};

export type VictoriaScan = {
  db: TestDeps['db'];
  clock: MutableClock;
  fake: FakeVictoria;
  lines: LoggedLine[];
  pass(): Promise<ScanPass>;
};

export type VictoriaScanOptions = { logs: FakeLogRecord[]; newTicketsPerHour?: number };

export function logRecord(seconds: number, message: string, type: string): FakeLogRecord {
  return {
    _time: Temporal.Instant.from('2026-11-13T07:00:00Z').add({ seconds }).toString(),
    _stream_id: '0000000000000000444455556666777788889999',
    _stream: '{deployment.environment="development",service.name="shop-backend"}',
    _msg: message,
    'deployment.environment': 'development',
    'service.name': 'shop-backend',
    severity: 'ERROR',
    'exception.type': type,
    'exception.message': message,
  };
}

export async function withVictoriaScan(
  options: VictoriaScanOptions,
  run: (scan: VictoriaScan) => Promise<void>,
): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const base = await scope.resolve(dateUtility);
    const clock = mutableClock(base, base.parseIso(SCAN_NOW));
    const redact = await scope.resolve(redactUtility);
    const fingerprint = await scope.resolve(fingerprintUtility);
    const recorded = recordingLog();
    const stored = { db: auth.db, clock, ids: auth.ids };
    const fake = createFakeVictoria(clock, { logs: options.logs, traces: [] });
    const limit = options.newTicketsPerHour === undefined ? {} : { newTicketsPerHour: options.newTicketsPerHour };
    const loop = createScanLoop(
      {
        fetch: (url, init) => fake.request(url, init),
        clock,
        redact,
        cursors: dbCursorStore(stored),
        sink: dbSink({
          ...stored,
          ...limit,
          events: createTicketEvents({ onListenerError: () => undefined }),
          redact,
          fingerprint,
          sourceKinds: SOURCE_KINDS,
          log: recorded.log,
          limitNotices: new Map(),
        }),
        limits: DEFAULT_SCAN_LIMITS,
        targets: dbScanTargets(auth.db, SOURCE_KINDS, recorded.log),
        timer: { after: () => () => undefined },
        log: recorded.log,
      },
      { intervalMs: 60_000, maxBackoffMs: 900_000 },
    );
    await insertErrorSource(auth, 'victoria', { kind: 'victoria', environmentTag: 'development' });

    await run({
      db: auth.db,
      clock,
      fake,
      lines: recorded.lines,
      pass: async () => {
        const result = await loop.scanNow('victoria');
        if (result.status !== 'ok') throw new Error(`scan: ${result.status}`);
        const cursors = await auth.db.select().from(sourceCursors).orderBy(asc(sourceCursors.source));
        return {
          logs: result.report.sources.find((source) => source.source === 'logs'),
          opened: (await auth.db.select({ id: tickets.id }).from(tickets)).length,
          stored: await auth.db
            .select({ message: errorEvents.messageRedacted })
            .from(errorEvents)
            .orderBy(asc(errorEvents.occurredAt)),
          cursor: cursors.find((cursor) => cursor.source === 'logs'),
        };
      },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}
