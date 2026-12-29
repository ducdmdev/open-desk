import { createHash } from 'node:crypto';
import { type SanitizedErrorEvent, sanitizeErrorEvent } from '@desk/domain/ingest.ts';
import type { StructuredDeps } from '@desk/domain/structured-event.ts';
import { type CentralFetch, createCentralTransport } from '@desk/resources/central-transport.ts';
import { httpSink } from '@desk/scan/http-sink.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope } from '@pumped-fn/lite';
import { type LoggedLine, recordingLog } from '@tests/fixtures/log.ts';
import { structuredDeps } from '@tests/fixtures/structured.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const TOKEN = `dsk_${'Zq9'.repeat(14)}Z`;
const SETTINGS = { baseUrl: 'https://errors.example.test', token: TOKEN, version: '1.117.0' };

const BodySchema = z.object({
  errorSourceKey: z.string(),
  payload: z.string(),
  events: z.array(z.object({ naturalKey: z.string(), message: z.string(), fingerprint: z.string().nullish() })),
});

function event(index: number, message = `message ${index} for <name>`): SanitizedErrorEvent {
  return {
    source: 'logs',
    kind: 'log',
    naturalKey: `key-${index}`,
    rawDigest: 'a'.repeat(64),
    occurredAt: '2026-11-22T10:00:00.000Z',
    service: 'shop-backend',
    serviceVersion: null,
    environment: 'development',
    level: 'error',
    operation: null,
    errorCode: null,
    exceptionType: null,
    failureKind: null,
    setupStep: null,
    message,
    exceptionMessage: null,
    exceptionCause: null,
    stacktrace: null,
    frames: [],
    traceId: null,
    spanId: null,
  };
}

function events(count: number): SanitizedErrorEvent[] {
  return Array.from({ length: count }, (_, index) => event(index));
}

type Reply = Response | Error;
type Sent = {
  errorSourceKey: string;
  payload: string;
  keys: string[];
  messages: string[];
  fingerprints: (string | null)[];
};

function harness(reply: (sent: Sent, call: number) => Reply, structured: StructuredDeps | null = null) {
  const sent: Sent[] = [];
  const refusals: number[] = [];
  const recorded = recordingLog();
  const fetch: CentralFetch = async (_url, init) => {
    const body = BodySchema.parse(JSON.parse(String(init.body)));
    const call = {
      errorSourceKey: body.errorSourceKey,
      payload: body.payload,
      keys: body.events.map((item) => item.naturalKey),
      messages: body.events.map((item) => item.message),
      fingerprints: body.events.map((item) => item.fingerprint ?? null),
    };
    sent.push(call);
    const result = reply(call, sent.length);
    if (result instanceof Error) throw result;
    return result;
  };
  const sink = httpSink({
    transport: createCentralTransport(SETTINGS, fetch),
    ...(structured === null ? ({ payload: 'redacted' } as const) : { payload: 'structured' as const, ...structured }),
    log: recorded.log,
    onRefused: (httpStatus) => refusals.push(httpStatus),
  });
  return { sink, sent, refusals, lines: recorded.lines };
}

const counts = (overrides: Record<string, unknown> = {}) => ({
  accepted: 0,
  duplicates: 0,
  ignored: 0,
  failed: 0,
  rejected: [],
  results: [],
  ...overrides,
});

describe('httpSink success', () => {
  test.concurrent(
    'posts the error source key, the payload profile and the events in order, and reads the counts',
    async () => {
      const h = harness(() => Response.json(counts({ accepted: 2, duplicates: 1, ignored: 0 })));

      const outcome = await h.sink.push('staging', events(3));

      expect(outcome).toEqual({
        status: 'ok',
        accepted: 2,
        duplicates: 1,
        ignored: 0,
        rejected: 0,
        failed: 0,
        needsTriage: [],
      });
      expect(h.sent).toEqual([
        {
          errorSourceKey: 'staging',
          payload: 'redacted',
          keys: ['key-0', 'key-1', 'key-2'],
          messages: ['message 0 for <name>', 'message 1 for <name>', 'message 2 for <name>'],
          fingerprints: [null, null, null],
        },
      ]);
      expect(h.refusals).toEqual([]);
    },
  );

  test.concurrent('a 207 counts the rejected events from the body', async () => {
    const h = harness(() =>
      Response.json(
        counts({ accepted: 1, rejected: [{ index: 1, reason: 'invalid_event', issues: [] }, { index: 2 }] }),
        { status: 207 },
      ),
    );

    expect(await h.sink.push('staging', events(3))).toMatchObject({
      status: 'ok',
      accepted: 1,
      rejected: 2,
      failed: 0,
    });
  });
});

