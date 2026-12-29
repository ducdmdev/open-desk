import { ErrorEventSchema, sanitizeErrorEvent } from '@desk/domain/ingest.ts';
import { DEFAULT_VICTORIA_LIMITS, type VictoriaLimits } from '@desk/scan/adapters/victoria/limits.ts';
import { createLogsReader, logRecordsToEvents, logsFilter } from '@desk/scan/adapters/victoria/logs.ts';
import type { SourcePage } from '@desk/scan/source.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope } from '@pumped-fn/lite';
import { PHI_STRINGS } from '@tests/fixtures/error-events.ts';
import { devTarget, fixtureVictoria, victoriaFixtureData } from '@tests/fixtures/victoria.ts';
import { describe, expect, test } from 'vitest';

async function utilities() {
  const scope = createScope();
  return {
    clock: await scope.resolve(dateUtility),
    redact: (await scope.resolve(redactUtility)).forProfile('healthcare-de'),
  };
}

function fixtureRecord(index: number): Record<string, unknown> {
  const record = victoriaFixtureData().logs[index];
  if (record === undefined) throw new Error(`no fixture log ${index}`);
  return record;
}

async function collect(pages: AsyncGenerator<SourcePage>): Promise<SourcePage[]> {
  const out: SourcePage[] = [];
  for await (const page of pages) out.push(page);
  return out;
}

function pageOrThrow(page: SourcePage | undefined) {
  if (page === undefined || page.status !== 'page') throw new Error(`expected a page, got ${JSON.stringify(page)}`);
  return page;
}

describe('logsFilter', () => {
  test.concurrent('selects error records of the error source services in the error source environment only', () => {
    expect(logsFilter(devTarget())).toBe(
      'service.name:in("shop-backend","shop-frontend","shop-worker") ' +
        'deployment.environment:="development" ' +
        '(level:in(error,fatal,ERROR,FATAL) OR severity:in(ERROR,FATAL))',
    );
  });

  test.concurrent('reads every service of the environment when the error source names none', () => {
    expect(logsFilter(devTarget({ services: [] }))).toBe(
      'deployment.environment:="development" (level:in(error,fatal,ERROR,FATAL) OR severity:in(ERROR,FATAL))',
    );
  });
});

