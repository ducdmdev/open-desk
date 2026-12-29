import { setImmediate as nextTurn } from 'node:timers/promises';
import type {
  ErrorSourceScanReport,
  ScanControl,
  ScanLoopState,
  ScanTarget,
  SourceReport,
} from '@desk/domain/error-sources.ts';
import {
  MAX_INGEST_BATCH,
  type SanitizedErrorEvent,
  sanitizeErrorEvent,
  type TriageRequest,
} from '@desk/domain/ingest.ts';
import { TOO_MANY_NEW_ERRORS } from '@desk/domain/new-ticket-limit.ts';
import type { SourceFetch } from '@desk/domain/source-kinds.ts';
import type { ScanTimer } from '@desk/resources/scan-timer.ts';
import type { PullSource, ReaderDeps } from '@desk/scan/adapters/adapter.ts';
import { type CursorStore, pruneSeenKeys, seenKey } from '@desk/scan/cursor.ts';
import type { EventSink } from '@desk/scan/sink.ts';
import {
  floorToMillisecond,
  type Instant,
  type ScanLimits,
  type ScanWindow,
  type SourceReader,
} from '@desk/scan/source.ts';
import type { ScanTargets } from '@desk/scan/targets.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { DESK_LOG_ERROR_SOURCES, type DeskLogErrorSource, type LogUtility } from '@desk/utilities/log.ts';
import type { RedactUtility } from '@desk/utilities/redact.ts';

export const SCAN_CONCURRENCY = 4;
export const SOURCE_TIME_LIMIT_MS = 2 * 60_000;
const TIMED_OUT = 'scan_timeout';
const CANCELLED = Symbol('cancelled');

export type ScannerDeps = {
  fetch: SourceFetch;
  clock: DateUtility;
  redact: RedactUtility;
  cursors: CursorStore;
  sink: EventSink;
  limits: ScanLimits;
  log?: LogUtility;
};

export type ScanErrorSourceOptions = { sources?: readonly string[]; signal?: AbortSignal };

function emptyReport(source: string): SourceReport {
  return {
    source,
    status: 'ok',
    read: 0,
    skipped: 0,
    sent: 0,
    accepted: 0,
    duplicates: 0,
    ignored: 0,
    rejected: 0,
    failed: 0,
    truncated: false,
    watermarkAt: null,
    error: null,
  };
}

function later(a: Instant, b: Instant): Instant {
  return a.epochNanoseconds >= b.epochNanoseconds ? a : b;
}

function windowFor(deps: ScannerDeps, watermark: Instant, now: Instant, replay: boolean): ScanWindow {
  const from = later(watermark, now.subtract({ milliseconds: deps.limits.maxCatchUpMs }));
  const replayFrom = replay ? from.subtract({ milliseconds: deps.limits.overlapMs }) : from;
  return { replayFrom, from, to: now };
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'non-error thrown';
}

function thrownCode(error: unknown): string {
  return error instanceof Error && error.message === 'error_source_not_found'
    ? 'error_source_not_found'
    : 'scan_exception';
}

function operationOf(stream: string): DeskLogErrorSource {
  return DESK_LOG_ERROR_SOURCES.find((candidate) => candidate === `scan.${stream}`) ?? 'scan.stream';
}

function unlessCancelled<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T | typeof CANCELLED> {
  if (signal.aborted) return Promise.resolve(CANCELLED);
  return new Promise((resolve, reject) => {
    const cancel = () => resolve(CANCELLED);
    signal.addEventListener('abort', cancel, { once: true });
    void work()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', cancel));
  });
}

function cancelledWith(send: SourceFetch, signal: AbortSignal): SourceFetch {
  return (url, init) =>
    send(url, { ...init, signal: init.signal == null ? signal : AbortSignal.any([init.signal, signal]) });
}

