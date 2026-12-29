import { everyProject } from '@desk/domain/project-access.ts';
import type { TelemetryTrace } from '@desk/domain/source-kinds.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { createDeskMcpEndpoint, type DeskMcpEndpoint } from '@desk/mcp/server.ts';
import { TELEMETRY_MCP_TOOL_NAMES } from '@desk/mcp/telemetry-tools.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import type { VictoriaTelemetryClient } from '@desk/scan/adapters/victoria/telemetry.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import { type RedactUtility, redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { RECOGNISED_CORPUS } from '@tests/fixtures/external-prose.ts';
import { type LoggedLine, recordingLog, silentLog, withoutCallEvents } from '@tests/fixtures/log.ts';
import { corpusHits } from '@tests/fixtures/phi-corpus.ts';
import { victoriaKindsReading } from '@tests/fixtures/victoria.ts';
import {
  changeSourceSettings,
  clockAt,
  createTestDatabase,
  insertErrorSource,
  insertUser,
  mintTokenFor,
  resolveAuthDeps,
  TEST_LOGS_URL,
  TEST_TRACES_URL,
  type TestDeps,
} from '@tests/foundation.ts';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { z } from 'zod';

const PROTOCOL = '2026-07-28';
const PUBLIC_URL = 'https://errors.example.test';
const NOW = '2026-12-17T10:00:00Z';
const BASE_MS = 1_797_499_800_000;
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const LOGS_URL = TEST_LOGS_URL;
const TRACES_URL = TEST_TRACES_URL;
const DEV_SERVICES = ['shop-backend', 'shop-frontend'];
const GRAFANA_URL = 'https://grafana.example.test';
const CORPUS_LINE = RECOGNISED_CORPUS.join(', ');
const SCHEMA_FAILURE = 'Input validation error: Invalid arguments for tool';

const RpcEnvelope = z.object({
  result: z.record(z.string(), z.unknown()).nullish(),
  error: z.object({ code: z.number(), message: z.string() }).nullish(),
});
const ToolResult = z.object({
  content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
  structuredContent: z.record(z.string(), z.unknown()).nullish(),
  isError: z.boolean().nullish(),
});
const ToolList = z.object({
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
      annotations: z.object({ readOnlyHint: z.boolean().nullish(), openWorldHint: z.boolean().nullish() }).nullish(),
    }),
  ),
});
const Initialize = z.object({ instructions: z.string() });
const Links = z.object({ grafana: z.string().nullable(), tracesUi: z.string().nullish() });
const LogsData = z.object({
  errorSource: z.string(),
  window: z.object({ from: z.string(), to: z.string() }),
  query: z.string(),
  records: z.array(z.record(z.string(), z.unknown())),
  truncated: z.boolean(),
  links: Links,
});
const SearchData = z.object({
  errorSource: z.string(),
  traces: z.array(z.object({ traceId: z.string().nonempty(), links: Links }).passthrough()),
});
const TraceData = z.object({
  errorSource: z.string(),
  traceId: z.string().nonempty(),
  services: z.array(z.string()),
  spanCount: z.number(),
  truncated: z.boolean(),
  spans: z.array(z.object({ attributes: z.record(z.string(), z.unknown()) }).passthrough()),
  links: Links,
});
const Panes = z.object({
  a: z.object({
    queries: z.array(z.record(z.string(), z.unknown())),
    range: z.object({ from: z.string(), to: z.string() }),
  }),
});

type World = {
  auth: TestDeps;
  clock: DateUtility;
  redact: RedactUtility;
  member: string;
  admin: string;
};

let world: World;
let teardown: () => Promise<void>;
const opened: DeskMcpEndpoint[] = [];

