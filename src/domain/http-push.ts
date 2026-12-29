import { createHash } from 'node:crypto';
import type { ErrorEvent } from '@desk/domain/ingest.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import { z } from 'zod';

export const MAX_PUSHED_ERRORS = 100;
export const PUSH_STREAM = 'http';
export const PUSH_PATH = '/api/ingest/errors';
export const PUSHED_SERVICE = /^[\w.:/-]{1,120}$/;
export const PUSHED_ENVIRONMENT = /^[A-Za-z0-9][\w.:-]{0,63}$/;

export function curlExample(publicUrl: string, token: string): string {
  const url = new URL(PUSH_PATH, publicUrl).toString();
  const body = JSON.stringify({ message: 'Test error sent with curl', type: 'TestError', operation: 'desk.setup' });
  return `curl -sS -X POST '${url}' -H 'Authorization: Bearer ${token}' -H 'Content-Type: application/json' -d '${body}'`;
}

const MAX_PAST_MS = 7 * 24 * 3_600_000;
const MAX_AHEAD_MS = 5 * 60_000;
const LEVELS_BELOW_ERROR = new Set(['trace', 'debug', 'info', 'information', 'notice', 'warn', 'warning']);
const ERROR_LEVELS = new Set(['error', 'fatal']);

const NOT_A_TEXT = 'must be a text';

function text(max: number) {
  return z.string({ error: NOT_A_TEXT }).max(max, { error: `is longer than ${max} characters` });
}

function shaped(pattern: RegExp, reason: string) {
  return z.string({ error: NOT_A_TEXT }).regex(pattern, { error: reason }).nullish();
}

const hexId = shaped(/^[0-9a-fA-F]{8,32}$/, 'must be 8 to 32 hexadecimal characters');

const PushedErrorSchema = z.strictObject(
  {
    message: z
      .string({ error: (issue) => (issue.input === undefined ? 'is required' : NOT_A_TEXT) })
      .max(16_000, { error: 'is longer than 16000 characters' })
      .refine((value) => value.trim() !== '', { error: 'must not be empty' }),
    type: shaped(/^[\w$.:<>-]{1,200}$/, 'must be a class name of at most 200 characters, without spaces'),
    code: shaped(
      /^[A-Za-z0-9][\w.:-]{0,119}$/,
      'must start with a letter or digit and hold at most 120 of letters, digits and _ . : -',
    ),
    operation: text(300).nullish(),
    service: shaped(PUSHED_SERVICE, 'must hold at most 120 of letters, digits and _ . : / -'),
    environment: shaped(
      PUSHED_ENVIRONMENT,
      'must start with a letter or digit and hold at most 64 of letters, digits and _ . : -',
    ),
    level: z.string({ error: NOT_A_TEXT }).nullish(),
    occurredAt: z.iso.datetime({ offset: true, error: 'must be an ISO 8601 time with an offset' }).nullish(),
    version: shaped(/^[\w.:/-]{1,120}$/, 'must hold at most 120 of letters, digits and _ . : / -'),
    traceId: hexId,
    spanId: hexId,
    stacktrace: text(32_000).nullish(),
    id: z
      .string({ error: NOT_A_TEXT })
      .nonempty({ error: 'must not be empty' })
      .max(200, { error: 'is longer than 200 characters' })
      .nullish(),
  },
  { error: (issue) => (issue.code === 'invalid_type' ? 'must be a JSON object' : undefined) },
);

export type PushIssue = { field: string; reason: string };

export type PushedEntry =
  | { status: 'ok'; event: ErrorEvent }
  | { status: 'ignored' }
  | { status: 'rejected'; issues: PushIssue[] };

export type PushEnvelope =
  | { status: 'ok'; list: boolean; entries: unknown[] }
  | { status: 'invalid'; issues: PushIssue[] };

const ListSchema = z.strictObject({
  errors: z
    .array(z.unknown(), { error: 'must be a list' })
    .nonempty({ error: 'must not be empty' })
    .max(MAX_PUSHED_ERRORS, { error: `holds more than ${MAX_PUSHED_ERRORS} errors` }),
});

function pushIssues(error: z.ZodError): PushIssue[] {
  return error.issues.flatMap((issue) => {
    if (issue.code === 'unrecognized_keys') {
      return issue.keys.map((key) => ({ field: key.slice(0, 100), reason: 'unknown field' }));
    }
    return [{ field: issue.path.map(String).join('.') || 'error', reason: issue.message }];
  });
}

export function readPushEnvelope(body: unknown): PushEnvelope {
  const listed = body !== null && typeof body === 'object' && 'errors' in body;
  if (!listed) return { status: 'ok', list: false, entries: [body] };
  const parsed = ListSchema.safeParse(body);
  if (!parsed.success) return { status: 'invalid', issues: pushIssues(parsed.error) };
  return { status: 'ok', list: true, entries: parsed.data.errors };
}

export function occurrenceTimeIssue(clock: DateUtility, occurredAt: string): string | null {
  const ageMs = clock.nowMs() - clock.parseIso(occurredAt).epochMilliseconds;
  if (ageMs > MAX_PAST_MS) return 'is more than 7 days back';
  return -ageMs > MAX_AHEAD_MS ? 'is more than 5 minutes ahead' : null;
}

export function readPushedError(
  deps: { clock: DateUtility; ids: IdUtility },
  errorSourceKey: string,
  raw: unknown,
): PushedEntry {
  const parsed = PushedErrorSchema.safeParse(raw);
  const issues = parsed.success ? [] : pushIssues(parsed.error);
  if (!parsed.success) return { status: 'rejected', issues };
  const entry = parsed.data;
  const level = entry.level?.toLowerCase() ?? 'error';
  if (!ERROR_LEVELS.has(level) && !LEVELS_BELOW_ERROR.has(level)) {
    issues.push({ field: 'level', reason: 'must be error or fatal; a level below error is ignored' });
  }
  const late = entry.occurredAt == null ? null : occurrenceTimeIssue(deps.clock, entry.occurredAt);
  if (late !== null) issues.push({ field: 'occurredAt', reason: late });
  if (issues.length > 0) return { status: 'rejected', issues };
  if (LEVELS_BELOW_ERROR.has(level)) return { status: 'ignored' };
  return {
    status: 'ok',
    event: {
      source: PUSH_STREAM,
      kind: 'log',
      naturalKey: entry.id == null ? `new:${deps.ids.generate()}` : `id:${entry.id}`,
      rawDigest: createHash('sha256').update(JSON.stringify(raw), 'utf8').digest('hex'),
      occurredAt: entry.occurredAt ?? deps.clock.nowIso(),
      service: entry.service ?? errorSourceKey,
      serviceVersion: entry.version ?? null,
      environment: entry.environment ?? null,
      level,
      operation: entry.operation ?? null,
      errorCode: entry.code ?? null,
      exceptionType: entry.type ?? null,
      message: entry.message,
      stacktrace: entry.stacktrace ?? null,
      traceId: entry.traceId ?? null,
      spanId: entry.spanId ?? null,
    },
  };
}
