import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';

export type FakeUsage = { input: number; output: number; cacheRead?: number; cacheWrite?: number };

export type FakeBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };

export type ScriptedTurn =
  | {
      kind: 'message';
      content: FakeBlock[];
      stopReason: 'tool_use' | 'end_turn' | 'max_tokens' | 'refusal' | 'pause_turn';
      usage: FakeUsage;
      before?: () => Promise<void>;
    }
  | { kind: 'http_error'; status: number }
  | { kind: 'broken_stream'; usage: FakeUsage }
  | { kind: 'hang' };

export type FakeMessagesApi = {
  client: Anthropic;
  requests: Record<string, unknown>[];
  headers: Headers[];
  remaining(): number;
};

let toolUseCounter = 0;

export function toolUse(name: string, input: Record<string, unknown>): FakeBlock {
  toolUseCounter += 1;
  return { type: 'tool_use', id: `toolu_fake_${toolUseCounter}`, name, input };
}

export function text(value: string): FakeBlock {
  return { type: 'text', text: value };
}

export function toolTurn(blocks: FakeBlock[], usage: FakeUsage = { input: 1_000, output: 200 }): ScriptedTurn {
  return { kind: 'message', content: blocks, stopReason: 'tool_use', usage };
}

function sse(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function messageEvents(turn: Extract<ScriptedTurn, { kind: 'message' }>, index: number, model: string): string {
  const events = [
    sse('message_start', {
      type: 'message_start',
      message: {
        id: `msg_fake_${index}`,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: turn.usage.input,
          output_tokens: 1,
          cache_read_input_tokens: turn.usage.cacheRead ?? 0,
          cache_creation_input_tokens: turn.usage.cacheWrite ?? 0,
        },
      },
    }),
  ];
  turn.content.forEach((block, position) => {
    if (block.type === 'text') {
      events.push(
        sse('content_block_start', {
          type: 'content_block_start',
          index: position,
          content_block: { type: 'text', text: '' },
        }),
        sse('content_block_delta', {
          type: 'content_block_delta',
          index: position,
          delta: { type: 'text_delta', text: block.text },
        }),
      );
    } else {
      events.push(
        sse('content_block_start', {
          type: 'content_block_start',
          index: position,
          content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
        }),
        sse('content_block_delta', {
          type: 'content_block_delta',
          index: position,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
        }),
      );
    }
    events.push(sse('content_block_stop', { type: 'content_block_stop', index: position }));
  });
  events.push(
    sse('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: turn.stopReason, stop_sequence: null },
      usage: { output_tokens: turn.usage.output },
    }),
    sse('message_stop', { type: 'message_stop' }),
  );
  return events.join('');
}

function abortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

const RequestBody = z.record(z.string(), z.unknown());

export function createFakeMessagesApi(script: ScriptedTurn[], model = 'claude-opus-5-5'): FakeMessagesApi {
  const turns = [...script];
  const requests: Record<string, unknown>[] = [];
  const headers: Headers[] = [];
  let served = 0;

  const fakeFetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    requests.push(RequestBody.parse(JSON.parse(String(init?.body ?? '{}'))));
    headers.push(new Headers(init?.headers));
    const turn = turns.shift();
    served += 1;
    if (turn === undefined) throw new Error('fake Messages API: no scripted turn left');
    if (turn.kind === 'http_error') {
      return new Response(
        JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'scripted failure' } }),
        {
          status: turn.status,
          headers: { 'content-type': 'application/json' },
        },
      );
    }
    if (turn.kind === 'broken_stream') {
      const [started] = messageEvents(
        { kind: 'message', content: [], stopReason: 'end_turn', usage: turn.usage },
        served,
        model,
      ).split('\n\n');
      const failure = sse('error', { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } });
      return new Response(`${started}\n\n${failure}`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    if (turn.kind === 'hang') {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) reject(abortError());
        signal?.addEventListener('abort', () => reject(abortError()), { once: true });
      });
    }
    await turn.before?.();
    return new Response(messageEvents(turn, served, model), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };

  return {
    client: new Anthropic({ apiKey: 'test-key', authToken: null, maxRetries: 0, fetch: fakeFetch }),
    requests,
    headers,
    remaining: () => turns.length,
  };
}
