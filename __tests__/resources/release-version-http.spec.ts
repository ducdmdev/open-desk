import {
  createReleaseVersionHttp,
  RELEASE_VERSION_MAX_BYTES,
  RELEASE_VERSION_TIMEOUT_MS,
  type ReleaseVersionFetch,
} from '@desk/resources/release-version-http.ts';
import { describe, expect, test } from 'vitest';

const URL_UNDER_TEST = 'https://dev.example.test/version.json';
const CONFIG_URL = 'https://dev.example.test/api/config';
const ROUTE_URL = 'https://dev.example.test/release-version';

type Recorded = { url: string; init: RequestInit };

function scripted(respond: (init: RequestInit) => Response | Promise<Response>) {
  const calls: Recorded[] = [];
  const fetch: ReleaseVersionFetch = async (url, init) => {
    calls.push({ url, init });
    return respond(init);
  };
  return { fetch, calls };
}

async function read(response: () => Response | Promise<Response>, field = 'appVersion') {
  const http = scripted(response);
  const result = await createReleaseVersionHttp(http.fetch).read({ url: URL_UNDER_TEST, field });
  return { result, calls: http.calls };
}

function failing(error: unknown): ReleaseVersionFetch {
  return async () => {
    throw error;
  };
}

describe('releaseVersionHttp request', () => {
  test.concurrent('is a plain GET that never follows a redirect and carries no credentials', async () => {
    const { calls } = await read(() => Response.json({ appVersion: '1.116.0' }));

    const [call] = calls;
    expect(call?.url).toBe(URL_UNDER_TEST);
    expect(call?.init.method).toBe('GET');
    expect(call?.init.redirect).toBe('manual');
    expect(call?.init.credentials).toBe('omit');
    const headers = new Headers(call?.init.headers);
    expect(headers.get('accept')).toBe('application/json');
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has('cookie')).toBe(false);
    expect(RELEASE_VERSION_TIMEOUT_MS).toBe(10_000);
  });
});

