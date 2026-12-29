import { withCallTelemetry } from '@desk/mcp/call-telemetry.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { createScope } from '@pumped-fn/lite';
import { CALL_EVENT, recordingLog } from '@tests/fixtures/log.ts';
import { describe, expect, test } from 'vitest';

const ENDPOINT = 'https://desk.example.test/mcp';
const KNOWN_TOOLS = new Set(['whoami', 'get_ticket', 'add_attachment', 'get_attachment']);
const SERVE_MS = 250;
const SECRET = 'secret-4711';
const LARGE = 70_000;

const encoder = new TextEncoder();

function callBody(name: string, args: Record<string, unknown> = {}, id = 1): string {
  return JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
}

function jsonReply(payload: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, ...payload }), {
    headers: { 'content-type': 'application/json' },
  });
}

function framed(payload: Record<string, unknown>): string {
  return `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n\n`;
}

function byteChunks(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of encoder.encode(text)) controller.enqueue(new Uint8Array([byte]));
      controller.close();
    },
  });
}

type Scene = { advance(ms: number): void };

function eventStream(events: string[], scene: Scene, gapMs: number, stall = false): Response {
  let next = 0;
  const source = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const event = events[next];
        if (event === undefined) {
          if (!stall) controller.close();
          return;
        }
        next += 1;
        scene.advance(gapMs);
        controller.enqueue(encoder.encode(event));
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(source, { headers: { 'content-type': 'text/event-stream' } });
}

type Run = {
  response: Response;
  text: string;
  seen: string[];
  events: ReturnType<typeof recordingLog>['lines'];
};

async function observe(
  request: Request,
  reply: (request: Request, scene: Scene) => Promise<Response> | Response,
  readText = true,
): Promise<Run> {
  const scope = createScope({});
  const base = await scope.resolve(dateUtility);
  await scope.dispose();
  let now = 1_000;
  const clock = { ...base, nowMs: () => now };
  const scene: Scene = {
    advance: (ms) => {
      now += ms;
    },
  };
  const recorded = recordingLog();
  const seen: string[] = [];
  const response = await withCallTelemetry(
    { clock, log: recorded.log, knownTools: KNOWN_TOOLS },
    request,
    async (inbound) => {
      seen.push(await inbound.text());
      scene.advance(SERVE_MS);
      return reply(inbound, scene);
    },
  );
  const text = readText ? await response.text() : '';
  return { response, text, seen, events: recorded.lines };
}

function post(body: string | ReadableStream<Uint8Array>): Request {
  return new Request(ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    ...(typeof body === 'string' ? {} : { duplex: 'half' as const }),
  });
}

function resultOf(structured: Record<string, unknown>, isError: boolean) {
  return {
    result: { content: [{ type: 'text', text: JSON.stringify(structured) }], structuredContent: structured, isError },
  };
}

function attributesOf(run: Run): Record<string, unknown>[] {
  return run.events.filter((line) => line.msg === CALL_EVENT).map((line) => line.attributes ?? {});
}

