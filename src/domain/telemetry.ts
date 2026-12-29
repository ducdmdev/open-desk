import { type ErrorSourceView, getErrorSource, readsService } from '@desk/domain/error-sources.ts';
import { privacyOfProject } from '@desk/domain/privacy.ts';
import type { ProjectAccess } from '@desk/domain/project-access.ts';
import {
  type LogLine,
  openSource,
  type SourceFetch,
  type SourceKind,
  type SourceTelemetry,
  type TelemetryFailure,
  type TelemetryProcess,
  type TelemetrySpan,
  type TelemetryTrace,
} from '@desk/domain/source-kinds.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import { allowErrorCode, allowStructured, allowValue } from '@desk/utilities/allowlist-formats.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import { readLogRecordFields, stringOrNull } from '@desk/utilities/log-record.ts';
import type { LogsLevel } from '@desk/utilities/logsql.ts';
import type { ProfileRules, RedactedFrame, RedactUtility } from '@desk/utilities/redact.ts';
import { z } from 'zod';

export const TELEMETRY_LIMITS = {
  maxWindowMs: 24 * 60 * 60_000,
  maxFutureMs: 60_000,
  lookbackMinutes: { min: 1, max: 1_440, default: 60 },
  logs: { default: 50, max: 200 },
  traces: { default: 20, max: 50 },
  minDurationMs: { min: 1, max: 600_000 },
  spans: 500,
  text: 2_000,
  attribute: 200,
} as const;

export const TELEMETRY_SPAN_ATTRIBUTES = [
  'http.method',
  'http.request.method',
  'http.route',
  'http.status_code',
  'http.response.status_code',
  'rpc.system',
  'rpc.method',
  'messaging.system',
  'messaging.destination.name',
  'db.system',
  'db.operation',
  'db.operation.name',
  'error.type',
  'exception.type',
  'servicecall.setup_step',
  'otel.status_code',
  'service.version',
  'deployment.environment',
] as const;

const SPAN_ATTRIBUTES: ReadonlySet<string> = new Set(TELEMETRY_SPAN_ATTRIBUTES);

const TRACE_ID = /^[0-9a-fA-F]{32}$/;
const TEXT_INPUT_CAP = 16_000;
const TRACE_LINK_PADDING_MS = 60_000;

export const telemetryTraceIdInput = z.string().regex(TRACE_ID);
export const telemetryErrorCodeInput = z
  .string()
  .refine((value) => value === 'http_503' || allowValue('errorCode', value) !== null);
export const telemetryOperationInput = z.string().refine((value) => allowValue('operation', value) !== null);

type Instant = ReturnType<DateUtility['now']>;

type TraceTags = TelemetrySpan['tags'];

export type TelemetryDeps = {
  db: DbExecutor;
  access: ProjectAccess;
  clock: DateUtility;
  redact: RedactUtility;
  sourceKinds: readonly SourceKind[];
  fetch: SourceFetch;
  log: LogUtility;
};

export type TelemetryTool = 'query_logs' | 'search_traces' | 'get_trace';
export type NotQueryableReason = 'not_supported' | 'broken' | 'disabled' | 'no_logs_url' | 'no_traces_url';
export type VictoriaCause = TelemetryFailure['code'];
export type FilterField = 'traceId' | 'errorCode' | 'operation' | 'service';

export type TelemetryRefusal =
  | { status: 'error'; code: 'error_source_not_found' }
  | { status: 'error'; code: 'error_source_not_queryable'; reason: NotQueryableReason; kind: string }
  | { status: 'error'; code: 'invalid_window' }
  | { status: 'error'; code: 'window_too_long' }
  | { status: 'error'; code: 'invalid_filter'; field: FilterField }
  | { status: 'error'; code: 'service_not_in_error_source'; allowed: string[] }
  | { status: 'error'; code: 'trace_not_found' }
  | { status: 'error'; code: 'victoria_error'; victoriaCode: VictoriaCause; httpStatus: number | null };

