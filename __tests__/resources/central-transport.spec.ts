import {
  CENTRAL_REQUEST_TIMEOUT_MS,
  type CentralFetch,
  createCentralTransport,
} from '@desk/resources/central-transport.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const TOKEN = `dsk_${'Zq9'.repeat(14)}Z`;
const SETTINGS = { baseUrl: 'https://errors.example.test', token: TOKEN, version: '1.117.0' };
const OkSchema = z.object({ ok: z.boolean() });

type Recorded = { url: URL; init: RequestInit };

function scripted(respond: (url: URL, init: RequestInit) => Response | Promise<Response>) {
  const calls: Recorded[] = [];
  const fetch: CentralFetch = async (url, init) => {
    const parsed = new URL(url);
    calls.push({ url: parsed, init });
    return respond(parsed, init);
  };
  return { fetch, calls };
}

function headersOf(call: Recorded | undefined): Headers {
  return new Headers(call?.init.headers);
}

describe('central transport request', () => {
  test.concurrent(
    'posts JSON to the path under the origin with the bearer token and the collector user agent',
    async () => {
      const http = scripted(() => Response.json({ ok: true }));

      await createCentralTransport(SETTINGS, http.fetch).post('/api/ingest/heartbeat', { a: 1 }, OkSchema);

      const [call] = http.calls;
      expect(call?.url.href).toBe('https://errors.example.test/api/ingest/heartbeat');
      expect(call?.init.method).toBe('POST');
      expect(call?.init.body).toBe('{"a":1}');
      const headers = headersOf(call);
      expect(headers.get('authorization')).toBe(`Bearer ${TOKEN}`);
      expect(headers.get('user-agent')).toBe('desk-collector/1.117.0');
      expect(headers.get('content-type')).toBe('application/json');
    },
  );

  test.concurrent('an origin with or without a trailing slash reaches the same URL', async () => {
    const http = scripted(() => Response.json({ ok: true }));

    await createCentralTransport({ ...SETTINGS, baseUrl: 'http://localhost:3600/' }, http.fetch).post(
      '/x',
      {},
      OkSchema,
    );
    await createCentralTransport({ ...SETTINGS, baseUrl: 'http://localhost:3600' }, http.fetch).post(
      '/x',
      {},
      OkSchema,
    );

    expect(http.calls.map((call) => call.url.href)).toEqual(['http://localhost:3600/x', 'http://localhost:3600/x']);
  });

  test.concurrent(
    'never follows a redirect: the fetch is told to hand it back, and a hand-back is not followed',
    async () => {
      const http = scripted(
        () =>
          new Response(null, {
            status: 307,
            headers: { location: 'https://elsewhere.example.test/api/ingest/events' },
          }),
      );

      const result = await createCentralTransport(SETTINGS, http.fetch).post(
        '/api/ingest/events',
        { events: [] },
        OkSchema,
      );

      expect(http.calls).toHaveLength(1);
      expect(http.calls[0]?.init.redirect).toBe('manual');
      expect(result).toEqual({ status: 'response', httpStatus: 307, data: null });
    },
  );

  test.concurrent('the request timeout is 30 seconds', () => {
    expect(CENTRAL_REQUEST_TIMEOUT_MS).toBe(30_000);
  });
});

describe('central transport result', () => {
  test.concurrent('hands back the status and the body checked against the schema', async () => {
    const http = scripted(() => Response.json({ ok: true, extra: 'dropped' }, { status: 207 }));

    expect(await createCentralTransport(SETTINGS, http.fetch).post('/x', {}, OkSchema)).toEqual({
      status: 'response',
      httpStatus: 207,
      data: { ok: true },
    });
  });

  test.concurrent.each([
    ['text', () => new Response('<html>Bad gateway</html>', { status: 502 })],
    ['JSON of another shape', () => Response.json({ error: 'nope' }, { status: 409 })],
    ['an empty body', () => new Response(null, { status: 413 })],
  ])('a body that is %s gives no data and keeps the status', async (_label, respond) => {
    const result = await createCentralTransport(SETTINGS, scripted(respond).fetch).post('/x', {}, OkSchema);

    expect(result).toMatchObject({ status: 'response', data: null });
    expect(result.status === 'response' ? result.httpStatus : 0).toBeGreaterThanOrEqual(400);
  });

  test.concurrent('a thrown timeout is a timeout and any other throw is a network error', async () => {
    const timedOut = scripted(() => {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    });
    const aborted = scripted(() => {
      throw new DOMException('aborted', 'AbortError');
    });
    const refused = scripted(() => {
      throw new TypeError(`fetch failed: connect ECONNREFUSED while sending Bearer ${TOKEN}`);
    });

    expect(await createCentralTransport(SETTINGS, timedOut.fetch).post('/x', {}, OkSchema)).toEqual({
      status: 'failed',
      reason: 'timeout',
    });
    expect(await createCentralTransport(SETTINGS, aborted.fetch).post('/x', {}, OkSchema)).toEqual({
      status: 'failed',
      reason: 'timeout',
    });
    expect(await createCentralTransport(SETTINGS, refused.fetch).post('/x', {}, OkSchema)).toEqual({
      status: 'failed',
      reason: 'network_error',
    });
  });

  test.concurrent('a body that times out while it is read is a timeout', async () => {
    const response = new Response('{"ok":true}');
    Object.defineProperty(response, 'text', {
      value: async () => {
        throw new DOMException('The operation timed out.', 'TimeoutError');
      },
    });

    expect(await createCentralTransport(SETTINGS, scripted(() => response).fetch).post('/x', {}, OkSchema)).toEqual({
      status: 'failed',
      reason: 'timeout',
    });
  });

  test.concurrent('neither the token, an error message nor a response body is ever in a result', async () => {
    const echoing = scripted(() => Response.json({ error: `bad token ${TOKEN}`, ok: false }, { status: 401 }));
    const throwing = scripted(() => {
      throw new Error(`socket hang up (Authorization: Bearer ${TOKEN})`);
    });
    const results = [
      await createCentralTransport(SETTINGS, echoing.fetch).post('/x', {}, OkSchema),
      await createCentralTransport(SETTINGS, throwing.fetch).post('/x', {}, OkSchema),
    ];

    expect(JSON.stringify(results)).not.toContain(TOKEN);
    expect(JSON.stringify(results)).not.toContain('socket');
    expect(JSON.stringify(results)).not.toContain('bad token');
  });
});
