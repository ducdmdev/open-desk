import { createVictoriaHttp, type VictoriaFetch } from '@desk/resources/victoria-http.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { createScope } from '@pumped-fn/lite';
import { fixtureVictoria } from '@tests/fixtures/victoria.ts';
import { describe, expect, test } from 'vitest';

type Recorded = { url: URL; init: RequestInit };

function scripted(respond: (url: URL) => Response | Promise<Response>): { fetch: VictoriaFetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      const parsed = new URL(url);
      calls.push({ url: parsed, init });
      return respond(parsed);
    },
  };
}

const LOGS_INPUT = {
  baseUrl: 'http://victoria-logs:9428/',
  query: 'service.name:in("shop-backend") (level:in(error,fatal))',
  start: '2026-11-13T07:58:00Z',
  end: '2026-11-13T08:00:00Z',
  limit: 1000,
};

const TRACES_INPUT = {
  baseUrl: 'http://victoria-traces:10428',
  service: 'shop-backend',
  environment: 'development',
  startUs: 1_794_556_680_000_000,
  endUs: 1_794_556_800_000_000,
  limit: 200,
};

const TRACE_ID = 'a7b075da57a033992b06e14d97f08391';

const TRACE = {
  traceID: TRACE_ID,
  processes: { p1: { serviceName: 'shop-backend', tags: [] } },
  warnings: null,
  spans: [
    {
      traceID: TRACE_ID,
      spanID: '542189589832b287',
      operationName: 'flow.realtime-get',
      references: [],
      startTime: 1_794_556_700_000_000,
      duration: 29105,
      tags: [{ key: 'error', type: 'string', value: 'true' }],
      logs: [],
      processID: 'p1',
      warnings: null,
    },
  ],
};

const SEARCH_INPUT = {
  baseUrl: 'http://victoria-traces:10428',
  service: 'shop-backend',
  operation: null,
  tags: {},
  startUs: 1_794_556_680_000_000,
  endUs: 1_794_556_800_000_000,
  limit: 20,
  minDurationUs: null,
};

describe('victoriaHttp.queryLogs', () => {
  test.concurrent(
    'issues a sorted, offset, limited LogsQL query over [start, end) and parses NDJSON rows',
    async () => {
      const http = scripted(
        () =>
          new Response(
            ['{"_time":"2026-11-13T07:59:00Z","_msg":"a"}', '', '{"_time":"2026-11-13T07:59:01Z"}', ''].join('\n'),
          ),
      );
      const result = await createVictoriaHttp(http.fetch).queryLogs({ ...LOGS_INPUT, offset: 3 });

      expect(result).toEqual({
        status: 'ok',
        data: [{ _time: '2026-11-13T07:59:00Z', _msg: 'a' }, { _time: '2026-11-13T07:59:01Z' }],
      });
      const [call] = http.calls;
      expect(call?.url.origin + (call?.url.pathname ?? '')).toBe('http://victoria-logs:9428/select/logsql/query');
      expect(call?.url.searchParams.get('query')).toBe(
        `${LOGS_INPUT.query} | sort by (_time, _stream_id, _msg) offset 3 limit 1000`,
      );
      expect(call?.url.searchParams.get('start')).toBe('2026-11-13T07:58:00Z');
      expect(call?.url.searchParams.get('end')).toBe('2026-11-13T08:00:00Z');
    },
  );

  test.concurrent('sorts newest first when asked for descending order', async () => {
    const http = scripted(() => new Response(''));
    await createVictoriaHttp(http.fetch).queryLogs({ ...LOGS_INPUT, offset: 0, order: 'desc' });
    expect(http.calls[0]?.url.searchParams.get('query')).toBe(
      `${LOGS_INPUT.query} | sort by (_time, _stream_id, _msg) desc offset 0 limit 1000`,
    );
  });

  test.concurrent('an empty body is an empty result', async () => {
    const empty = createVictoriaHttp(scripted(() => new Response('')).fetch);
    expect(await empty.queryLogs({ ...LOGS_INPUT, offset: 0 })).toEqual({ status: 'ok', data: [] });
  });

  test.concurrent.each([
    ['an HTML page served with 200', '<html><body>login</body></html>'],
    ['a truncated last row', '{"_time":"2026-11-13T07:59:00Z","_msg":"a"}\n{"_time":"2026-11-13T07:59:0'],
    ['a row that is not an object', '{"_time":"2026-11-13T07:59:00Z"}\n42\n'],
  ])('reports %s as an invalid response instead of an empty window', async (_label, body) => {
    const http = createVictoriaHttp(scripted(() => new Response(body)).fetch);
    expect(await http.queryLogs({ ...LOGS_INPUT, offset: 0 })).toEqual({
      status: 'error',
      code: 'invalid_response',
      httpStatus: 200,
    });
  });

  test.concurrent('maps HTTP and network failures to codes without the response body', async () => {
    const failing = createVictoriaHttp(scripted(() => new Response('secret body', { status: 502 })).fetch);
    expect(await failing.queryLogs({ ...LOGS_INPUT, offset: 0 })).toEqual({
      status: 'error',
      code: 'http_error',
      httpStatus: 502,
    });

    const unreachable = createVictoriaHttp(async () => {
      throw new TypeError('fetch failed');
    });
    expect(await unreachable.queryLogs({ ...LOGS_INPUT, offset: 0 })).toEqual({
      status: 'error',
      code: 'network_error',
      httpStatus: null,
    });
  });
});

