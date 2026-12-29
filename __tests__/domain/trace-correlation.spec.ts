import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { applyTraceCorrelation, listCorrelationCandidates, TRACE_CORRELATION } from '@desk/domain/trace-correlation.ts';
import { logCaptures, spanCaptures, traceIds } from '@tests/fixtures/correlated-events.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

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

const SHARED = TRACE_CORRELATION.minShared;

describe('trace correlation is error-only', () => {
  test.concurrent('a mirrored ticket is neither correlated nor a candidate, and the errors still pair up', async () => {
    await withWatcher(async (h) => {
      h.fake.seedIssue({ title: 'Reported by a person', body: 'body', labels: ['bug'] });
      await h.mirror().pass();
      const ids = traceIds('a', 4);
      await h.ingest(logCaptures(ids));
      expect((await correlate(h, 'DESK-2')).attachedTo).toBeNull();

      await h.ingest(spanCaptures(ids));

      expect(await correlate(h, 'DESK-1')).toEqual({ attachedTo: null, absorbed: [] });
      expect((await correlate(h, 'DESK-2')).attachedTo).toBe(await idOf(h, 'DESK-3'));
      expect(await canonicalKeyOf(h, 'DESK-1')).toBeNull();
      expect(await canonicalKeyOf(h, 'DESK-2')).toBe('DESK-3');
    });
  });

  test.concurrent(
    'the correlation pass lists only error tickets although a mirrored ticket is open and has no canonical',
    async () => {
      await withWatcher(async (h) => {
        h.fake.seedIssue({ title: 'Reported by a person', body: 'body', labels: ['bug'] });
        await h.mirror().pass();
        await h.ingest(logCaptures(traceIds('a', 4)));

        const candidates = await listCorrelationCandidates(h.db, SYSTEM_ACCESS, {
          activeSince: new Date(h.clock.nowDate().getTime() - 86_400_000),
          checkedBefore: new Date(h.clock.nowDate().getTime() + 3_600_000),
          limit: 50,
        });

        expect(candidates.map((candidate) => candidate.ticketId)).toEqual([await idOf(h, 'DESK-2')]);
      });
    },
  );
});

describe('trace correlation', () => {
  test.concurrent('constants are the documented ones', () => {
    expect(TRACE_CORRELATION).toMatchObject({ minShared: 2, minRatio: 0.8 });
  });

  test.concurrent('a log ticket publishing first attaches to the span ticket', async () => {
    await withWatcher(async (h) => {
      const ids = traceIds('a', 4);
      await h.ingest([...logCaptures(ids), ...spanCaptures(ids)]);
      const result = await correlate(h, 'DESK-1');
      expect(result.attachedTo).toBe(await idOf(h, 'DESK-2'));
      expect(await canonicalKeyOf(h, 'DESK-1')).toBe('DESK-2');
    });
  });

  test.concurrent('a span ticket publishing first absorbs the log ticket', async () => {
    await withWatcher(async (h) => {
      const ids = traceIds('a', 4);
      await h.ingest([...logCaptures(ids), ...spanCaptures(ids)]);
      const result = await correlate(h, 'DESK-2');
      expect(result.attachedTo).toBeNull();
      expect(result.absorbed).toEqual([await idOf(h, 'DESK-1')]);
      expect(await canonicalKeyOf(h, 'DESK-1')).toBe('DESK-2');
      expect(await canonicalKeyOf(h, 'DESK-2')).toBeNull();
    });
  });

  test.concurrent('the verdict does not depend on which side was ingested first', async () => {
    await withWatcher(async (h) => {
      const ids = traceIds('a', 3);
      await h.ingest(spanCaptures(ids));
      await h.ingest(logCaptures(ids));
      await correlate(h, 'DESK-2');
      expect(await canonicalKeyOf(h, 'DESK-2')).toBe('DESK-1');
    });
  });

  test.concurrent('fewer shared traces than the minimum attach nothing', async () => {
    await withWatcher(async (h) => {
      const ids = traceIds('a', SHARED - 1);
      await h.ingest([...logCaptures(ids), ...spanCaptures(ids)]);
      expect((await correlate(h, 'DESK-1')).attachedTo).toBeNull();
      expect((await correlate(h, 'DESK-2')).absorbed).toEqual([]);
    });
  });

  test.concurrent('a low overlap ratio attaches nothing even above the minimum count', async () => {
    await withWatcher(async (h) => {
      const logs = traceIds('a', 10);
      const spans = [...logs.slice(0, SHARED), ...traceIds('b', 8)];
      await h.ingest([...logCaptures(logs), ...spanCaptures(spans)]);
      expect((await correlate(h, 'DESK-1')).attachedTo).toBeNull();
      expect(await canonicalKeyOf(h, 'DESK-1')).toBeNull();
    });
  });

  test.concurrent('the same trace ids in two error sources do not correlate', async () => {
    await withWatcher(async (h) => {
      await h.addErrorSource('prod');
      const ids = traceIds('a', 4);
      await h.ingest(logCaptures(ids));
      await h.ingestInto('prod', spanCaptures(ids));
      expect((await correlate(h, 'DESK-1')).attachedTo).toBeNull();
    });
  });

  test.concurrent('two tickets of the same kind are left alone', async () => {
    await withWatcher(async (h) => {
      const ids = traceIds('a', 4);
      await h.ingest([...logCaptures(ids), ...logCaptures(ids, { message: 'another log failure' }, 'b')]);
      expect((await correlate(h, 'DESK-1')).attachedTo).toBeNull();
      expect(await canonicalKeyOf(h, 'DESK-2')).toBeNull();
    });
  });

  test.concurrent('different services do not correlate', async () => {
    await withWatcher(async (h) => {
      const ids = traceIds('a', 4);
      await h.ingest([...logCaptures(ids), ...spanCaptures(ids, { service: 'shop-frontend' })]);
      expect((await correlate(h, 'DESK-1')).attachedTo).toBeNull();
    });
  });

  test.concurrent('a closed or already attached candidate is skipped', async () => {
    await withWatcher(async (h) => {
      const ids = traceIds('a', 4);
      await h.ingest([...logCaptures(ids), ...spanCaptures(ids)]);
      await h.db.update(tickets).set({ closedAt: h.clock.nowDate() }).where(eq(tickets.key, 'DESK-2'));
      expect((await correlate(h, 'DESK-1')).attachedTo).toBeNull();
    });
  });
});

