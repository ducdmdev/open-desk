import { readFileSync } from 'node:fs';
import { type DateUtility, dateUtility } from '@desk/utilities/date.ts';
import { createScope } from '@pumped-fn/lite';
import { Hono } from 'hono';
import { z } from 'zod';

export type FakeVictoriaSource = 'logs' | 'traces';
export type FakeLogRecord = Record<string, unknown>;

const JaegerTag = z.object({ key: z.string(), type: z.string(), value: z.unknown() });
const JaegerSpan = z
  .object({
    traceID: z.string(),
    spanID: z.string(),
    operationName: z.string(),
    startTime: z.number(),
    duration: z.number().nullish(),
    processID: z.string(),
    tags: z.array(JaegerTag),
  })
  .passthrough();
const JaegerTrace = z
  .object({
    traceID: z.string(),
    processes: z.record(z.string(), z.object({ serviceName: z.string(), tags: z.array(JaegerTag) })),
    spans: z.array(JaegerSpan),
  })
  .passthrough();

export type FakeJaegerTrace = z.infer<typeof JaegerTrace>;

export type FakeVictoriaRequest = { source: FakeVictoriaSource; params: Record<string, string> };

export type FakeVictoria = {
  request(url: string, init?: RequestInit): Promise<Response>;
  fetch(request: Request): Promise<Response>;
  readonly requests: FakeVictoriaRequest[];
  failWith(source: FakeVictoriaSource, status: number | null): void;
  hold(source: FakeVictoriaSource): () => void;
  setLogs(records: readonly FakeLogRecord[]): void;
  setTraces(traces: readonly FakeJaegerTrace[]): void;
};

export type FakeVictoriaData = { logs: readonly FakeLogRecord[]; traces: readonly FakeJaegerTrace[] };

const LIMIT_PIPE = /\blimit\s+(\d+)\s*$/;
const OFFSET_PIPE = /\boffset\s+(\d+)\s+limit\s+\d+\s*$/;
const SERVICE_FILTER = /service\.name:in\(([^)]*)\)/;
const ENVIRONMENT_FILTER = /deployment\.environment:="([^"]*)"/;
const DESCENDING_SORT = /\)\s+desc\s+offset\s+\d+\s+limit\s+\d+\s*$/;
const ERROR_LEVELS = new Set(['error', 'fatal', 'ERROR', 'FATAL']);
const RESOURCE_ATTRIBUTE_PREFIX = 'resource_attr:';
const DURATION = /^(\d+(?:\.\d+)?)(ns|us|ms|s|m|h)$/;
const DURATION_UNITS_US: Record<string, number> = {
  ns: 0.001,
  us: 1,
  ms: 1000,
  s: 1_000_000,
  m: 60_000_000,
  h: 3_600_000_000,
};

function quotedList(raw: string): string[] {
  return [...raw.matchAll(/"([^"]*)"/g)].map((match) => match[1] ?? '');
}

function stringField(record: FakeLogRecord, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' ? value : null;
}

function tagText(tags: readonly z.infer<typeof JaegerTag>[], key: string): string | null {
  const value = tags.find((tag) => tag.key === key)?.value;
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value) : null;
}

function durationUs(raw: string | undefined): number | null {
  const match = DURATION.exec(raw ?? '');
  const unit = DURATION_UNITS_US[match?.[2] ?? ''];
  if (match === null || unit === undefined) return null;
  return Number(match[1]) * unit;
}

export function parseLogsJson(text: string): FakeLogRecord[] {
  const records: FakeLogRecord[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const parsed = z.record(z.string(), z.unknown()).safeParse(JSON.parse(line));
    if (parsed.success) records.push(parsed.data);
  }
  return records;
}

export function parseTracesJson(text: string): FakeJaegerTrace[] {
  return z.array(JaegerTrace).parse(JSON.parse(text));
}