export type TelemetryWindowInput = {
  from?: string | null | undefined;
  to?: string | null | undefined;
  lookbackMinutes?: number | null | undefined;
};

export type ReadLogsInput = TelemetryWindowInput & {
  errorSource: string;
  project?: string | undefined;
  traceId?: string | null | undefined;
  service?: string | null | undefined;
  levels?: readonly LogsLevel[] | null | undefined;
  errorCode?: string | null | undefined;
  operation?: string | null | undefined;
  limit?: number | null | undefined;
  order?: 'newest' | 'oldest' | null | undefined;
};

export type SearchTracesInput = TelemetryWindowInput & {
  errorSource: string;
  project?: string | undefined;
  service: string;
  operation?: string | null | undefined;
  errorsOnly?: boolean | null | undefined;
  minDurationMs?: number | null | undefined;
  limit?: number | null | undefined;
};

export type ReadTraceInput = { errorSource: string; project?: string | undefined; traceId: string };

export type TelemetryWindow = { from: string; to: string };

export type LogRecordView = {
  project: string;
  time: string;
  service: string;
  level: string | null;
  operation: string | null;
  errorCode: string | null;
  exceptionType: string | null;
  traceId: string | null;
  spanId: string | null;
  message: string | null;
  exceptionMessage: string | null;
  frames: RedactedFrame[];
};

export type LogsAnswer = {
  status: 'ok';
  errorSource: string;
  window: TelemetryWindow;
  query: string;
  records: LogRecordView[];
  truncated: boolean;
  links: { grafana: string | null };
};

export type TraceSummaryView = {
  project: string;
  traceId: string;
  rootService: string;
  rootOperation: string;
  startTime: string;
  durationMs: number;
  spanCount: number;
  errorSpanCount: number;
  links: { grafana: string | null; tracesUi: string | null };
};

export type TraceSearchAnswer = {
  status: 'ok';
  errorSource: string;
  window: TelemetryWindow;
  traces: TraceSummaryView[];
};

export type SpanEventView = {
  name: string | null;
  time: string | null;
  exceptionType: string | null;
  message: string | null;
};

export type SpanView = {
  project: string;
  spanId: string;
  parentSpanId: string | null;
  service: string;
  operation: string;
  startTime: string;
  durationMs: number;
  error: boolean;
  attributes: Record<string, string | number | boolean>;
  events: SpanEventView[];
};

export type TraceAnswer = {
  status: 'ok';
  errorSource: string;
  traceId: string;
  services: string[];
  spanCount: number;
  truncated: boolean;
  spans: SpanView[];
  links: { grafana: string | null; tracesUi: string | null };
};

export type LogsResult = LogsAnswer | TelemetryRefusal;
export type TraceSearchResult = TraceSearchAnswer | TelemetryRefusal;
export type TraceResult = TraceAnswer | TelemetryRefusal;

type Failure = Extract<TelemetryRefusal, { code: 'victoria_error' }>;

function victoriaFailure(failure: TelemetryFailure): Failure {
  return { status: 'error', code: 'victoria_error', victoriaCode: failure.code, httpStatus: failure.httpStatus };
}

function refuse(
  code: 'error_source_not_found' | 'invalid_window' | 'window_too_long' | 'trace_not_found',
): TelemetryRefusal {
  return { status: 'error', code };
}

function tracesUiLink(base: string | null, traceId: string): string | null {
  return base === null ? null : `${base.replace(/\/+$/, '')}/trace/${encodeURIComponent(traceId)}`;
}

function clean(rules: ProfileRules, value: string | null, max: number): string | null {
  if (value === null) return null;
  const text = rules.redactText(rules.redactText(value.slice(0, TEXT_INPUT_CAP))).slice(0, max);
  return text === '' ? null : text;
}

function clampLimit(value: number | null | undefined, bounds: { default: number; max: number }): number {
  if (value === null || value === undefined || !Number.isFinite(value)) return bounds.default;
  return Math.min(Math.max(Math.trunc(value), 1), bounds.max);
}

function instantOf(clock: DateUtility, value: string): Instant | null {
  try {
    return clock.parseIso(value);
  } catch {
    return null;
  }
}

