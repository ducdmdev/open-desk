import type { ScanTarget } from '@desk/domain/error-sources.ts';
import { type PullSource, pullAdapter, type ReaderDeps } from '@desk/scan/adapters/adapter.ts';
import type { CursorState, CursorStore } from '@desk/scan/cursor.ts';
import { createScanLoop, SCAN_CONCURRENCY, type ScanLoop, SOURCE_TIME_LIMIT_MS } from '@desk/scan/scanner.ts';
import type { EventSink } from '@desk/scan/sink.ts';
import { DEFAULT_SCAN_LIMITS, rawDigest, type SourceReader } from '@desk/scan/source.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope } from '@pumped-fn/lite';
import { recordingLog } from '@tests/fixtures/log.ts';
import { mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { describe, test } from 'vitest';
import { z } from 'zod';

const AT = '2026-11-13T08:10:00Z';
const INTERVAL_MS = 60_000;

type Read = { key: string; signal: AbortSignal; answer(): void };

type Turns = {
  loop: ScanLoop;
  reads: Read[];
  opened(): string[];
  unanswered(): string[];
  pushed: string[];
  cursorErrors: string[];
  lines: ReturnType<typeof recordingLog>['lines'];
  reachTimeLimit(): void;
  advance(ms: number): void;
};

type Options = { sources: readonly string[]; silent?: readonly string[]; concurrency?: number };

function eventOf(key: string, occurredAt: string) {
  return {
    source: 'rows',
    kind: 'log' as const,
    naturalKey: `${key}|${occurredAt}`,
    rawDigest: rawDigest({ key, occurredAt }),
    occurredAt,
    service: 'shop-backend',
    message: 'row failed',
  };
}

async function withTurns(options: Options, run: (turns: Turns) => Promise<void>): Promise<void> {
  const scope = createScope();
  try {
    const date = await scope.resolve(dateUtility);
    const clock = mutableClock(date, date.parseIso(AT));
    const reads: Read[] = [];
    const answered = new Set<Read>();
    const silent = new Set(options.silent ?? options.sources);
    const reader = (deps: ReaderDeps, key: string): SourceReader =>
      async function* readWhenAnswered(window) {
        await new Promise<void>((resolve) => {
          const read: Read = {
            key,
            signal: deps.signal,
            answer: () => {
              answered.add(read);
              resolve();
            },
          };
          reads.push(read);
          if (!silent.has(key)) read.answer();
        });
        const events = [eventOf(key, window.to.subtract({ seconds: 1 }).toString())];
        yield { status: 'page', events, skipped: 0, truncated: false, coveredUntil: window.to };
      };
    const kind = pullAdapter({
      kind: 'gated',
      label: 'Gated',
      fields: [],
      settings: z.object({}).strict(),
      summary: () => ({}),
      environmentTag: () => null,
      traceViewerUrl: () => null,
      streams: () => ['rows'],
      reader: (deps, target) => reader(deps, target.key),
    });
    const opened = kind.open({});
    if (opened.status !== 'ok') throw new Error('the gated kind takes no settings');
    const targets: ScanTarget<PullSource>[] = options.sources.map((key) => ({
      key,
      services: [],
      source: opened.source,
    }));
    const held = new Map<string, CursorState>();
    const cursorErrors: string[] = [];
    const cursors: CursorStore = {
      load: async (key) => held.get(key) ?? { watermarkAt: null, seenKeys: [] },
      advance: async (key, _source, input) => {
        held.set(key, {
          watermarkAt: input.watermarkAt ?? held.get(key)?.watermarkAt ?? null,
          seenKeys: input.seenKeys,
        });
      },
      recordError: async (key, _source, input) => {
        cursorErrors.push(`${key} ${input.error}`);
      },
    };
    const pushed: string[] = [];
    const sink: EventSink = {
      push: async (key, events) => {
        pushed.push(key);
        const accepted = events.length;
        return { status: 'ok', accepted, duplicates: 0, ignored: 0, rejected: 0, failed: 0, needsTriage: [] };
      },
    };
    const armed: { ms: number; run: () => void }[] = [];
    const recorded = recordingLog();
    const loop = createScanLoop(
      {
        fetch: async () => {
          throw new Error('the gated kind makes no request');
        },
        clock,
        redact: await scope.resolve(redactUtility),
        cursors,
        sink,
        limits: DEFAULT_SCAN_LIMITS,
        targets: {
          list: async () => targets,
          find: async (key) => {
            const target = targets.find((candidate) => candidate.key === key);
            return target === undefined ? { status: 'not_found' } : { status: 'ok', target };
          },
        },
        timer: {
          after: (ms, fire) => {
            const entry = { ms, run: fire };
            armed.push(entry);
            return () => {
              const index = armed.indexOf(entry);
              if (index >= 0) armed.splice(index, 1);
            };
          },
        },
        log: recorded.log,
      },
      {
        intervalMs: INTERVAL_MS,
        maxBackoffMs: 900_000,
        ...(options.concurrency === undefined ? {} : { concurrency: options.concurrency }),
      },
    );
    await run({
      loop,
      reads,
      opened: () => reads.map((read) => read.key),
      unanswered: () => reads.filter((read) => !answered.has(read)).map((read) => read.key),
      pushed,
      cursorErrors,
      lines: recorded.lines,
      reachTimeLimit: () => {
        for (const entry of armed.filter((candidate) => candidate.ms === SOURCE_TIME_LIMIT_MS)) entry.run();
      },
      advance: (ms) => clock.advance(ms),
    });
    await loop.stop();
  } finally {
    await scope.dispose();
  }
}

const SEVEN = ['s1', 's2', 's3', 's4', 's5', 's6', 's7'];

describe('the turns of one scan pass', () => {
  test.concurrent('a source that never answers does not delay another one', async ({ expect }) => {
    await withTurns({ sources: ['stuck', 'quick'], silent: ['stuck'] }, async (turns) => {
      const pass = turns.loop.tick();
      await expect.poll(() => turns.pushed).toEqual(['quick']);
      await expect.poll(() => turns.loop.state('quick')?.running).toBe(false);
      const stillReading = turns.loop.state('stuck')?.running;
      turns.reachTimeLimit();
      await pass;

      expect(stillReading).toBe(true);
      expect(turns.loop.state('stuck')?.sources).toMatchObject([{ failures: 1, lastError: 'scan_timeout' }]);
      expect(turns.loop.state('quick')?.sources).toMatchObject([{ failures: 0, lastError: null }]);
      expect(turns.cursorErrors).toEqual(['stuck scan_timeout']);
    });
  });

  test.concurrent('at most four are read at once, and none twice at a time', async ({ expect }) => {
    await withTurns({ sources: SEVEN }, async (turns) => {
      const pass = turns.loop.tick();
      await expect.poll(() => turns.opened()).toEqual(['s1', 's2', 's3', 's4']);
      const samePass = turns.loop.tick();
      const testWhileRead = await turns.loop.scanNow('s1');
      turns.reads[1]?.answer();
      await expect.poll(() => turns.opened()).toEqual(['s1', 's2', 's3', 's4', 's5']);
      const together = turns.unanswered();
      await expect
        .poll(() => {
          for (const read of turns.reads) read.answer();
          return turns.pushed.length;
        })
        .toBe(SEVEN.length);
      await pass;

      expect(SCAN_CONCURRENCY).toBe(4);
      expect(samePass).toBe(pass);
      expect(testWhileRead).toEqual({ status: 'busy' });
      expect(together).toEqual(['s1', 's3', 's4', 's5']);
      expect(turns.opened()).toEqual(SEVEN);
    });
  });

  test.concurrent('a source over its time limit is cancelled, counts as failed and backs off', async ({ expect }) => {
    await withTurns({ sources: ['stuck'] }, async (turns) => {
      const pass = turns.loop.tick();
      await expect.poll(() => turns.opened()).toEqual(['stuck']);
      const cancelledBefore = turns.reads[0]?.signal.aborted;
      turns.reachTimeLimit();
      await pass;
      const failed = turns.loop.state('stuck')?.sources;
      await turns.loop.tick();
      const readWhileBackingOff = turns.opened().length;
      turns.advance(2 * INTERVAL_MS);
      const retry = turns.loop.tick();
      await expect.poll(() => turns.opened()).toEqual(['stuck', 'stuck']);
      turns.reachTimeLimit();
      await retry;

      expect(cancelledBefore).toBe(false);
      expect(turns.reads[0]?.signal.aborted).toBe(true);
      expect(failed).toEqual([
        { source: 'rows', failures: 1, nextAttemptAt: '2026-11-13T08:12:00Z', lastError: 'scan_timeout' },
      ]);
      expect(readWhileBackingOff).toBe(1);
      expect(turns.loop.state('stuck')?.sources).toMatchObject([{ failures: 2 }]);
      expect(turns.pushed).toEqual([]);
      expect(turns.lines.filter((line) => line.level === 'warn')[0]).toMatchObject({
        msg: 'desk scan of error source was cancelled at its time limit',
        attributes: { errorSourceKey: 'stuck', limitMs: SOURCE_TIME_LIMIT_MS },
      });
    });
  });

  test.concurrent('stuck sources in every place free them at the limit, and the rest are read', async ({ expect }) => {
    const stuck = ['s1', 's2', 's3', 's4'];
    await withTurns({ sources: [...stuck, 's5', 's6'], silent: stuck }, async (turns) => {
      const pass = turns.loop.tick();
      await expect.poll(() => turns.opened()).toEqual(stuck);
      const readBefore = [...turns.pushed];
      turns.reachTimeLimit();
      await pass;

      expect(readBefore).toEqual([]);
      expect(turns.pushed).toEqual(['s5', 's6']);
      expect(turns.cursorErrors).toEqual(stuck.map((key) => `${key} scan_timeout`));
    });
  });

  test.concurrent('the source a pass starts with rotates', async ({ expect }) => {
    await withTurns({ sources: ['a', 'b', 'c'], silent: [], concurrency: 1 }, async (turns) => {
      await turns.loop.tick();
      await turns.loop.tick();
      await turns.loop.tick();

      expect(turns.opened()).toEqual(['a', 'b', 'c', 'b', 'c', 'a', 'c', 'a', 'b']);
    });
  });
});
