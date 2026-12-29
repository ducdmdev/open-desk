import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import type { SourceFetch, TelemetryTrace } from '@desk/domain/source-kinds.ts';
import { readLogs, readTrace, searchTraces, type TelemetryDeps } from '@desk/domain/telemetry.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import type { VictoriaTelemetryClient } from '@desk/scan/adapters/victoria/telemetry.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { type RedactUtility, redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { RECOGNISED_CORPUS } from '@tests/fixtures/external-prose.ts';
import { recordingLog } from '@tests/fixtures/log.ts';
import { corpusHits } from '@tests/fixtures/phi-corpus.ts';
import { victoriaKindsReading } from '@tests/fixtures/victoria.ts';
import {
  changeSourceSettings,
  clockAt,
  createTestDatabase,
  insertErrorSource,
  resolveAuthDeps,
} from '@tests/foundation.ts';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

const NOW = '2026-12-17T10:00:00Z';
const NOW_MS = 1_797_501_600_000;
const HOUR_MS = 3_600_000;
const BASE_MS = 1_797_499_800_000;
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const OTHER_TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const LOGS_URL = 'http://victoria-logs.test';
const TRACES_URL = 'http://victoria-traces.test';
const DEV_SERVICES = ['shop-backend', 'shop-frontend'];
const SCOPE = 'service.name:in("shop-backend","shop-frontend") deployment.environment:="development"';
const ERROR_LEVEL = '(level:in(error,fatal,ERROR,FATAL) OR severity:in(ERROR,FATAL))';
const GRAFANA = {
  url: 'https://grafana.example.test',
  logsDatasourceUid: 'victoria-logs',
  tracesDatasourceUid: 'victoria-traces',
};
const CORPUS_LINE = RECOGNISED_CORPUS.join(', ');

type World = { db: DbExecutor; clock: DateUtility; redact: RedactUtility };

let world: World;
let teardown: () => Promise<void>;

const noFetch: SourceFetch = async () => {
  throw new Error('the scripted Victoria answers instead');
};

beforeAll(async () => {
  const database = await createTestDatabase('seeded', 'healthcare-de');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  const auth = await resolveAuthDeps(scope);
  const seeded = { ...auth, clock: clockAt(auth.clock, auth.clock.parseIso(NOW)) };
  const read = { kind: 'victoria' } as const;
  await insertErrorSource(seeded, 'dev', { ...read, environmentTag: 'development', services: DEV_SERVICES });
  await insertErrorSource(seeded, 'bare', { ...read, environmentTag: 'development' });
  await insertErrorSource(seeded, 'staging', { payload: 'redacted' });
  await insertErrorSource(seeded, 'off', { ...read, enabled: false });
  await insertErrorSource(seeded, 'nologs', { ...read, settings: { logsUrl: null } });
  await insertErrorSource(seeded, 'notraces', { ...read, settings: { tracesUrl: null } });
  await insertErrorSource(seeded, 'unfit', { ...read, settings: { environmentTag: 'not a tag' } });
  await changeSourceSettings(auth.db, 'dev', { tracesUiUrl: 'https://traces.example.test/ui/', grafana: GRAFANA });
  world = { db: auth.db, clock: seeded.clock, redact: await scope.resolve(redactUtility) };
  teardown = async () => {
    await scope.dispose();
    await database.dispose();
  };
});

afterAll(async () => {
  await teardown();
});

type LogsReply = Awaited<ReturnType<VictoriaTelemetryClient['queryLogs']>>;
type SearchReply = Awaited<ReturnType<VictoriaTelemetryClient['searchTraces']>>;
type TraceReply = Awaited<ReturnType<VictoriaTelemetryClient['getTrace']>>;
type Failure = {
  status: 'error';
  code: 'network_error' | 'http_error' | 'invalid_response';
  httpStatus: number | null;
};

function scriptedVictoria() {
  const calls = {
    logs: [] as Parameters<VictoriaTelemetryClient['queryLogs']>[0][],
    search: [] as Parameters<VictoriaTelemetryClient['searchTraces']>[0][],
    trace: [] as Parameters<VictoriaTelemetryClient['getTrace']>[0][],
  };
  const replies: { logs: LogsReply; search: SearchReply; trace: TraceReply } = {
    logs: { status: 'ok', data: [] },
    search: { status: 'ok', data: [] },
    trace: { status: 'ok', data: null },
  };
  const port: VictoriaTelemetryClient = {
    queryLogs: async (input) => {
      calls.logs.push(input);
      return replies.logs;
    },
    searchTraces: async (input) => {
      calls.search.push(input);
      return replies.search;
    },
    getTrace: async (input) => {
      calls.trace.push(input);
      return replies.trace;
    },
  };
  return { port, calls, replies };
}

function harness() {
  const fake = scriptedVictoria();
  const recorded = recordingLog();
  const deps: TelemetryDeps = {
    db: world.db,
    clock: world.clock,
    redact: world.redact,
    sourceKinds: victoriaKindsReading(fake.port),
    fetch: noFetch,
    log: recorded.log,
    access: SYSTEM_ACCESS,
  };
  return { deps, fake, lines: recorded.lines };
}

function untouched(fake: ReturnType<typeof scriptedVictoria>): void {
  expect(fake.calls).toEqual({ logs: [], search: [], trace: [] });
}

function logRecord(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    _time: '2026-12-17T09:55:00.123456789Z',
    _msg: 'flow failed',
    'service.name': 'shop-backend',
    'deployment.environment': 'development',
    level: 'error',
    topic: 'billing.submit.failed',
    trace_id: TRACE_ID,
    span_id: '00f067aa0ba902b7',
    'error.code': 'BILLING-SUBMIT_FAILED',
    'exception.type': 'ZodError',
    'exception.message': 'bad input',
    'exception.stacktrace': 'Error: bad input\n    at bill (apps/backend/flows/billing-submit.ts:12:3)',
    ...overrides,
  };
}