function microsOf(instant: Instant): number {
  return Number(instant.epochNanoseconds / 1_000n);
}

function isoFromMicros(clock: DateUtility, micros: number): string {
  return clock.fromEpochNs(BigInt(Math.trunc(micros)) * 1_000n).toString();
}

type ResolvedWindow = { from: Instant; to: Instant };

function windowBounds(clock: DateUtility, input: TelemetryWindowInput): ResolvedWindow | 'invalid_window' {
  const now = clock.now();
  const lookback = input.lookbackMinutes ?? null;
  const hasRange = input.from != null || input.to != null;
  if (hasRange && lookback !== null) return 'invalid_window';
  if (!hasRange) {
    const minutes = lookback ?? TELEMETRY_LIMITS.lookbackMinutes.default;
    if (!Number.isInteger(minutes) || minutes < TELEMETRY_LIMITS.lookbackMinutes.min) return 'invalid_window';
    return { from: now.subtract({ minutes }), to: now };
  }
  if (input.from == null || input.to == null) return 'invalid_window';
  const from = instantOf(clock, input.from);
  const to = instantOf(clock, input.to);
  return from === null || to === null ? 'invalid_window' : { from, to };
}

function resolveWindow(
  clock: DateUtility,
  input: TelemetryWindowInput,
): { status: 'ok'; window: ResolvedWindow } | TelemetryRefusal {
  const bounds = windowBounds(clock, input);
  if (bounds === 'invalid_window') return refuse('invalid_window');
  const spanMs = bounds.to.epochMilliseconds - bounds.from.epochMilliseconds;
  const empty = bounds.from.epochNanoseconds >= bounds.to.epochNanoseconds;
  const future = bounds.to.epochMilliseconds > clock.nowMs() + TELEMETRY_LIMITS.maxFutureMs;
  if (empty || future) return refuse('invalid_window');
  if (spanMs > TELEMETRY_LIMITS.maxWindowMs) return refuse('window_too_long');
  return { status: 'ok', window: bounds };
}

function windowView(window: ResolvedWindow): TelemetryWindow {
  return { from: window.from.toString(), to: window.to.toString() };
}

function windowLength(window: ResolvedWindow): number {
  return window.to.epochMilliseconds - window.from.epochMilliseconds;
}

type Scope = { project: string; services: readonly string[]; environmentTag: string | null };

function otherEnvironment(scope: Scope, environment: string | null): boolean {
  return environment !== null && scope.environmentTag !== null && environment !== scope.environmentTag;
}

type QueryableErrorSource<R> = Scope & {
  status: 'ok';
  errorSource: ErrorSourceView;
  services: string[];
  traceViewerUrl: string | null;
  reading: R;
  rules: ProfileRules;
};

async function queryableErrorSource<R>(
  deps: TelemetryDeps,
  asked: { key: string; project: string | undefined },
  needs: { pick: (telemetry: SourceTelemetry) => R | null; missing: 'no_logs_url' | 'no_traces_url' },
): Promise<QueryableErrorSource<R> | TelemetryRefusal> {
  const errorSource = await getErrorSource(deps, asked.key);
  const elsewhere = asked.project !== undefined && errorSource?.project !== asked.project;
  if (errorSource === null || elsewhere) return refuse('error_source_not_found');
  const notQueryable = (reason: NotQueryableReason): TelemetryRefusal => ({
    status: 'error',
    code: 'error_source_not_queryable',
    reason,
    kind: errorSource.kind,
  });
  const opened = openSource(deps.sourceKinds, errorSource);
  if (opened.status === 'broken') return notQueryable('broken');
  const { telemetry, environmentTag, traceViewerUrl } = opened.source;
  if (telemetry === null) return notQueryable('not_supported');
  if (!errorSource.enabled) return notQueryable('disabled');
  const reading = needs.pick(telemetry({ clock: deps.clock, fetch: deps.fetch }));
  if (reading === null) return notQueryable(needs.missing);
  const rules = deps.redact.forProfile(await privacyOfProject(deps.db, deps.access, errorSource.project));
  const { project, services } = errorSource;
  return { status: 'ok', errorSource, project, services, environmentTag, traceViewerUrl, reading, rules };
}