describe('withCallTelemetry', () => {
  test.concurrent(
    'logs one line per tool call with tool, outcome, status, duration and response bytes only',
    async () => {
      const run = await observe(post(callBody('whoami', { note: SECRET })), () =>
        jsonReply({ result: { content: [{ type: 'text', text: `{"echo":"${SECRET}"}` }] } }),
      );

      expect(run.events).toEqual([
        {
          level: 'info',
          msg: CALL_EVENT,
          attributes: {
            tool: 'whoami',
            outcome: 'ok',
            httpStatus: 200,
            durationMs: SERVE_MS,
            responseBytes: encoder.encode(run.text).byteLength,
          },
        },
      ]);
      expect(JSON.stringify(run.events)).not.toContain(SECRET);
    },
  );

  test.concurrent('the outcome of a refusal is its code, and any other text is not echoed', async () => {
    const code = await observe(post(callBody('get_ticket')), () =>
      jsonReply(resultOf({ error: 'ticket_not_found' }, true)),
    );
    const prose = await observe(post(callBody('get_ticket')), () =>
      jsonReply(resultOf({ error: `Refused for ${SECRET}` }, true)),
    );

    expect(attributesOf(code)).toMatchObject([{ tool: 'get_ticket', outcome: 'ticket_not_found', httpStatus: 200 }]);
    expect(attributesOf(prose)).toMatchObject([{ tool: 'get_ticket', outcome: 'refused' }]);
    expect(JSON.stringify(prose.events)).not.toContain(SECRET);
  });

  test.concurrent('SDK input validation and an error result without a code have their own outcomes', async () => {
    const invalid = await observe(post(callBody('whoami', { extra: 1 })), () =>
      jsonReply({
        result: {
          content: [{ type: 'text', text: 'Input validation error: Invalid arguments for tool whoami' }],
          isError: true,
        },
      }),
    );
    const other = await observe(post(callBody('whoami')), () =>
      jsonReply({ result: { content: [{ type: 'text', text: 'boom' }], isError: true } }),
    );

    expect(attributesOf(invalid)).toMatchObject([{ tool: 'whoami', outcome: 'invalid_input' }]);
    expect(attributesOf(other)).toMatchObject([{ tool: 'whoami', outcome: 'tool_error' }]);
  });

  test.concurrent('a JSON-RPC error is named by its code', async () => {
    const codes = [
      [-32700, 'parse_error'],
      [-32600, 'invalid_request'],
      [-32601, 'method_not_found'],
      [-32602, 'invalid_params'],
      [-32603, 'internal_error'],
      [-32000, 'protocol_error'],
    ] as const;
    const outcomes: string[] = [];
    for (const [code] of codes) {
      const run = await observe(post(callBody('whoami')), () => jsonReply({ error: { code, message: SECRET } }));
      outcomes.push(String(attributesOf(run)[0]?.outcome));
      expect(JSON.stringify(run.events)).not.toContain(SECRET);
    }

    expect(outcomes).toEqual(codes.map(([, outcome]) => outcome));
  });

  test.concurrent('a server-sent-event reply is read from its data line and counted with its framing', async () => {
    const event = framed({ id: 1, ...resultOf({ error: 'ticket_not_found' }, true) });

    const run = await observe(
      post(callBody('get_ticket')),
      () => new Response(event, { headers: { 'content-type': 'text/event-stream' } }),
    );

    expect(attributesOf(run)).toMatchObject([
      { tool: 'get_ticket', outcome: 'ticket_not_found', responseBytes: encoder.encode(event).byteLength },
    ]);
  });

  test.concurrent('a name that is not a registered tool is logged as unknown, never as sent', async () => {
    const run = await observe(post(callBody(`probe_${SECRET}`)), () =>
      jsonReply({ error: { code: -32602, message: 'Tool not found' } }),
    );

    expect(attributesOf(run)).toMatchObject([{ tool: 'unknown', outcome: 'invalid_params' }]);
    expect(JSON.stringify(run.events)).not.toContain(SECRET);
  });

  test.concurrent('an HTTP failure of the server is logged as http_<status>', async () => {
    const run = await observe(post(callBody('whoami')), () => new Response('too big', { status: 413 }));

    expect(attributesOf(run)).toMatchObject([{ tool: 'whoami', outcome: 'http_413', httpStatus: 413 }]);
  });

  test.concurrent('a reply that is no JSON-RPC message is unreadable_response', async () => {
    const run = await observe(post(callBody('whoami')), () => new Response('not json'));

    expect(attributesOf(run)).toMatchObject([{ tool: 'whoami', outcome: 'unreadable_response' }]);
  });

  test.concurrent('a request that is no tool call is passed on whole and logs nothing', async () => {
    const bodies = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'whoami' } }),
      JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }, { jsonrpc: '2.0', method: 'ping' }, 7]),
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami' } })} trailing`,
      '{not json',
    ];
    for (const body of bodies) {
      const run = await observe(post(body), () => jsonReply({ result: {} }));
      expect(run.seen).toEqual([body]);
      expect(run.events).toEqual([]);
    }
    const get = await observe(new Request(ENDPOINT, { method: 'GET' }), () => new Response('nope', { status: 405 }));

    expect(get.events).toEqual([]);
    expect(get.response.status).toBe(405);
  });

  test.concurrent('a call is read whatever the order of the keys and whatever the arguments carry', async () => {
    const reordered = JSON.stringify({
      params: { arguments: { name: 'get_ticket', method: 'tools/list', id: 9 }, name: 'whoami' },
      id: 1,
      method: 'tools/call',
      jsonrpc: '2.0',
    });

    const run = await observe(post(reordered), () => jsonReply({ result: { content: [] } }));

    expect(attributesOf(run)).toMatchObject([{ tool: 'whoami', outcome: 'ok' }]);
  });

  test.concurrent('the request and the reply are read the same when they arrive a byte at a time', async () => {
    const event = framed({ id: 1, ...resultOf({ error: 'ticket_not_found' }, true) });

    const run = await observe(
      post(byteChunks(callBody('get_ticket', { note: SECRET }))),
      () => new Response(byteChunks(event), { headers: { 'content-type': 'text/event-stream' } }),
    );

    expect(run.text).toBe(event);
    expect(attributesOf(run)).toMatchObject([
      { tool: 'get_ticket', outcome: 'ticket_not_found', responseBytes: encoder.encode(event).byteLength },
    ]);
  });

  describe('a legacy batch', () => {
    const batch = JSON.stringify([
      JSON.parse(callBody('whoami', { note: SECRET }, 1)),
      JSON.parse(callBody('get_ticket', { key: SECRET }, 2)),
      { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      JSON.parse(callBody('whoami', { [SECRET]: SECRET }, 4)),
      JSON.parse(callBody(`probe_${SECRET}`, {}, 5)),
    ]);

    const replies = {
      list: framed({ id: 3, result: { tools: [{ name: 'whoami', description: SECRET }] } }),
      refused: framed({ id: 2, ...resultOf({ error: 'ticket_not_found' }, true) }),
      ok: framed({ id: 1, result: { content: [{ type: 'text', text: `{"echo":"${SECRET}"}` }] } }),
      invalid: framed({
        id: 4,
        result: { content: [{ type: 'text', text: 'Input validation error: Invalid arguments' }], isError: true },
      }),
      unknown: framed({ id: 5, error: { code: -32602, message: `Tool not found ${SECRET}` } }),
    };
    const completionOrder = [replies.list, replies.refused, replies.ok, replies.invalid, replies.unknown];
    const bytes = (event: string) => encoder.encode(event).byteLength;

    test.concurrent(
      'logs one event for every tool call, none for anything else, each with its own outcome, bytes and time',
      async () => {
        const run = await observe(post(batch), (_request, scene) => eventStream(completionOrder, scene, 100));

        expect(run.seen).toEqual([batch]);
        expect(run.text).toBe(completionOrder.join(''));
        expect(attributesOf(run)).toEqual([
          { tool: 'whoami', outcome: 'ok', httpStatus: 200, durationMs: 550, responseBytes: bytes(replies.ok) },
          {
            tool: 'get_ticket',
            outcome: 'ticket_not_found',
            httpStatus: 200,
            durationMs: 450,
            responseBytes: bytes(replies.refused),
          },
          {
            tool: 'whoami',
            outcome: 'invalid_input',
            httpStatus: 200,
            durationMs: 650,
            responseBytes: bytes(replies.invalid),
          },
          {
            tool: 'unknown',
            outcome: 'invalid_params',
            httpStatus: 200,
            durationMs: 750,
            responseBytes: bytes(replies.unknown),
          },
        ]);
        expect(JSON.stringify(run.events)).not.toContain(SECRET);
      },
    );

    test.concurrent(
      'a call whose reply never comes is no_result, and every call is aborted when the client leaves',
      async () => {
        const partial = await observe(post(batch), (_request, scene) =>
          eventStream([replies.ok, replies.refused], scene, 100),
        );
        const left = await observe(
          post(batch),
          (_request, scene) => eventStream([replies.ok], scene, 100, true),
          false,
        );
        const leaving = left.response.body?.getReader();
        await leaving?.read();
        await leaving?.cancel();

        expect(attributesOf(partial).map((event) => [event.tool, event.outcome])).toEqual([
          ['whoami', 'ok'],
          ['get_ticket', 'ticket_not_found'],
          ['whoami', 'no_result'],
          ['unknown', 'no_result'],
        ]);
        expect(attributesOf(left).map((event) => [event.tool, event.outcome])).toEqual([
          ['whoami', 'ok'],
          ['get_ticket', 'aborted'],
          ['whoami', 'aborted'],
          ['unknown', 'aborted'],
        ]);
      },
    );

    test.concurrent('one failing HTTP answer is the outcome of every call in it', async () => {
      const run = await observe(post(batch), () => new Response('busy', { status: 503 }));

      expect(attributesOf(run).map((event) => [event.tool, event.outcome, event.httpStatus])).toEqual([
        ['whoami', 'http_503', 503],
        ['get_ticket', 'http_503', 503],
        ['whoami', 'http_503', 503],
        ['unknown', 'http_503', 503],
      ]);
    });

    test.concurrent('is counted the same when it arrives and is answered a byte at a time', async () => {
      const run = await observe(
        post(byteChunks(batch)),
        () => new Response(byteChunks(completionOrder.join('')), { headers: { 'content-type': 'text/event-stream' } }),
      );

      expect(attributesOf(run).map((event) => [event.tool, event.outcome, event.responseBytes])).toEqual([
        ['whoami', 'ok', bytes(replies.ok)],
        ['get_ticket', 'ticket_not_found', bytes(replies.refused)],
        ['whoami', 'invalid_input', bytes(replies.invalid)],
        ['unknown', 'invalid_params', bytes(replies.unknown)],
      ]);
    });

    test.concurrent('a batch of one call is one event', async () => {
      const event = framed({ id: 1, result: { content: [] } });

      const run = await observe(
        post(JSON.stringify([JSON.parse(callBody('whoami'))])),
        () => new Response(event, { headers: { 'content-type': 'text/event-stream' } }),
      );

      expect(attributesOf(run)).toMatchObject([{ tool: 'whoami', outcome: 'ok', responseBytes: bytes(event) }]);
    });
  });

  describe('messages larger than 64 KiB', () => {
    const filler = 'QUJD'.repeat(LARGE / 4);

    test.concurrent('a large add_attachment request keeps its name and the refusal that answered it', async () => {
      const body = callBody('add_attachment', { key: 'DESK-1', fileName: 'a.png', contentBase64: filler });
      const refusal = framed({ id: 1, ...resultOf({ error: 'confirmation_required' }, true) });

      const json = await observe(post(body), () => jsonReply(resultOf({ error: 'confirmation_required' }, true)));
      const streamed = await observe(
        post(body),
        () => new Response(refusal, { headers: { 'content-type': 'text/event-stream' } }),
      );

      expect(body.length).toBeGreaterThan(LARGE);
      expect(json.seen).toEqual([body]);
      expect(streamed.seen).toEqual([body]);
      expect(attributesOf(json)).toMatchObject([{ tool: 'add_attachment', outcome: 'confirmation_required' }]);
      expect(attributesOf(streamed)).toMatchObject([
        { tool: 'add_attachment', outcome: 'confirmation_required', responseBytes: encoder.encode(refusal).byteLength },
      ]);
      expect(JSON.stringify([json.events, streamed.events])).not.toContain('QUJD');
    });

    test.concurrent('a large successful reply is ok with its bytes, and a large refusal keeps its code', async () => {
      const data = { content: [{ type: 'text', text: filler }], structuredContent: { key: 'DESK-1' } };
      const sent = JSON.stringify({ jsonrpc: '2.0', id: 1, result: data });
      const lateError = {
        result: {
          content: [{ type: 'text', text: filler }],
          isError: true,
          structuredContent: { error: 'unreadable' },
        },
      };

      const success = await observe(post(callBody('get_attachment', { key: 'DESK-1' })), () =>
        jsonReply({ result: data }),
      );
      const refused = await observe(post(callBody('get_attachment', { key: 'DESK-1' })), () => jsonReply(lateError));

      expect(encoder.encode(sent).byteLength).toBeGreaterThan(LARGE);
      expect(success.text).toBe(sent);
      expect(attributesOf(success)).toMatchObject([
        { tool: 'get_attachment', outcome: 'ok', responseBytes: encoder.encode(sent).byteLength },
      ]);
      expect(attributesOf(refused)).toMatchObject([{ tool: 'get_attachment', outcome: 'unreadable' }]);
      expect(JSON.stringify([success.events, refused.events])).not.toContain('QUJD');
    });

    test.concurrent('a large message that is no tool call logs nothing, whichever way it is large', async () => {
      const list = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: { filler } } });
      const reply = { result: { tools: [{ name: 'whoami', description: filler }] } };

      const run = await observe(post(list), () => jsonReply(reply));

      expect(run.seen).toEqual([list]);
      expect(run.events).toEqual([]);
      expect(run.text.length).toBeGreaterThan(LARGE);
    });

    test.concurrent('a large batch is counted call by call', async () => {
      const upload = (id: number) => JSON.parse(callBody('add_attachment', { contentBase64: filler }, id));
      const answers = [
        framed({ id: 2, ...resultOf({ error: 'payload_too_large' }, true) }),
        framed({ id: 1, ...resultOf({ error: 'confirmation_required' }, true) }),
      ];

      const run = await observe(
        post(JSON.stringify([upload(1), upload(2)])),
        () => new Response(answers.join(''), { headers: { 'content-type': 'text/event-stream' } }),
      );

      expect(attributesOf(run).map((event) => [event.tool, event.outcome])).toEqual([
        ['add_attachment', 'confirmation_required'],
        ['add_attachment', 'payload_too_large'],
      ]);
    });
  });

  test.concurrent('a server that throws is logged as transport_error and the error goes on', async () => {
    const scope = createScope({});
    const base = await scope.resolve(dateUtility);
    await scope.dispose();
    const recorded = recordingLog();

    await expect(
      withCallTelemetry(
        { clock: base, log: recorded.log, knownTools: KNOWN_TOOLS },
        post(callBody('whoami')),
        async (inbound) => {
          await inbound.text();
          throw new Error('server exploded');
        },
      ),
    ).rejects.toThrow('server exploded');

    expect(recorded.lines).toMatchObject([
      { level: 'info', msg: CALL_EVENT, attributes: { tool: 'whoami', outcome: 'transport_error', httpStatus: 0 } },
    ]);
  });

  test.concurrent('a client that stops reading the reply is logged once as aborted', async () => {
    const run = await observe(
      post(callBody('whoami')),
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode('{"jsonrpc":"2.0"'));
            },
          }),
        ),
      false,
    );

    await run.response.body?.cancel();

    expect(attributesOf(run)).toMatchObject([{ tool: 'whoami', outcome: 'aborted' }]);
  });
});
