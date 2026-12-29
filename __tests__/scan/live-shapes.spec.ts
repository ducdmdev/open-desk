import { readFileSync } from 'node:fs';
import type { ErrorEvent } from '@desk/domain/ingest.ts';
import { createVictoriaHttp, JaegerTraceSchema } from '@desk/resources/victoria-http.ts';
import { DEFAULT_VICTORIA_LIMITS } from '@desk/scan/adapters/victoria/limits.ts';
import { createLogsReader, logRecordsToEvents, logsFilter } from '@desk/scan/adapters/victoria/logs.ts';
import type { VictoriaTarget } from '@desk/scan/adapters/victoria/settings.ts';
import { createTracesReader, jaegerMicros, traceToEvents } from '@desk/scan/adapters/victoria/traces.ts';
import type { SourceReader } from '@desk/scan/source.ts';
import { type DateUtility, dateUtility } from '@desk/utilities/date.ts';
import { createScope } from '@pumped-fn/lite';
import { createFakeVictoria, type FakeJaegerTrace, type FakeLogRecord, parseLogsJson } from '@scripts/fake-victoria.ts';
import { FAKE_LOGS_URL, FAKE_TRACES_URL } from '@tests/fixtures/victoria.ts';
import { describe, expect, test } from 'vitest';

const LIVE_SHAPES = new URL('../fixtures/victoria/live-shapes.ndjson', import.meta.url);
const BACKEND = 'shop-backend';
const FRONTEND = 'shop-frontend';
const KIOSK = 'kiosk';
const SYNTHETIC_TRACE_ID = '0123456789abcdef0123456789abcdef';
const SYNTHETIC_SPAN_ID = '0123456789abcdef';

async function clockOf(): Promise<DateUtility> {
  return createScope().resolve(dateUtility);
}

function liveRecord(match: (record: FakeLogRecord) => boolean): FakeLogRecord {
  const record = parseLogsJson(readFileSync(LIVE_SHAPES, 'utf8')).find(match);
  if (record === undefined) throw new Error('no live-shape record matches');
  return record;
}

const backendLine = () => liveRecord((record) => record['service.name'] === BACKEND);
const frontendLine = () => liveRecord((record) => record['service.name'] === FRONTEND);
const kioskLine = () => liveRecord((record) => record['service.name'] === KIOSK);
const stderrLine = () => liveRecord((record) => record['service.name'] === undefined);

function without(record: FakeLogRecord, ...keys: string[]): FakeLogRecord {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
}

function target(overrides: Pick<VictoriaTarget, 'environmentTag' | 'services'>): VictoriaTarget {
  return {
    logsUrl: FAKE_LOGS_URL,
    tracesUrl: FAKE_TRACES_URL,
    ...overrides,
  };
}

async function drain(clock: DateUtility, reader: SourceReader | null): Promise<ErrorEvent[]> {
  if (reader === null) throw new Error('reader expected');
  const from = clock.parseIso('2026-11-17T08:59:00Z');
  const events: ErrorEvent[] = [];
  for await (const page of reader({ replayFrom: from, from, to: clock.parseIso('2026-11-17T09:10:00Z') })) {
    if (page.status !== 'page') throw new Error(`expected a page, got ${page.error}`);
    events.push(...page.events);
  }
  return events;
}

async function readLogs(records: readonly FakeLogRecord[], scanTarget: VictoriaTarget) {
  const clock = await clockOf();
  const fake = createFakeVictoria(clock, { logs: records, traces: [] });
  const victoria = createVictoriaHttp((url, init) => fake.request(url, init));
  const events = await drain(clock, createLogsReader({ victoria, clock }, scanTarget, DEFAULT_VICTORIA_LIMITS));
  return { events, requests: fake.requests };
}

async function readTraces(traces: readonly FakeJaegerTrace[], environmentTag: string) {
  const clock = await clockOf();
  const fake = createFakeVictoria(clock, { logs: [], traces });
  const victoria = createVictoriaHttp((url, init) => fake.request(url, init));
  return drain(
    clock,
    createTracesReader({ victoria, clock }, target({ environmentTag, services: [KIOSK] }), DEFAULT_VICTORIA_LIMITS),
  );
}

function stringTag(key: string, value: string) {
  return { key, type: 'string', value };
}

function kioskTrace(startUs: number, environment: string | null): FakeJaegerTrace {
  return {
    traceID: SYNTHETIC_TRACE_ID,
    processes: {
      p1: {
        serviceName: KIOSK,
        tags: [
          stringTag('process.type', 'renderer'),
          ...(environment === null ? [] : [stringTag('deployment.environment', environment)]),
        ],
      },
    },
    spans: [
      {
        traceID: SYNTHETIC_TRACE_ID,
        spanID: SYNTHETIC_SPAN_ID,
        operationName: 'kioskeffect.exampleOperation',
        startTime: startUs,
        processID: 'p1',
        tags: [
          stringTag('span.kind', 'internal'),
          stringTag('otel.scope.name', 'kioskeffect.exampleOperation'),
          stringTag('effect.error', 'not-wired'),
          stringTag('operation.input', '{}'),
          stringTag('error', 'true'),
        ],
      },
    ],
  };
}