const LOGS_READING = { pick: (telemetry: SourceTelemetry) => telemetry.logs, missing: 'no_logs_url' } as const;
const TRACES_READING = { pick: (telemetry: SourceTelemetry) => telemetry.traces, missing: 'no_traces_url' } as const;

function logView(
  deps: Pick<TelemetryDeps, 'clock'>,
  rules: ProfileRules,
  scope: Scope,
  line: LogLine,
): LogRecordView | null {
  const time = line.time === null ? null : instantOf(deps.clock, line.time);
  if (time === null) return null;
  const fields = readLogRecordFields(line.attributes);
  const { service, stacktrace } = fields;
  if (service === null || !readsService(scope.services, service)) return null;
  if (otherEnvironment(scope, fields.environment)) return null;
  return {
    project: scope.project,
    time: time.toString(),
    service,
    level: allowValue('level', fields.level?.toLowerCase()),
    operation: allowValue('operation', fields.operation),
    errorCode: allowErrorCode(fields.service, fields.errorCode),
    exceptionType: allowValue('exceptionType', fields.exceptionType),
    traceId: allowStructured('traceId', fields.traceId?.toLowerCase()),
    spanId: allowStructured('spanId', fields.spanId?.toLowerCase()),
    message: clean(rules, fields.message, TELEMETRY_LIMITS.text),
    exceptionMessage: clean(rules, fields.exceptionMessage, TELEMETRY_LIMITS.text),
    frames: stacktrace === null ? [] : rules.filterFrames(rules.extractFrames(stacktrace)),
  };
}

type Run<A> = { result: A | TelemetryRefusal; windowMs: number | null; count: number };

function logged<A extends { status: 'ok' }>(
  deps: Pick<TelemetryDeps, 'log'>,
  tool: TelemetryTool,
  errorSourceKey: string,
  run: Run<A>,
): A | TelemetryRefusal {
  const outcome = run.result.status === 'ok' ? 'ok' : run.result.code;
  const attributes = {
    tool,
    errorSourceKey: allowValue('errorSourceKey', errorSourceKey),
    windowMs: run.windowMs,
    count: run.count,
    outcome,
  };
  if (outcome === 'victoria_error') deps.log.warn('desk telemetry query', attributes);
  else deps.log.info('desk telemetry query', attributes);
  return run.result;
}

function normalisedKey(value: string): string {
  return value.trim().toLowerCase();
}

function badFilter(field: FilterField): TelemetryRefusal {
  return { status: 'error', code: 'invalid_filter', field };
}

function serviceRefusal(services: string[]): TelemetryRefusal {
  return services.length === 0
    ? badFilter('service')
    : { status: 'error', code: 'service_not_in_error_source', allowed: services };
}

function optionalFilter(
  schema: z.ZodType<string>,
  value: string | null | undefined,
): { ok: true; value: string | null } | { ok: false } {
  if (value === null || value === undefined) return { ok: true, value: null };
  return schema.safeParse(value).success ? { ok: true, value } : { ok: false };
}