describe('victoriaHttp.queryErroredTraces', () => {
  test.concurrent(
    'asks the Jaeger API for errored traces of one service in one environment, in microseconds',
    async () => {
      const http = scripted(() => Response.json({ data: [TRACE], errors: null, limit: 0, offset: 0, total: 1 }));
      const result = await createVictoriaHttp(http.fetch).queryErroredTraces(TRACES_INPUT);

      if (result.status !== 'ok') throw new Error(`expected ok, got ${result.code}`);
      expect(result.data).toHaveLength(1);
      expect(result.data[0]?.spans[0]?.startTime).toBe(1_794_556_700_000_000);
      const url = http.calls[0]?.url;
      expect(url?.pathname).toBe('/select/jaeger/api/traces');
      expect(Object.fromEntries(url?.searchParams ?? [])).toEqual({
        service: 'shop-backend',
        tags: '{"error":"true","resource_attr:deployment.environment":"development"}',
        start: '1794556680000000',
        end: '1794556800000000',
        limit: '200',
      });
    },
  );

  test.concurrent('omits the environment tag when the error source has none', async () => {
    const http = scripted(() => Response.json({ data: [], errors: null }));
    await createVictoriaHttp(http.fetch).queryErroredTraces({ ...TRACES_INPUT, environment: null });
    expect(http.calls[0]?.url.searchParams.get('tags')).toBe('{"error":"true"}');
  });

  test.concurrent('treats a malformed body or a reported Jaeger error as an invalid response', async () => {
    const garbage = createVictoriaHttp(scripted(() => new Response('<html>')).fetch);
    expect(await garbage.queryErroredTraces(TRACES_INPUT)).toEqual({
      status: 'error',
      code: 'invalid_response',
      httpStatus: 200,
    });
    const reported = createVictoriaHttp(
      scripted(() => Response.json({ data: null, errors: [{ code: 400, msg: 'bad tags' }] })).fetch,
    );
    expect(await reported.queryErroredTraces(TRACES_INPUT)).toEqual({
      status: 'error',
      code: 'invalid_response',
      httpStatus: 200,
    });
    const empty = createVictoriaHttp(scripted(() => Response.json({ data: null, errors: null })).fetch);
    expect(await empty.queryErroredTraces(TRACES_INPUT)).toEqual({ status: 'ok', data: [] });
  });

  test.concurrent('treats a JSON object without a data field as an invalid response', async () => {
    const upstream = createVictoriaHttp(scripted(() => Response.json({ message: 'upstream error' })).fetch);
    expect(await upstream.queryErroredTraces(TRACES_INPUT)).toEqual({
      status: 'error',
      code: 'invalid_response',
      httpStatus: 200,
    });
  });
});

describe('victoriaHttp.searchTraces', () => {
  test.concurrent('sends the operation, the tag filter and the minimum duration in microseconds', async () => {
    const http = scripted(() => Response.json({ data: [TRACE], errors: null }));
    const result = await createVictoriaHttp(http.fetch).searchTraces({
      ...SEARCH_INPUT,
      operation: 'flow.realtime-get',
      tags: { 'http.route': '/api/realtime' },
      minDurationUs: 250_000,
    });

    if (result.status !== 'ok') throw new Error(`expected ok, got ${result.code}`);
    expect(result.data.map((trace) => trace.traceID)).toEqual([TRACE_ID]);
    const url = http.calls[0]?.url;
    expect(url?.pathname).toBe('/select/jaeger/api/traces');
    expect(Object.fromEntries(url?.searchParams ?? [])).toEqual({
      service: 'shop-backend',
      operation: 'flow.realtime-get',
      tags: '{"http.route":"/api/realtime"}',
      start: '1794556680000000',
      end: '1794556800000000',
      limit: '20',
      minDuration: '250000us',
    });
  });

  test.concurrent('leaves out the operation, the tags and the minimum duration when there are none', async () => {
    const http = scripted(() => Response.json({ data: null, errors: null }));
    const result = await createVictoriaHttp(http.fetch).searchTraces(SEARCH_INPUT);

    expect(result).toEqual({ status: 'ok', data: [] });
    expect(Object.fromEntries(http.calls[0]?.url.searchParams ?? [])).toEqual({
      service: 'shop-backend',
      start: '1794556680000000',
      end: '1794556800000000',
      limit: '20',
    });
  });
});