describe('live backend shape (promtail JSON line)', () => {
  test.concurrent('an error line becomes a log event with its service, level, trace id and _msg', () => {
    const { events, skipped } = logRecordsToEvents([backendLine()]);
    expect(skipped).toBe(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      source: 'logs',
      kind: 'log',
      service: BACKEND,
      environment: 'development',
      level: 'error',
      operation: 'example.synthetic.topic',
      message: 'synthetic handler failure',
      traceId: SYNTHETIC_TRACE_ID,
      spanId: SYNTHETIC_SPAN_ID,
    });
  });

  test.concurrent('a record holding the message key instead of _msg still yields its message', () => {
    const record = { ...without(backendLine(), '_msg'), message: 'synthetic handler failure' };
    const [event] = logRecordsToEvents([record]).events;
    expect(event).toMatchObject({ service: BACKEND, level: 'error', message: 'synthetic handler failure' });
  });
});

describe('live frontend shape (OTLP record)', () => {
  test.concurrent('an ERROR record carries no trace id, no error code and takes its type from exception.type', () => {
    const record = frontendLine();
    expect(Object.keys(record).filter((key) => ['trace_id', 'traceId', 'trace.id'].includes(key))).toEqual([]);
    const [event] = logRecordsToEvents([record]).events;
    expect(event).toMatchObject({
      source: 'logs',
      kind: 'log',
      service: FRONTEND,
      level: 'ERROR',
      operation: 'console.error',
      errorCode: null,
      exceptionType: 'ClosedConnectionError',
      traceId: null,
      spanId: null,
    });
  });
});

describe('live kiosk shape (environment tag lab)', () => {
  test.concurrent('is read by an error source tagged lab', async () => {
    const records = [backendLine(), frontendLine(), kioskLine(), stderrLine()];
    const { events } = await readLogs(records, target({ environmentTag: 'lab', services: [KIOSK] }));
    expect(events.map((event) => [event.service, event.environment, event.level])).toEqual([[KIOSK, 'lab', 'ERROR']]);
  });

  test.concurrent('is not read by an error source tagged development, which still reads its own services', async () => {
    const records = [backendLine(), frontendLine(), kioskLine(), stderrLine()];
    const { events } = await readLogs(
      records,
      target({ environmentTag: 'development', services: [BACKEND, FRONTEND, KIOSK] }),
    );
    expect(events.map((event) => event.service)).toEqual([BACKEND, FRONTEND]);
  });
});

describe('live non-JSON promtail line (startup failure, warning, signal notice)', () => {
  test.concurrent(
    'lacks the three fields the error filter selects on, so no error source query returns it',
    async () => {
      const record = stderrLine();
      expect(
        Object.keys(record).filter((key) =>
          ['service.name', 'deployment.environment', 'level', 'severity'].includes(key),
        ),
      ).toEqual([]);
      const scanTarget = target({ environmentTag: 'development', services: [BACKEND, FRONTEND, KIOSK] });
      expect(logsFilter(scanTarget)).toBe(
        `service.name:in("${BACKEND}","${FRONTEND}","${KIOSK}") deployment.environment:="development" ` +
          '(level:in(error,fatal,ERROR,FATAL) OR severity:in(ERROR,FATAL))',
      );
      const { events, requests } = await readLogs([record], scanTarget);
      expect(requests).toHaveLength(1);
      expect(events).toEqual([]);
    },
  );

  test.concurrent(
    'mapped directly it has no level; the promtail stream label service_name names the container, not unknown',
    () => {
      const [event] = logRecordsToEvents([stderrLine()]).events;
      expect(event).toMatchObject({ kind: 'log', service: 'example-stack-scheduler-1', level: null });
    },
  );

  test.concurrent('mapped directly without any service label it is service unknown with no level', () => {
    const [event] = logRecordsToEvents([without(stderrLine(), 'service_name')]).events;
    expect(event).toMatchObject({ kind: 'log', service: 'unknown', level: null });
  });
});

describe('live kiosk trace without deployment.environment on its process', () => {
  test.concurrent('traceToEvents keeps the errored span with environment null', async () => {
    const clock = await clockOf();
    const trace = JaegerTraceSchema.parse(kioskTrace(jaegerMicros(clock.parseIso('2026-11-17T09:00:00Z')), null));
    const { events, skipped } = traceToEvents(clock, trace, { service: KIOSK, environment: 'lab' });
    expect(skipped).toBe(0);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      source: 'traces',
      kind: 'span',
      service: KIOSK,
      environment: null,
      serviceVersion: null,
      operation: 'kioskeffect.exampleOperation',
      errorCode: null,
      traceId: SYNTHETIC_TRACE_ID,
      spanId: SYNTHETIC_SPAN_ID,
    });
  });

  test.concurrent('only the server-side tag filter drops it; the same trace tagged lab is read', async () => {
    const clock = await clockOf();
    const startUs = jaegerMicros(clock.parseIso('2026-11-17T09:00:00Z'));
    expect(await readTraces([kioskTrace(startUs, null)], 'lab')).toEqual([]);
    const tagged = await readTraces([kioskTrace(startUs, 'lab')], 'lab');
    expect(tagged.map((event) => [event.service, event.environment])).toEqual([[KIOSK, 'lab']]);
  });
});