async function runLogs(deps: TelemetryDeps, errorSourceKey: string, input: ReadLogsInput): Promise<Run<LogsAnswer>> {
  const fail = (result: TelemetryRefusal, windowMs: number | null = null): Run<LogsAnswer> => ({
    result,
    windowMs,
    count: 0,
  });
  const traceId = optionalFilter(telemetryTraceIdInput, input.traceId);
  if (!traceId.ok) return fail(badFilter('traceId'));
  const errorCode = optionalFilter(telemetryErrorCodeInput, input.errorCode);
  if (!errorCode.ok) return fail(badFilter('errorCode'));
  const operation = optionalFilter(telemetryOperationInput, input.operation);
  if (!operation.ok) return fail(badFilter('operation'));
  const resolved = resolveWindow(deps.clock, input);
  if (resolved.status === 'error') return fail(resolved);
  const { window } = resolved;
  const windowMs = windowLength(window);
  const asked = { key: errorSourceKey, project: input.project };
  const target = await queryableErrorSource(deps, asked, LOGS_READING);
  if (target.status === 'error') return fail(target, windowMs);
  const { errorSource, services, reading } = target;
  const service = input.service ?? null;
  if (service !== null && !readsService(services, service)) return fail(serviceRefusal(services), windowMs);
  const levels =
    input.levels === null || input.levels === undefined || input.levels.length === 0
      ? ['error' as const]
      : input.levels;
  const limit = clampLimit(input.limit, TELEMETRY_LIMITS.logs);
  const fetched = await reading.read({
    services,
    levels,
    traceId: traceId.value === null ? null : traceId.value.toLowerCase(),
    service,
    errorCode: errorCode.value,
    operation: operation.value,
    from: window.from.toString(),
    to: window.to.toString(),
    limit: limit + 1,
    order: input.order === 'oldest' ? 'asc' : 'desc',
  });
  if (fetched.status === 'error') return fail(victoriaFailure(fetched), windowMs);
  const records = fetched.lines
    .slice(0, limit)
    .map((line) => logView(deps, target.rules, target, line))
    .filter((record): record is LogRecordView => record !== null);
  const range = { fromMs: window.from.epochMilliseconds, toMs: window.to.epochMilliseconds };
  return {
    result: {
      status: 'ok',
      errorSource: errorSource.key,
      window: windowView(window),
      query: fetched.query,
      records,
      truncated: fetched.lines.length > limit,
      links: { grafana: reading.link(fetched.query, range) },
    },
    windowMs,
    count: records.length,
  };
}

export async function readLogs(deps: TelemetryDeps, input: ReadLogsInput): Promise<LogsResult> {
  const errorSourceKey = normalisedKey(input.errorSource);
  return logged(deps, 'query_logs', errorSourceKey, await runLogs(deps, errorSourceKey, input));
}

function tagValue(tags: TraceTags | null | undefined, key: string): unknown {
  return (tags ?? []).find((tag) => tag.key === key)?.value;
}

function tagText(tags: TraceTags | null | undefined, key: string): string | null {
  const value = tagValue(tags, key);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return stringOrNull(value);
}

function isErrored(span: TelemetrySpan): boolean {
  return tagText(span.tags, 'error') === 'true' || tagText(span.tags, 'otel.status_code')?.toUpperCase() === 'ERROR';
}

function parentOf(span: TelemetrySpan): string | null {
  const parent = span.references.find((reference) => reference.refType === 'CHILD_OF') ?? span.references[0];
  return parent?.spanID ?? null;
}

type ScopedSpan = {
  span: TelemetrySpan;
  process: TelemetryProcess;
  service: string;
  spanId: string;
  parentSpanId: string | null;
};

function byStart(a: ScopedSpan, b: ScopedSpan): number {
  return a.span.startTime - b.span.startTime || a.spanId.localeCompare(b.spanId);
}

function scopedSpans(trace: TelemetryTrace, scope: Scope): ScopedSpan[] {
  const scoped: ScopedSpan[] = [];
  for (const span of trace.spans) {
    const process = trace.processes[span.processID];
    if (process === undefined || !readsService(scope.services, process.serviceName)) continue;
    if (otherEnvironment(scope, tagText(process.tags, 'deployment.environment'))) continue;
    const spanId = allowStructured('spanId', span.spanID);
    if (spanId === null) continue;
    scoped.push({
      span,
      process,
      service: process.serviceName,
      spanId,
      parentSpanId: allowStructured('spanId', parentOf(span)),
    });
  }
  return scoped.sort(byStart);
}

function attributeValue(rules: ProfileRules, value: unknown): string | number | boolean | null {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return clean(rules, value, TELEMETRY_LIMITS.attribute);
  return null;
}