beforeAll(async () => {
  const database = await createTestDatabase('seeded', 'healthcare-de');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  const auth = await resolveAuthDeps(scope);
  const clock = clockAt(auth.clock, auth.clock.parseIso(NOW));
  const seeded = { ...auth, clock };
  const direct = { kind: 'victoria', environmentTag: 'development' } as const;
  await insertErrorSource(seeded, 'dev', { ...direct, services: DEV_SERVICES });
  await insertErrorSource(seeded, 'bare', { ...direct, services: DEV_SERVICES });
  await insertErrorSource(seeded, 'staging');
  await insertErrorSource(seeded, 'off', { kind: 'victoria', enabled: false });
  await changeSourceSettings(auth.db, 'dev', {
    tracesUiUrl: 'https://traces.example.test/ui/',
    grafana: { url: GRAFANA_URL, logsDatasourceUid: 'victoria-logs', tracesDatasourceUid: 'victoria-traces' },
  });
  world = {
    auth,
    clock,
    redact: await scope.resolve(redactUtility),
    member: await mintTokenFor(auth, await insertUser(auth, { login: 'carol', role: 'member' })),
    admin: await mintTokenFor(auth, await insertUser(auth, { login: 'alice', role: 'admin' })),
  };
  teardown = async () => {
    await scope.dispose();
    await database.dispose();
  };
});

afterAll(async () => {
  await Promise.all(opened.map((endpoint) => endpoint.close()));
  await teardown();
});

type LogsReply = Awaited<ReturnType<VictoriaTelemetryClient['queryLogs']>>;
type SearchReply = Awaited<ReturnType<VictoriaTelemetryClient['searchTraces']>>;
type TraceReply = Awaited<ReturnType<VictoriaTelemetryClient['getTrace']>>;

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

type Fake = ReturnType<typeof scriptedVictoria>;

const unreachable = async (): Promise<never> => {
  throw new Error('the scripted client makes no request');
};

function openEndpoint(victoria: VictoriaTelemetryClient | null, log: LogUtility): DeskMcpEndpoint {
  const endpoint = createDeskMcpEndpoint({
    auth: world.auth,
    tickets: {
      db: world.auth.db,
      clock: world.clock,
      ids: world.auth.ids,
      events: createTicketEvents({ onListenerError: () => undefined }),
    },
    version: 'test',
    redact: world.redact,
    sourceKinds: victoria === null ? world.auth.sourceKinds : victoriaKindsReading(victoria),
    telemetry: victoria === null ? null : { fetch: unreachable },
    log,
    projectAccess: everyProject,
  });
  opened.push(endpoint);
  return endpoint;
}

async function rpc(
  endpoint: DeskMcpEndpoint,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<z.infer<typeof RpcEnvelope>> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    'mcp-protocol-version': PROTOCOL,
    'mcp-method': method,
  };
  if (method === 'tools/call' && typeof params.name === 'string') headers['mcp-name'] = params.name;
  const meta = {
    'io.modelcontextprotocol/protocolVersion': PROTOCOL,
    'io.modelcontextprotocol/clientInfo': { name: 'telemetry-tools-spec', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const response = await endpoint.fetch(
    new Request(`${PUBLIC_URL}/mcp?toolsets=all`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: meta } }),
    }),
  );
  expect(response.status).toBe(200);
  return RpcEnvelope.parse(await response.json());
}

async function instructionsOf(endpoint: DeskMcpEndpoint, token: string): Promise<string> {
  const response = await endpoint.fetch(
    new Request(`${PUBLIC_URL}/mcp?toolsets=all`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'spec', version: '1' } },
      }),
    }),
  );
  const text = await response.text();
  const json = (response.headers.get('content-type') ?? '').startsWith('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length).trim())
        .at(-1)
    : text;
  return Initialize.parse(RpcEnvelope.parse(JSON.parse(json ?? 'null')).result).instructions;
}

function session() {
  const fake = scriptedVictoria();
  const recorded = recordingLog();
  const endpoint = openEndpoint(fake.port, recorded.log);
  const call = async (token: string, name: string, args: Record<string, unknown> = {}) => {
    const result = ToolResult.parse((await rpc(endpoint, token, 'tools/call', { name, arguments: args })).result);
    return {
      isError: result.isError ?? false,
      data: result.structuredContent ?? {},
      text: result.content.map((item) => item.text).join('\n'),
    };
  };
  return { fake, lines: recorded.lines, call };
}