function pane(link: string | null) {
  if (link === null) throw new Error('expected a Grafana link');
  return JSON.parse(new URL(link).searchParams.get('panes') ?? 'null').a;
}

type Span = TelemetryTrace['spans'][number];
type Tag = { key: string; value: unknown };

function tag(key: string, value: unknown): Tag {
  return { key, value };
}

function spanId(n: number): string {
  return n.toString(16).padStart(16, '0');
}

function span(input: {
  n: number;
  parent?: number | null;
  process?: string;
  operation?: string;
  startMs: number;
  durationMs?: number;
  tags?: Tag[];
  logs?: Span['logs'];
}): Span {
  return {
    spanID: spanId(input.n),
    operationName: input.operation ?? 'flow.billing-submit',
    references: input.parent == null ? [] : [{ refType: 'CHILD_OF', spanID: spanId(input.parent) }],
    startTime: (BASE_MS + input.startMs) * 1_000,
    duration: (input.durationMs ?? 10) * 1_000,
    tags: input.tags ?? [],
    logs: input.logs ?? [],
    processID: input.process ?? 'p1',
  };
}

const PROCESSES: TelemetryTrace['processes'] = {
  p1: {
    serviceName: 'shop-backend',
    tags: [tag('deployment.environment', 'development'), tag('service.version', '1.135.0')],
  },
  p2: { serviceName: 'shop-frontend', tags: [tag('deployment.environment', 'development')] },
  p3: { serviceName: 'shop-worker', tags: [tag('deployment.environment', 'development')] },
  p4: { serviceName: 'shop-backend', tags: [tag('deployment.environment', 'production')] },
};

function trace(spans: Span[], traceID = TRACE_ID): TelemetryTrace {
  return { traceID, processes: PROCESSES, spans };
}

const TOOLS = {
  query_logs: (deps: TelemetryDeps, errorSource: string) => readLogs(deps, { errorSource }),
  search_traces: (deps: TelemetryDeps, errorSource: string) =>
    searchTraces(deps, { errorSource, service: 'shop-backend' }),
  get_trace: (deps: TelemetryDeps, errorSource: string) => readTrace(deps, { errorSource, traceId: TRACE_ID }),
};

