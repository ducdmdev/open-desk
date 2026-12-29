import { z } from 'zod';

const HEX_ID = /^[0-9a-fA-F]{8,64}$/;

const ErrObject = z.object({
  name: z.string().nullish(),
  code: z.union([z.string(), z.number()]).nullish(),
  status: z.number().int().nullish(),
});

const LIMITS = {
  message: 16_000,
  cause: 32_000,
  operation: 300,
  errorCode: 120,
  exceptionType: 200,
  token: 120,
  level: 40,
} as const;

export function stringOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

export function logField(record: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = stringOrNull(record[key]);
    if (value !== null) return value;
  }
  return null;
}

function clip(value: string | null, max: number): string | null {
  return value === null ? null : value.slice(0, max);
}

export function codeFunctionName(read: (key: string) => string | null): string | null {
  const qualified = read('code.function.name');
  if (qualified !== null) return qualified;
  const name = read('code.function');
  if (name === null) return null;
  const space = read('code.namespace');
  return space === null ? name : `${space}.${name}`;
}

type ErrDetail = { name: string | null; code: string | null; status: number | null; text: string | null };

function readErr(raw: string | null): ErrDetail {
  const none = { name: null, code: null, status: null, text: null };
  if (raw === null) return none;
  if (!raw.startsWith('{')) return { ...none, text: raw };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return none;
  }
  const parsed = ErrObject.safeParse(value);
  if (!parsed.success) return none;
  return {
    name: stringOrNull(parsed.data.name),
    code: parsed.data.code == null ? null : String(parsed.data.code),
    status: parsed.data.status ?? null,
    text: null,
  };
}

function composeMessage(base: string | null, err: ErrDetail): string {
  const parts = [base ?? ''];
  if (err.name !== null) parts.push(`${parts[0] === '' ? '' : ': '}${err.name}`);
  if (err.status !== null) parts.push(` status ${err.status}`);
  return parts.join('').trim();
}

function hexOrNull(value: string | null): string | null {
  return value !== null && HEX_ID.test(value) ? value : null;
}

export type LogRecordFields = {
  service: string | null;
  serviceVersion: string | null;
  environment: string | null;
  level: string | null;
  operation: string | null;
  errorCode: string | null;
  exceptionType: string | null;
  failureKind: string | null;
  setupStep: string | null;
  message: string;
  exceptionMessage: string | null;
  exceptionCause: string | null;
  stacktrace: string | null;
  traceId: string | null;
  spanId: string | null;
};

export function readLogRecordFields(record: Record<string, unknown>): LogRecordFields {
  const err = readErr(logField(record, 'err', 'error'));
  return {
    service: logField(record, 'service.name', 'service_name'),
    serviceVersion: clip(logField(record, 'service.version'), LIMITS.token),
    environment: clip(logField(record, 'deployment.environment.name', 'deployment.environment'), LIMITS.token),
    level: clip(logField(record, 'level', 'severity'), LIMITS.level),
    operation: clip(
      logField(record, 'nats.topic', 'topic', 'error.source', 'source', 'http.route', 'rpc.method') ??
        codeFunctionName((key) => logField(record, key)),
      LIMITS.operation,
    ),
    errorCode: clip(
      logField(record, 'error.code') ?? err.code ?? logField(record, 'code', 'errorCode'),
      LIMITS.errorCode,
    ),
    exceptionType: clip(
      logField(record, 'exception.type') ?? err.name ?? logField(record, 'errorName'),
      LIMITS.exceptionType,
    ),
    failureKind: clip(logField(record, 'error.type'), LIMITS.errorCode),
    setupStep: clip(logField(record, 'servicecall.setup_step'), LIMITS.token),
    message:
      clip(composeMessage(logField(record, '_msg', 'msg', 'message', 'exception.message'), err), LIMITS.message) ?? '',
    exceptionMessage: clip(logField(record, 'exception.message') ?? err.text, LIMITS.message),
    exceptionCause: clip(logField(record, 'exception.cause'), LIMITS.cause),
    stacktrace: clip(logField(record, 'exception.stacktrace'), LIMITS.cause),
    traceId: hexOrNull(logField(record, 'trace_id', 'traceId', 'trace.id')),
    spanId: hexOrNull(logField(record, 'span_id', 'spanId', 'span.id')),
  };
}