function untouched(fake: Fake): void {
  expect(fake.calls).toEqual({ logs: [], search: [], trace: [] });
}

function pane(link: string | null) {
  if (link === null) throw new Error('expected a Grafana link');
  expect(link.startsWith(`${GRAFANA_URL}/explore?`)).toBe(true);
  return Panes.parse(JSON.parse(new URL(link).searchParams.get('panes') ?? 'null')).a;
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
  parent?: number;
  process?: string;
  operation?: string;
  startMs: number;
  durationMs: number;
  tags?: Tag[];
  logs?: Span['logs'];
}): Span {
  return {
    spanID: spanId(input.n),
    operationName: input.operation ?? 'flow.billing-submit',
    references: input.parent === undefined ? [] : [{ refType: 'CHILD_OF', spanID: spanId(input.parent) }],
    startTime: (BASE_MS + input.startMs) * 1_000,
    duration: input.durationMs * 1_000,
    tags: input.tags ?? [],
    logs: input.logs ?? [],
    processID: input.process ?? 'p1',
  };
}

function trace(spans: Span[]): TelemetryTrace {
  return {
    traceID: TRACE_ID,
    processes: {
      p1: {
        serviceName: 'shop-backend',
        tags: [tag('deployment.environment', 'development'), tag('service.version', '1.135.0')],
      },
      p2: { serviceName: 'shop-frontend', tags: [tag('deployment.environment', 'development')] },
    },
    spans,
  };
}

describe('registration', () => {
  test.concurrent(
    'the telemetry tools and their instruction text exist only when the desk is given a Victoria client',
    async () => {
      const on = openEndpoint(scriptedVictoria().port, silentLog);
      const off = openEndpoint(null, silentLog);

      const listed = ToolList.parse((await rpc(on, world.member, 'tools/list')).result).tools;
      const listedOff = ToolList.parse((await rpc(off, world.member, 'tools/list')).result).tools;
      const instructions = await instructionsOf(on, world.member);
      const instructionsOff = await instructionsOf(off, world.member);

      const mine = listed.filter((entry) => TELEMETRY_MCP_TOOL_NAMES.some((name) => name === entry.name));
      expect(
        mine.map((entry) => [entry.name, entry.annotations?.readOnlyHint, entry.annotations?.openWorldHint]),
      ).toEqual([
        ['query_logs', true, true],
        ['search_traces', true, true],
        ['get_trace', true, true],
      ]);
      for (const entry of mine) {
        expect(entry.description, entry.name).toContain('redacted');
        expect(entry.description, entry.name).toContain('of an error source');
        expect(entry.description, entry.name).toContain('chat outside the team');
      }
      expect(TELEMETRY_MCP_TOOL_NAMES.filter((name) => !instructions.includes(name))).toEqual([]);
      expect(instructions).toContain('chat outside the team');
      expect(listedOff.filter((entry) => TELEMETRY_MCP_TOOL_NAMES.some((name) => name === entry.name))).toEqual([]);
      expect(TELEMETRY_MCP_TOOL_NAMES.filter((name) => instructionsOff.includes(name))).toEqual([]);
    },
  );
});

