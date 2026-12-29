import { type NetworkFailure, networkFailureOf } from '@desk/utilities/network-failure.ts';
import { z } from 'zod';

const LOGS_PATH = 'select/logsql/query';
const TRACES_PATH = 'select/jaeger/api/traces';
const SERVICES_PATH = 'select/jaeger/api/services';

export type VictoriaErrorCode = NetworkFailure | 'http_error' | 'invalid_response';
export type VictoriaFailure = { status: 'error'; code: VictoriaErrorCode; httpStatus: number | null };
export type VictoriaResult<T> = { status: 'ok'; data: T } | VictoriaFailure;

export type VictoriaLogRecord = Record<string, unknown>;

const JaegerTagSchema = z.object({ key: z.string(), type: z.string(), value: z.unknown() });

export const JaegerTraceSchema = z.object({
  traceID: z.string(),
  processes: z.record(z.string(), z.object({ serviceName: z.string(), tags: z.array(JaegerTagSchema).nullish() })),
  spans: z.array(
    z.object({
      traceID: z.string(),
      spanID: z.string(),
      operationName: z.string(),
      references: z
        .array(z.object({ refType: z.string(), traceID: z.string(), spanID: z.string() }))
        .nullish()
        .transform((value) => value ?? []),
      startTime: z.number().int().nonnegative(),
      duration: z.number().nullish(),
      tags: z
        .array(JaegerTagSchema)
        .nullish()
        .transform((value) => value ?? []),
      logs: z
        .array(z.object({ timestamp: z.number().nullish(), fields: z.array(JaegerTagSchema) }))
        .nullish()
        .transform((value) => value ?? []),
      processID: z.string(),
    }),
  ),
});

export type JaegerTrace = z.input<typeof JaegerTraceSchema>;
export type ParsedJaegerTrace = z.output<typeof JaegerTraceSchema>;
export type JaegerSpan = ParsedJaegerTrace['spans'][number];
export type JaegerTag = z.infer<typeof JaegerTagSchema>;

const JaegerResponseSchema = z.object({
  data: z.array(JaegerTraceSchema).nullable(),
  errors: z.array(z.unknown()).nullish(),
});

const JaegerServicesSchema = z.object({
  data: z.array(z.string()).nullable(),
  errors: z.array(z.unknown()).nullish(),
});

export type LogsOrder = 'asc' | 'desc';

const LOGS_SORT: Record<LogsOrder, string> = {
  asc: 'sort by (_time, _stream_id, _msg)',
  desc: 'sort by (_time, _stream_id, _msg) desc',
};

export type LogsQueryInput = {
  baseUrl: string;
  query: string;
  start: string;
  end: string;
  offset: number;
  limit: number;
  order?: LogsOrder;
};

export type TracesQueryInput = {
  baseUrl: string;
  service: string;
  environment: string | null;
  startUs: number;
  endUs: number;
  limit: number;
};

export type TraceSearchInput = {
  baseUrl: string;
  service: string;
  operation: string | null;
  tags: Record<string, string>;
  startUs: number;
  endUs: number;
  limit: number;
  minDurationUs: number | null;
};

export type TraceByIdInput = {
  baseUrl: string;
  traceId: string;
};

export type VictoriaHttp = {
  queryLogs(input: LogsQueryInput): Promise<VictoriaResult<VictoriaLogRecord[]>>;
  queryErroredTraces(input: TracesQueryInput): Promise<VictoriaResult<ParsedJaegerTrace[]>>;
  searchTraces(input: TraceSearchInput): Promise<VictoriaResult<ParsedJaegerTrace[]>>;
  getTrace(input: TraceByIdInput): Promise<VictoriaResult<ParsedJaegerTrace | null>>;
  listServices(input: { baseUrl: string }): Promise<VictoriaResult<string[]>>;
};

export type VictoriaFetch = (url: string, init: RequestInit) => Promise<Response>;

const RecordSchema = z.record(z.string(), z.unknown());

function endpoint(base: string, path: string): URL {
  return new URL(path, base.endsWith('/') ? base : `${base}/`);
}

function failure(code: VictoriaErrorCode, httpStatus: number | null): VictoriaFailure {
  return { status: 'error', code, httpStatus };
}