describe('victoriaHttp.listServices', () => {
  test.concurrent('asks the Jaeger service list and answers its names', async () => {
    const http = scripted(() => new Response(JSON.stringify({ data: ['shop-backend', 'kiosk'], errors: null })));
    const victoria = createVictoriaHttp(http.fetch);

    const result = await victoria.listServices({ baseUrl: 'http://victoria-traces:10428' });

    expect(result).toEqual({ status: 'ok', data: ['shop-backend', 'kiosk'] });
    expect(http.calls.map((call) => call.url.toString())).toEqual([
      'http://victoria-traces:10428/select/jaeger/api/services',
    ]);
  });

  test.concurrent('answers no name for an empty store and refuses an answer it cannot read', async () => {
    const answer = async (body: string, status = 200) =>
      createVictoriaHttp(scripted(() => new Response(body, { status })).fetch).listServices({
        baseUrl: 'http://victoria-traces:10428',
      });

    expect(await answer(JSON.stringify({ data: null, errors: null }))).toEqual({ status: 'ok', data: [] });
    expect(await answer(JSON.stringify({ data: [], errors: [{ msg: 'broken' }] }))).toEqual({
      status: 'error',
      code: 'invalid_response',
      httpStatus: 200,
    });
    expect(await answer('not json')).toEqual({ status: 'error', code: 'invalid_response', httpStatus: 200 });
    expect(await answer('', 503)).toEqual({ status: 'error', code: 'http_error', httpStatus: 503 });
  });
});

describe('victoriaHttp.getTrace', () => {
  const baseUrl = 'http://victoria-traces:10428';

  test.concurrent('fetches one trace by id and parses its spans', async () => {
    const http = scripted(() => Response.json({ data: [TRACE], total: 1, limit: 0, offset: 0, errors: null }));
    const result = await createVictoriaHttp(http.fetch).getTrace({ baseUrl, traceId: TRACE_ID });

    if (result.status !== 'ok') throw new Error(`expected ok, got ${result.code}`);
    expect(result.data?.traceID).toBe(TRACE_ID);
    expect(result.data?.spans.map((span) => span.operationName)).toEqual(['flow.realtime-get']);
    expect(http.calls[0]?.url.toString()).toBe(`${baseUrl}/select/jaeger/api/traces/${TRACE_ID}`);
    expect(http.calls[0]?.url.search).toBe('');
  });

  test.concurrent('puts the trace id into the path as one encoded segment', async () => {
    const http = scripted(() => Response.json({ data: [], errors: null }));
    await createVictoriaHttp(http.fetch).getTrace({ baseUrl, traceId: '../logsql/query?x=1#frag' });

    expect(http.calls[0]?.url.pathname).toBe('/select/jaeger/api/traces/..%2Flogsql%2Fquery%3Fx%3D1%23frag');
    expect(http.calls[0]?.url.search).toBe('');
  });

  test.concurrent('answers null for a trace Victoria does not have', async () => {
    const notFound = createVictoriaHttp(
      scripted(() => Response.json({ data: null, errors: [{ code: 404, msg: 'trace not found' }] }, { status: 404 }))
        .fetch,
    );
    expect(await notFound.getTrace({ baseUrl, traceId: TRACE_ID })).toEqual({ status: 'ok', data: null });

    const empty = createVictoriaHttp(scripted(() => Response.json({ data: [], errors: null })).fetch);
    expect(await empty.getTrace({ baseUrl, traceId: TRACE_ID })).toEqual({ status: 'ok', data: null });

    const nullData = createVictoriaHttp(scripted(() => Response.json({ data: null, errors: null })).fetch);
    expect(await nullData.getTrace({ baseUrl, traceId: TRACE_ID })).toEqual({ status: 'ok', data: null });
  });

  test.concurrent('keeps every other failure a failure, not a missing trace', async () => {
    const failing = createVictoriaHttp(scripted(() => new Response('secret body', { status: 502 })).fetch);
    expect(await failing.getTrace({ baseUrl, traceId: TRACE_ID })).toEqual({
      status: 'error',
      code: 'http_error',
      httpStatus: 502,
    });

    const html = createVictoriaHttp(scripted(() => new Response('<html>login</html>')).fetch);
    expect(await html.getTrace({ baseUrl, traceId: TRACE_ID })).toEqual({
      status: 'error',
      code: 'invalid_response',
      httpStatus: 200,
    });

    const reported = createVictoriaHttp(
      scripted(() => Response.json({ data: null, errors: [{ code: 500, msg: 'storage down' }] })).fetch,
    );
    expect(await reported.getTrace({ baseUrl, traceId: TRACE_ID })).toEqual({
      status: 'error',
      code: 'invalid_response',
      httpStatus: 200,
    });

    const unreachable = createVictoriaHttp(async () => {
      throw new TypeError('fetch failed');
    });
    expect(await unreachable.getTrace({ baseUrl, traceId: TRACE_ID })).toEqual({
      status: 'error',
      code: 'network_error',
      httpStatus: null,
    });
  });
});

