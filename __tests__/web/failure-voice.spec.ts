import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import { type ApiError, createApiClient, type FetchLike } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { staleSentence } from '@web/settings-save-model.ts';
import { describe, expect, test } from 'vitest';

function client(fetch: FetchLike, patienceMs?: number) {
  return createApiClient({
    fetch,
    onUnauthorized: () => undefined,
    ...(patienceMs === undefined ? {} : { patienceMs }),
  });
}

const answering =
  (status: number, body: string): FetchLike =>
  async () =>
    new Response(body, { status });

const hanging: FetchLike = (_path, init) =>
  new Promise((_resolve, reject) =>
    init.signal?.addEventListener('abort', () => reject(new DOMException('given up', 'AbortError'))),
  );

describe('what a proxy answers while the desk is down', () => {
  test.concurrent.each([502, 503, 504])('%i with a page of its own is no answer at all', async (status) => {
    const answer = await client(answering(status, '<html>Bad gateway</html>')).workflow();
    const empty = await client(answering(status, '')).workflow();

    expect(answer).toEqual({ ok: false, error: { kind: 'network' } });
    expect(empty).toEqual({ ok: false, error: { kind: 'network' } });
  });

  test.concurrent('a refusal of the desk itself with such a status keeps its code', async () => {
    const answer = await client(answering(503, '{"error":"attachments_disabled"}')).listAttachments('SHOP-1');

    expect(answer).toEqual({ ok: false, error: { kind: 'request_failed', status: 503, code: 'attachments_disabled' } });
  });
});

describe('a desk that says nothing', () => {
  test.concurrent('a read gives up and counts as no answer', async () => {
    expect(await client(hanging, 30).workflow()).toEqual({ ok: false, error: { kind: 'network' } });
    expect(await client(hanging, 30).readAttachment('SHOP-1', 'a-1')).toEqual({
      ok: false,
      error: { kind: 'network' },
    });
  });

  test.concurrent('a write keeps waiting', async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const api = client(async (_path, init) => {
      signals.push(init.signal);
      return new Response(JSON.stringify({ queued: true }), { status: 200 });
    }, 30);

    await api.analyseTicket('SHOP-1');
    await api.muteTicket('SHOP-1', true);

    expect(signals).toEqual([undefined, undefined]);
  });

  test.concurrent('a read that answered is not given up while its body is still coming', async () => {
    const slowFile: FetchLike = async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            setTimeout(() => {
              controller.enqueue(new Uint8Array([1, 2]));
              controller.close();
            }, 80);
          },
        }),
      );

    expect(await client(slowFile, 30).readAttachment('SHOP-1', 'a-1')).toEqual({
      ok: true,
      data: new Uint8Array([1, 2]),
    });
  });
});

const failed = (status: number, code: string): ApiError => ({ kind: 'request_failed', status, code });

describe('why something did not work', () => {
  test.concurrent('one sentence for being signed out, and else what every page says', () => {
    expect(describeApiError({ kind: 'unauthorized' })).toBe('You are signed out.');
    expect(describeApiError({ kind: 'network' })).toBe('The desk does not answer.');
    expect(describeApiError(failed(403, 'force_not_permitted'))).toBe('Only admins move against the workflow.');
    expect(describeApiError(failed(500, 'internal'))).toBe('The desk made a mistake. Try again.');
  });

  test.concurrent('on an open page: since when, and what, and nothing about signing out', () => {
    const at = new Date(2026, 10, 13, 23, 23).toISOString();
    const now = new Date(2026, 10, 13, 23, 40).toISOString();

    expect(staleSentence({ kind: 'network' }, at, now)).toBe('As of 23:23. The desk does not answer.');
    const refused = failed(403, 'force_not_permitted');
    expect(staleSentence(refused, at, now)).toBe('As of 23:23. Only admins move against the workflow.');
    expect(staleSentence({ kind: 'unauthorized' }, at, now)).toBeNull();
    expect(brokenVoice(staleSentence({ kind: 'network' }, at, now) ?? '')).toEqual([]);
  });
});
