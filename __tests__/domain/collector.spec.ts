import { type CollectorJudgement, judgeCollector } from '@desk/domain/collector.ts';
import { describe, expect, test } from 'vitest';

const MINUTE_MS = 60_000;
const NOW_MS = Date.parse('2026-11-22T12:00:00Z');

function heardAt(minutesAgo: number, overrides: Partial<NonNullable<CollectorJudgement['state']>> = {}) {
  return { lastSeenAtMs: NOW_MS - minutesAgo * MINUTE_MS, intervalMs: MINUTE_MS, sources: [], ...overrides };
}

function judge(input: Partial<CollectorJudgement>) {
  return judgeCollector({
    nowMs: NOW_MS,
    errorSourceCreatedAtMs: NOW_MS - 24 * 60 * MINUTE_MS,
    observedSinceMs: null,
    state: null,
    ...input,
  });
}

describe('judgeCollector silence', () => {
  test.concurrent('an error source that never sent a heartbeat is silent 15 minutes after it was created', () => {
    expect(judge({ errorSourceCreatedAtMs: NOW_MS - 15 * MINUTE_MS })).toEqual({
      healthy: true,
      silent: false,
      silentAfterMs: 15 * MINUTE_MS,
      sources: [],
    });
    expect(judge({ errorSourceCreatedAtMs: NOW_MS - 15 * MINUTE_MS - 1 })).toMatchObject({
      healthy: false,
      silent: true,
      silentAfterMs: 15 * MINUTE_MS,
    });
  });

  test.concurrent('the last heartbeat restarts the clock when it is newer than the error source', () => {
    expect(judge({ state: heardAt(14) })).toMatchObject({ silent: false, healthy: true });
    expect(judge({ state: heardAt(16) })).toMatchObject({ silent: true, healthy: false });
  });

  test.concurrent('an error source created after its stale heartbeat counts from its creation', () => {
    expect(judge({ errorSourceCreatedAtMs: NOW_MS - 5 * MINUTE_MS, state: heardAt(600) })).toMatchObject({
      silent: false,
    });
  });

  test.concurrent('silence is counted from when this desk started listening, not from before it was running', () => {
    expect(judge({ state: heardAt(600), observedSinceMs: NOW_MS - 15 * MINUTE_MS })).toMatchObject({
      silent: false,
      healthy: true,
    });
    expect(judge({ state: heardAt(600), observedSinceMs: NOW_MS - 15 * MINUTE_MS - 1 })).toMatchObject({
      silent: true,
    });
    expect(judge({ observedSinceMs: NOW_MS - 15 * MINUTE_MS })).toMatchObject({ silent: false });
    expect(judge({ state: heardAt(2), observedSinceMs: NOW_MS - 600 * MINUTE_MS })).toMatchObject({ silent: false });
  });

  test.concurrent('the threshold is the larger of 15 minutes and ten reported intervals', () => {
    const slow = { intervalMs: 3 * MINUTE_MS };

    expect(judge({ state: heardAt(29, slow) })).toMatchObject({ silent: false, silentAfterMs: 30 * MINUTE_MS });
    expect(judge({ state: heardAt(31, slow) })).toMatchObject({ silent: true, silentAfterMs: 30 * MINUTE_MS });
    expect(judge({ state: heardAt(16, { intervalMs: 10_000 }) })).toMatchObject({
      silent: true,
      silentAfterMs: 15 * MINUTE_MS,
    });
  });
});