describe('readLogs', () => {
  test.concurrent('queries the error source scope for errors of the last hour and projects the records', async () => {
    const { deps, fake } = harness();
    fake.replies.logs = {
      status: 'ok',
      data: [
        logRecord(),
        logRecord({
          _time: '2026-12-17T09:56:00Z',
          _msg: 'closed',
          'service.name': 'shop-frontend',
          severity: 'ERROR',
          level: undefined,
          'error.source': 'console.error',
          trace_id: undefined,
          span_id: undefined,
          'error.code': undefined,
          'exception.type': undefined,
          'exception.message': undefined,
          'exception.stacktrace': undefined,
          topic: undefined,
        }),
        logRecord({ _time: undefined }),
        logRecord({ 'service.name': 'shop-worker' }),
        logRecord({ 'deployment.environment': 'production' }),
      ],
    };

    const result = await readLogs(deps, { errorSource: 'DEV' });

    expect(fake.calls.logs).toEqual([
      {
        baseUrl: LOGS_URL,
        query: `${SCOPE} ${ERROR_LEVEL}`,
        start: '2026-12-17T09:00:00Z',
        end: NOW,
        offset: 0,
        limit: 51,
        order: 'desc',
      },
    ]);
    expect(result).toMatchObject({
      status: 'ok',
      errorSource: 'dev',
      window: { from: '2026-12-17T09:00:00Z', to: NOW },
      query: `${SCOPE} ${ERROR_LEVEL}`,
      truncated: false,
    });
    if (result.status !== 'ok') throw new Error('expected an answer');
    expect(result.records).toEqual([
      {
        project: 'DESK',
        time: '2026-12-17T09:55:00.123456789Z',
        service: 'shop-backend',
        level: 'error',
        operation: 'billing.submit.failed',
        errorCode: 'BILLING-SUBMIT_FAILED',
        exceptionType: 'ZodError',
        traceId: TRACE_ID,
        spanId: '00f067aa0ba902b7',
        message: 'flow failed',
        exceptionMessage: 'bad input',
        frames: [{ file: 'apps/backend/flows/billing-submit.ts', line: 12, function: 'bill' }],
      },
      {
        project: 'DESK',
        time: '2026-12-17T09:56:00Z',
        service: 'shop-frontend',
        level: 'error',
        operation: 'console.error',
        errorCode: null,
        exceptionType: null,
        traceId: null,
        spanId: null,
        message: 'closed',
        exceptionMessage: null,
        frames: [],
      },
    ]);
    const grafana = pane(result.links.grafana);
    expect(grafana.queries[0].expr).toBe(result.query);
    expect(grafana.range).toEqual({ from: String(NOW_MS - HOUR_MS), to: String(NOW_MS) });
  });

  test.concurrent(
    'a typed filter is ANDed to the scope and quoted, in the order scope, level, trace, service, code, operation',
    async () => {
      const { deps, fake } = harness();

      await readLogs(deps, {
        errorSource: 'dev',
        lookbackMinutes: 15,
        traceId: TRACE_ID.toUpperCase(),
        service: 'shop-backend',
        levels: ['info', 'error', 'warn', 'error'],
        errorCode: 'BILLING-SUBMIT_FAILED',
        operation: 'billing.submit.failed',
        order: 'oldest',
      });

      expect(fake.calls.logs).toEqual([
        {
          baseUrl: LOGS_URL,
          query:
            `${SCOPE} (${ERROR_LEVEL} OR (level:in(warn,warning,WARN,WARNING) OR severity:in(WARN,WARNING)) OR (level:in(info,INFO) OR severity:in(INFO))) ` +
            `(trace_id:="${TRACE_ID}" OR traceId:="${TRACE_ID}" OR trace.id:="${TRACE_ID}") ` +
            'service.name:="shop-backend" ' +
            '(error.code:="BILLING-SUBMIT_FAILED" OR code:="BILLING-SUBMIT_FAILED" OR errorCode:="BILLING-SUBMIT_FAILED") ' +
            '(nats.topic:="billing.submit.failed" OR topic:="billing.submit.failed" OR error.source:="billing.submit.failed" OR source:="billing.submit.failed")',
          start: '2026-12-17T09:45:00Z',
          end: NOW,
          offset: 0,
          limit: 51,
          order: 'asc',
        },
      ]);
    },
  );

  test.concurrent('an error source with no services of its own queries every service of its environment', async () => {
    const { deps, fake } = harness();
    fake.replies.logs = { status: 'ok', data: [logRecord({ 'service.name': 'request-hub' })] };

    const result = await readLogs(deps, { errorSource: 'bare', levels: ['warn'] });
    const malformed = await readLogs(deps, { errorSource: 'bare', service: 'Not A Service' });

    expect(fake.calls.logs.map((call) => call.query)).toEqual([
      'deployment.environment:="development" (level:in(warn,warning,WARN,WARNING) OR severity:in(WARN,WARNING))',
    ]);
    expect(result).toMatchObject({ status: 'ok', records: [{ service: 'request-hub' }], links: { grafana: null } });
    expect(malformed).toEqual({ status: 'error', code: 'invalid_filter', field: 'service' });
  });

  test.concurrent.each([
    ['a trace id that is not 32 hex digits', { traceId: 'not-a-trace-id' }, 'traceId'],
    ['an error code written as free text', { errorCode: 'Erika Mustermann' }, 'errorCode'],
    ['an operation written as free text', { operation: 'Erika Mustermann' }, 'operation'],
  ] as const)('refuses %s before Victoria is asked', async (_name, filter, field) => {
    const { deps, fake } = harness();

    const result = await readLogs(deps, { errorSource: 'dev', ...filter });

    expect(result).toEqual({ status: 'error', code: 'invalid_filter', field });
    untouched(fake);
  });

  test.concurrent(
    'searches by the code the GitHub mirror logs for a 503, and by no other such code',
    async ({ expect }) => {
      const { deps, fake } = harness();

      const found = await readLogs(deps, { errorSource: 'dev', errorCode: 'http_503' });
      const other = await readLogs(deps, { errorSource: 'dev', errorCode: 'http_500' });

      expect(found.status).toBe('ok');
      expect(fake.calls.logs).toHaveLength(1);
      expect(fake.calls.logs[0]?.query).toContain(
        '(error.code:="http_503" OR code:="http_503" OR errorCode:="http_503")',
      );
      expect(other).toEqual({ status: 'error', code: 'invalid_filter', field: 'errorCode' });
    },
  );

  test.concurrent('refuses a service the error source does not own and lists the services it does', async () => {
    const { deps, fake } = harness();

    const result = await readLogs(deps, { errorSource: 'dev', service: 'shop-worker' });

    expect(result).toEqual({ status: 'error', code: 'service_not_in_error_source', allowed: DEV_SERVICES });
    untouched(fake);
  });

  test.concurrent(
    'asks for one record more than the limit, clamps the limit to 1..200 and defaults it to 50',
    async () => {
      const { deps, fake } = harness();

      await readLogs(deps, { errorSource: 'dev' });
      await readLogs(deps, { errorSource: 'dev', limit: 9_999 });
      await readLogs(deps, { errorSource: 'dev', limit: 0 });
      await readLogs(deps, { errorSource: 'dev', limit: 120 });

      expect(fake.calls.logs.map((call) => call.limit)).toEqual([51, 201, 2, 121]);
    },
  );

  test.concurrent('answers at most the limit and says so when Victoria holds more', async () => {
    const { deps, fake } = harness();
    fake.replies.logs = { status: 'ok', data: [logRecord(), logRecord(), logRecord()] };

    const more = await readLogs(deps, { errorSource: 'dev', limit: 2 });
    const exact = await readLogs(deps, { errorSource: 'dev', limit: 3 });

    expect(more).toMatchObject({ status: 'ok', truncated: true });
    expect(more.status === 'ok' && more.records).toHaveLength(2);
    expect(exact).toMatchObject({ status: 'ok', truncated: false });
    expect(exact.status === 'ok' && exact.records).toHaveLength(3);
  });

  test.concurrent(
    'keeps no corpus entry in a message, an exception message or a code, and cuts text at 2000 characters',
    async () => {
      const { deps, fake } = harness();
      fake.replies.logs = {
        status: 'ok',
        data: [
          logRecord({
            _msg: `Abrechnung fehlgeschlagen für ${CORPUS_LINE}`,
            'exception.message': `${CORPUS_LINE}, Patientin Erika Mustermann, 12.04.1980A123456789`,
            'exception.stacktrace': [
              'Error: Abrechnung für Özlem Yıldırım',
              '    at bill (apps/backend/flows/billing-submit.ts:12:3)',
              '    at Erika Mustermann (apps/backend/flows/Erika Mustermann.ts:3:1)',
              '    at x (/home/A123456789/F32.1.ts:1:1)',
            ].join('\n'),
            'error.code': 'E11.9 Diabetes mellitus Typ 2',
            'exception.type': 'Patient Hans-Jürgen Weißgerber F32.1',
            topic: 'GET /patients/A123456789?name=Erika Mustermann&dob=12.04.1980',
          }),
          logRecord({ _msg: 'a'.repeat(5_000) }),
        ],
      };

      const result = await readLogs(deps, { errorSource: 'dev' });

      if (result.status !== 'ok') throw new Error('expected an answer');
      expect(corpusHits(JSON.stringify(result.records))).toEqual([]);
      expect(result.records[0]).toMatchObject({
        errorCode: null,
        exceptionType: null,
        operation: null,
        frames: [{ file: 'apps/backend/flows/billing-submit.ts', line: 12, function: 'bill' }],
      });
      expect(result.records[0]?.exceptionMessage).toContain('<dob><kvnr>');
      expect(result.records[1]?.message).toHaveLength(2_000);
    },
  );
});

