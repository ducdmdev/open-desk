import { setImmediate as nextTurn } from 'node:timers/promises';
import { countIgnored, type ErrorEvent, ingestEvents } from '@desk/domain/ingest.ts';
import { OTLP_KEYS, type OtlpContext, otlpLogMapper, otlpSpanEvents } from '@desk/domain/otlp-events.ts';
import { jobsFromIngest } from '@desk/domain/triage-queue.ts';
import {
  ingestRefusal,
  overBudget,
  PUSH_ERRORS_PER_MINUTE,
  type Refuse,
  type SenderEnv,
  type SenderGate,
  type SenderRefusal,
} from '@desk/http/routes/sender.ts';
import { gunzipBounded } from '@desk/utilities/gunzip.ts';
import {
  decodeOtlpLogs,
  decodeOtlpSpans,
  encodeOtlpResponse,
  encodeOtlpStatus,
  type OtlpBatch,
  type OtlpEncoding,
  type OtlpPartialSuccess,
  type OtlpSignal,
  type OtlpSpan,
} from '@desk/utilities/otlp.ts';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

export const MAX_OTLP_BODY_BYTES = 4 * 1024 * 1024;
export const MAX_OTLP_UNPACKED_BYTES = 20 * 1024 * 1024;
export const OTLP_RETRY_SECONDS = 5;

const PROTOBUF = 'application/x-protobuf';
const JSON_TYPE = 'application/json';
const PLAIN: ReadonlySet<string> = new Set(['', 'identity']);
const REQUEST_HEADERS = 'Authorization, Content-Type, Content-Encoding';
const YIELD_EVERY = 200;
const DROPPED_LOG_INTERVAL_MS = 60_000;

const RPC = {
  invalidArgument: 3,
  permissionDenied: 7,
  resourceExhausted: 8,
  failedPrecondition: 9,
  unavailable: 14,
  unauthenticated: 16,
} as const;

const REFUSALS: Record<SenderRefusal['error'], { code: number; message: string }> = {
  unauthenticated: { code: RPC.unauthenticated, message: 'a source token is required in the authorization header' },
  invalid_token: { code: RPC.unauthenticated, message: 'the source token is unknown, expired or revoked' },
  origin_not_allowed: { code: RPC.permissionDenied, message: 'this web origin is not allowed for the source' },
  wrong_source_kind: { code: RPC.permissionDenied, message: 'the token is for a source that does not receive OTLP' },
  error_source_disabled: { code: RPC.permissionDenied, message: 'the error source is disabled' },
  error_source_broken: { code: RPC.failedPrecondition, message: 'the settings of the error source are broken' },
  rate_limited: { code: RPC.resourceExhausted, message: 'too many requests or errors of this source for now' },
};

function encodingOf(contentType: string | undefined): OtlpEncoding | null {
  const type = contentType?.split(';', 1)[0]?.trim().toLowerCase();
  if (type === PROTOBUF) return 'protobuf';
  return type === JSON_TYPE ? 'json' : null;
}

function reply(c: Context, encoding: OtlpEncoding, status: ContentfulStatusCode, body: Uint8Array<ArrayBuffer>) {
  c.header('Content-Type', encoding === 'protobuf' ? PROTOBUF : JSON_TYPE);
  return c.body(body, status);
}

function failure(c: Context, status: ContentfulStatusCode, code: number, message: string): Response {
  const encoding = encodingOf(c.req.header('content-type')) ?? 'json';
  return reply(c, encoding, status, encodeOtlpStatus(encoding, code, message));
}

const refuse: Refuse = (c, refusal) => {
  const { code, message } = REFUSALS[refusal.error];
  return failure(c, refusal.status, code, message);
};

function retryLater(c: Context, status: 429 | 503, seconds: number, message: string): Response {
  c.header('Retry-After', String(seconds));
  return failure(c, status, status === 429 ? RPC.resourceExhausted : RPC.unavailable, message);
}

type Received = { encoding: OtlpEncoding; bytes: Uint8Array };