describe('judgeCollector sources', () => {
  const reading = (source: 'logs' | 'traces', failures: number, watermarkAgeMin: number | null) => ({
    source,
    failures,
    watermarkAtMs: watermarkAgeMin === null ? null : NOW_MS - watermarkAgeMin * MINUTE_MS,
  });

  test.concurrent('a source is unhealthy at three reported failures, not at two', () => {
    const verdict = judge({ state: heardAt(0, { sources: [reading('logs', 2, 1), reading('traces', 3, 1)] }) });

    expect(verdict.sources).toEqual([
      { source: 'logs', failures: 2, stale: false, healthy: true },
      { source: 'traces', failures: 3, stale: false, healthy: false },
    ]);
    expect(verdict).toMatchObject({ healthy: false, silent: false });
  });

  test.concurrent('a watermark older than the threshold is stale, a null watermark is not', () => {
    const verdict = judge({
      state: heardAt(0, { sources: [reading('logs', 0, 15), reading('traces', 0, null)] }),
    });
    const older = judge({ state: heardAt(0, { sources: [reading('logs', 0, 16)] }) });

    expect(verdict.sources).toEqual([
      { source: 'logs', failures: 0, stale: false, healthy: true },
      { source: 'traces', failures: 0, stale: false, healthy: true },
    ]);
    expect(older.sources).toEqual([{ source: 'logs', failures: 0, stale: true, healthy: false }]);
    expect(older.healthy).toBe(false);
  });

  test.concurrent('staleness scales with the reported interval', () => {
    const state = heardAt(0, { intervalMs: 3 * MINUTE_MS, sources: [reading('logs', 0, 20)] });

    expect(judge({ state }).sources).toEqual([{ source: 'logs', failures: 0, stale: false, healthy: true }]);
  });

  test.concurrent('a stored watermark is not stale for time before this desk started listening', () => {
    const state = heardAt(0, { sources: [reading('logs', 0, 600), reading('traces', 0, 600)] });

    const verdict = judge({ state, observedSinceMs: NOW_MS - 10 * MINUTE_MS });

    expect(verdict.sources).toEqual([
      { source: 'logs', failures: 0, stale: false, healthy: true },
      { source: 'traces', failures: 0, stale: false, healthy: true },
    ]);
    expect(verdict).toMatchObject({ healthy: true, silent: false });
  });

  test.concurrent(
    'with no newer watermark the source goes stale once the desk has listened longer than the threshold',
    () => {
      const state = heardAt(0, { sources: [reading('logs', 0, 600)] });

      expect(judge({ state, observedSinceMs: NOW_MS - 15 * MINUTE_MS }).sources).toEqual([
        { source: 'logs', failures: 0, stale: false, healthy: true },
      ]);
      expect(judge({ state, observedSinceMs: NOW_MS - 15 * MINUTE_MS - 1 }).sources).toEqual([
        { source: 'logs', failures: 0, stale: true, healthy: false },
      ]);
    },
  );

  test.concurrent('a watermark newer than the start of the desk is counted from the watermark', () => {
    const observedSinceMs = NOW_MS - 600 * MINUTE_MS;

    expect(judge({ state: heardAt(0, { sources: [reading('logs', 0, 15)] }), observedSinceMs }).sources).toEqual([
      { source: 'logs', failures: 0, stale: false, healthy: true },
    ]);
    expect(judge({ state: heardAt(0, { sources: [reading('logs', 0, 16)] }), observedSinceMs }).sources).toEqual([
      { source: 'logs', failures: 0, stale: true, healthy: false },
    ]);
  });

  test.concurrent('three reported failures are unhealthy however briefly the desk has listened', () => {
    const state = heardAt(0, { sources: [reading('logs', 3, 600), reading('traces', 2, 600)] });

    const verdict = judge({ state, observedSinceMs: NOW_MS - MINUTE_MS });

    expect(verdict.sources).toEqual([
      { source: 'logs', failures: 3, stale: false, healthy: false },
      { source: 'traces', failures: 2, stale: false, healthy: true },
    ]);
    expect(verdict).toMatchObject({ healthy: false, silent: false });
  });

  test.concurrent('a null watermark is never stale, however long the desk has listened', () => {
    const state = heardAt(0, { sources: [reading('logs', 0, null)] });

    expect(judge({ state, observedSinceMs: NOW_MS - 600 * MINUTE_MS }).sources).toEqual([
      { source: 'logs', failures: 0, stale: false, healthy: true },
    ]);
  });
});