describe('searchTraces', () => {
  const BACKEND_TRACE = trace([
    span({ n: 1, startMs: 0, durationMs: 400, tags: [tag('error', true)] }),
    span({ n: 2, parent: 1, startMs: 20, durationMs: 100, tags: [tag('otel.status_code', 'ERROR')] }),
    span({ n: 3, parent: 2, process: 'p2', startMs: 30, durationMs: 10 }),
    span({ n: 4, parent: 1, process: 'p3', startMs: 40, durationMs: 900, tags: [tag('error', true)] }),
    span({ n: 5, parent: 1, process: 'p4', startMs: 50, durationMs: 900 }),
  ]);
  const LATER_TRACE = trace(
    [span({ n: 11, startMs: 60_000, durationMs: 50, operation: 'flow.billing-later' })],
    OTHER_TRACE_ID,
  );
  const FOREIGN_TRACE = trace([span({ n: 21, process: 'p3', startMs: 70_000 })], '11111111111111111111111111111111');

  test.concurrent(
    'scopes the request to the error source environment and summarises the traces newest first',
    async () => {
      const { deps, fake } = harness();
      fake.replies.search = { status: 'ok', data: [BACKEND_TRACE, FOREIGN_TRACE, LATER_TRACE] };

      const result = await searchTraces(deps, {
        errorSource: 'dev',
        service: 'shop-backend',
        operation: 'flow.billing-submit',
        minDurationMs: 250,
      });

      expect(fake.calls.search).toEqual([
        {
          baseUrl: TRACES_URL,
          service: 'shop-backend',
          operation: 'flow.billing-submit',
          tags: { error: 'true', 'resource_attr:deployment.environment': 'development' },
          startUs: (NOW_MS - HOUR_MS) * 1_000,
          endUs: NOW_MS * 1_000,
          limit: 20,
          minDurationUs: 250_000,
        },
      ]);
      if (result.status !== 'ok') throw new Error('expected an answer');
      expect(result.window).toEqual({ from: '2026-12-17T09:00:00Z', to: NOW });
      expect(result.traces.map((summary) => summary.traceId)).toEqual([OTHER_TRACE_ID, TRACE_ID]);
      expect(result.traces[1]).toMatchObject({
        rootService: 'shop-backend',
        rootOperation: 'flow.billing-submit',
        startTime: '2026-12-17T09:30:00Z',
        durationMs: 400,
        spanCount: 3,
        errorSpanCount: 2,
        links: { tracesUi: `https://traces.example.test/ui/trace/${TRACE_ID}` },
      });
      const grafana = pane(result.traces[1]?.links.grafana ?? null);
      expect(grafana.queries[0].query).toBe(TRACE_ID);
      expect(grafana.range).toEqual({ from: String(BASE_MS - 60_000), to: String(BASE_MS + 400 + 60_000) });
    },
  );

  test.concurrent(
    'searches every trace when errors are not asked for, clamps the limit and gives no links without settings',
    async () => {
      const { deps, fake } = harness();
      fake.replies.search = { status: 'ok', data: [LATER_TRACE] };

      const result = await searchTraces(deps, {
        errorSource: 'bare',
        service: 'shop-backend',
        errorsOnly: false,
        limit: 500,
        minDurationMs: 9_999_999,
      });

      expect(fake.calls.search[0]).toMatchObject({
        tags: { 'resource_attr:deployment.environment': 'development' },
        limit: 50,
        minDurationUs: 600_000_000,
        operation: null,
      });
      expect(result).toMatchObject({ status: 'ok', traces: [{ links: { grafana: null, tracesUi: null } }] });
    },
  );

  test.concurrent('refuses a service the error source does not own and an operation written as free text', async () => {
    const { deps, fake } = harness();

    const foreign = await searchTraces(deps, { errorSource: 'dev', service: 'shop-worker' });
    const text = await searchTraces(deps, {
      errorSource: 'dev',
      service: 'shop-backend',
      operation: 'Erika Mustermann',
    });

    expect(foreign).toEqual({ status: 'error', code: 'service_not_in_error_source', allowed: DEV_SERVICES });
    expect(text).toEqual({ status: 'error', code: 'invalid_filter', field: 'operation' });
    untouched(fake);
  });
});

