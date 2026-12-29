import type { DateUtility } from '@desk/utilities/date.ts';
import type { LogsLevel } from '@desk/utilities/logsql.ts';
import type { NetworkFailure } from '@desk/utilities/network-failure.ts';
import { z } from 'zod';

export const MAX_SOURCE_TOKENS = 2;

export const PAYLOAD_PROFILES = ['redacted', 'structured'] as const;
export type PayloadProfile = (typeof PAYLOAD_PROFILES)[number];

export const STREAM_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
export const KIND_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const QUERY_TOKEN = /^[A-Za-z0-9][\w.:-]{0,119}$/;
const ISSUE_CODE = /^[a-z][a-z_]{2,39}$/;

export const streamNameInput = z.string().regex(STREAM_NAME);
export const queryTokenInput = z.string().regex(QUERY_TOKEN);

export function parsedUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export const httpUrlInput = z
  .url()
  .max(500)
  .refine((value) => ['http:', 'https:'].includes(parsedUrl(value)?.protocol ?? ''), { message: 'http or https only' })
  .refine(
    (value) => {
      const url = parsedUrl(value);
      return url === null || (url.username === '' && url.password === '');
    },
    { message: 'no credentials in the URL' },
  );

export type SettingsRecord = Record<string, unknown>;

export type SettingsIssue = { path: string[]; code: string };

export type SourceField = {
  name: string;
  label: string;
  hint?: string;
  placeholder?: string;
  choices?: readonly { value: string; label: string; hint?: string }[];
  advanced?: boolean;
};

export type SourceFetch = (url: string, init: RequestInit) => Promise<Response>;

export type AdapterDeps = { clock: DateUtility; fetch: SourceFetch };

export type TelemetryFailure = {
  status: 'error';
  code: NetworkFailure | 'http_error' | 'invalid_response';
  httpStatus: number | null;
};

type TraceTag = { key: string; value?: unknown };

export type TelemetrySpan = {
  spanID: string;
  operationName: string;
  references: readonly { refType: string; spanID: string }[];
  startTime: number;
  duration?: number | null | undefined;
  tags: readonly TraceTag[];
  logs: readonly { timestamp?: number | null | undefined; fields: readonly TraceTag[] }[];
  processID: string;
};

export type TelemetryProcess = { serviceName: string; tags?: readonly TraceTag[] | null | undefined };

export type TelemetryTrace = {
  traceID: string;
  processes: Record<string, TelemetryProcess>;
  spans: readonly TelemetrySpan[];
};

export type LogLine = { time: string | null; attributes: Record<string, unknown> };

export type LogsRequest = {
  services: readonly string[];
  levels: readonly LogsLevel[];
  traceId: string | null;
  service: string | null;
  errorCode: string | null;
  operation: string | null;
  from: string;
  to: string;
  limit: number;
  order: 'asc' | 'desc';
};

export type TraceSearchRequest = {
  service: string;
  operation: string | null;
  errorsOnly: boolean;
  startUs: number;
  endUs: number;
  limit: number;
  minDurationUs: number | null;
};

export type TimeRange = { fromMs: number; toMs: number };

export type LogsReading = {
  read(request: LogsRequest): Promise<{ status: 'ok'; query: string; lines: LogLine[] } | TelemetryFailure>;
  link(query: string, range: TimeRange): string | null;
};

export type TracesReading = {
  search(request: TraceSearchRequest): Promise<{ status: 'ok'; traces: TelemetryTrace[] } | TelemetryFailure>;
  get(traceId: string): Promise<{ status: 'ok'; trace: TelemetryTrace | null } | TelemetryFailure>;
  link(traceId: string, range: TimeRange): string | null;
};

export type SourceTelemetry = { logs: LogsReading | null; traces: TracesReading | null };

export type OpenSource = {
  label: string;
  settings: SettingsRecord;
  summary: SettingsRecord;
  environmentTag: string | null;
  traceViewerUrl: string | null;
  payload: PayloadProfile | null;
  allowedOrigins: readonly string[];
  streams: readonly string[];
  telemetry: ((deps: AdapterDeps) => SourceTelemetry) | null;
};

export type Opened<T extends OpenSource = OpenSource> =
  | { status: 'ok'; source: T }
  | { status: 'broken'; issues: SettingsIssue[] };

export type KindTraits = {
  heartbeat: boolean;
  sourceTokens: boolean;
  environmentByEvent: boolean;
};

export type SenderProtocol = 'http' | 'otlp';

export type SourceKind<T extends OpenSource = OpenSource> = KindTraits & {
  protocol: SenderProtocol;
  kind: string;
  label: string;
  offer?: string | undefined;
  offerHint?: string | undefined;
  pulls: boolean;
  fields: readonly SourceField[];
  open(settings: unknown): Opened<T>;
};

export function openSource<T extends OpenSource>(
  kinds: readonly SourceKind<T>[],
  row: { kind: string; settings: unknown },
): Opened<T> {
  const found = kinds.find((candidate) => candidate.kind === row.kind);
  return found === undefined
    ? { status: 'broken', issues: [{ path: ['kind'], code: 'unknown_kind' }] }
    : found.open(row.settings);
}

export function settingsIssues(error: z.ZodError): SettingsIssue[] {
  return error.issues.flatMap((issue) => {
    const path = ['settings', ...issue.path.map(String)];
    if (issue.code === 'unrecognized_keys') {
      return issue.keys.map((key) => ({ path: [...path, key], code: issue.code }));
    }
    const named = issue.code === 'custom' && ISSUE_CODE.test(issue.message);
    return [{ path, code: named ? issue.message : issue.code }];
  });
}

function isRecord(value: unknown): value is SettingsRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function withoutEmpty(value: unknown): SettingsRecord {
  if (!isRecord(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, entry]) => entry !== null && entry !== undefined)
      .map(([key, entry]) => [key, isRecord(entry) ? withoutEmpty(entry) : entry]),
  );
}

export function sameSettings(a: unknown, b: unknown): boolean {
  if (!isRecord(a) || !isRecord(b)) return JSON.stringify(a) === JSON.stringify(b);
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => sameSettings(a[key], b[key]));
}