async function received(c: Context): Promise<Received | Response> {
  const encoding = encodingOf(c.req.header('content-type'));
  if (encoding === null) {
    return failure(c, 415, RPC.invalidArgument, `the Content-Type must be ${PROTOBUF} or ${JSON_TYPE}`);
  }
  const compression = c.req.header('content-encoding')?.trim().toLowerCase() ?? '';
  if (compression !== 'gzip' && !PLAIN.has(compression)) {
    return failure(c, 415, RPC.invalidArgument, 'the only Content-Encoding understood is one gzip');
  }
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (compression !== 'gzip') return { encoding, bytes };
  const unpacked = await gunzipBounded(bytes, MAX_OTLP_UNPACKED_BYTES);
  switch (unpacked.status) {
    case 'ok':
      return { encoding, bytes: unpacked.bytes };
    case 'too_large':
      return failure(c, 413, RPC.invalidArgument, 'the body is too large after unpacking');
    case 'broken':
      return failure(c, 400, RPC.invalidArgument, 'the body is no valid gzip');
    default:
      return unpacked satisfies never;
  }
}

type Read =
  | { status: 'ok'; events: ErrorEvent[]; dropped: number; rejected: number; reasons: Set<string> }
  | { status: 'undecodable' }
  | { status: 'too_large' };

async function eachRecord<T>(batch: OtlpBatch<T>, take: (record: T) => void): Promise<number> {
  let unreadable = 0;
  for (const [index, read] of batch.records.entries()) {
    if (index > 0 && index % YIELD_EVERY === 0) await nextTurn();
    try {
      take(read());
    } catch {
      unreadable += 1;
    }
  }
  return unreadable;
}

function unreadableReasons(batch: OtlpBatch<unknown>, unreadable: number): Set<string> {
  const reasons = new Set<string>();
  if (unreadable + batch.broken > 0) reasons.add('some records cannot be read');
  if (batch.overflow > 0) reasons.add('the request holds too many records');
  return reasons;
}

async function readLogs(context: OtlpContext, encoding: OtlpEncoding, bytes: Uint8Array): Promise<Read> {
  const decoded = decodeOtlpLogs(encoding, bytes, OTLP_KEYS);
  if (decoded.status !== 'ok') return decoded;
  const { batch } = decoded;
  const map = otlpLogMapper(context);
  const events: ErrorEvent[] = [];
  const late: string[] = [];
  let dropped = 0;
  const unreadable = await eachRecord(batch, (record) => {
    const mapped = map(record);
    if ('dropped' in mapped) dropped += 1;
    else if ('late' in mapped) late.push(`a log record ${mapped.late}`);
    else events.push(mapped);
  });
  const reasons = unreadableReasons(batch, unreadable);
  for (const reason of late) reasons.add(reason);
  const rejected = batch.broken + batch.overflow + unreadable + late.length;
  return { status: 'ok', events, dropped, rejected, reasons };
}

async function readSpans(context: OtlpContext, encoding: OtlpEncoding, bytes: Uint8Array): Promise<Read> {
  const decoded = decodeOtlpSpans(encoding, bytes, OTLP_KEYS);
  if (decoded.status !== 'ok') return decoded;
  const { batch } = decoded;
  const spans: OtlpSpan[] = [];
  const unreadable = await eachRecord(batch, (span) => spans.push(span));
  await nextTurn();
  const mapped = otlpSpanEvents(context, spans);
  const reasons = unreadableReasons(batch, unreadable);
  for (const reason of mapped.reasons) reasons.add(reason);
  const rejected = batch.broken + batch.overflow + unreadable + mapped.rejected;
  return { status: 'ok', events: mapped.events, dropped: mapped.dropped, rejected, reasons };
}

const READERS: Record<OtlpSignal, typeof readLogs> = { logs: readLogs, traces: readSpans };

function partialSuccess(rejected: number, reasons: ReadonlySet<string>): OtlpPartialSuccess | null {
  return rejected === 0 && reasons.size === 0 ? null : { rejected, message: [...reasons].join('; ').slice(0, 500) };
}

function ignoredByRules(count: number): string {
  return `${count} ${count === 1 ? 'record' : 'records'} ignored by an ignore rule`;
}

