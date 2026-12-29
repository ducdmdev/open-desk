import { ErrorEventSchema, sanitizeErrorEvent } from '@desk/domain/ingest.ts';
import { type JaegerTrace, JaegerTraceSchema } from '@desk/resources/victoria-http.ts';
import { DEFAULT_VICTORIA_LIMITS, type VictoriaLimits } from '@desk/scan/adapters/victoria/limits.ts';
import {
  createTracesReader,
  instantFromJaegerMicros,
  jaegerMicros,
  traceToEvents,
} from '@desk/scan/adapters/victoria/traces.ts';
import type { SourcePage } from '@desk/scan/source.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope } from '@pumped-fn/lite';
import { PHI_STRINGS } from '@tests/fixtures/error-events.ts';
import { devTarget, fixtureVictoria, victoriaFixtureData } from '@tests/fixtures/victoria.ts';
import { describe, expect, test } from 'vitest';

const TRACE_A = 'a7b075da57a033992b06e14d97f08391';
const TRACE_B = 'b8c186eb68b144aa3c17f25ea8019402';

async function utilities() {
  const scope = createScope();
  return {
    clock: await scope.resolve(dateUtility),
    redact: (await scope.resolve(redactUtility)).forProfile('healthcare-de'),
  };
}

function fixtureTrace(prefix: string): JaegerTrace {
  const trace = victoriaFixtureData().traces.find((candidate) => candidate.traceID.startsWith(prefix));
  if (trace === undefined) throw new Error(`no fixture trace ${prefix}`);
  return JaegerTraceSchema.parse(trace);
}

async function collect(pages: AsyncGenerator<SourcePage>): Promise<SourcePage[]> {
  const out: SourcePage[] = [];
  for await (const page of pages) out.push(page);
  return out;
}

function pagesOrThrow(pages: SourcePage[]) {
  return pages.map((page) => {
    if (page.status !== 'page') throw new Error(`expected a page, got ${page.error}`);
    return page;
  });
}

describe('Jaeger microseconds', () => {
  test.concurrent('converts instants to whole microseconds and back without losing precision', async () => {
    const { clock } = await utilities();
    expect(jaegerMicros(clock.parseIso('2026-11-13T08:00:00.123456789Z'))).toBe(1_794_556_800_123_456);
    expect(jaegerMicros(clock.parseIso('2026-11-13T08:00:00Z'))).toBe(1_794_556_800_000_000);
    expect(instantFromJaegerMicros(clock, 1_794_556_800_123_456).toString()).toBe('2026-11-13T08:00:00.123456Z');
    expect(instantFromJaegerMicros(clock, 1_794_556_810_000_000).toString()).toBe('2026-11-13T08:00:10Z');
  });
});