async function fetchText(fetchImpl: VictoriaFetch, url: URL): Promise<VictoriaResult<string>> {
  let response: Response;
  try {
    response = await fetchImpl(url.toString(), { method: 'GET', headers: { accept: 'application/json' } });
  } catch (error) {
    return failure(networkFailureOf(error), null);
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return failure('http_error', response.status);
  }
  try {
    return { status: 'ok', data: await response.text() };
  } catch (error) {
    return failure(networkFailureOf(error), response.status);
  }
}

function parseNdjson(text: string): VictoriaLogRecord[] | null {
  const records: VictoriaLogRecord[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      return null;
    }
    const parsed = RecordSchema.safeParse(value);
    if (!parsed.success || Array.isArray(value)) return null;
    records.push(parsed.data);
  }
  return records;
}

function parseServices(text: string): string[] | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = JaegerServicesSchema.safeParse(body);
  if (!parsed.success || (parsed.data.errors ?? []).length > 0) return null;
  return parsed.data.data ?? [];
}

function parseJaegerResponse(text: string): z.output<typeof JaegerResponseSchema> | null {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = JaegerResponseSchema.safeParse(body);
  if (!parsed.success || (parsed.data.errors ?? []).length > 0) return null;
  return parsed.data;
}

export function createVictoriaHttp(fetchImpl: VictoriaFetch): VictoriaHttp {
  const searchTraces: VictoriaHttp['searchTraces'] = async ({
    baseUrl,
    service,
    operation,
    tags,
    startUs,
    endUs,
    limit,
    minDurationUs,
  }) => {
    const url = endpoint(baseUrl, TRACES_PATH);
    url.searchParams.set('service', service);
    if (operation !== null) url.searchParams.set('operation', operation);
    if (Object.keys(tags).length > 0) url.searchParams.set('tags', JSON.stringify(tags));
    url.searchParams.set('start', String(startUs));
    url.searchParams.set('end', String(endUs));
    url.searchParams.set('limit', String(limit));
    if (minDurationUs !== null) url.searchParams.set('minDuration', `${minDurationUs}us`);
    const fetched = await fetchText(fetchImpl, url);
    if (fetched.status === 'error') return fetched;
    const body = parseJaegerResponse(fetched.data);
    if (body === null) return failure('invalid_response', 200);
    return { status: 'ok', data: body.data ?? [] };
  };

  return {
    queryLogs: async ({ baseUrl, query, start, end, offset, limit, order = 'asc' }) => {
      const url = endpoint(baseUrl, LOGS_PATH);
      url.searchParams.set('query', `${query} | ${LOGS_SORT[order]} offset ${offset} limit ${limit}`);
      url.searchParams.set('start', start);
      url.searchParams.set('end', end);
      const fetched = await fetchText(fetchImpl, url);
      if (fetched.status === 'error') return fetched;
      const records = parseNdjson(fetched.data);
      if (records === null) return failure('invalid_response', 200);
      return { status: 'ok', data: records };
    },

    queryErroredTraces: async ({ baseUrl, service, environment, startUs, endUs, limit }) => {
      const tags: Record<string, string> = { error: 'true' };
      if (environment !== null) tags['resource_attr:deployment.environment'] = environment;
      return searchTraces({ baseUrl, service, operation: null, tags, startUs, endUs, limit, minDurationUs: null });
    },

    searchTraces,

    listServices: async ({ baseUrl }) => {
      const fetched = await fetchText(fetchImpl, endpoint(baseUrl, SERVICES_PATH));
      if (fetched.status === 'error') return fetched;
      const services = parseServices(fetched.data);
      return services === null ? failure('invalid_response', 200) : { status: 'ok', data: services };
    },

    getTrace: async ({ baseUrl, traceId }) => {
      const url = endpoint(baseUrl, `${TRACES_PATH}/${encodeURIComponent(traceId)}`);
      const fetched = await fetchText(fetchImpl, url);
      if (fetched.status === 'error') {
        return fetched.code === 'http_error' && fetched.httpStatus === 404 ? { status: 'ok', data: null } : fetched;
      }
      const body = parseJaegerResponse(fetched.data);
      if (body === null) return failure('invalid_response', 200);
      return { status: 'ok', data: body.data?.[0] ?? null };
    },
  };
}
