import { logRecordsToEvents } from '@desk/scan/adapters/victoria/logs.ts';
import { type DateUtility, dateUtility } from '@desk/utilities/date.ts';
import {
  COLLECTOR_LOG_SERVICE_NAME,
  LOG_SERVICE_NAME,
  type LogUtility,
  logContext,
  logUtility,
  withLogAttributes,
} from '@desk/utilities/log.ts';
import { atom, createScope, preset } from '@pumped-fn/lite';
import { Temporal } from 'temporal-polyfill';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const FIXED = '2026-11-17T10:00:00Z';

const fixedClock = atom({
  factory: (): DateUtility => {
    const instant = Temporal.Instant.from(FIXED);
    return {
      now: () => instant,
      nowMs: () => instant.epochMilliseconds,
      nowIso: () => instant.toString(),
      nowDate: () => new Date(instant.epochMilliseconds),
      parseIso: (value) => Temporal.Instant.from(value),
      toDate: (value) => new Date(value.epochMilliseconds),
      fromDate: (date) => Temporal.Instant.fromEpochMilliseconds(date.getTime()),
      fromEpochNs: (epochNanoseconds) => Temporal.Instant.fromEpochNanoseconds(epochNanoseconds),
    };
  },
});

const LineSchema = z.record(z.string(), z.unknown());

async function writtenWith(
  deployment: string | null,
  emit: (log: LogUtility) => void,
  service: string = LOG_SERVICE_NAME,
): Promise<string[]> {
  const chunks: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  const scope = createScope({
    tags: [logContext({ service, deployment })],
    presets: [preset(dateUtility, fixedClock)],
  });
  try {
    const log = await scope.resolve(logUtility);
    process.stdout.write = (chunk: unknown, ..._rest: unknown[]): boolean => {
      chunks.push(String(chunk));
      return true;
    };
    emit(log);
  } finally {
    process.stdout.write = original;
    await scope.dispose();
  }
  return chunks;
}

function parse(chunk: string | undefined): Record<string, unknown> {
  return LineSchema.parse(JSON.parse(chunk ?? ''));
}