describe('query_logs', () => {
  test.concurrent(
    'answers the redacted records of the error source, with the query it ran and a Grafana link, to a member',
    async () => {
      const { fake, call, lines } = session();
      fake.replies.logs = {
        status: 'ok',
        data: [
          logRecord({
            _msg: `Abrechnung fehlgeschlagen für ${CORPUS_LINE}`,
            'exception.message': `${CORPUS_LINE}, Patientin Erika Mustermann`,
          }),
          logRecord({ _time: '2026-12-17T09:50:00Z', 'service.name': 'shop-worker' }),
        ],
      };

      const outcome = await call(world.member, 'query_logs', {
        errorSource: 'DEV',
        lookbackMinutes: 30,
        traceId: TRACE_ID.toUpperCase(),
        levels: ['error', 'warn'],
      });

      expect(outcome.isError).toBe(false);
      expect(outcome.data).not.toHaveProperty('status');
      const answer = LogsData.parse(outcome.data);
      expect(fake.calls.logs).toEqual([
        {
          baseUrl: LOGS_URL,
          query: answer.query,
          start: '2026-12-17T09:30:00Z',
          end: NOW,
          offset: 0,
          limit: 51,
          order: 'desc',
        },
      ]);
      expect(answer.query).toContain(
        'service.name:in("shop-backend","shop-frontend") deployment.environment:="development"',
      );
      expect(answer.query).toContain(TRACE_ID);
      expect(answer).toMatchObject({
        errorSource: 'dev',
        window: { from: '2026-12-17T09:30:00Z', to: NOW },
        truncated: false,
      });
      expect(answer.records).toHaveLength(1);
      expect(answer.records[0]).toMatchObject({
        time: '2026-12-17T09:55:00.123456789Z',
        service: 'shop-backend',
        level: 'error',
        operation: 'billing.submit.failed',
        errorCode: 'BILLING-SUBMIT_FAILED',
        traceId: TRACE_ID,
        message: expect.any(String),
        frames: [{ file: 'apps/backend/flows/billing-submit.ts', line: 12, function: 'bill' }],
      });
      expect(corpusHits(outcome.text)).toEqual([]);
      const grafana = pane(answer.links.grafana);
      expect(grafana.queries[0]?.expr).toBe(answer.query);
      expect(withoutCallEvents(lines)).toEqual([
        {
          level: 'info',
          msg: 'desk telemetry query',
          attributes: { tool: 'query_logs', errorSourceKey: 'dev', windowMs: 1_800_000, count: 1, outcome: 'ok' },
        },
      ]);
    },
  );

  test.concurrent('answers a null Grafana link for an error source with no Grafana setting', async () => {
    const { fake, call } = session();
    fake.replies.logs = { status: 'ok', data: [logRecord()] };

    const outcome = await call(world.admin, 'query_logs', { errorSource: 'bare' });

    expect(outcome.isError).toBe(false);
    expect(LogsData.parse(outcome.data).links).toEqual({ grafana: null });
  });
});

describe('search_traces', () => {
  test.concurrent('answers the traces of one service with their Grafana and traces UI links', async () => {
    const { fake, call } = session();
    fake.replies.search = {
      status: 'ok',
      data: [
        trace([
          span({ n: 1, startMs: 0, durationMs: 400, tags: [tag('error', true)] }),
          span({
            n: 2,
            parent: 1,
            process: 'p2',
            operation: 'ui.billing-submit',
            startMs: 30,
            durationMs: 5,
            tags: [tag('otel.status_code', 'ERROR')],
          }),
        ]),
      ],
    };

    const outcome = await call(world.member, 'search_traces', {
      errorSource: 'Dev',
      service: 'shop-backend',
      minDurationMs: 250,
    });

    expect(outcome.isError).toBe(false);
    expect(outcome.data).not.toHaveProperty('status');
    expect(fake.calls.search).toEqual([
      {
        baseUrl: TRACES_URL,
        service: 'shop-backend',
        operation: null,
        tags: { error: 'true', 'resource_attr:deployment.environment': 'development' },
        startUs: (BASE_MS + 1_800_000 - 3_600_000) * 1_000,
        endUs: (BASE_MS + 1_800_000) * 1_000,
        limit: 20,
        minDurationUs: 250_000,
      },
    ]);
    const answer = SearchData.parse(outcome.data);
    expect(answer.errorSource).toBe('dev');
    expect(answer.traces).toHaveLength(1);
    expect(answer.traces[0]).toMatchObject({
      traceId: TRACE_ID,
      rootService: 'shop-backend',
      rootOperation: 'flow.billing-submit',
      startTime: '2026-12-17T09:30:00Z',
      durationMs: 400,
      spanCount: 2,
      errorSpanCount: 2,
      links: { tracesUi: `https://traces.example.test/ui/trace/${TRACE_ID}` },
    });
    expect(pane(answer.traces[0]?.links.grafana ?? null).queries[0]?.query).toBe(TRACE_ID);
  });
});