export function createFakeVictoria(clock: DateUtility, data: FakeVictoriaData): FakeVictoria {
  let logs = [...data.logs];
  let traces = [...data.traces];
  const requests: FakeVictoriaRequest[] = [];
  const failures: Record<FakeVictoriaSource, number | null> = { logs: null, traces: null };
  const gates: Record<FakeVictoriaSource, Promise<void> | null> = { logs: null, traces: null };

  const nanos = (iso: string): bigint => clock.parseIso(iso).epochNanoseconds;

  const admit = async (source: FakeVictoriaSource, params: Record<string, string>): Promise<number | null> => {
    requests.push({ source, params });
    const gate = gates[source];
    if (gate !== null) await gate;
    return failures[source];
  };

  const app = new Hono();

  app.get('/select/logsql/query', async (c) => {
    const params = c.req.query();
    const status = await admit('logs', params);
    if (status !== null) return c.text('fake victoria failure', { status: status === 503 ? 503 : 500 });
    const query = params.query ?? '';
    const start = params.start === undefined ? null : nanos(params.start);
    const end = params.end === undefined ? null : nanos(params.end);
    const limit = Number(LIMIT_PIPE.exec(query)?.[1] ?? '1000');
    const offset = Number(OFFSET_PIPE.exec(query)?.[1] ?? '0');
    const descending = DESCENDING_SORT.test(query);
    const services = quotedList(SERVICE_FILTER.exec(query)?.[1] ?? '');
    const environment = ENVIRONMENT_FILTER.exec(query)?.[1] ?? null;
    const matched = logs
      .filter((record) => {
        const time = stringField(record, '_time');
        if (time === null) return false;
        const at = nanos(time);
        if (start !== null && at < start) return false;
        if (end !== null && at >= end) return false;
        const service = stringField(record, 'service.name');
        if (services.length > 0 && (service === null || !services.includes(service))) return false;
        if (environment !== null && stringField(record, 'deployment.environment') !== environment) return false;
        const level = stringField(record, 'level');
        const severity = stringField(record, 'severity');
        return (level !== null && ERROR_LEVELS.has(level)) || (severity !== null && ERROR_LEVELS.has(severity));
      })
      .map((record, index) => ({ record, index, at: nanos(stringField(record, '_time') ?? '') }))
      .sort((a, b) => Number(a.at - b.at > 0n) - Number(a.at - b.at < 0n) || a.index - b.index);
    const rows = (descending ? matched.reverse() : matched)
      .slice(offset, offset + limit)
      .map((row) => JSON.stringify(row.record));
    return c.body(rows.length === 0 ? '' : `${rows.join('\n')}\n`, 200, { 'content-type': 'application/stream+json' });
  });

  app.get('/select/jaeger/api/services', async (c) => {
    const status = await admit('traces', c.req.query());
    if (status !== null) return c.json({ data: null, errors: [{ code: status, msg: 'fake failure' }] }, 500);
    const names = traces.flatMap((trace) => Object.values(trace.processes).map((process) => process.serviceName));
    const services = [...new Set(names)].sort();
    return c.json({ data: services, total: services.length, limit: 0, offset: 0, errors: null });
  });

  app.get('/select/jaeger/api/traces', async (c) => {
    const params = c.req.query();
    const status = await admit('traces', params);
    if (status !== null) return c.json({ data: null, errors: [{ code: status, msg: 'fake failure' }] }, 500);
    const service = params.service ?? '';
    const operation = params.operation ?? null;
    const minDuration = durationUs(params.minDuration);
    const tags = z.record(z.string(), z.string()).parse(JSON.parse(params.tags ?? '{}'));
    const start = Number(params.start ?? '0');
    const end = Number(params.end ?? `${Number.MAX_SAFE_INTEGER}`);
    const limit = Number(params.limit ?? '20');
    const resourceTags = Object.entries(tags)
      .filter(([key]) => key.startsWith(RESOURCE_ATTRIBUTE_PREFIX))
      .map(([key, value]) => [key.slice(RESOURCE_ATTRIBUTE_PREFIX.length), value] as const);
    const spanTags = Object.entries(tags).filter(([key]) => !key.startsWith(RESOURCE_ATTRIBUTE_PREFIX));
    const constrainsSpans = operation !== null || minDuration !== null || spanTags.length > 0;
    const matching = traces
      .filter((trace) => {
        const processIds = Object.entries(trace.processes)
          .filter(([, process]) => process.serviceName === service)
          .filter(([, process]) => resourceTags.every(([key, value]) => tagText(process.tags, key) === value))
          .map(([id]) => id);
        if (processIds.length === 0) return false;
        const spans = trace.spans.filter((span) => processIds.includes(span.processID));
        const spanMatches = (span: (typeof spans)[number]): boolean =>
          (operation === null || span.operationName === operation) &&
          (minDuration === null || (typeof span.duration === 'number' && span.duration >= minDuration)) &&
          spanTags.every(([key, value]) => tagText(span.tags, key) === value);
        if (constrainsSpans && !spans.some(spanMatches)) return false;
        const traceStart = Math.min(...trace.spans.map((span) => span.startTime));
        return traceStart >= start && traceStart < end;
      })
      .sort((a, b) => Math.min(...b.spans.map((s) => s.startTime)) - Math.min(...a.spans.map((s) => s.startTime)))
      .slice(0, limit);
    return c.json({ data: matching, total: matching.length, limit: 0, offset: 0, errors: null });
  });

  app.get('/select/jaeger/api/traces/:traceId', async (c) => {
    const traceId = c.req.param('traceId');
    const status = await admit('traces', { ...c.req.query(), traceId });
    if (status !== null) return c.json({ data: null, errors: [{ code: status, msg: 'fake failure' }] }, 500);
    const trace = traces.find((candidate) => candidate.traceID === traceId);
    if (trace === undefined) {
      return c.json(
        { data: null, total: 0, limit: 0, offset: 0, errors: [{ code: 404, msg: 'trace not found' }] },
        404,
      );
    }
    return c.json({ data: [trace], total: 1, limit: 0, offset: 0, errors: null });
  });

  return {
    request: async (url, init) => app.request(url, init),
    fetch: async (request) => app.fetch(request),
    requests,
    failWith: (source, status) => {
      failures[source] = status;
    },
    hold: (source) => {
      let release: () => void = () => undefined;
      gates[source] = new Promise<void>((resolve) => {
        release = () => {
          gates[source] = null;
          resolve();
        };
      });
      return () => release();
    },
    setLogs: (records) => {
      logs = [...records];
    },
    setTraces: (next) => {
      traces = [...next];
    },
  };
}