describe('logUtility', () => {
  test.sequential(
    'writes one JSON line per call with level, time, service.name, deployment.environment and msg',
    async () => {
      const chunks = await writtenWith('development', (log) =>
        log.info('scan started', { errorSourceKey: 'dev', sources: 2 }),
      );

      expect(chunks).toHaveLength(1);
      expect(chunks[0]?.endsWith('\n')).toBe(true);
      expect(parse(chunks[0])).toEqual({
        level: 'info',
        time: FIXED,
        'service.name': LOG_SERVICE_NAME,
        'deployment.environment': 'development',
        msg: 'scan started',
        errorSourceKey: 'dev',
        sources: 2,
      });
    },
  );

  test.sequential('writes the service name of its context, so the collector is not the desk', async () => {
    const chunks = await writtenWith('staging', (log) => log.info('collector started'), COLLECTOR_LOG_SERVICE_NAME);

    expect(parse(chunks[0])['service.name']).toBe('desk-collector');
    expect(LOG_SERVICE_NAME).toBe('desk');
  });

  test.sequential('maps info, warn and error to their own level', async () => {
    const chunks = await writtenWith(null, (log) => {
      log.info('a');
      log.warn('b');
      log.error('c', { 'error.source': 'repo.sync', code: 'repo_sync_fetch' });
    });

    expect(chunks.map((chunk) => parse(chunk).level)).toEqual(['info', 'warn', 'error']);
  });

  test.sequential('omits deployment.environment when no deployment is configured', async () => {
    const chunks = await writtenWith(null, (log) => log.warn('no deployment'));

    const line = parse(chunks[0]);
    expect(Object.keys(line)).toEqual(['level', 'time', 'service.name', 'msg']);
  });

  test.sequential('reduces an Error attribute to its name and never writes its message', async () => {
    const chunks = await writtenWith('development', (log) =>
      log.error('scan failed', {
        'error.source': 'scan.logs',
        code: 'scan_exception',
        err: new TypeError('patient Jane Doe, KVNR A123456789'),
      }),
    );

    expect(parse(chunks[0]).err).toBe('TypeError');
    expect(chunks[0]).not.toContain('Jane Doe');
  });

  test.sequential('lets a caller attribute never overwrite a reserved field', async () => {
    const chunks = await writtenWith('development', (log) =>
      log.info('real message', { level: 'fatal', msg: 'spoofed', 'service.name': 'other', time: 'never' }),
    );

    expect(parse(chunks[0])).toEqual({
      level: 'info',
      time: FIXED,
      'service.name': LOG_SERVICE_NAME,
      'deployment.environment': 'development',
      msg: 'real message',
    });
  });

  test.sequential(
    'keeps error.source and code, drops only the unserialisable attributes, and flags the line',
    async () => {
      const loop: Record<string, unknown> = {};
      loop.self = loop;
      const chunks = await writtenWith(null, (log) =>
        log.error('odd attribute', {
          'error.source': 'repo.sync',
          code: 'repo_sync_fetch',
          step: 'fetch',
          count: 1n,
          loop,
        }),
      );

      expect(chunks).toHaveLength(1);
      expect(parse(chunks[0])).toEqual({
        level: 'error',
        time: FIXED,
        'service.name': LOG_SERVICE_NAME,
        msg: 'odd attribute',
        'error.source': 'repo.sync',
        code: 'repo_sync_fetch',
        step: 'fetch',
        log_error: 'unserializable_attributes',
      });

      const { events, skipped } = logRecordsToEvents(chunks.map((chunk) => ({ ...parse(chunk), _time: FIXED })));

      expect(skipped).toBe(0);
      expect(events).toMatchObject([{ operation: 'repo.sync', errorCode: 'repo_sync_fetch' }]);
    },
  );

  test.sequential(
    'still writes one flagged line when an attribute only fails to serialise under its own key',
    async () => {
      const chunks = await writtenWith(null, (log) =>
        log.error('keyed attribute', {
          'error.source': 'repo.sync',
          code: 'repo_sync_fetch',
          payload: { toJSON: (key: string) => (key === '' ? 'ok' : 1n) },
        }),
      );

      expect(chunks).toHaveLength(1);
      expect(parse(chunks[0])).toEqual({
        level: 'error',
        time: FIXED,
        'service.name': LOG_SERVICE_NAME,
        msg: 'keyed attribute',
        'error.source': 'repo.sync',
        code: 'repo_sync_fetch',
        log_error: 'unserializable_attributes',
      });
    },
  );

  test.sequential('still writes one flagged line when an attribute serialises differently on each call', async () => {
    let calls = 0;
    const flaky = {
      toJSON: () => {
        calls += 1;
        if (calls === 2) return 'recovered';
        throw new Error('toJSON failed');
      },
    };
    const chunks = await writtenWith(null, (log) =>
      log.error('flaky attribute', { 'error.source': 'repo.sync', code: 'repo_sync_fetch', flaky }),
    );

    expect(chunks).toHaveLength(1);
    expect(parse(chunks[0])).toMatchObject({
      'error.source': 'repo.sync',
      code: 'repo_sync_fetch',
      log_error: 'unserializable_attributes',
    });
  });

  test.sequential('withLogAttributes adds its attributes to every line and lets the call refine them', async () => {
    const chunks = await writtenWith(null, (log) => {
      const scoped = withLogAttributes(log, { repo: 'acme/kiosk', step: 'none' });
      scoped.info('synced');
      scoped.error('sync failed', { 'error.source': 'repo.sync', code: 'repo_sync_fetch', step: 'fetch' });
    });

    expect(chunks.map((chunk) => parse(chunk))).toMatchObject([
      { level: 'info', msg: 'synced', repo: 'acme/kiosk', step: 'none' },
      { level: 'error', msg: 'sync failed', repo: 'acme/kiosk', step: 'fetch' },
    ]);
  });

  test.sequential('a desk error line reaches the logs scanner with its operation and its code or type', async () => {
    const chunks = await writtenWith('development', (log) => {
      log.error('desk repository sync failed', {
        'error.source': 'repo.sync',
        code: 'repo_sync_fetch',
        step: 'fetch',
        kept: true,
      });
      log.error('desk scan of error source failed', {
        'error.source': 'scan.error-source',
        'exception.type': 'TypeError',
      });
      log.error('desk scan source threw', { 'error.source': 'scan.logs', source: 'logs', code: 'scan_exception' });
    });

    const { events, skipped } = logRecordsToEvents(chunks.map((chunk) => ({ ...parse(chunk), _time: FIXED })));

    expect(skipped).toBe(0);
    expect(events).toMatchObject([
      { service: LOG_SERVICE_NAME, operation: 'repo.sync', errorCode: 'repo_sync_fetch', exceptionType: null },
      { service: LOG_SERVICE_NAME, operation: 'scan.error-source', errorCode: null, exceptionType: 'TypeError' },
      { service: LOG_SERVICE_NAME, operation: 'scan.logs', errorCode: 'scan_exception', exceptionType: null },
    ]);
  });

  test.sequential(
    'an error line without an operation, or without a code or type, does not compile and is still written',
    async () => {
      const chunks = await writtenWith(null, (log) => {
        // @ts-expect-error
        log.error('no operation', { code: 'x' });
        // @ts-expect-error
        log.error('no code or type', { 'error.source': 'repo.sync' });
      });

      expect(chunks.map((chunk) => parse(chunk).level)).toEqual(['error', 'error']);
    },
  );
});