async function scanSource(
  deps: ScannerDeps,
  target: ScanTarget,
  source: string,
  reader: SourceReader,
  signal: AbortSignal,
  needsTriage: TriageRequest[],
): Promise<SourceReport> {
  const report = emptyReport(source);
  const cursor = await deps.cursors.load(target.key, source);
  const now = deps.clock.now();
  let start = cursor.watermarkAt;
  if (start === null) {
    start = floorToMillisecond(deps.clock, now.subtract({ milliseconds: deps.limits.backfillMs }));
    await deps.cursors.advance(target.key, source, { watermarkAt: start, seenKeys: cursor.seenKeys, at: now });
  }
  const window = windowFor(deps, start, now, cursor.watermarkAt !== null);
  let watermark: Instant = start;
  let ring = [...cursor.seenKeys];
  const seen = new Set(ring);

  const fail = async (error: string): Promise<SourceReport> => {
    report.status = 'error';
    report.error = error;
    report.watermarkAt = watermark.toString();
    await deps.cursors.recordError(target.key, source, { error, at: now });
    return report;
  };

  const pages = reader(window);
  while (true) {
    const next = await unlessCancelled(() => pages.next(), signal);
    if (next === CANCELLED) {
      void pages.return(undefined).catch(() => undefined);
      return fail(TIMED_OUT);
    }
    if (next.done === true) break;
    const page = next.value;
    if (page.status === 'error') return fail(page.error);
    report.read += page.events.length;
    report.skipped += page.skipped;
    report.truncated = report.truncated || page.truncated;

    const freshKeys: string[] = [];
    const valid: { key: string; event: SanitizedErrorEvent }[] = [];
    for (const event of page.events) {
      const key = seenKey(deps.clock, event);
      if (seen.has(key) || freshKeys.includes(key)) continue;
      freshKeys.push(key);
      await nextTurn();
      const sanitized = sanitizeErrorEvent(deps.redact.forProfile(target.privacy), event);
      if (sanitized.status === 'ok') valid.push({ key, event: sanitized.event });
      else report.rejected += 1;
    }

    const held = new Set<string>();
    for (const batch of chunks(valid, MAX_INGEST_BATCH)) {
      if (held.size > 0) {
        for (const item of batch) held.add(item.key);
        continue;
      }
      report.sent += batch.length;
      const outcome = await deps.sink.push(
        target.key,
        batch.map((item) => item.event),
      );
      if (outcome.status === 'error') return fail(`sink_${outcome.reason}`);
      report.accepted += outcome.accepted;
      report.duplicates += outcome.duplicates;
      report.ignored += outcome.ignored;
      report.rejected += outcome.rejected;
      report.failed += outcome.failed;
      needsTriage.push(...outcome.needsTriage);
      if (outcome.failed > 0) return fail(`ingest_failed_${report.failed}`);
      for (const index of outcome.limited ?? []) {
        const item = batch[index];
        if (item !== undefined) held.add(item.key);
      }
    }

    for (const key of freshKeys) {
      if (held.has(key)) continue;
      seen.add(key);
      ring.push(key);
    }
    const coveredUntil = held.size > 0 ? null : page.coveredUntil;
    if (coveredUntil !== null) watermark = later(watermark, coveredUntil);
    const cutoff = watermark.subtract({ milliseconds: deps.limits.overlapMs });
    ring = pruneSeenKeys(ring, cutoff.epochMilliseconds, deps.limits.seenKeysCap);
    await deps.cursors.advance(target.key, source, { watermarkAt: coveredUntil, seenKeys: ring, at: now });
    if (held.size > 0) {
      report.limited = true;
      await deps.cursors.recordError(target.key, source, { error: TOO_MANY_NEW_ERRORS, at: now });
      await pages.return(undefined);
      break;
    }
  }
  report.watermarkAt = watermark.toString();
  return report;
}