describe('traceToEvents', () => {
  test.concurrent(
    'keeps the outermost errored span of a flow and collapses nested spans with the same code',
    async () => {
      const { clock, redact } = await utilities();
      const { events } = traceToEvents(clock, fixtureTrace('a7b0'), {
        service: 'shop-backend',
        environment: 'development',
      });
      expect(events).toEqual([
        {
          source: 'traces',
          kind: 'span',
          naturalKey: `${TRACE_A}|542189589832b287`,
          rawDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
          occurredAt: '2026-11-13T08:00:10Z',
          service: 'shop-backend',
          serviceVersion: 'development',
          environment: 'development',
          level: 'error',
          operation: 'flow.realtime-get',
          errorCode: 'REALTIME-GET_ERROR_NOT-FOUND',
          exceptionType: 'REALTIME-GET_ERROR_NOT-FOUND',
          failureKind: null,
          setupStep: null,
          message: '',
          exceptionMessage: null,
          exceptionCause: null,
          stacktrace: null,
          traceId: TRACE_A,
          spanId: '542189589832b287',
        },
      ]);
      expect(ErrorEventSchema.safeParse(events[0]).success).toBe(true);
      expect(sanitizeErrorEvent(redact, events[0]).status).toBe('ok');
    },
  );

  test.concurrent('reads only the queried service, fills gaps from collapsed children, and loses no PHI', async () => {
    const { clock, redact } = await utilities();
    const trace = fixtureTrace('b8c1');
    const frontend = traceToEvents(clock, trace, { service: 'shop-frontend', environment: 'development' }).events;
    const backend = traceToEvents(clock, trace, { service: 'shop-backend', environment: 'development' }).events;

    expect(frontend.map((event) => event.naturalKey)).toEqual([`${TRACE_B}|1111111111111111`]);
    expect(frontend[0]).toMatchObject({
      operation: 'action.order.add-note',
      errorCode: 'ORDER_ADD-NOTE_FAILED',
      exceptionType: 'Error',
    });
    const sanitized = sanitizeErrorEvent(redact, frontend[0]);
    if (sanitized.status !== 'ok') throw new Error('span event did not sanitize');
    const serialized = JSON.stringify(sanitized.event);
    for (const value of PHI_STRINGS) expect(serialized).not.toContain(value);
    expect(sanitized.event.message).toContain('cause: invalid_type at patient.lastName');

    expect(backend.map((event) => event.operation)).toEqual(['flow.orders-add-note']);
  });

  test.concurrent('reads error.type and servicecall.setup_step from the root span tags only', async () => {
    const { clock, redact } = await utilities();
    const traceId = 'e'.repeat(32);
    const span = (
      spanID: string,
      parent: string | null,
      tags: Record<string, string>,
      logFields: Record<string, string> = {},
    ): JaegerTrace['spans'][number] => ({
      traceID: traceId,
      spanID,
      operationName: `servicecall.${spanID}`,
      references: parent === null ? [] : [{ refType: 'CHILD_OF', traceID: traceId, spanID: parent }],
      startTime: 1_794_556_800_000_000,
      duration: 1,
      tags: Object.entries({ 'otel.status_code': 'ERROR', ...tags }).map(([key, value]) => ({
        key,
        type: 'string',
        value,
      })),
      logs: [
        { timestamp: 1, fields: Object.entries(logFields).map(([key, value]) => ({ key, type: 'string', value })) },
      ],
      processID: 'p1',
    });
    const trace: JaegerTrace = {
      traceID: traceId,
      processes: { p1: { serviceName: 'shop-frontend', tags: [] } },
      spans: [
        span('1000000000000001', null, { 'error.type': 'unauthenticated', 'servicecall.setup_step': 'credentials' }),
        span('1000000000000002', '1000000000000001', {}, { 'error.type': 'TypeError' }),
        span('2000000000000001', null, {}, { 'error.type': 'timeout', 'servicecall.setup_step': 'connection' }),
        span('2000000000000002', '2000000000000001', { 'error.type': 'request' }),
      ],
    };

    const { events } = traceToEvents(clock, trace, { service: 'shop-frontend', environment: null });

    expect(events.map((event) => [event.spanId, event.failureKind, event.setupStep])).toEqual([
      ['1000000000000001', 'unauthenticated', 'credentials'],
      ['2000000000000001', null, null],
    ]);
    const sanitized = sanitizeErrorEvent(redact, events[0]);
    if (sanitized.status !== 'ok') throw new Error('span event did not sanitize');
    expect(sanitized.event).toMatchObject({ failureKind: 'unauthenticated', setupStep: 'credentials' });
  });

  test.concurrent('folds a silent failed span into the named failure on its line', async () => {
    const { clock } = await utilities();
    const traceId = 'f'.repeat(32);
    const span = (
      spanID: string,
      parent: string | null,
      tags: Record<string, string>,
    ): JaegerTrace['spans'][number] => ({
      traceID: traceId,
      spanID,
      operationName: `step.${spanID}`,
      references: parent === null ? [] : [{ refType: 'CHILD_OF', traceID: traceId, spanID: parent }],
      startTime: 1_794_556_800_000_000,
      duration: 1,
      tags: Object.entries({ 'otel.status_code': 'ERROR', ...tags }).map(([key, value]) => ({
        key,
        type: 'string',
        value,
      })),
      logs: [],
      processID: 'p1',
    });
    const trace: JaegerTrace = {
      traceID: traceId,
      processes: {
        p1: { serviceName: 'shop-api', tags: [{ key: 'deployment.environment.name', type: 'string', value: 'qa' }] },
      },
      spans: [
        span('1000000000000001', null, { 'error.type': '500' }),
        span('1000000000000002', '1000000000000001', { 'exception.type': 'OrderLookupError' }),
      ],
    };

    const { events } = traceToEvents(clock, trace, { service: 'shop-api', environment: 'qa' });
    const elsewhere = traceToEvents(clock, trace, { service: 'shop-api', environment: 'staging' });

    expect(events.map((event) => [event.spanId, event.exceptionType, event.environment])).toEqual([
      ['1000000000000002', 'OrderLookupError', 'qa'],
    ]);
    expect(elsewhere.events).toEqual([]);
  });

  test.concurrent('drops spans of another environment and spans that did not fail', async () => {
    const { clock } = await utilities();
    const e2e = traceToEvents(clock, fixtureTrace('c9d2'), {
      service: 'shop-backend',
      environment: 'development',
    });
    expect(e2e.events).toEqual([]);
    expect(e2e.skipped).toBe(1);

    const inline: JaegerTrace = {
      traceID: 'f'.repeat(32),
      processes: { p1: { serviceName: 'shop-backend', tags: [] } },
      spans: [
        {
          traceID: 'f'.repeat(32),
          spanID: '7777777777777777',
          operationName: 'flow.status-only',
          references: [],
          startTime: 1_794_556_800_000_000,
          duration: 1,
          tags: [
            { key: 'otel.status_code', type: 'string', value: 'ERROR' },
            { key: 'otel.status_description', type: 'string', value: 'downstream refused' },
          ],
          logs: [],
          processID: 'p1',
        },
        {
          traceID: 'f'.repeat(32),
          spanID: '8888888888888888',
          operationName: 'flow.boolean-error',
          references: [],
          startTime: 1_794_556_800_000_000,
          duration: 1,
          tags: [{ key: 'error', type: 'bool', value: true }],
          logs: [{ timestamp: 1, fields: [{ key: 'exception.message', type: 'string', value: 'boom' }] }],
          processID: 'p1',
        },
        {
          traceID: 'f'.repeat(32),
          spanID: '9999999999999999',
          operationName: 'flow.fine',
          references: [],
          startTime: 1_794_556_800_000_000,
          duration: 1,
          tags: [{ key: 'error', type: 'string', value: 'false' }],
          logs: [],
          processID: 'p1',
        },
      ],
    };
    const kept = traceToEvents(clock, inline, { service: 'shop-backend', environment: 'development' }).events;
    expect(kept.map((event) => [event.operation, event.message, event.environment])).toEqual([
      ['flow.status-only', 'downstream refused', null],
      ['flow.boolean-error', 'boom', null],
    ]);
  });
});