describe('readTrace', () => {
  const PHI_ROUTE = `Hauptstraße 12, 10115 Berlin, erika.mustermann@web.de, A123456789 geboren 12.04.1980`;
  const FULL_TRACE = trace([
    span({
      n: 2,
      parent: 1,
      process: 'p2',
      operation: 'ui.billing-submit',
      startMs: 30,
      durationMs: 5,
    }),
    span({
      n: 1,
      startMs: 0,
      durationMs: 400,
      tags: [
        tag('error', true),
        tag('http.route', PHI_ROUTE),
        tag('http.status_code', 500),
        tag('db.system', 'postgresql'),
        tag('http.response.status_code', Number.NaN),
        tag('patient.id', '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b'),
        tag('patient.name', 'Erika Mustermann'),
        tag('error.code', 'BILLING-SUBMIT_FAILED'),
        tag('exception.message', 'Erika Mustermann'),
        tag('rpc.method', { nested: 'Erika Mustermann' }),
      ],
      logs: [
        {
          timestamp: (BASE_MS + 10) * 1_000,
          fields: [
            tag('event', 'exception'),
            tag('exception.type', 'ZodError'),
            tag('exception.message', `${CORPUS_LINE}, Patientin Erika Mustermann`),
          ],
        },
        { timestamp: null, fields: [tag('event', 'retry'), tag('exception.type', 'Patient Erika F32.1')] },
      ],
    }),
    span({ n: 3, parent: 1, process: 'p3', startMs: 40 }),
    span({ n: 4, parent: 1, process: 'p4', startMs: 50 }),
    { ...span({ n: 5, parent: 1, startMs: 60 }), spanID: 'not-a-span-id' },
  ]);

  test.concurrent(
    'answers the spans of the error source services and environment in start order, with allowlisted attributes only',
    async () => {
      const { deps, fake } = harness();
      fake.replies.trace = { status: 'ok', data: FULL_TRACE };

      const result = await readTrace(deps, { errorSource: 'DEV', traceId: TRACE_ID.toUpperCase() });

      expect(fake.calls.trace).toEqual([{ baseUrl: TRACES_URL, traceId: TRACE_ID }]);
      if (result.status !== 'ok') throw new Error('expected an answer');
      expect(result).toMatchObject({
        errorSource: 'dev',
        traceId: TRACE_ID,
        services: ['shop-backend', 'shop-frontend'],
        spanCount: 2,
        truncated: false,
        links: { tracesUi: `https://traces.example.test/ui/trace/${TRACE_ID}` },
      });
      expect(result.spans.map((view) => [view.spanId, view.parentSpanId, view.service, view.operation])).toEqual([
        [spanId(1), null, 'shop-backend', 'flow.billing-submit'],
        [spanId(2), spanId(1), 'shop-frontend', 'ui.billing-submit'],
      ]);
      const [root, child] = result.spans;
      expect(root).toMatchObject({ startTime: '2026-12-17T09:30:00Z', durationMs: 400, error: true });
      expect(child).toMatchObject({ startTime: '2026-12-17T09:30:00.03Z', durationMs: 5, error: false });
      expect(Object.keys(root?.attributes ?? {}).sort()).toEqual([
        'db.system',
        'deployment.environment',
        'http.route',
        'http.status_code',
        'service.version',
      ]);
      expect(root?.attributes).toMatchObject({
        'db.system': 'postgresql',
        'http.status_code': 500,
        'service.version': '1.135.0',
        'deployment.environment': 'development',
      });
      expect(root?.events).toEqual([
        {
          name: 'exception',
          time: '2026-12-17T09:30:00.01Z',
          exceptionType: 'ZodError',
          message: expect.any(String),
        },
        { name: 'retry', time: null, exceptionType: null, message: null },
      ]);
      const answer = JSON.stringify(result);
      expect(corpusHits(answer)).toEqual([]);
      expect(answer).not.toContain('0190a1b2');
      expect(answer).not.toContain('BILLING-SUBMIT_FAILED');
      const grafana = pane(result.links.grafana);
      expect(grafana.queries[0].query).toBe(TRACE_ID);
      expect(grafana.range).toEqual({ from: String(BASE_MS - 60_000), to: String(BASE_MS + 400 + 60_000) });
    },
  );

  test.concurrent('cuts a string attribute at 200 characters', async () => {
    const { deps, fake } = harness();
    fake.replies.trace = {
      status: 'ok',
      data: trace([span({ n: 1, startMs: 0, tags: [tag('http.route', `/${'a'.repeat(500)}`)] })]),
    };

    const result = await readTrace(deps, { errorSource: 'dev', traceId: TRACE_ID });

    expect(result.status === 'ok' && result.spans[0]?.attributes['http.route']).toHaveLength(200);
  });

  test.concurrent('returns at most 500 spans and flags a longer trace as truncated', async () => {
    const { deps, fake } = harness();
    const spans = (count: number) =>
      trace(Array.from({ length: count }, (_, index) => span({ n: index + 1, startMs: index })));

    fake.replies.trace = { status: 'ok', data: spans(501) };
    const over = await readTrace(deps, { errorSource: 'dev', traceId: TRACE_ID });
    fake.replies.trace = { status: 'ok', data: spans(500) };
    const exact = await readTrace(deps, { errorSource: 'dev', traceId: TRACE_ID });

    expect(over).toMatchObject({ status: 'ok', spanCount: 501, truncated: true });
    expect(over.status === 'ok' && over.spans).toHaveLength(500);
    expect(exact).toMatchObject({ status: 'ok', spanCount: 500, truncated: false });
    expect(exact.status === 'ok' && exact.spans).toHaveLength(500);
  });

  test.concurrent(
    'says a trace is not found when Victoria has none or holds only spans of other error sources',
    async () => {
      const { deps, fake } = harness();

      const missing = await readTrace(deps, { errorSource: 'dev', traceId: TRACE_ID });
      fake.replies.trace = {
        status: 'ok',
        data: trace([span({ n: 1, process: 'p3', startMs: 0 }), span({ n: 2, process: 'p4', startMs: 1 })]),
      };
      const foreign = await readTrace(deps, { errorSource: 'dev', traceId: TRACE_ID });

      expect(missing).toEqual({ status: 'error', code: 'trace_not_found' });
      expect(foreign).toEqual({ status: 'error', code: 'trace_not_found' });
    },
  );

  test.concurrent('refuses a trace id that is not 32 hex digits before Victoria is asked', async () => {
    const { deps, fake } = harness();

    const result = await readTrace(deps, { errorSource: 'dev', traceId: '4bf92f35' });

    expect(result).toEqual({ status: 'error', code: 'invalid_filter', field: 'traceId' });
    untouched(fake);
  });
});