describe('logRecordsToEvents', () => {
  test.concurrent('maps a promtail backend line, keeping only allowlisted keys of the err object', async () => {
    const { redact } = await utilities();
    const { events, skipped } = logRecordsToEvents([fixtureRecord(0)]);
    expect(skipped).toBe(0);
    const [event] = events;
    expect(event).toMatchObject({
      source: 'logs',
      kind: 'log',
      occurredAt: '2026-11-13T08:00:00.123456789Z',
      service: 'shop-backend',
      serviceVersion: 'development',
      environment: 'development',
      level: 'error',
      operation: 'shop.eu.stock.get',
      errorCode: 'CATALOG_UPSTREAM-ERROR',
      exceptionType: 'CatalogError',
      message: 'flow failed: CatalogError status 502',
      traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
      spanId: '00f067aa0ba902b7',
    });
    expect(ErrorEventSchema.safeParse(event).success).toBe(true);
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('responseBody');
    for (const value of PHI_STRINGS) expect(serialized).not.toContain(value);
    expect(sanitizeErrorEvent(redact, event).status).toBe('ok');
  });

  test.concurrent('maps a frontend OTLP error log; sanitizing it leaves no personal data', async () => {
    const { redact } = await utilities();
    const [event] = logRecordsToEvents([fixtureRecord(1)]).events;
    expect(event).toMatchObject({
      service: 'shop-frontend',
      level: 'ERROR',
      operation: 'shop.orders.list',
      errorCode: null,
      exceptionType: 'Error',
      failureKind: null,
      setupStep: null,
      traceId: null,
    });
    const sanitized = sanitizeErrorEvent(redact, event);
    if (sanitized.status !== 'ok') throw new Error('frontend record did not sanitize');
    const serialized = JSON.stringify(sanitized.event);
    for (const value of PHI_STRINGS) expect(serialized).not.toContain(value);
    expect(sanitized.event.message).toContain('cause: invalid_type at patient.lastName');
    expect(sanitized.event.frames).toEqual([
      { file: 'apps/frontend/app/resources/shop-api/_internal/service-call.ts', line: 78, function: 'buildErr' },
    ]);
  });

  test.concurrent('reads error.type and servicecall.setup_step; both survive sanitizing', async () => {
    const { redact } = await utilities();
    const [event] = logRecordsToEvents([
      {
        _time: '2026-11-19T10:00:00Z',
        _stream_id: 'frontend-stream',
        _msg: 'servicecall shop.orders.list failed: timeout',
        severity: 'ERROR',
        'service.name': 'shop-frontend',
        'deployment.environment': 'development',
        'error.source': 'servicecall-network',
        'nats.topic': 'shop.orders.list',
        'error.type': 'timeout',
        'servicecall.setup_step': 'credentials',
      },
    ]).events;
    expect(event).toMatchObject({
      operation: 'shop.orders.list',
      failureKind: 'timeout',
      setupStep: 'credentials',
    });
    const sanitized = sanitizeErrorEvent(redact, event);
    if (sanitized.status !== 'ok') throw new Error('service-call record did not sanitize');
    expect(sanitized.event).toMatchObject({ failureKind: 'timeout', setupStep: 'credentials' });
  });

  test.concurrent('falls back to the code and source fields for the error code and operation', () => {
    const [event] = logRecordsToEvents([fixtureRecord(2)]).events;
    expect(event).toMatchObject({ errorCode: 'realtime_failed', operation: 'realtime.realtime-kv.channel' });
  });

  test.concurrent('reads the backend errorLogFields keys, so differently caused crashes keep apart', async () => {
    const fingerprint = await createScope().resolve(fingerprintUtility);
    const crash = (fields: Record<string, unknown>) => ({
      _time: '2026-11-18T10:00:00Z',
      _stream_id: 'backend-stream',
      _msg: 'uncaughtException',
      level: 'error',
      'service.name': 'shop-backend',
      'deployment.environment': 'development',
      ...fields,
    });
    const [refused, duplicate, flowCoded] = logRecordsToEvents([
      crash({ errorName: 'Error', errorCode: 'ECONNREFUSED' }),
      crash({ errorName: 'DatabaseError', errorCode: '23505' }),
      crash({ 'error.code': 'REQUEST-SETTLE-FAILED', errorName: 'DrizzleQueryError', errorCode: '57014' }),
    ]).events;
    if (refused === undefined || duplicate === undefined || flowCoded === undefined) throw new Error('missing events');
    expect(refused).toMatchObject({ errorCode: 'ECONNREFUSED', exceptionType: 'Error' });
    expect(duplicate).toMatchObject({ errorCode: '23505', exceptionType: 'DatabaseError' });
    expect(flowCoded).toMatchObject({ errorCode: 'REQUEST-SETTLE-FAILED', exceptionType: 'DrizzleQueryError' });
    const { redact } = await utilities();
    const hashOf = (event: typeof refused) => {
      const sanitized = sanitizeErrorEvent(redact, event);
      if (sanitized.status !== 'ok') throw new Error('crash record did not sanitize');
      expect(sanitized.event.errorCode).toBe(event.errorCode);
      return fingerprint.hash(fingerprint.keyParts(sanitized.event));
    };
    expect(hashOf(refused)).not.toBe(hashOf(duplicate));
  });

  test.concurrent('a plain-text err becomes the exception message (redacted later by ingest)', () => {
    const [event] = logRecordsToEvents([fixtureRecord(6)]).events;
    expect(event).toMatchObject({
      service: 'shop-worker',
      exceptionMessage: 'Error: connect ECONNREFUSED 10.0.0.12:5432',
      operation: null,
    });
  });

  test.concurrent('identical records get distinct, stable natural keys; a record without _time is skipped', () => {
    const twin = fixtureRecord(2);
    const first = logRecordsToEvents([twin, { ...twin }, { _msg: 'no time' }, { ...twin, _time: 'yesterday' }]);
    const second = logRecordsToEvents([twin, { ...twin }]);
    expect(first.skipped).toBe(2);
    expect(first.events.map((event) => event.naturalKey)).toEqual(second.events.map((event) => event.naturalKey));
    const [one, two] = first.events.map((event) => event.naturalKey);
    expect(one).not.toBe(two);
    expect(one).toMatch(/^logs\|0000000000000000444455556666777788889999\|2026-11-13T08:02:00\.5Z\|[0-9a-f]{16}\|1$/);
    expect(two?.endsWith('|2')).toBe(true);
    expect(first.events[0]?.rawDigest).toMatch(/^[0-9a-f]{64}$/);
  });
});