describe('get_trace', () => {
  test.concurrent(
    'answers the spans of the error source with allowlisted attributes and redacted events, to an admin',
    async () => {
      const { fake, call } = session();
      fake.replies.trace = {
        status: 'ok',
        data: trace([
          span({
            n: 1,
            startMs: 0,
            durationMs: 400,
            tags: [
              tag('error', true),
              tag('http.route', 'Hauptstraße 12, 10115 Berlin, erika.mustermann@web.de, A123456789'),
              tag('http.status_code', 500),
              tag('patient.id', '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b'),
              tag('patient.name', 'Erika Mustermann'),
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
            ],
          }),
          span({ n: 2, parent: 1, process: 'p2', operation: 'ui.billing-submit', startMs: 30, durationMs: 5 }),
        ]),
      };

      const outcome = await call(world.admin, 'get_trace', { errorSource: 'DEV', traceId: TRACE_ID.toUpperCase() });

      expect(outcome.isError).toBe(false);
      expect(outcome.data).not.toHaveProperty('status');
      expect(fake.calls.trace).toEqual([{ baseUrl: TRACES_URL, traceId: TRACE_ID }]);
      const answer = TraceData.parse(outcome.data);
      expect(answer).toMatchObject({
        errorSource: 'dev',
        traceId: TRACE_ID,
        services: DEV_SERVICES,
        spanCount: 2,
        truncated: false,
        links: { tracesUi: `https://traces.example.test/ui/trace/${TRACE_ID}` },
      });
      expect(Object.keys(answer.spans[0]?.attributes ?? {}).sort()).toEqual([
        'deployment.environment',
        'http.route',
        'http.status_code',
        'service.version',
      ]);
      expect(corpusHits(outcome.text)).toEqual([]);
      expect(outcome.text).not.toContain('0190a1b2');
      expect(outcome.text).not.toContain('patient.name');
      expect(pane(answer.links.grafana).queries[0]?.query).toBe(TRACE_ID);
    },
  );
});

