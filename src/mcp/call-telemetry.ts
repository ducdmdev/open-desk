import { createSkim, type Skim, type SkimPath, type SkimValue } from '@desk/mcp/json-skim.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { LogUtility } from '@desk/utilities/log.ts';

const UNKNOWN_TOOL = 'unknown';
const CALL_METHOD = 'tools/call';
const REFUSAL_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const INPUT_VALIDATION_PREFIX = 'Input validation error';
const MAX_RELATIVE_DEPTH = 4;
const NEWLINE = 0x0a;
const RETURN = 0x0d;
const DATA_PREFIX = new TextEncoder().encode('data:');

type CallTelemetryDeps = {
  clock: DateUtility;
  log: LogUtility;
  knownTools: ReadonlySet<string>;
};

type RequestId = string | number;

type Call = { id: RequestId; tool: string };

type RequestEntry = { method: string | null; id: RequestId | null; name: string | null };

type ReplyEntry = {
  id: RequestId | null;
  result: boolean;
  failure: boolean;
  code: number | null;
  isError: boolean;
  refusal: string | null;
  text: string | null;
};

type Answer = { entry: ReplyEntry; at: number; bytes: number };

type Verdict = { outcome: string; at: number; bytes: number | null };

function tapped(
  body: ReadableStream<Uint8Array>,
  seen: (chunk: Uint8Array) => void,
  ended?: (completed: boolean) => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const read = await reader.read();
        if (read.done) {
          ended?.(true);
          controller.close();
          return;
        }
        seen(read.value);
        controller.enqueue(read.value);
      } catch (error) {
        ended?.(false);
        controller.error(error);
      }
    },
    cancel(reason) {
      ended?.(false);
      return reader.cancel(reason);
    },
  });
}

function messageAt(path: SkimPath, batch: boolean): { index: number; rest: SkimPath } | null {
  const offset = batch ? 1 : 0;
  if (path.length <= offset || path.length - offset > MAX_RELATIVE_DEPTH) return null;
  const index = batch ? path[0] : 0;
  return typeof index === 'number' ? { index, rest: path.slice(offset) } : null;
}

function isPath(rest: SkimPath, ...segments: (string | number)[]): boolean {
  return rest.length === segments.length && segments.every((segment, index) => rest[index] === segment);
}

function exactText(value: SkimValue): string | null {
  return value.kind === 'string' && !value.truncated ? value.text : null;
}

function idOf(value: SkimValue): RequestId | null {
  return value.kind === 'number' ? value.value : exactText(value);
}

function idKey(id: RequestId): string {
  return `${typeof id}:${id}`;
}

function entriesOf<T>(create: () => T): { of(index: number): T; all(): T[] } {
  const entries = new Map<number, T>();
  return {
    of(index) {
      const found = entries.get(index);
      if (found !== undefined) return found;
      const created = create();
      entries.set(index, created);
      return created;
    },
    all: () => [...entries.values()],
  };
}

function requestWatcher(knownTools: ReadonlySet<string>) {
  const entries = entriesOf<RequestEntry>(() => ({ method: null, id: null, name: null }));
  const skim = createSkim((path, value, batch) => {
    const at = messageAt(path, batch);
    if (at === null) return;
    if (isPath(at.rest, 'method')) entries.of(at.index).method = exactText(value);
    else if (isPath(at.rest, 'id')) entries.of(at.index).id = idOf(value);
    else if (isPath(at.rest, 'params', 'name')) entries.of(at.index).name = exactText(value);
  });
  return {
    feed: (chunk: Uint8Array): void => skim.feed(chunk),
    calls(): Call[] {
      skim.finish();
      if (skim.failed) return [];
      return entries.all().flatMap((entry) => {
        if (entry.method !== CALL_METHOD || entry.id === null) return [];
        return [{ id: entry.id, tool: entry.name !== null && knownTools.has(entry.name) ? entry.name : UNKNOWN_TOOL }];
      });
    },
  };
}

function rpcErrorOutcome(code: number): string {
  switch (code) {
    case -32700:
      return 'parse_error';
    case -32600:
      return 'invalid_request';
    case -32601:
      return 'method_not_found';
    case -32602:
      return 'invalid_params';
    case -32603:
      return 'internal_error';
    default:
      return 'protocol_error';
  }
}

function outcomeOf(entry: ReplyEntry): string {
  if (entry.failure) return entry.code === null ? 'unreadable_response' : rpcErrorOutcome(entry.code);
  if (!entry.result) return 'no_result';
  if (!entry.isError) return 'ok';
  if (entry.refusal !== null) return REFUSAL_CODE.test(entry.refusal) ? entry.refusal : 'refused';
  return entry.text?.startsWith(INPUT_VALIDATION_PREFIX) === true ? 'invalid_input' : 'tool_error';
}

function replySkim(onEntries: (entries: ReplyEntry[]) => void): Skim {
  const entries = entriesOf<ReplyEntry>(() => ({
    id: null,
    result: false,
    failure: false,
    code: null,
    isError: false,
    refusal: null,
    text: null,
  }));
  const skim = createSkim((path, value, batch) => {
    const at = messageAt(path, batch);
    if (at === null) return;
    const { rest } = at;
    if (isPath(rest, 'id')) entries.of(at.index).id = idOf(value);
    else if (isPath(rest, 'result')) entries.of(at.index).result = value.kind === 'object';
    else if (isPath(rest, 'error')) entries.of(at.index).failure = value.kind === 'object';
    else if (isPath(rest, 'error', 'code')) entries.of(at.index).code = value.kind === 'number' ? value.value : null;
    else if (isPath(rest, 'result', 'isError')) entries.of(at.index).isError = value.kind === 'boolean' && value.value;
    else if (isPath(rest, 'result', 'structuredContent', 'error'))
      entries.of(at.index).refusal = value.kind === 'string' ? value.text : null;
    else if (isPath(rest, 'result', 'content', 0, 'text'))
      entries.of(at.index).text = value.kind === 'string' ? value.text : null;
  });
  return {
    feed: (chunk) => skim.feed(chunk),
    finish() {
      skim.finish();
      if (!skim.failed) onEntries(entries.all());
    },
    get failed() {
      return skim.failed;
    },
  };
}