export async function scanErrorSource(
  deps: ScannerDeps,
  target: ScanTarget<PullSource>,
  options: ScanErrorSourceOptions = {},
): Promise<ErrorSourceScanReport> {
  const startedAt = deps.clock.now().toString();
  const signal = options.signal ?? new AbortController().signal;
  const readers: ReaderDeps = { clock: deps.clock, fetch: cancelledWith(deps.fetch, signal), signal };
  const { streams, reader } = target.source;
  const sources: SourceReport[] = [];
  const needsTriage: TriageRequest[] = [];
  for (const source of streams) {
    if (reader === null || signal.aborted || !(options.sources ?? streams).includes(source)) continue;
    try {
      const pages = reader(readers, target, source, deps.limits);
      sources.push(await scanSource(deps, target, source, pages, signal, needsTriage));
    } catch (error) {
      const code = thrownCode(error);
      deps.log?.error('desk scan source threw', {
        'error.source': operationOf(source),
        errorSourceKey: target.key,
        source,
        code,
        'exception.type': errorName(error),
      });
      await deps.cursors.recordError(target.key, source, { error: code, at: deps.clock.now() }).catch(() => undefined);
      sources.push({ ...emptyReport(source), status: 'error', error: code });
    }
  }
  return { errorSourceKey: target.key, startedAt, finishedAt: deps.clock.now().toString(), sources, needsTriage };
}

export type ScanTickView = { targets: readonly ScanTarget<PullSource>[]; state: ScanControl['state'] };

export type ScanLoopDeps = ScannerDeps & {
  targets: ScanTargets;
  timer: ScanTimer;
  onNeedsTriage?: (requests: TriageRequest[], errorSourceKey: string) => void | Promise<void>;
  afterTick?: (view: ScanTickView) => void | Promise<void>;
};

export type ScanLoopOptions = {
  intervalMs: number;
  maxBackoffMs: number;
  concurrency?: number;
  sourceTimeLimitMs?: number;
};

export type ScanLoop = ScanControl & {
  start(): void;
  stop(): Promise<void>;
  tick(): Promise<void>;
};

type SourceState = { failures: number; nextAttemptAt: Instant | null; lastError: string | null };
type ErrorSourceState = {
  running: boolean;
  lastStartedAt: Instant | null;
  lastFinishedAt: Instant | null;
  sources: Map<string, SourceState>;
};