describe('the correlation candidates', () => {
  test.concurrent(
    'are the open, unattached error tickets seen since the cutoff and not checked since the recheck cutoff, never-checked first',
    async () => {
      await withWatcher(async (h) => {
        await h.ingest(
          ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta'].map((name) =>
            erroredSpanEvent({ naturalKey: `candidate-${name}`, operation: `flow.${name}-get` }),
          ),
        );
        const now = h.clock.nowDate();
        const hourAgo = new Date(now.getTime() - 3_600_000);
        await h.db.update(tickets).set({ correlationCheckedAt: now }).where(eq(tickets.key, 'DESK-1'));
        await h.db.update(tickets).set({ correlationCheckedAt: hourAgo }).where(eq(tickets.key, 'DESK-2'));
        await h.db.update(tickets).set({ closedAt: now }).where(eq(tickets.key, 'DESK-4'));
        await h.db
          .update(tickets)
          .set({ canonicalTicketId: await idOf(h, 'DESK-3') })
          .where(eq(tickets.key, 'DESK-5'));
        const [stale] = await h.db
          .select({ fingerprintId: tickets.fingerprintId })
          .from(tickets)
          .where(eq(tickets.key, 'DESK-6'));
        if (stale?.fingerprintId == null) throw new Error('DESK-6 has no fingerprint');
        await h.db
          .update(fingerprints)
          .set({ lastSeenAt: new Date(now.getTime() - 3 * 86_400_000) })
          .where(eq(fingerprints.id, stale.fingerprintId));
        const cutoffs = {
          activeSince: new Date(now.getTime() - 86_400_000),
          checkedBefore: new Date(now.getTime() - 600_000),
        };

        const all = await listCorrelationCandidates(h.db, SYSTEM_ACCESS, { ...cutoffs, limit: 50 });
        const first = await listCorrelationCandidates(h.db, SYSTEM_ACCESS, { ...cutoffs, limit: 1 });

        expect(all.map((candidate) => candidate.ticketId)).toEqual([await idOf(h, 'DESK-3'), await idOf(h, 'DESK-2')]);
        expect(first.map((candidate) => candidate.ticketId)).toEqual([await idOf(h, 'DESK-3')]);
      });
    },
  );

  test.concurrent('need no publication: a ticket with no GitHub issue at all is a candidate', async () => {
    await withWatcher(async (h) => {
      await h.ingest(logCaptures(traceIds('a', 4)));
      const now = h.clock.nowDate();

      const candidates = await listCorrelationCandidates(h.db, SYSTEM_ACCESS, {
        activeSince: new Date(now.getTime() - 86_400_000),
        checkedBefore: now,
        limit: 50,
      });

      expect(candidates.map((candidate) => candidate.ticketId)).toEqual([await idOf(h, 'DESK-1')]);
    });
  });
});