function replyReader(streamed: boolean, now: () => number) {
  const answers: Answer[] = [];
  let unreadable = false;
  let eventBytes = 0;
  let waiting: Answer[] = [];
  let lineMatched = 0;
  let line: 'prefix' | 'data' | 'skip' = 'prefix';
  let current: Skim | null = null;

  const collect = (entries: ReplyEntry[]): void => {
    for (const entry of entries) {
      const answer = { entry, at: now(), bytes: 0 };
      answers.push(answer);
      waiting.push(answer);
    }
  };

  const endEvent = (): void => {
    for (const answer of waiting) answer.bytes = eventBytes;
    waiting = [];
    eventBytes = 0;
  };

  const endLine = (): void => {
    if (current?.failed === true) unreadable = true;
    current?.finish();
    current = null;
    line = 'prefix';
    lineMatched = 0;
  };

  const feedEvents = (chunk: Uint8Array): void => {
    let at = 0;
    let counted = 0;
    while (at < chunk.length) {
      if (line === 'prefix') {
        const byte = chunk[at] ?? 0;
        at += 1;
        if (byte === NEWLINE) {
          if (lineMatched === 0) {
            eventBytes += at - counted;
            counted = at;
            endEvent();
          }
          lineMatched = 0;
        } else if (byte === DATA_PREFIX[lineMatched]) {
          lineMatched += 1;
          if (lineMatched === DATA_PREFIX.length) {
            line = 'data';
            current = replySkim(collect);
          }
        } else if (lineMatched > 0 || byte !== RETURN) {
          line = 'skip';
        }
        continue;
      }
      const newline = chunk.indexOf(NEWLINE, at);
      const end = newline === -1 ? chunk.length : newline;
      if (line === 'data') current?.feed(chunk.subarray(at, end));
      if (newline === -1) {
        at = chunk.length;
        continue;
      }
      endLine();
      at = newline + 1;
    }
    eventBytes += chunk.length - counted;
  };

  const whole = replySkim(collect);
  let total = 0;

  return {
    feed(chunk: Uint8Array): void {
      total += chunk.byteLength;
      if (streamed) feedEvents(chunk);
      else whole.feed(chunk);
    },
    finish(): { answers: Answer[]; unreadable: boolean } {
      if (streamed) {
        if (current !== null) endLine();
        endEvent();
      } else {
        if (whole.failed) unreadable = true;
        whole.finish();
        for (const answer of waiting) answer.bytes = total;
      }
      return { answers, unreadable };
    },
  };
}

export async function withCallTelemetry(
  deps: CallTelemetryDeps,
  request: Request,
  serve: (request: Request) => Promise<Response>,
): Promise<Response> {
  if (request.method.toUpperCase() !== 'POST' || request.body === null) return serve(request);
  const startedAt = deps.clock.nowMs();
  const requests = requestWatcher(deps.knownTools);
  let reported = false;
  const report = (httpStatus: number, responseBytes: number, verdictOf: (call: Call, endedAt: number) => Verdict) => {
    if (reported) return;
    reported = true;
    const endedAt = deps.clock.nowMs();
    for (const call of requests.calls()) {
      const verdict = verdictOf(call, endedAt);
      deps.log.info('desk mcp tool call', {
        tool: call.tool,
        outcome: verdict.outcome,
        httpStatus,
        durationMs: Math.max(0, verdict.at - startedAt),
        responseBytes: verdict.bytes ?? responseBytes,
      });
    }
  };
  const observed = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    signal: request.signal,
    body: tapped(request.body, requests.feed),
    duplex: 'half',
  });
  let response: Response;
  try {
    response = await serve(observed);
  } catch (error) {
    report(0, 0, (_call, endedAt) => ({ outcome: 'transport_error', at: endedAt, bytes: null }));
    throw error;
  }
  const streamed = response.headers.get('content-type')?.startsWith('text/event-stream') === true;
  const reader = replyReader(streamed, () => deps.clock.nowMs());
  const settle = (completed: boolean, responseBytes: number): void => {
    const { answers, unreadable } = reader.finish();
    const pending = new Map<string, Answer[]>();
    for (const answer of answers) {
      if (answer.entry.id === null) continue;
      const key = idKey(answer.entry.id);
      pending.set(key, [...(pending.get(key) ?? []), answer]);
    }
    report(response.status, responseBytes, (call, endedAt) => {
      const answer = pending.get(idKey(call.id))?.shift();
      if (response.ok && answer !== undefined)
        return { outcome: outcomeOf(answer.entry), at: answer.at, bytes: answer.bytes };
      if (!completed) return { outcome: 'aborted', at: endedAt, bytes: null };
      if (!response.ok) return { outcome: `http_${response.status}`, at: endedAt, bytes: null };
      return { outcome: unreadable ? 'unreadable_response' : 'no_result', at: endedAt, bytes: null };
    });
  };
  if (response.body === null) {
    settle(true, 0);
    return response;
  }
  let sent = 0;
  const body = tapped(
    response.body,
    (chunk) => {
      sent += chunk.byteLength;
      reader.feed(chunk);
    },
    (completed) => settle(completed, sent),
  );
  return new Response(body, response);
}