describe('a refusal', () => {
  type Row = {
    name: string;
    tool: string;
    args: Record<string, unknown>;
    arrange?: (fake: Fake) => void;
    expected: Record<string, unknown>;
  };

  const rows: Row[] = [
    {
      name: 'an unknown error source, for query_logs',
      tool: 'query_logs',
      args: { errorSource: 'nope' },
      expected: { error: 'error_source_not_found' },
    },
    {
      name: 'an unknown error source, for search_traces',
      tool: 'search_traces',
      args: { errorSource: 'nope', service: 'shop-backend' },
      expected: { error: 'error_source_not_found' },
    },
    {
      name: 'an unknown error source, for get_trace',
      tool: 'get_trace',
      args: { errorSource: 'nope', traceId: TRACE_ID },
      expected: { error: 'error_source_not_found' },
    },
    {
      name: 'an error source whose kind offers no telemetry',
      tool: 'query_logs',
      args: { errorSource: 'STAGING' },
      expected: { error: 'error_source_not_queryable', reason: 'not_supported', kind: 'collector' },
    },
    {
      name: 'a service the error source does not own',
      tool: 'search_traces',
      args: { errorSource: 'dev', service: 'shop-worker' },
      expected: { error: 'service_not_in_error_source', allowed: DEV_SERVICES },
    },
    {
      name: 'a window given as a range and a lookback',
      tool: 'query_logs',
      args: { errorSource: 'dev', from: '2026-12-17T09:00:00Z', to: NOW, lookbackMinutes: 30 },
      expected: { error: 'invalid_window', hint: expect.any(String) },
    },
    {
      name: 'a window longer than 24 hours',
      tool: 'search_traces',
      args: { errorSource: 'dev', service: 'shop-backend', from: '2026-12-16T09:59:59.999Z', to: NOW },
      expected: { error: 'window_too_long', hint: expect.any(String) },
    },
    {
      name: 'a trace Victoria does not hold',
      tool: 'get_trace',
      args: { errorSource: 'dev', traceId: TRACE_ID },
      expected: { error: 'trace_not_found' },
    },
  ];

  test.concurrent.each(rows)('$name is a fail code, and Victoria is asked only for the last one', async (row) => {
    const { fake, call } = session();
    row.arrange?.(fake);

    const outcome = await call(world.member, row.tool, row.args);

    expect(outcome.isError).toBe(true);
    expect(outcome.data).toEqual(row.expected);
    expect(JSON.parse(outcome.text)).toEqual(row.expected);
    if (row.tool === 'get_trace' && row.expected.error === 'trace_not_found') {
      expect(fake.calls.trace).toHaveLength(1);
    } else {
      untouched(fake);
    }
  });

  test.concurrent('a Victoria failure is victoria_error with its cause and HTTP status', async () => {
    const { fake, call, lines } = session();
    fake.replies.logs = { status: 'error', code: 'http_error', httpStatus: 503 };

    const outcome = await call(world.member, 'query_logs', { errorSource: 'dev' });

    expect(outcome).toMatchObject({
      isError: true,
      data: { error: 'victoria_error', victoriaCode: 'http_error', httpStatus: 503 },
    });
    expect(withoutCallEvents(lines).map((line) => [line.level, line.attributes?.outcome])).toEqual([
      ['warn', 'victoria_error'],
    ]);
  });

  test.concurrent('an exception inside a tool is internal_error and one error line without its text', async () => {
    const fake = scriptedVictoria();
    const recorded = recordingLog();
    const endpoint = openEndpoint(
      { ...fake.port, queryLogs: () => Promise.reject(new Error('Erika Mustermann 12.04.1980')) },
      recorded.log,
    );

    const result = ToolResult.parse(
      (await rpc(endpoint, world.member, 'tools/call', { name: 'query_logs', arguments: { errorSource: 'dev' } }))
        .result,
    );

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({ error: 'internal_error' });
    const failures: LoggedLine[] = recorded.lines.filter((line) => line.msg === 'desk mcp tool failed');
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      level: 'error',
      attributes: { 'error.source': 'mcp.tool', tool: 'query_logs', 'exception.type': 'Error' },
    });
  });
});

describe('an argument the schema refuses', () => {
  const rows = [
    {
      name: 'a trace id that is not 32 hex digits',
      tool: 'get_trace',
      args: { errorSource: 'dev', traceId: '4bf92f35' },
    },
    { name: 'a trace id filter that is not hex', tool: 'query_logs', args: { errorSource: 'dev', traceId: 'not-hex' } },
    {
      name: 'an error code written as free text',
      tool: 'query_logs',
      args: { errorSource: 'dev', errorCode: 'Erika Mustermann' },
    },
    { name: 'a free-text search key', tool: 'query_logs', args: { errorSource: 'dev', contains: 'Mustermann' } },
    {
      name: 'a lookback beyond 24 hours',
      tool: 'search_traces',
      args: { errorSource: 'dev', service: 'shop-backend', lookbackMinutes: 1_441 },
    },
  ];

  test.concurrent.each(rows)(
    '$name is the plain-text input validation error and asks Victoria nothing',
    async (row) => {
      const { fake, call } = session();

      const outcome = await call(world.member, row.tool, row.args);

      expect(outcome.isError).toBe(true);
      expect(outcome.text.startsWith(`${SCHEMA_FAILURE} ${row.tool}`)).toBe(true);
      expect(outcome.data).toEqual({});
      untouched(fake);
    },
  );
});