describe('createTracesReader', () => {
  const scanWindow = async () => {
    const { clock } = await utilities();
    const from = clock.parseIso('2026-11-13T07:59:00Z');
    return { clock, window: { replayFrom: from, from, to: clock.parseIso('2026-11-13T08:10:00Z') } };
  };

  test.concurrent('queries each service once and only the last page moves the watermark', async () => {
    const { clock, window } = await scanWindow();
    const { fake, victoria } = fixtureVictoria(clock);
    const reader = createTracesReader({ victoria, clock }, devTarget(), DEFAULT_VICTORIA_LIMITS);
    if (reader === null) throw new Error('reader expected');

    const pages = pagesOrThrow(await collect(reader(window)));
    expect(fake.requests.map((request) => request.params.service)).toEqual([
      'shop-backend',
      'shop-frontend',
      'shop-worker',
    ]);
    expect(fake.requests[0]?.params).toMatchObject({
      start: String(jaegerMicros(window.from)),
      end: String(jaegerMicros(window.to)),
      tags: '{"error":"true","resource_attr:deployment.environment":"development"}',
    });
    expect(pages.map((page) => page.coveredUntil?.toString() ?? null)).toEqual([
      null,
      null,
      null,
      '2026-11-13T08:10:00Z',
    ]);
    expect(pages.flatMap((page) => page.events.map((event) => event.operation))).toEqual([
      'flow.realtime-get',
      'flow.orders-add-note',
      'action.order.add-note',
    ]);
  });

  test.concurrent('splits a window that hits the trace limit until every trace in it is read', async () => {
    const { clock, window } = await scanWindow();
    const { fake, victoria } = fixtureVictoria(clock);
    const limits: VictoriaLimits = { ...DEFAULT_VICTORIA_LIMITS, traceLimit: 2 };
    const reader = createTracesReader({ victoria, clock }, devTarget({ services: ['shop-backend'] }), limits);
    if (reader === null) throw new Error('reader expected');

    const pages = pagesOrThrow(await collect(reader(window)));
    const operations = pages.flatMap((page) => page.events.map((event) => event.operation));
    expect(operations.sort()).toEqual(['flow.orders-add-note', 'flow.realtime-get']);
    expect(pages.at(-1)?.coveredUntil?.toString()).toBe('2026-11-13T08:10:00Z');
    expect(pages.some((page) => page.truncated)).toBe(false);
    expect(fake.requests.length).toBeGreaterThan(1);
    expect(fake.requests.length).toBeLessThanOrEqual(limits.traceMaxRequests);
  });

  test.concurrent('never moves the watermark past a full window it could not split within its budget', async () => {
    const { clock, window } = await scanWindow();
    const { victoria } = fixtureVictoria(clock);
    const limits: VictoriaLimits = { ...DEFAULT_VICTORIA_LIMITS, traceLimit: 1, traceMaxRequests: 1 };
    const reader = createTracesReader({ victoria, clock }, devTarget({ services: ['shop-backend'] }), limits);
    if (reader === null) throw new Error('reader expected');

    const pages = pagesOrThrow(await collect(reader(window)));
    expect(pages.at(-1)).toMatchObject({ truncated: true });
    expect(pages.at(-1)?.coveredUntil?.toString()).toBe('2026-11-13T07:59:00Z');
  });

  test.concurrent(
    'a window still full at the minimum size keeps the cursor before it and reports saturation',
    async () => {
      const { clock, window } = await scanWindow();
      const { victoria } = fixtureVictoria(clock);
      const limits: VictoriaLimits = { ...DEFAULT_VICTORIA_LIMITS, traceLimit: 1, traceMinWindowMs: 11 * 60_000 };
      const reader = createTracesReader({ victoria, clock }, devTarget({ services: ['shop-backend'] }), limits);
      if (reader === null) throw new Error('reader expected');

      const pages = await collect(reader(window));
      expect(pages.at(-1)).toEqual({ status: 'error', error: 'traces_window_saturated' });
      const last = pagesOrThrow(pages.slice(0, -1)).at(-1);
      expect(last?.coveredUntil?.toString()).toBe('2026-11-13T07:59:00Z');
      expect(last?.truncated).toBe(true);
    },
  );

  test.concurrent('a dense replay stops at its own budget and forward reading starts at the watermark', async () => {
    const { clock } = await utilities();
    const { fake, victoria } = fixtureVictoria(clock);
    const limits: VictoriaLimits = { ...DEFAULT_VICTORIA_LIMITS, traceLimit: 2, traceReplayMaxRequests: 1 };
    const reader = createTracesReader({ victoria, clock }, devTarget({ services: ['shop-backend'] }), limits);
    if (reader === null) throw new Error('reader expected');
    const from = clock.parseIso('2026-11-13T08:05:00Z');

    const pages = pagesOrThrow(
      await collect(
        reader({
          replayFrom: clock.parseIso('2026-11-13T07:59:00Z'),
          from,
          to: clock.parseIso('2026-11-13T08:10:00Z'),
        }),
      ),
    );
    expect(fake.requests.map((request) => request.params.start)).toEqual([
      String(jaegerMicros(clock.parseIso('2026-11-13T07:59:00Z'))),
      String(jaegerMicros(from)),
    ]);
    expect(pages.at(-1)?.coveredUntil?.toString()).toBe('2026-11-13T08:10:00Z');
    expect(pages.at(-1)?.truncated).toBe(true);
  });

  test.concurrent('an error source without a service list reads every service the trace store names', async () => {
    const { clock, window } = await scanWindow();
    const { fake, victoria } = fixtureVictoria(clock);
    const { traces } = victoriaFixtureData();
    const [first] = traces;
    if (first === undefined) throw new Error('fixture trace expected');
    const processes = { p1: { serviceName: 'Not A Service!', tags: [] } };
    fake.setTraces([...traces, { ...first, traceID: 'f'.repeat(32), processes }]);
    const reader = createTracesReader({ victoria, clock }, devTarget({ services: [] }), DEFAULT_VICTORIA_LIMITS);
    if (reader === null) throw new Error('reader expected');

    const pages = pagesOrThrow(await collect(reader(window)));

    expect(fake.requests.flatMap((request) => request.params.service ?? [])).toEqual(['shop-backend', 'shop-frontend']);
    expect(pages.flatMap((page) => page.events)).not.toHaveLength(0);
    expect(pages.at(-1)?.coveredUntil?.toString()).toBe('2026-11-13T08:10:00Z');
  });

  test.concurrent('a service list the trace store cannot give yields an error page and no watermark', async () => {
    const { clock, window } = await scanWindow();
    const { fake, victoria } = fixtureVictoria(clock);
    fake.failWith('traces', 500);
    const reader = createTracesReader({ victoria, clock }, devTarget({ services: [] }), DEFAULT_VICTORIA_LIMITS);
    if (reader === null) throw new Error('reader expected');

    expect(await collect(reader(window))).toEqual([{ status: 'error', error: 'victoria_http_error_500' }]);
    expect(fake.requests).toHaveLength(1);
  });

  test.concurrent('a failing service yields an error page and no watermark', async () => {
    const { clock, window } = await scanWindow();
    const { fake, victoria } = fixtureVictoria(clock);
    fake.failWith('traces', 500);
    const reader = createTracesReader({ victoria, clock }, devTarget(), DEFAULT_VICTORIA_LIMITS);
    if (reader === null) throw new Error('reader expected');
    expect(await collect(reader(window))).toEqual([{ status: 'error', error: 'victoria_http_error_500' }]);
    expect(createTracesReader({ victoria, clock }, devTarget({ tracesUrl: null }), DEFAULT_VICTORIA_LIMITS)).toBeNull();
  });
});