const FIXTURES = new URL('../__tests__/fixtures/victoria/', import.meta.url);
const DEFAULT_PORT = 3598;
const NEWEST_AGE_MS = 2 * 60_000;

function rebase(clock: DateUtility, data: FakeVictoriaData): FakeVictoriaData {
  const logTimes = data.logs
    .map((record) => stringField(record, '_time'))
    .filter((time): time is string => time !== null)
    .map((time) => clock.parseIso(time).epochMilliseconds);
  const spanTimes = data.traces.flatMap((trace) => trace.spans.map((span) => Math.floor(span.startTime / 1000)));
  const newest = Math.max(...logTimes, ...spanTimes);
  const shiftMs = clock.nowMs() - NEWEST_AGE_MS - newest;
  return {
    logs: data.logs.map((record) => {
      const time = stringField(record, '_time');
      if (time === null) return record;
      return { ...record, _time: clock.parseIso(time).add({ milliseconds: shiftMs }).toString() };
    }),
    traces: data.traces.map((trace) => ({
      ...trace,
      spans: trace.spans.map((span) => ({ ...span, startTime: span.startTime + shiftMs * 1000 })),
    })),
  };
}

async function serve(): Promise<void> {
  const scope = createScope();
  const clock = await scope.resolve(dateUtility);
  const data = rebase(clock, {
    logs: parseLogsJson(readFileSync(new URL('logs.ndjson', FIXTURES), 'utf8')),
    traces: parseTracesJson(readFileSync(new URL('traces.json', FIXTURES), 'utf8')),
  });
  const fake = createFakeVictoria(clock, data);
  const port = Number(process.env.DESK_FAKE_VICTORIA_PORT ?? DEFAULT_PORT);
  const server = Bun.serve({ hostname: '127.0.0.1', port, fetch: (request) => fake.fetch(request) });
  console.log(
    `fake Victoria (logs + traces) listening on http://127.0.0.1:${server.port}; ${data.logs.length} log records and ${data.traces.length} traces rebased to the last few minutes`,
  );
}

if (import.meta.main) await serve();
