import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { getEvidence } from '@desk/domain/errors.ts';
import { type IngestDeps, ingestEvents } from '@desk/domain/ingest.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { createTestDatabase, insertErrorSource, resolveAuthDeps } from '@tests/foundation.ts';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const TRACE = '4bf92f3577b34da6a3ce929d0e0e4736';
const STACK = 'Error: lost\n    at queryOrders (/app/src/orders.ts:10:5)\n    at loadOrder (/app/src/orders.ts:20:5)';
const OTHER_STACK = 'Error: lost\n    at readCache (/app/src/cache.ts:7:5)';

type Report = Record<string, unknown>;

function report(kind: 'log' | 'span', key: string, overrides: Report = {}): Report {
  return {
    source: kind === 'log' ? 'logs' : 'traces',
    kind,
    naturalKey: key,
    rawDigest: 'c'.repeat(64),
    occurredAt: '2026-11-13T09:59:00Z',
    service: 'shop-api',
    serviceVersion: '2.4.1',
    environment: 'development',
    level: 'error',
    operation: null,
    errorCode: null,
    exceptionType: 'OrderLookupError',
    message: 'relation orders does not exist',
    traceId: TRACE,
    spanId: null,
    ...overrides,
  };
}

async function withDesk(run: (deps: IngestDeps) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const deps: IngestDeps = {
      db: auth.db,
      clock: mutableClock(auth.clock, auth.clock.parseIso('2026-11-13T10:00:00Z')),
      ids: auth.ids,
      sourceKinds: auth.sourceKinds,
      events: createTicketEvents({ onListenerError: () => undefined }),
      redact: await scope.resolve(redactUtility),
      fingerprint: await scope.resolve(fingerprintUtility),
      access: SYSTEM_ACCESS,
    };
    await insertErrorSource(deps, 'staging', {
      environmentTag: 'development',
      environment: 'staging',
      payload: 'redacted',
    });
    await run(deps);
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function send(deps: IngestDeps, ...events: Report[]): Promise<void> {
  for (const event of events) {
    const result = await ingestEvents(deps, { errorSourceKey: 'staging', events: [event] });
    if (result.status !== 'ok' || result.accepted !== 1) throw new Error(JSON.stringify(result));
  }
}

async function ticketCounts(deps: IngestDeps): Promise<number[]> {
  const rows = await deps.db
    .select({ count: fingerprints.count })
    .from(tickets)
    .innerJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId))
    .orderBy(asc(tickets.createdAt), asc(tickets.id));
  return rows.map((row) => row.count);
}

const PAIRS: { name: string; first: Report; second: Report }[] = [
  { name: 'a log, then its span', first: report('log', 'log|1'), second: report('span', 'span|1') },
  { name: 'a span, then its log', first: report('span', 'span|1'), second: report('log', 'log|1') },
  {
    name: 'two logs with the same stack',
    first: report('log', 'log|1', { operation: 'orders.load', stacktrace: STACK }),
    second: report('log', 'log|2', { operation: 'GET /orders', stacktrace: STACK }),
  },
];

const APART: { name: string; change: Report }[] = [
  { name: 'without a trace id', change: { traceId: null } },
  { name: 'of another trace', change: { traceId: '5bf92f3577b34da6a3ce929d0e0e4737' } },
  { name: 'with another exception type', change: { exceptionType: 'CacheTimeout' } },
  { name: 'of another service', change: { service: 'shop-worker' } },
  { name: 'eleven minutes later', change: { occurredAt: '2026-11-13T10:10:30Z' } },
];

describe('reports of one failure from any kind of source', () => {
  test.concurrent.for(PAIRS)('are one ticket that counts once: $name', async ({ first, second }, { expect }) => {
    await withDesk(async (deps) => {
      await send(deps, first, second);

      expect(await ticketCounts(deps)).toEqual([1]);
    });
  });

  test.concurrent.for(APART)('stay apart when the second is $name', async ({ change }, { expect }) => {
    await withDesk(async (deps) => {
      await send(deps, report('log', 'log|1'), report('span', 'span|1', change));

      expect(await ticketCounts(deps)).toEqual([1, 1]);
    });
  });

  test.concurrent('two logs with different stacks are two occurrences', async () => {
    await withDesk(async (deps) => {
      await send(
        deps,
        report('log', 'log|1', { operation: 'orders.load', stacktrace: STACK }),
        report('log', 'log|2', { operation: 'GET /orders', stacktrace: OTHER_STACK }),
      );

      expect(await ticketCounts(deps)).toEqual([1, 1]);
    });
  });

  test.concurrent('the evidence keeps the frames when the newest occurrence has none', async () => {
    await withDesk(async (deps) => {
      await send(
        deps,
        report('log', 'log|1', { traceId: null, stacktrace: STACK }),
        report('log', 'log|2', { traceId: null, occurredAt: '2026-11-13T09:59:30Z' }),
      );
      const [ticket] = await deps.db.select({ key: tickets.key }).from(tickets);

      const found = await getEvidence(deps, ticket?.key ?? '');

      expect(await ticketCounts(deps)).toEqual([2]);
      expect(found.kind === 'found' ? found.value.frames.map((frame) => frame.function) : found.kind).toEqual([
        'queryOrders',
        'loadOrder',
      ]);
    });
  });
});