describe('victoriaHttp against the fake Victoria', () => {
  const baseUrl = 'http://victoria-traces.test';
  const WIDE = { startUs: 0, endUs: 2_000_000_000_000_000, limit: 20 };
  const DEVELOPMENT = { 'resource_attr:deployment.environment': 'development' };

  test.concurrent('serves one fixture trace by id and answers null for an unknown id', async () => {
    const { fake, victoria } = fixtureVictoria(await createScope().resolve(dateUtility));
    const found = await victoria.getTrace({ baseUrl, traceId: 'b8c186eb68b144aa3c17f25ea8019402' });
    const missing = await victoria.getTrace({ baseUrl, traceId: 'ffffffffffffffffffffffffffffffff' });

    if (found.status !== 'ok') throw new Error(`expected ok, got ${found.code}`);
    expect(found.data?.spans.map((span) => span.operationName)).toEqual([
      'action.order.add-note',
      'model.order.add-note',
      'flow.orders-add-note',
    ]);
    expect(missing).toEqual({ status: 'ok', data: null });
    expect(fake.requests.map((request) => request.params.traceId)).toEqual([
      'b8c186eb68b144aa3c17f25ea8019402',
      'ffffffffffffffffffffffffffffffff',
    ]);
  });

  test.concurrent('narrows a search to the spans of one service by operation and minimum duration', async () => {
    const { victoria } = fixtureVictoria(await createScope().resolve(dateUtility));
    const search = async (overrides: { operation?: string; minDurationUs?: number; tags?: Record<string, string> }) => {
      const result = await victoria.searchTraces({
        baseUrl,
        service: 'shop-backend',
        operation: overrides.operation ?? null,
        tags: overrides.tags ?? DEVELOPMENT,
        minDurationUs: overrides.minDurationUs ?? null,
        ...WIDE,
      });
      if (result.status !== 'ok') throw new Error(`expected ok, got ${result.code}`);
      return result.data.map((trace) => trace.traceID);
    };

    expect(await search({ operation: 'flow.ok-flow' })).toEqual(['e1f4b91e9be477dd6f4a2581db342735']);
    expect(await search({ minDurationUs: 20_000 })).toEqual(['a7b075da57a033992b06e14d97f08391']);
    expect(await search({ operation: 'action.order.add-note' })).toEqual([]);
    expect(await search({ tags: { ...DEVELOPMENT, error: 'true' }, operation: 'flow.ok-flow' })).toEqual([]);
  });

  test.concurrent('answers the logs query newest first when it asks for descending order', async () => {
    const { victoria } = fixtureVictoria(await createScope().resolve(dateUtility));
    const read = async (order: 'asc' | 'desc') => {
      const result = await victoria.queryLogs({
        baseUrl: 'http://victoria-logs.test',
        query: 'service.name:in("shop-backend","shop-frontend","shop-worker") deployment.environment:="development"',
        start: '2026-11-13T07:00:00Z',
        end: '2026-11-13T09:00:00Z',
        offset: 0,
        limit: 100,
        order,
      });
      if (result.status !== 'ok') throw new Error(`expected ok, got ${result.code}`);
      return result.data.map((record) => record._time);
    };

    const ascending = await read('asc');
    expect(ascending[0]).toBe('2026-11-13T08:00:00.123456789Z');
    expect(ascending).toHaveLength(5);
    expect(await read('desc')).toEqual([...ascending].reverse());
  });
});