function attributesOf(rules: ProfileRules, scoped: ScopedSpan): Record<string, string | number | boolean> {
  const kept = new Map<string, string | number | boolean>();
  for (const tags of [scoped.process.tags, scoped.span.tags]) {
    for (const tag of tags ?? []) {
      if (!SPAN_ATTRIBUTES.has(tag.key)) continue;
      const value = attributeValue(rules, tag.value);
      if (value !== null) kept.set(tag.key, value);
    }
  }
  return Object.fromEntries(kept);
}

function eventsOf(deps: Pick<TelemetryDeps, 'clock'>, rules: ProfileRules, span: TelemetrySpan): SpanEventView[] {
  return span.logs.map((entry) => ({
    name: clean(rules, tagText(entry.fields, 'event'), TELEMETRY_LIMITS.attribute),
    time: entry.timestamp == null ? null : isoFromMicros(deps.clock, entry.timestamp),
    exceptionType: allowValue('exceptionType', tagText(entry.fields, 'exception.type')),
    message: clean(
      rules,
      tagText(entry.fields, 'exception.message') ?? tagText(entry.fields, 'message'),
      TELEMETRY_LIMITS.text,
    ),
  }));
}

function spanView(
  deps: Pick<TelemetryDeps, 'clock'>,
  target: Pick<TraceTarget, 'project' | 'rules'>,
  scoped: ScopedSpan,
): SpanView {
  const { span } = scoped;
  const { rules } = target;
  return {
    project: target.project,
    spanId: scoped.spanId,
    parentSpanId: scoped.parentSpanId,
    service: scoped.service,
    operation: clean(rules, span.operationName, TELEMETRY_LIMITS.attribute) ?? '',
    startTime: isoFromMicros(deps.clock, span.startTime),
    durationMs: (span.duration ?? 0) / 1_000,
    error: isErrored(span),
    attributes: attributesOf(rules, scoped),
    events: eventsOf(deps, rules, span),
  };
}

function spanEndUs(scoped: ScopedSpan): number {
  return scoped.span.startTime + (scoped.span.duration ?? 0);
}

function traceRange(spans: readonly ScopedSpan[]): { fromMs: number; toMs: number } {
  const startUs = Math.min(...spans.map((scoped) => scoped.span.startTime));
  const endUs = Math.max(...spans.map(spanEndUs));
  return {
    fromMs: Math.floor(startUs / 1_000) - TRACE_LINK_PADDING_MS,
    toMs: Math.ceil(endUs / 1_000) + TRACE_LINK_PADDING_MS,
  };
}

type TraceTarget = QueryableErrorSource<NonNullable<SourceTelemetry['traces']>>;

function traceLinks(target: TraceTarget, traceId: string, spans: readonly ScopedSpan[]) {
  return {
    grafana: target.reading.link(traceId, traceRange(spans)),
    tracesUi: tracesUiLink(target.traceViewerUrl, traceId),
  };
}

function summarise(
  deps: Pick<TelemetryDeps, 'clock'>,
  target: TraceTarget,
  trace: TelemetryTrace,
): TraceSummaryView | null {
  const traceId = allowStructured('traceId', trace.traceID.toLowerCase());
  const spans = scopedSpans(trace, target);
  const [first] = spans;
  if (traceId === null || first === undefined) return null;
  const known = new Set(spans.map((scoped) => scoped.spanId));
  const root = spans.find((scoped) => scoped.parentSpanId === null || !known.has(scoped.parentSpanId)) ?? first;
  const startUs = first.span.startTime;
  return {
    project: target.project,
    traceId,
    rootService: root.service,
    rootOperation: clean(target.rules, root.span.operationName, TELEMETRY_LIMITS.attribute) ?? '',
    startTime: isoFromMicros(deps.clock, startUs),
    durationMs: (Math.max(...spans.map(spanEndUs)) - startUs) / 1_000,
    spanCount: spans.length,
    errorSpanCount: spans.filter((scoped) => isErrored(scoped.span)).length,
    links: traceLinks(target, traceId, spans),
  };
}

