import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { applyTraceCorrelation, TRACE_CORRELATION } from '@desk/domain/trace-correlation.ts';
import { logCaptures, spanCaptures, traceIds } from '@tests/fixtures/correlated-events.ts';
import type { ErrorEventFixture } from '@tests/fixtures/error-events.ts';
import { type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const WINDOW = TRACE_CORRELATION.coincidenceMs;

async function idOf(h: WatcherHarness, key: string): Promise<string> {
  const [row] = await h.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row.id;
}

async function canonicalKeyOf(h: WatcherHarness, key: string): Promise<string | null> {
  const [row] = await h.db.select({ id: tickets.canonicalTicketId }).from(tickets).where(eq(tickets.key, key));
  if (row === undefined || row.id === null) return null;
  const [canonical] = await h.db.select({ key: tickets.key }).from(tickets).where(eq(tickets.id, row.id));
  return canonical?.key ?? null;
}

function correlate(h: WatcherHarness, key: string) {
  return idOf(h, key).then((ticketId) =>
    applyTraceCorrelation({ db: h.db, clock: h.clock, ids: h.ids, access: SYSTEM_ACCESS }, ticketId),
  );
}

function shifted(events: ErrorEventFixture[], offsetMs: number): ErrorEventFixture[] {
  return events.map((event) => ({
    ...event,
    occurredAt: new Date(Date.parse(String(event.occurredAt)) + offsetMs).toISOString(),
  }));
}

function traceless(ids: readonly string[], overrides: ErrorEventFixture = {}, tag = ''): ErrorEventFixture[] {
  return logCaptures(ids, { traceId: null, spanId: null, ...overrides }, tag);
}

describe('time correlation of log tickets without trace ids', () => {
  test.concurrent('constants are the documented ones', () => {
    expect(TRACE_CORRELATION).toMatchObject({ coincidenceMs: 250, minShared: 2, minRatio: 0.8 });
  });

  test.concurrent('a traceless log ticket attaches to the coincident span ticket and records the method', async () => {
    await withWatcher(async (h) => {
      const ids = traceIds('a', 5);
      await h.ingest([...traceless(ids), ...shifted(spanCaptures(ids), WINDOW - 1)]);
      const result = await correlate(h, 'DESK-1');
      expect(result.attachedTo).toBe(await idOf(h, 'DESK-2'));
      expect(await canonicalKeyOf(h, 'DESK-1')).toBe('DESK-2');
      const history = await h.db
        .select({ to: ticketHistory.toValue })
        .from(ticketHistory)
        .where(eq(ticketHistory.ticketId, await idOf(h, 'DESK-1')));
      expect(JSON.stringify(history)).toContain('time-correlation');
    });
  });

  test.concurrent('a span ticket publishing first absorbs the traceless log ticket', async () => {
    await withWatcher(async (h) => {
      const ids = traceIds('a', 5);
      await h.ingest([...traceless(ids), ...spanCaptures(ids)]);
      const result = await correlate(h, 'DESK-2');
      expect(result.absorbed).toEqual([await idOf(h, 'DESK-1')]);
      expect(await canonicalKeyOf(h, 'DESK-1')).toBe('DESK-2');
    });
  });

  test.concurrent('events further apart than the window attach nothing', async () => {
    await withWatcher(async (h) => {
      const ids = traceIds('a', 5);
      await h.ingest([...traceless(ids), ...shifted(spanCaptures(ids), WINDOW + 1)]);
      expect((await correlate(h, 'DESK-1')).attachedTo).toBeNull();
    });
  });

  test.concurrent('fewer coincident events than the minimum attach nothing', async () => {
    await withWatcher(async (h) => {
      const ids = traceIds('a', TRACE_CORRELATION.minShared - 1);
      await h.ingest([...traceless(ids), ...spanCaptures(ids)]);
      expect((await correlate(h, 'DESK-1')).attachedTo).toBeNull();
    });
  });

  test.concurrent('a low coincidence ratio attaches nothing', async () => {
    await withWatcher(async (h) => {
      const logs = traceIds('a', 10);
      const spans = [...spanCaptures(logs.slice(0, 3)), ...shifted(spanCaptures(traceIds('b', 7)), 30_000)];
      await h.ingest([...traceless(logs), ...spans]);
      expect((await correlate(h, 'DESK-1')).attachedTo).toBeNull();
    });
  });

  test.concurrent('different services do not correlate by time', async () => {
    await withWatcher(async (h) => {
      const ids = traceIds('a', 5);
      await h.ingest([...traceless(ids), ...spanCaptures(ids, { service: 'shop-frontend' })]);
      expect((await correlate(h, 'DESK-1')).attachedTo).toBeNull();
    });
  });

  test.concurrent('different error sources do not correlate by time', async () => {
    await withWatcher(async (h) => {
      await h.addErrorSource('prod');
      const ids = traceIds('a', 5);
      await h.ingest(traceless(ids));
      await h.ingestInto('prod', spanCaptures(ids));
      expect((await correlate(h, 'DESK-1')).attachedTo).toBeNull();
    });
  });

  test.concurrent('two span tickets coincide equally: nothing attaches', async () => {
    await withWatcher(async (h) => {
      const ids = traceIds('a', 5);
      await h.ingest([
        ...traceless(ids),
        ...spanCaptures(ids),
        ...shifted(spanCaptures(traceIds('b', 5), { operation: 'other.operation', errorCode: 'OTHER_CODE' }), 10),
      ]);
      expect(await canonicalKeyOf(h, 'DESK-1')).toBeNull();
      expect((await correlate(h, 'DESK-1')).attachedTo).toBeNull();
      expect(await canonicalKeyOf(h, 'DESK-1')).toBeNull();
    });
  });

  test.concurrent('the span ticket with the most coincidences wins over a weaker one', async () => {
    await withWatcher(async (h) => {
      const ids = traceIds('a', 6);
      await h.ingest([
        ...traceless(ids),
        ...spanCaptures(ids),
        ...spanCaptures(traceIds('b', 3), { operation: 'other.operation', errorCode: 'OTHER_CODE' }),
      ]);
      expect((await correlate(h, 'DESK-1')).attachedTo).toBe(await idOf(h, 'DESK-2'));
    });
  });

  test.concurrent('a log ticket whose events carry trace ids uses the trace path, never the time path', async () => {
    await withWatcher(async (h) => {
      const ids = traceIds('a', 5);
      await h.ingest([...logCaptures(ids), ...spanCaptures(traceIds('b', 5))]);
      expect((await correlate(h, 'DESK-1')).attachedTo).toBeNull();
      expect(await canonicalKeyOf(h, 'DESK-1')).toBeNull();
    });
  });
});