describe('the window of a logs and a trace search', () => {
  test.concurrent.each([
    ['a range together with a lookback', { from: '2026-12-17T09:00:00Z', to: NOW, lookbackMinutes: 30 }],
    ['a from without a to', { from: '2026-12-17T09:00:00Z' }],
    ['a from after the to', { from: NOW, to: '2026-12-17T09:00:00Z' }],
    ['an empty range', { from: NOW, to: NOW }],
    ['a to more than a minute ahead', { from: '2026-12-17T10:00:00Z', to: '2026-12-17T10:01:01Z' }],
    ['an instant that does not parse', { from: 'yesterday', to: NOW }],
    ['a lookback of zero minutes', { lookbackMinutes: 0 }],
  ])('refuses %s as an invalid window', async (_name, window) => {
    const { deps, fake } = harness();

    const logs = await readLogs(deps, { errorSource: 'dev', ...window });
    const traces = await searchTraces(deps, { errorSource: 'dev', service: 'shop-backend', ...window });

    expect(logs).toEqual({ status: 'error', code: 'invalid_window' });
    expect(traces).toEqual({ status: 'error', code: 'invalid_window' });
    untouched(fake);
  });

  test.concurrent.each([
    ['a range of 24 hours and a millisecond', { from: '2026-12-16T09:59:59.999Z', to: NOW }],
    ['a lookback of 1441 minutes', { lookbackMinutes: 1_441 }],
  ])('refuses %s as too long', async (_name, window) => {
    const { deps, fake } = harness();

    const result = await readLogs(deps, { errorSource: 'dev', ...window });

    expect(result).toEqual({ status: 'error', code: 'window_too_long' });
    untouched(fake);
  });

  test.concurrent(
    'accepts a range of exactly 24 hours ending one minute ahead and a lookback of 24 hours',
    async () => {
      const { deps, fake } = harness();

      const ahead = await readLogs(deps, {
        errorSource: 'dev',
        from: '2026-12-16T10:01:00Z',
        to: '2026-12-17T10:01:00Z',
      });
      const lookback = await readLogs(deps, { errorSource: 'dev', lookbackMinutes: 1_440 });

      expect(ahead.status).toBe('ok');
      expect(lookback.status).toBe('ok');
      expect(fake.calls.logs.map((call) => [call.start, call.end])).toEqual([
        ['2026-12-16T10:01:00Z', '2026-12-17T10:01:00Z'],
        ['2026-12-16T10:00:00Z', NOW],
      ]);
    },
  );
});