describe('releaseVersionHttp result', () => {
  test.concurrent('reads the configured field and normalises a leading v', async () => {
    expect((await read(() => Response.json({ appVersion: '1.116.0' }))).result).toEqual({
      kind: 'version',
      version: '1.116.0',
    });
    expect((await read(() => Response.json({ version: 'v2.0.13', appVersion: '9.9.9' }), 'version')).result).toEqual({
      kind: 'version',
      version: '2.0.13',
    });
  });

  test.concurrent.each(['development', 'local', '1.116', '1.116.0-rc.1', '01.2.3', '1.2.3.4', 'v', '1.2.1234567'])(
    'answers other/not_a_version for a field that is not a plain version: %s',
    async (value) => {
      expect((await read(() => Response.json({ appVersion: value }))).result).toEqual({
        kind: 'other',
        code: 'not_a_version',
      });
    },
  );

  test.concurrent.each([
    ['an absent field', { other: '1.0.0' }, false, ['other']],
    ['a null field', { appVersion: null }, true, []],
    ['a numeric field', { appVersion: 1.116, commit: 'abc' }, true, ['commit']],
    ['an empty field', { appVersion: '  ' }, true, []],
    ['a body that is a list', ['1.0.0'], false, []],
    ['a body that is a string', '1.0.0', false, []],
  ])(
    'answers unreachable/field_missing for %s, with the field and the other fields',
    async (_name, body, present, found) => {
      expect((await read(() => Response.json(body))).result).toEqual({
        kind: 'unreachable',
        code: 'field_missing',
        missing: { field: 'appVersion', present, found, more: false },
      });
    },
  );

  test.concurrent.each([
    ['more than 5', { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6 }, ['a', 'b', 'c', 'd', 'e']],
    ['keys that are no names', { 'anna@acme.example': 1, 'two words': 2, 4915112345678: 3, build_no: 4 }, ['build_no']],
    ['a name that is too long', { [`k${'e'.repeat(64)}`]: 1, version: '1.0.0' }, ['version']],
  ])('lists only up to 5 names of the answer, and says that there are more: %s', async (_name, body, found) => {
    expect((await read(() => Response.json(body))).result).toMatchObject({
      missing: { field: 'appVersion', present: false, found, more: true },
    });
  });

  test.concurrent('answers unreachable/not_json for a body that is not JSON', async () => {
    expect((await read(() => new Response('<html>maintenance</html>'))).result).toEqual({
      kind: 'unreachable',
      code: 'not_json',
    });
    expect((await read(() => new Response(''))).result).toEqual({ kind: 'unreachable', code: 'not_json' });
  });

  test.concurrent.each([404, 500, 502, 301, 302])(
    'answers unreachable/http_%i for a non-2xx answer',
    async (status) => {
      expect((await read(() => new Response('x', { status }))).result).toEqual({
        kind: 'unreachable',
        code: `http_${status}`,
      });
    },
  );

  test.concurrent('answers unreachable/timeout when the request timed out or was aborted', async () => {
    for (const name of ['TimeoutError', 'AbortError']) {
      const result = await createReleaseVersionHttp(failing(new DOMException('slow', name))).read({
        url: URL_UNDER_TEST,
        field: 'appVersion',
      });
      expect(result).toEqual({ kind: 'unreachable', code: 'timeout' });
    }
  });

  test.concurrent('answers unreachable/network for any other failure and never throws', async () => {
    for (const error of [new TypeError('fetch failed'), 'refused', null]) {
      const result = await createReleaseVersionHttp(failing(error)).read({
        url: URL_UNDER_TEST,
        field: 'appVersion',
      });
      expect(result).toEqual({ kind: 'unreachable', code: 'network' });
    }
  });

  test.concurrent('answers unreachable/timeout when the time runs out while the body is read', async () => {
    const stalled = new ReadableStream<Uint8Array>({
      pull: () => {
        throw new DOMException('slow body', 'TimeoutError');
      },
    });

    expect((await read(() => new Response(stalled))).result).toEqual({ kind: 'unreachable', code: 'timeout' });
  });

  test.concurrent('answers unreachable/network when the body stream breaks', async () => {
    const broken = new ReadableStream<Uint8Array>({
      pull: () => {
        throw new Error('connection reset');
      },
    });

    expect((await read(() => new Response(broken))).result).toEqual({ kind: 'unreachable', code: 'network' });
  });
});

describe('releaseVersionHttp size cap', () => {
  test.concurrent('refuses a declared length over the cap without reading the body', async () => {
    const response = () =>
      new Response('{"appVersion":"1.0.0"}', {
        headers: { 'content-length': String(RELEASE_VERSION_MAX_BYTES + 1) },
      });

    expect((await read(response)).result).toEqual({ kind: 'unreachable', code: 'too_large' });
  });

  test.concurrent('stops reading a body that streams past the cap', async () => {
    const chunk = new Uint8Array(RELEASE_VERSION_MAX_BYTES / 4).fill(32);
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        pulled += 1;
        controller.enqueue(chunk);
      },
    });

    const { result } = await read(() => new Response(endless));

    expect(result).toEqual({ kind: 'unreachable', code: 'too_large' });
    expect(pulled).toBeLessThanOrEqual(7);
  });

  test.concurrent('accepts a body exactly at the cap', async () => {
    const padding = ' '.repeat(RELEASE_VERSION_MAX_BYTES - '{"appVersion":"1.0.0"}'.length);

    expect((await read(() => new Response(`{"appVersion":"1.0.0"}${padding}`))).result).toEqual({
      kind: 'version',
      version: '1.0.0',
    });
  });
});

function routed(answers: Record<string, () => Response | Promise<Response>>) {
  const calls: string[] = [];
  const fetch: ReleaseVersionFetch = async (url) => {
    calls.push(url);
    const answer = answers[url];
    if (answer === undefined) throw new TypeError(`no answer for ${url}`);
    return answer();
  };
  return { http: createReleaseVersionHttp(fetch), calls };
}