async function runSearch(
  deps: TelemetryDeps,
  errorSourceKey: string,
  input: SearchTracesInput,
): Promise<Run<TraceSearchAnswer>> {
  const fail = (result: TelemetryRefusal, windowMs: number | null = null): Run<TraceSearchAnswer> => ({
    result,
    windowMs,
    count: 0,
  });
  const operation = optionalFilter(telemetryOperationInput, input.operation);
  if (!operation.ok) return fail(badFilter('operation'));
  const resolved = resolveWindow(deps.clock, input);
  if (resolved.status === 'error') return fail(resolved);
  const { window } = resolved;
  const windowMs = windowLength(window);
  const asked = { key: errorSourceKey, project: input.project };
  const target = await queryableErrorSource(deps, asked, TRACES_READING);
  if (target.status === 'error') return fail(target, windowMs);
  if (!readsService(target.services, input.service)) return fail(serviceRefusal(target.services), windowMs);
  const minDurationMs =
    input.minDurationMs === null || input.minDurationMs === undefined
      ? null
      : Math.min(
          Math.max(Math.trunc(input.minDurationMs), TELEMETRY_LIMITS.minDurationMs.min),
          TELEMETRY_LIMITS.minDurationMs.max,
        );
  const fetched = await target.reading.search({
    service: input.service,
    operation: operation.value,
    errorsOnly: input.errorsOnly !== false,
    startUs: microsOf(window.from),
    endUs: microsOf(window.to),
    limit: clampLimit(input.limit, TELEMETRY_LIMITS.traces),
    minDurationUs: minDurationMs === null ? null : minDurationMs * 1_000,
  });
  if (fetched.status === 'error') return fail(victoriaFailure(fetched), windowMs);
  const traces = fetched.traces
    .map((trace) => summarise(deps, target, trace))
    .filter((trace): trace is TraceSummaryView => trace !== null)
    .sort((a, b) => b.startTime.localeCompare(a.startTime) || a.traceId.localeCompare(b.traceId));
  return {
    result: { status: 'ok', errorSource: target.errorSource.key, window: windowView(window), traces },
    windowMs,
    count: traces.length,
  };
}

export async function searchTraces(deps: TelemetryDeps, input: SearchTracesInput): Promise<TraceSearchResult> {
  const errorSourceKey = normalisedKey(input.errorSource);
  return logged(deps, 'search_traces', errorSourceKey, await runSearch(deps, errorSourceKey, input));
}

async function runTrace(deps: TelemetryDeps, errorSourceKey: string, input: ReadTraceInput): Promise<Run<TraceAnswer>> {
  const fail = (result: TelemetryRefusal): Run<TraceAnswer> => ({ result, windowMs: null, count: 0 });
  if (!telemetryTraceIdInput.safeParse(input.traceId).success) return fail(badFilter('traceId'));
  const traceId = input.traceId.toLowerCase();
  const asked = { key: errorSourceKey, project: input.project };
  const target = await queryableErrorSource(deps, asked, TRACES_READING);
  if (target.status === 'error') return fail(target);
  const fetched = await target.reading.get(traceId);
  if (fetched.status === 'error') return fail(victoriaFailure(fetched));
  if (fetched.trace === null) return fail(refuse('trace_not_found'));
  const spans = scopedSpans(fetched.trace, target);
  if (spans.length === 0) return fail(refuse('trace_not_found'));
  const shown = spans.slice(0, TELEMETRY_LIMITS.spans);
  return {
    result: {
      status: 'ok',
      errorSource: target.errorSource.key,
      traceId,
      services: [...new Set(spans.map((scoped) => scoped.service))].sort(),
      spanCount: spans.length,
      truncated: spans.length > shown.length,
      spans: shown.map((scoped) => spanView(deps, target, scoped)),
      links: traceLinks(target, traceId, spans),
    },
    windowMs: null,
    count: shown.length,
  };
}

export async function readTrace(deps: TelemetryDeps, input: ReadTraceInput): Promise<TraceResult> {
  const errorSourceKey = normalisedKey(input.errorSource);
  return logged(deps, 'get_trace', errorSourceKey, await runTrace(deps, errorSourceKey, input));
}