describe('the error source behind a tool', () => {
  test.concurrent('an error source of another project than the asked one is unknown', async () => {
    const { deps, fake } = harness();
    const asked = { errorSource: 'dev', project: 'KIOSK' };

    for (const result of [
      await readLogs(deps, asked),
      await searchTraces(deps, { ...asked, service: 'shop-backend' }),
      await readTrace(deps, { ...asked, traceId: TRACE_ID }),
    ]) {
      expect(result).toEqual({ status: 'error', code: 'error_source_not_found' });
    }
    untouched(fake);

    expect(await readLogs(deps, { errorSource: 'dev', project: 'DESK' })).toMatchObject({ status: 'ok' });
  });

  test.concurrent.each(Object.entries(TOOLS))(
    '%s refuses an unknown error source, one of a kind without reading, a disabled one and a broken one',
    async (_tool, call) => {
      const { deps, fake } = harness();

      expect(await call(deps, 'nope')).toEqual({ status: 'error', code: 'error_source_not_found' });
      expect(await call(deps, 'STAGING')).toEqual({
        status: 'error',
        code: 'error_source_not_queryable',
        reason: 'not_supported',
        kind: 'collector',
      });
      expect(await call(deps, 'off')).toEqual({
        status: 'error',
        code: 'error_source_not_queryable',
        reason: 'disabled',
        kind: 'victoria',
      });
      expect(await call(deps, 'unfit')).toEqual({
        status: 'error',
        code: 'error_source_not_queryable',
        reason: 'broken',
        kind: 'victoria',
      });
      untouched(fake);
    },
  );

  test.concurrent('names the missing Victoria URL of the source a tool needs', async () => {
    const { deps, fake } = harness();

    const logs = await readLogs(deps, { errorSource: 'nologs' });
    const search = await searchTraces(deps, { errorSource: 'notraces', service: 'shop-backend' });
    const one = await readTrace(deps, { errorSource: 'notraces', traceId: TRACE_ID });

    const refused = { status: 'error', code: 'error_source_not_queryable', kind: 'victoria' };
    expect(logs).toEqual({ ...refused, reason: 'no_logs_url' });
    expect(search).toEqual({ ...refused, reason: 'no_traces_url' });
    expect(one).toEqual({ ...refused, reason: 'no_traces_url' });
    untouched(fake);
  });
});