function offsetOf(request: { params: Record<string, string> } | undefined): number {
  return Number(/offset (\d+)/.exec(request?.params.query ?? '')?.[1] ?? 'NaN');
}

describe('createLogsReader', () => {
  const window = async () => {
    const { clock } = await utilities();
    const from = clock.parseIso('2026-11-13T07:59:00Z');
    return { clock, window: { replayFrom: from, from, to: clock.parseIso('2026-11-13T08:10:00Z') } };
  };

  test.concurrent('reads one window in one page and covers it up to its end', async () => {
    const { clock, window: scanWindow } = await window();
    const { fake, victoria } = fixtureVictoria(clock);
    const reader = createLogsReader({ victoria, clock }, devTarget(), DEFAULT_VICTORIA_LIMITS);
    if (reader === null) throw new Error('reader expected');

    const pages = await collect(reader(scanWindow));
    expect(pages).toHaveLength(1);
    const page = pageOrThrow(pages[0]);
    expect(page.events.map((event) => event.service)).toEqual([
      'shop-backend',
      'shop-frontend',
      'shop-frontend',
      'shop-frontend',
    ]);
    expect(page.truncated).toBe(false);
    expect(page.coveredUntil?.toString()).toBe('2026-11-13T08:10:00Z');
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.params.start).toBe('2026-11-13T07:59:00Z');
    expect(fake.requests[0]?.params.end).toBe('2026-11-13T08:10:00Z');
  });

  test.concurrent('pages forward from the last _time, skipping the rows already read at that instant', async () => {
    const { clock, window: scanWindow } = await window();
    const { fake, victoria } = fixtureVictoria(clock);
    const limits: VictoriaLimits = { ...DEFAULT_VICTORIA_LIMITS, logPageLimit: 2 };
    const reader = createLogsReader({ victoria, clock }, devTarget(), limits);
    if (reader === null) throw new Error('reader expected');

    const pages = (await collect(reader(scanWindow))).map(pageOrThrow);
    expect(fake.requests.map((request) => [request.params.start, offsetOf(request)])).toEqual([
      ['2026-11-13T07:59:00Z', 0],
      ['2026-11-13T08:01:00Z', 1],
      ['2026-11-13T08:02:00.5Z', 2],
    ]);
    expect(pages.map((page) => page.coveredUntil?.toString() ?? null)).toEqual([
      '2026-11-13T08:01:00Z',
      '2026-11-13T08:02:00.5Z',
      '2026-11-13T08:10:00Z',
    ]);
    expect(pages.map((page) => page.truncated)).toEqual([true, true, false]);
    const keys = new Set(pages.flatMap((page) => page.events.map((event) => event.naturalKey)));
    expect(keys.size).toBe(4);
  });

  test.concurrent('reads every row of an instant that holds more rows than one page', async () => {
    const { clock, window: scanWindow } = await window();
    const { fake, victoria } = fixtureVictoria(clock);
    const twin = { ...fixtureRecord(2), _time: '2026-11-13T08:05:00.000000007Z' };
    fake.setLogs([twin, { ...twin }, { ...twin }, { ...twin, _msg: 'a different message' }]);
    const limits: VictoriaLimits = { ...DEFAULT_VICTORIA_LIMITS, logPageLimit: 2 };
    const reader = createLogsReader({ victoria, clock }, devTarget(), limits);
    if (reader === null) throw new Error('reader expected');

    const pages = (await collect(reader(scanWindow))).map(pageOrThrow);
    const keys = pages.flatMap((page) => page.events.map((event) => event.naturalKey));
    expect(new Set(keys).size).toBe(4);
    expect(keys.filter((key) => /\|[123]$/.test(key))).toHaveLength(4);
    expect(fake.requests.map(offsetOf)).toEqual([0, 2, 4]);
    expect(pages.at(-1)?.coveredUntil?.toString()).toBe('2026-11-13T08:10:00Z');
  });

  test.concurrent('stops after the page budget and covers only up to the last full millisecond read', async () => {
    const { clock, window: scanWindow } = await window();
    const { victoria } = fixtureVictoria(clock);
    const limits: VictoriaLimits = { ...DEFAULT_VICTORIA_LIMITS, logPageLimit: 1, logMaxPages: 1 };
    const reader = createLogsReader({ victoria, clock }, devTarget(), limits);
    if (reader === null) throw new Error('reader expected');

    const pages = (await collect(reader(scanWindow))).map(pageOrThrow);
    expect(pages).toHaveLength(1);
    expect(pages[0]?.coveredUntil?.toString()).toBe('2026-11-13T08:00:00.123Z');
  });

  test.concurrent(
    'a dense replay stops at its own budget and forward reading continues from the watermark',
    async () => {
      const { clock } = await utilities();
      const { fake, victoria } = fixtureVictoria(clock);
      const limits: VictoriaLimits = { ...DEFAULT_VICTORIA_LIMITS, logPageLimit: 1, logReplayMaxPages: 1 };
      const reader = createLogsReader({ victoria, clock }, devTarget(), limits);
      if (reader === null) throw new Error('reader expected');

      const pages = (
        await collect(
          reader({
            replayFrom: clock.parseIso('2026-11-13T07:59:00Z'),
            from: clock.parseIso('2026-11-13T08:02:00Z'),
            to: clock.parseIso('2026-11-13T08:10:00Z'),
          }),
        )
      ).map(pageOrThrow);
      expect(fake.requests.map((request) => [request.params.start, offsetOf(request)])).toEqual([
        ['2026-11-13T07:59:00Z', 0],
        ['2026-11-13T08:02:00Z', 0],
        ['2026-11-13T08:02:00.5Z', 1],
        ['2026-11-13T08:02:00.5Z', 2],
      ]);
      expect(pages.map((page) => page.coveredUntil?.toString() ?? null)).toEqual([
        null,
        '2026-11-13T08:02:00.5Z',
        '2026-11-13T08:02:00.5Z',
        '2026-11-13T08:10:00Z',
      ]);
      expect(pages.at(-1)?.truncated).toBe(true);
    },
  );

  test.concurrent(
    'a failing Victoria yields one error page with a code, and no reader exists without a URL',
    async () => {
      const { clock, window: scanWindow } = await window();
      const { fake, victoria } = fixtureVictoria(clock);
      fake.failWith('logs', 500);
      const reader = createLogsReader({ victoria, clock }, devTarget(), DEFAULT_VICTORIA_LIMITS);
      if (reader === null) throw new Error('reader expected');
      expect(await collect(reader(scanWindow))).toEqual([{ status: 'error', error: 'victoria_http_error_500' }]);
      expect(createLogsReader({ victoria, clock }, devTarget({ logsUrl: null }), DEFAULT_VICTORIA_LIMITS)).toBeNull();
    },
  );
});