const document = (frontend: unknown, backend: unknown) => () =>
  Response.json({ frontend: { version: frontend }, backend });
const spa = () =>
  new Response('<!doctype html><html></html>', {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' },
  });
const config = (appVersion: string) => () => Response.json({ appVersion, natsWsUrl: 'wss://x' });

describe('releaseVersionHttp reads /release-version first when the version URL is <app>/api/config', () => {
  test.concurrent(
    'a frontend and a backend on one version are that version, and /api/config is not asked',
    async () => {
      const { http, calls } = routed({
        [ROUTE_URL]: document('1.130.0', { version: '1.130.0', status: 'ok' }),
        [CONFIG_URL]: config('9.9.9'),
      });

      expect(await http.read({ url: CONFIG_URL, field: 'appVersion' })).toEqual({
        kind: 'version',
        version: '1.130.0',
        reported: { frontend: '1.130.0', backend: '1.130.0' },
      });
      expect(calls).toEqual([ROUTE_URL]);
    },
  );

  test.concurrent('the route is built beside the config URL, under a path prefix and without its query', async () => {
    const { http, calls } = routed({
      'https://dev.example.test/desk/release-version': document('1.130.0', { version: 'v1.130.0', status: 'ok' }),
    });

    const read = await http.read({ url: 'https://dev.example.test/desk/api/config/?x=1#top', field: 'appVersion' });

    expect(read).toEqual({
      kind: 'version',
      version: '1.130.0',
      reported: { frontend: '1.130.0', backend: '1.130.0' },
    });
    expect(calls).toEqual(['https://dev.example.test/desk/release-version']);
  });

  test.concurrent.each([
    ['unreachable', { version: null, status: 'unreachable' }, 'backend_unreachable', null],
    ['unconfigured', { version: null, status: 'unconfigured' }, 'backend_unconfigured', null],
    [
      'ok with another version (a frontend-only rollout)',
      { version: '1.129.0', status: 'ok' },
      'backend_differs',
      '1.129.0',
    ],
    ['ok with a version that is not x.y.z', { version: 'local', status: 'ok' }, 'backend_not_a_version', null],
    ['ok with no version', { version: null, status: 'ok' }, 'backend_not_a_version', null],
  ])('a backend that is %s is not a confirmed version: other/%s', async (_label, backend, code, reportedBackend) => {
    const { http } = routed({ [ROUTE_URL]: document('1.130.0', backend) });

    expect(await http.read({ url: CONFIG_URL, field: 'appVersion' })).toEqual({
      kind: 'other',
      code,
      reported: { frontend: '1.130.0', backend: reportedBackend },
    });
  });

  test.concurrent('a frontend that reports no x.y.z version is not_a_version, whatever the backend says', async () => {
    const { http } = routed({ [ROUTE_URL]: document('local', { version: '1.130.0', status: 'ok' }) });

    expect(await http.read({ url: CONFIG_URL, field: 'appVersion' })).toEqual({
      kind: 'other',
      code: 'not_a_version',
      reported: { frontend: null, backend: '1.130.0' },
    });
  });

  test.concurrent.each([
    ['a 404', () => new Response('missing', { status: 404 })],
    ['its SPA fallback', spa],
    ['a 404 page that is HTML', () => new Response('<html>404</html>', { status: 404 })],
  ])(
    'a frontend before the route answers %s: the version URL is read as before, the frontend alone',
    async (_label, answer) => {
      const { http, calls } = routed({ [ROUTE_URL]: answer, [CONFIG_URL]: config('1.111.0') });

      expect(await http.read({ url: CONFIG_URL, field: 'appVersion' })).toEqual({
        kind: 'version',
        version: '1.111.0',
      });
      expect(calls).toEqual([ROUTE_URL, CONFIG_URL]);
    },
  );

  test.concurrent.each([
    ['a 502', () => new Response('bad gateway', { status: 502 }), 'http_502'],
    ['a redirect', () => new Response(null, { status: 302, headers: { location: '/login' } }), 'http_302'],
    ['text that is neither JSON nor HTML', () => new Response('maintenance'), 'not_json'],
    ['JSON that is not a release version document', () => Response.json({ appVersion: '1.130.0' }), 'field_missing'],
    ['a document without a backend', () => Response.json({ frontend: { version: '1.130.0' } }), 'field_missing'],
    [
      'a body over the cap',
      () => new Response('x', { headers: { 'content-length': String(RELEASE_VERSION_MAX_BYTES + 1) } }),
      'too_large',
    ],
  ])('a route that answers %s is never a reason to read the frontend alone', async (_label, answer, code) => {
    const { http, calls } = routed({ [ROUTE_URL]: answer, [CONFIG_URL]: config('1.130.0') });

    expect(await http.read({ url: CONFIG_URL, field: 'appVersion' })).toMatchObject({ kind: 'unreachable', code });
    expect(calls).toEqual([ROUTE_URL]);
  });

  test.concurrent.each([
    ['frontend', { appVersion: '1.130.0' }, ['appVersion']],
    ['backend', { frontend: { version: '1.130.0' } }, ['frontend']],
  ])('says that the %s of a release version document is missing', async (part, body, found) => {
    const { http } = routed({ [ROUTE_URL]: () => Response.json(body) });

    expect(await http.read({ url: ROUTE_URL, field: 'appVersion' })).toEqual({
      kind: 'unreachable',
      code: 'field_missing',
      missing: { field: part, present: false, found, more: false },
    });
  });

  test.concurrent('a timeout or a connection error on the route is reported as such, with no fall back', async () => {
    const timeout = new DOMException('slow', 'TimeoutError');
    const slow = routed({ [ROUTE_URL]: () => Promise.reject(timeout), [CONFIG_URL]: config('1.130.0') });
    const down = routed({
      [ROUTE_URL]: () => Promise.reject(new TypeError('fetch failed')),
      [CONFIG_URL]: config('1.130.0'),
    });

    expect(await slow.http.read({ url: CONFIG_URL, field: 'appVersion' })).toEqual({
      kind: 'unreachable',
      code: 'timeout',
    });
    expect(await down.http.read({ url: CONFIG_URL, field: 'appVersion' })).toEqual({
      kind: 'unreachable',
      code: 'network',
    });
    expect([...slow.calls, ...down.calls]).toEqual([ROUTE_URL, ROUTE_URL]);
  });

  test.concurrent('a version URL that is the route itself reads the document and never falls back', async () => {
    const confirmed = routed({ [ROUTE_URL]: document('1.130.0', { version: '1.130.0', status: 'ok' }) });
    const old = routed({
      [ROUTE_URL]: () => new Response('missing', { status: 404 }),
      [CONFIG_URL]: config('1.111.0'),
    });

    expect(await confirmed.http.read({ url: ROUTE_URL, field: 'appVersion' })).toEqual({
      kind: 'version',
      version: '1.130.0',
      reported: { frontend: '1.130.0', backend: '1.130.0' },
    });
    expect(await old.http.read({ url: ROUTE_URL, field: 'appVersion' })).toEqual({
      kind: 'unreachable',
      code: 'http_404',
    });
    expect(old.calls).toEqual([ROUTE_URL]);
  });

  test.concurrent(
    'a version URL with another field name or another path is read as it is, the route is not asked',
    async () => {
      const { http, calls } = routed({
        [CONFIG_URL]: () => Response.json({ version: '2.0.0', appVersion: '1.0.0' }),
        'https://dev.example.test/status': () => Response.json({ appVersion: '3.0.0' }),
      });

      expect(await http.read({ url: CONFIG_URL, field: 'version' })).toEqual({ kind: 'version', version: '2.0.0' });
      expect(await http.read({ url: 'https://dev.example.test/status', field: 'appVersion' })).toEqual({
        kind: 'version',
        version: '3.0.0',
      });
      expect(calls).toEqual([CONFIG_URL, 'https://dev.example.test/status']);
    },
  );
});