export function otlpRoutes(gate: SenderGate) {
  const { deps } = gate;
  const routes = new Hono<SenderEnv>();
  const droppedSoFar = new Map<string, { count: number; loggedMs: number }>();

  const countDropped = (errorSourceKey: string, dropped: number): void => {
    if (dropped === 0) return;
    const nowMs = deps.clock.nowMs();
    const known = droppedSoFar.get(errorSourceKey) ?? { count: 0, loggedMs: nowMs - DROPPED_LOG_INTERVAL_MS };
    const count = known.count + dropped;
    if (nowMs - known.loggedMs < DROPPED_LOG_INTERVAL_MS) {
      droppedSoFar.set(errorSourceKey, { count, loggedMs: known.loggedMs });
      return;
    }
    droppedSoFar.set(errorSourceKey, { count: 0, loggedMs: nowMs });
    deps.log?.info('desk otlp dropped records that report no error', { errorSourceKey, dropped: count });
  };

  routes.onError((error, c) => {
    deps.log?.error('desk otlp request failed', { 'error.source': 'http.request', 'exception.type': error.name });
    return retryLater(c, 503, OTLP_RETRY_SECONDS, 'the desk could not handle the request; send it again');
  });

  const sender = gate.authenticate('otlp', refuse);
  const limit = bodyLimit({
    maxSize: MAX_OTLP_BODY_BYTES,
    onError: (c) => failure(c, 413, RPC.invalidArgument, 'the body is too large'),
  });

  const receive = (signal: OtlpSignal) => async (c: Context<SenderEnv>) => {
    const { errorSource } = c.var;
    const request = await received(c);
    if (request instanceof Response) return request;
    const context = { clock: deps.clock, errorSourceKey: errorSource.key };
    const read = await READERS[signal](context, request.encoding, request.bytes);
    if (read.status === 'undecodable') return failure(c, 400, RPC.invalidArgument, 'the body cannot be decoded');
    if (read.status === 'too_large') return failure(c, 413, RPC.invalidArgument, 'the body holds too many values');
    countDropped(errorSource.key, read.dropped);
    if (signal === 'logs' && read.dropped > 0) {
      await countIgnored(deps, { source: { id: errorSource.id, count: read.dropped, reason: 'level' } });
    }
    const events = read.events.slice(0, PUSH_ERRORS_PER_MINUTE);
    let { rejected } = read;
    if (events.length < read.events.length) {
      rejected += read.events.length - events.length;
      read.reasons.add(`more than ${PUSH_ERRORS_PER_MINUTE} errors in one request`);
    }
    if (events.length > 0) {
      const retryAfter = gate.takeErrors(errorSource.id, events.length);
      if (retryAfter !== null) return overBudget(c, refuse, retryAfter);
      const result = await ingestEvents(deps, { errorSourceKey: errorSource.key, events });
      if (result.status !== 'ok') return ingestRefusal(c, refuse, result.status);
      deps.triage?.enqueue(jobsFromIngest(result.needsTriage));
      if (result.failed > 0) {
        const seconds = result.retryAfterSeconds ?? OTLP_RETRY_SECONDS;
        return retryLater(c, 503, seconds, 'not every record could be stored; send the request again');
      }
      if (result.retryAfterSeconds !== undefined) {
        const message = 'too many new errors of this source for now; send the request again later';
        return retryLater(c, 429, result.retryAfterSeconds, message);
      }
      if (result.rejected.length > 0) {
        rejected += result.rejected.length;
        read.reasons.add('some records cannot be stored');
      }
      if (result.ignored > 0) read.reasons.add(ignoredByRules(result.ignored));
    }
    const partial = partialSuccess(rejected, read.reasons);
    return reply(c, request.encoding, 200, encodeOtlpResponse(request.encoding, signal, partial));
  };

  for (const path of ['/v1/logs', '/v1/traces', '/v1/metrics']) routes.options(path, gate.preflight(REQUEST_HEADERS));

  routes.post('/v1/logs', sender, limit, receive('logs'));
  routes.post('/v1/traces', sender, limit, receive('traces'));
  routes.post('/v1/metrics', sender, limit, async (c) => {
    const encoding = encodingOf(c.req.header('content-type'));
    if (encoding === null) {
      return failure(c, 415, RPC.invalidArgument, `the Content-Type must be ${PROTOBUF} or ${JSON_TYPE}`);
    }
    await c.req.arrayBuffer();
    return reply(c, encoding, 200, encodeOtlpResponse(encoding, 'logs', null));
  });

  return routes;
}