describe('a Victoria failure', () => {
  test.concurrent.each([
    ['network_error', null, 'network_error'],
    ['http_error', 503, 'http_error'],
    ['invalid_response', 200, 'invalid_response'],
  ] as const)('%s (%s) is answered as victoria_error %s', async (code, httpStatus, victoriaCode) => {
    const { deps, fake } = harness();
    const failure: Failure = { status: 'error', code, httpStatus };
    fake.replies.logs = failure;

    const result = await readLogs(deps, { errorSource: 'dev' });

    expect(result).toEqual({ status: 'error', code: 'victoria_error', victoriaCode, httpStatus });
  });

  test.concurrent('fails the trace search and the trace read the same way', async () => {
    const { deps, fake } = harness();
    const failure: Failure = { status: 'error', code: 'http_error', httpStatus: 502 };
    fake.replies.search = failure;
    fake.replies.trace = failure;

    const search = await searchTraces(deps, { errorSource: 'dev', service: 'shop-backend' });
    const one = await readTrace(deps, { errorSource: 'dev', traceId: TRACE_ID });

    const expected = { status: 'error', code: 'victoria_error', victoriaCode: 'http_error', httpStatus: 502 };
    expect(search).toEqual(expected);
    expect(one).toEqual(expected);
  });
});

describe('the log line of a call', () => {
  test.concurrent('is one info line with codes and counts only, for an answer and for a refusal', async () => {
    const { deps, fake, lines } = harness();
    fake.replies.logs = { status: 'ok', data: [logRecord(), logRecord()] };
    fake.replies.trace = { status: 'ok', data: trace([span({ n: 1, startMs: 0 })]) };

    await readLogs(deps, { errorSource: 'Dev', lookbackMinutes: 30 });
    await readTrace(deps, { errorSource: 'dev', traceId: TRACE_ID });
    await searchTraces(deps, { errorSource: 'staging', service: 'shop-backend' });

    expect(lines).toEqual([
      {
        level: 'info',
        msg: 'desk telemetry query',
        attributes: { tool: 'query_logs', errorSourceKey: 'dev', windowMs: 1_800_000, count: 2, outcome: 'ok' },
      },
      {
        level: 'info',
        msg: 'desk telemetry query',
        attributes: { tool: 'get_trace', errorSourceKey: 'dev', windowMs: null, count: 1, outcome: 'ok' },
      },
      {
        level: 'info',
        msg: 'desk telemetry query',
        attributes: {
          tool: 'search_traces',
          errorSourceKey: 'staging',
          windowMs: HOUR_MS,
          count: 0,
          outcome: 'error_source_not_queryable',
        },
      },
    ]);
  });

  test.concurrent('warns on a Victoria failure and never carries an error source key that is not a key', async () => {
    const { deps, fake, lines } = harness();
    fake.replies.logs = { status: 'error', code: 'network_error', httpStatus: null };

    await readLogs(deps, { errorSource: 'dev' });
    await readLogs(deps, { errorSource: 'Erika Mustermann' });

    expect(lines.map((line) => [line.level, line.attributes?.errorSourceKey, line.attributes?.outcome])).toEqual([
      ['warn', 'dev', 'victoria_error'],
      ['info', null, 'error_source_not_found'],
    ]);
  });
});

describe('telemetry under the privacy profile of the error source', () => {
  test.concurrent.each([
    ['off', 'login of anna@acme.test failed, password=<secret>'],
    ['standard', 'login of <email> failed, password=<secret>'],
    ['healthcare-de', 'login of <email> failed, password=<secret>'],
  ] as const)('the %s profile answers a log message as %s', async (privacy, expected) => {
    const database = await createTestDatabase('seeded', privacy);
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const auth = await resolveAuthDeps(scope);
      const clock = clockAt(auth.clock, auth.clock.parseIso(NOW));
      await insertErrorSource({ ...auth, clock }, 'dev', { kind: 'victoria', environmentTag: 'development' });
      const fake = scriptedVictoria();
      fake.replies.logs = {
        status: 'ok',
        data: [logRecord({ _msg: 'login of anna@acme.test failed, password=hunter2' })],
      };

      const result = await readLogs(
        {
          db: auth.db,
          clock,
          redact: await scope.resolve(redactUtility),
          sourceKinds: victoriaKindsReading(fake.port),
          fetch: noFetch,
          log: recordingLog().log,
          access: SYSTEM_ACCESS,
        },
        { errorSource: 'dev' },
      );

      expect(result).toMatchObject({ status: 'ok', records: [{ message: expected }] });
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });
});