export function createScanLoop(deps: ScanLoopDeps, options: ScanLoopOptions): ScanLoop {
  const states = new Map<string, ErrorSourceState>();
  const concurrency = options.concurrency ?? SCAN_CONCURRENCY;
  const timeLimitMs = options.sourceTimeLimitMs ?? SOURCE_TIME_LIMIT_MS;
  let current: Promise<void> | null = null;
  let cancelTimer: (() => void) | null = null;
  let stopped = false;
  let passes = 0;

  const stateFor = (key: string): ErrorSourceState => {
    const existing = states.get(key);
    if (existing !== undefined) return existing;
    const created: ErrorSourceState = { running: false, lastStartedAt: null, lastFinishedAt: null, sources: new Map() };
    states.set(key, created);
    return created;
  };

  const backoffMs = (failures: number): number =>
    Math.min(options.intervalMs * 2 ** Math.min(failures, 20), options.maxBackoffMs);

  const record = (state: ErrorSourceState, report: ErrorSourceScanReport, now: Instant): void => {
    for (const source of report.sources) {
      if (source.status === 'ok') {
        state.sources.set(source.source, { failures: 0, nextAttemptAt: null, lastError: null });
        continue;
      }
      const failures = (state.sources.get(source.source)?.failures ?? 0) + 1;
      state.sources.set(source.source, {
        failures,
        nextAttemptAt: now.add({ milliseconds: backoffMs(failures) }),
        lastError: source.error,
      });
    }
  };

  const runTarget = async (
    target: ScanTarget<PullSource>,
    state: ErrorSourceState,
    sources: readonly string[],
  ): Promise<ErrorSourceScanReport> => {
    state.running = true;
    state.lastStartedAt = deps.clock.now();
    const limit = new AbortController();
    const cancelLimit = deps.timer.after(timeLimitMs, () => limit.abort());
    try {
      const report = await scanErrorSource(deps, target, { sources, signal: limit.signal });
      record(state, report, deps.clock.now());
      if (limit.signal.aborted) {
        deps.log?.warn('desk scan of error source was cancelled at its time limit', {
          errorSourceKey: target.key,
          limitMs: timeLimitMs,
        });
      }
      if (report.needsTriage.length > 0 && deps.onNeedsTriage !== undefined) {
        try {
          await deps.onNeedsTriage(report.needsTriage, target.key);
        } catch (error) {
          deps.log?.error('desk needs-triage hook failed', {
            'error.source': 'scan.needs-triage-hook',
            errorSourceKey: target.key,
            'exception.type': errorName(error),
          });
        }
      }
      return report;
    } finally {
      cancelLimit();
      state.running = false;
      state.lastFinishedAt = deps.clock.now();
    }
  };

  const dueSources = (target: ScanTarget, state: ErrorSourceState, now: Instant): string[] =>
    target.source.streams.filter((source) => {
      const next = state.sources.get(source)?.nextAttemptAt ?? null;
      return next === null || next.epochNanoseconds <= now.epochNanoseconds;
    });

  const stateOf = (errorSourceKey: string): ScanLoopState | null => {
    const state = states.get(errorSourceKey);
    if (state === undefined) return null;
    return {
      running: state.running,
      lastStartedAt: state.lastStartedAt?.toString() ?? null,
      lastFinishedAt: state.lastFinishedAt?.toString() ?? null,
      sources: [...state.sources]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([source, entry]) => ({
          source,
          failures: entry.failures,
          nextAttemptAt: entry.nextAttemptAt?.toString() ?? null,
          lastError: entry.lastError,
        })),
    };
  };

  const listTargets = async (): Promise<ScanTarget<PullSource>[]> => {
    try {
      return await deps.targets.list();
    } catch (error) {
      deps.log?.error('desk scan could not list error sources', {
        'error.source': 'scan.list-error-sources',
        'exception.type': errorName(error),
      });
      return [];
    }
  };

  const scanIfDue = async (target: ScanTarget<PullSource>): Promise<void> => {
    const state = stateFor(target.key);
    if (state.running) return;
    const sources = dueSources(target, state, deps.clock.now());
    if (sources.length === 0) return;
    try {
      await runTarget(target, state, sources);
    } catch (error) {
      deps.log?.error('desk scan of error source failed', {
        'error.source': 'scan.error-source',
        errorSourceKey: target.key,
        'exception.type': errorName(error),
      });
    }
  };

  const inTurn = <T>(targets: readonly T[]): T[] => {
    const first = targets.length === 0 ? 0 : passes % targets.length;
    passes += 1;
    return [...targets.slice(first), ...targets.slice(0, first)];
  };

  const scanDue = async (targets: readonly ScanTarget<PullSource>[]): Promise<void> => {
    const waiting = inTurn(targets);
    const readNext = async (): Promise<void> => {
      const target = waiting.shift();
      if (target === undefined || stopped) return;
      await scanIfDue(target);
      await readNext();
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, waiting.length) }, readNext));
  };

  const runAfterTick = async (targets: readonly ScanTarget<PullSource>[]): Promise<void> => {
    if (deps.afterTick === undefined || stopped) return;
    try {
      await deps.afterTick({ targets, state: stateOf });
    } catch (error) {
      deps.log?.error('desk after-tick hook failed', {
        'error.source': 'scan.after-tick-hook',
        'exception.type': errorName(error),
      });
    }
  };

  const runAll = async (): Promise<void> => {
    const targets = await listTargets();
    await scanDue(targets);
    await runAfterTick(targets);
  };

  const tick = (): Promise<void> => {
    if (current !== null) return current;
    const run = runAll().finally(() => {
      current = null;
    });
    current = run;
    return run;
  };

  const schedule = (): void => {
    if (stopped) return;
    cancelTimer = deps.timer.after(options.intervalMs, () => {
      cancelTimer = null;
      void tick().then(schedule);
    });
  };

  return {
    tick,
    start: () => {
      stopped = false;
      void tick().then(schedule);
    },
    stop: async () => {
      stopped = true;
      cancelTimer?.();
      cancelTimer = null;
      if (current !== null) await current;
    },
    scanNow: async (errorSourceKey) => {
      const found = await deps.targets.find(errorSourceKey);
      if (found.status !== 'ok') return found;
      const state = stateFor(found.target.key);
      if (state.running) return { status: 'busy' };
      return { status: 'ok', report: await runTarget(found.target, state, found.target.source.streams) };
    },
    state: stateOf,
  };
}