async function withStructured(run: (deps: StructuredDeps) => Promise<void>): Promise<void> {
  const scope = createScope();
  try {
    await run(
      structuredDeps({
        redact: await scope.resolve(redactUtility),
        fingerprint: await scope.resolve(fingerprintUtility),
      }),
    );
  } finally {
    await scope.dispose();
  }
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

function atDesk(deps: StructuredDeps, item: SanitizedErrorEvent): SanitizedErrorEvent {
  const result = sanitizeErrorEvent(deps.redact.forProfile('healthcare-de'), item);
  if (result.status !== 'ok') throw new Error('fixture did not sanitize');
  return result.event;
}

describe('httpSink structured', () => {
  test.concurrent(
    'announces the profile and sends no message, only the fingerprint of the sanitised event',
    async () => {
      await withStructured(async (deps) => {
        const h = harness(() => Response.json(counts({ accepted: 3 })), deps);
        const batch = events(3);

        const outcome = await h.sink.push('prod', batch);

        const expected = batch.map((item) => deps.fingerprint.hash(deps.fingerprint.keyParts(atDesk(deps, item))));
        expect(outcome).toMatchObject({ status: 'ok', accepted: 3 });
        expect(h.sent).toEqual([
          {
            errorSourceKey: 'prod',
            payload: 'structured',
            keys: ['key-0', 'key-1', 'key-2'].map(sha256),
            messages: ['', '', ''],
            fingerprints: expected,
          },
        ]);
        expect(new Set(expected).size).toBe(1);
      });
    },
  );

  test.concurrent('every request of a 413 retry carries structured events, never the message', async () => {
    await withStructured(async (deps) => {
      const h = harness(
        (sent) =>
          sent.keys.length > 1
            ? Response.json({ error: 'payload_too_large' }, { status: 413 })
            : Response.json(counts({ accepted: 1 })),
        deps,
      );

      const outcome = await h.sink.push('prod', events(4));

      expect(outcome).toMatchObject({ status: 'ok', accepted: 4 });
      expect(h.sent.map((call) => call.keys.length)).toEqual([4, 2, 1, 1, 2, 1, 1]);
      expect(h.sent.every((call) => call.payload === 'structured')).toBe(true);
      expect(h.sent.flatMap((call) => call.messages).every((message) => message === '')).toBe(true);
      expect(h.sent.flatMap((call) => call.fingerprints).every((hash) => /^[0-9a-f]{64}$/.test(hash ?? ''))).toBe(true);
    });
  });

  test.concurrent(
    'an event of a service the collector is not configured for is not sent and counts as rejected',
    async () => {
      await withStructured(async (deps) => {
        const h = harness((sent) => Response.json(counts({ accepted: sent.keys.length })), deps);
        const foreign = { ...event(1), service: 'other-product' };
        const unknown = { ...event(3), service: 'unknown' };

        const outcome = await h.sink.push('prod', [event(0), foreign, event(2), unknown]);

        expect(outcome).toEqual({
          status: 'ok',
          accepted: 2,
          duplicates: 0,
          ignored: 0,
          rejected: 2,
          failed: 0,
          needsTriage: [],
        });
        expect(h.sent.map((call) => call.keys)).toEqual([['key-0', 'key-2'].map(sha256)]);
        expect(h.lines).toEqual([
          {
            level: 'warn',
            msg: 'desk collector did not send events that cannot be narrowed to the structured wire',
            attributes: { code: 'structured_event_not_sent', not_sanitisable: 0, service_not_configured: 2 },
          },
        ]);
      });
    },
  );

  test.concurrent('a batch with no event of a configured service sends no request at all', async () => {
    await withStructured(async (deps) => {
      const h = harness(() => Response.json(counts()), deps);

      const outcome = await h.sink.push('prod', [{ ...event(0), service: 'other-product' }]);

      expect(outcome).toMatchObject({ status: 'ok', accepted: 0, rejected: 1, failed: 0 });
      expect(h.sent).toEqual([]);
    });
  });

  test.concurrent('an event that is not sent is counted once, however often the rest is halved', async () => {
    await withStructured(async (deps) => {
      const h = harness(
        (sent) =>
          sent.keys.length > 1
            ? Response.json({ error: 'payload_too_large' }, { status: 413 })
            : Response.json(counts({ accepted: 1 })),
        deps,
      );

      const outcome = await h.sink.push('prod', [
        event(0),
        { ...event(1), service: 'other-product' },
        event(2),
        event(3),
        event(4),
      ]);

      expect(outcome).toMatchObject({ status: 'ok', accepted: 4, rejected: 1, failed: 0 });
      expect(h.sent.flatMap((call) => call.keys).filter((key) => key === sha256('key-1'))).toEqual([]);
    });
  });
});

const REJECTED_WARNING = 'desk central rejected events as invalid; they are not stored';

const refusal = (index: number) => ({
  index,
  reason: 'invalid_event',
  issues: [{ path: ['environment'], code: 'environment_mismatch' }],
  value: 'Erika Mustermann, A123456789',
});

describe('httpSink events the desk rejects (known gap)', () => {
  const rejectedAnswer = () =>
    Response.json(counts({ accepted: 1, rejected: [refusal(1), refusal(2)], note: 'Erika Mustermann' }), {
      status: 207,
    });

  const expectOneWarning = (lines: LoggedLine[]) => {
    expect(lines).toEqual([
      { level: 'warn', msg: REJECTED_WARNING, attributes: { errorSourceKey: 'production', rejected: 2 } },
    ]);
    expect(JSON.stringify(lines)).not.toMatch(/Mustermann|A123456789|environment|invalid_event/);
  };

  test.concurrent(
    'a redacted batch logs one warn with the error source key and the count, nothing of the answer',
    async () => {
      const h = harness(rejectedAnswer);

      const outcome = await h.sink.push('production', events(3));

      expect(outcome).toMatchObject({ status: 'ok', accepted: 1, rejected: 2 });
      expectOneWarning(h.lines);
    },
  );

  test.concurrent(
    'a structured batch logs one warn with the error source key and the count, nothing of the answer',
    async () => {
      await withStructured(async (deps) => {
        const h = harness(rejectedAnswer, deps);

        const outcome = await h.sink.push('production', events(3));

        expect(outcome).toMatchObject({ status: 'ok', accepted: 1, rejected: 2 });
        expectOneWarning(h.lines);
      });
    },
  );

  test.concurrent('nothing is logged when the desk rejects nothing', async () => {
    const h = harness(() => Response.json(counts({ accepted: 3 })));

    await h.sink.push('production', events(3));

    expect(h.lines).toEqual([]);
  });

  test.concurrent('a batch halved after a 413 still logs one warn, with the rejections of every half', async () => {
    const h = harness((sent) =>
      sent.keys.length > 2
        ? Response.json({ error: 'payload_too_large' }, { status: 413 })
        : Response.json(counts({ accepted: 1, rejected: [refusal(0)] }), { status: 207 }),
    );

    const outcome = await h.sink.push('production', events(5));

    expect(h.sent.length).toBeGreaterThan(2);
    expect(outcome).toMatchObject({ status: 'ok', rejected: 3 });
    expect(h.lines).toEqual([
      { level: 'warn', msg: REJECTED_WARNING, attributes: { errorSourceKey: 'production', rejected: 3 } },
    ]);
  });

  test.concurrent('an event that was never sent is not counted by the desk warning, it has its own', async () => {
    await withStructured(async (deps) => {
      const h = harness(() => Response.json(counts({ accepted: 1, rejected: [refusal(0)] }), { status: 207 }), deps);

      const outcome = await h.sink.push('production', [event(0), event(1), { ...event(2), service: 'other-product' }]);

      expect(outcome).toMatchObject({ status: 'ok', rejected: 2 });
      expect(h.lines.map((line) => [line.level, line.attributes])).toEqual([
        ['warn', { code: 'structured_event_not_sent', not_sanitisable: 0, service_not_configured: 1 }],
        ['warn', { errorSourceKey: 'production', rejected: 1 }],
      ]);
    });
  });

  test.concurrent('a 503 that also reports rejected events logs the rejection once next to the failure', async () => {
    const h = harness(() => Response.json(counts({ accepted: 1, failed: 1, rejected: [refusal(2)] }), { status: 503 }));

    await h.sink.push('production', events(3));

    expect(h.lines.map((line) => line.msg)).toEqual([
      'desk central could not store part of a batch; it is sent again',
      REJECTED_WARNING,
    ]);
  });
});

describe('httpSink 503', () => {
  test.concurrent('is success with failed above zero, so the scanner keeps the watermark and retries', async () => {
    const h = harness(() => Response.json(counts({ accepted: 1, failed: 2 }), { status: 503 }));

    expect(await h.sink.push('staging', events(3))).toEqual({
      status: 'ok',
      accepted: 1,
      duplicates: 0,
      ignored: 0,
      rejected: 0,
      failed: 2,
      needsTriage: [],
    });
  });

  test.concurrent('from a proxy, with no counts, fails the whole batch', async () => {
    const h = harness(() => new Response('<html>no healthy upstream</html>', { status: 503 }));

    expect(await h.sink.push('staging', events(4))).toMatchObject({ status: 'ok', accepted: 0, failed: 4 });
  });

  test.concurrent('never reports zero failures for a 503', async () => {
    const h = harness(() => Response.json(counts({ accepted: 3, failed: 0 }), { status: 503 }));

    expect(await h.sink.push('staging', events(3))).toMatchObject({ status: 'ok', failed: 1 });
  });
});

describe('httpSink 413', () => {
  test.concurrent('is retried in halves until every part is accepted, each event sent once, in order', async () => {
    const h = harness((sent) =>
      sent.keys.length > 2
        ? Response.json({ error: 'payload_too_large' }, { status: 413 })
        : Response.json(counts({ accepted: sent.keys.length })),
    );

    const outcome = await h.sink.push('staging', events(5));

    expect(h.sent.map((call) => call.keys.length)).toEqual([5, 3, 2, 1, 2]);
    expect(h.sent.slice(2).flatMap((call) => call.keys)).toEqual(['key-0', 'key-1', 'key-2', 'key-3', 'key-4']);
    expect(outcome).toMatchObject({ status: 'ok', accepted: 5, rejected: 0, failed: 0 });
  });

  test.concurrent('a single event that is still too large is counted rejected and the rest goes through', async () => {
    const huge = 'key-1';
    const h = harness((sent) =>
      sent.keys.includes(huge)
        ? Response.json({ error: 'payload_too_large' }, { status: 413 })
        : Response.json(counts({ accepted: sent.keys.length })),
    );

    const outcome = await h.sink.push('staging', events(3));

    expect(outcome).toMatchObject({ status: 'ok', accepted: 2, rejected: 1, failed: 0 });
    expect(h.sent.map((call) => call.keys)).toEqual([
      ['key-0', 'key-1', 'key-2'],
      ['key-0', 'key-1'],
      ['key-0'],
      ['key-1'],
      ['key-2'],
    ]);
    expect(h.lines.map((line) => line.level)).toEqual(['warn']);
  });

  test.concurrent('an error in one half stops the rest and is the outcome', async () => {
    const h = harness((sent) =>
      sent.keys.length === 4
        ? new Response(null, { status: 413 })
        : new Response(JSON.stringify({ error: 'invalid_token' }), { status: 401 }),
    );

    expect(await h.sink.push('staging', events(4))).toEqual({ status: 'error', reason: 'http_401' });
    expect(h.sent.map((call) => call.keys.length)).toEqual([4, 2]);
  });
});

describe('httpSink errors', () => {
  test.concurrent.each([
    [401, 'http_401', true],
    [403, 'http_403', true],
    [409, 'http_409', true],
    [400, 'http_400', false],
    [429, 'http_429', false],
    [500, 'http_500', false],
    [502, 'http_502', false],
    [307, 'http_307', false],
  ])('status %i is an error with the short code %s (refusal: %s)', async (status, reason, refusal) => {
    const h = harness(() => new Response(JSON.stringify({ error: `secret ${TOKEN}` }), { status }));

    const outcome = await h.sink.push('staging', events(2));

    expect(outcome).toEqual({ status: 'error', reason });
    expect(h.refusals).toEqual(refusal ? [status] : []);
    expect(h.sent).toHaveLength(1);
    expect(JSON.stringify([outcome, h.lines])).not.toContain(TOKEN);
    expect(JSON.stringify([outcome, h.lines])).not.toContain('secret');
  });

  test.concurrent('a timeout and a network error are errors with their own short code', async () => {
    const timedOut = harness(() => new DOMException('The operation timed out.', 'TimeoutError'));
    const down = harness(() => new TypeError(`fetch failed (Bearer ${TOKEN})`));

    expect(await timedOut.sink.push('staging', events(1))).toEqual({ status: 'error', reason: 'timeout' });
    expect(await down.sink.push('staging', events(1))).toEqual({ status: 'error', reason: 'network_error' });
    expect(JSON.stringify([timedOut.lines, down.lines])).not.toContain(TOKEN);
  });

  test.concurrent('a 200 whose body is not the ingest answer is an invalid response, not a success', async () => {
    const h = harness(() => Response.json({ hello: 'world' }));

    expect(await h.sink.push('staging', events(1))).toEqual({ status: 'error', reason: 'invalid_response' });
  });

  test.concurrent('each error is logged once with its code and nothing of the response', async () => {
    const h = harness(() => new Response(JSON.stringify({ error: `secret ${TOKEN}` }), { status: 500 }));

    await h.sink.push('staging', events(2));

    expect(h.lines).toEqual([
      {
        level: 'error',
        msg: 'desk collector could not push events',
        attributes: { 'error.source': 'collector.push', code: 'http_500', events: 2 },
      },
    ]);
  });
});
