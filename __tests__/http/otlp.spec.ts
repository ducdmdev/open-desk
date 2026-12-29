import { gzipSync } from 'node:zlib';
import { BinaryReader, BinaryWriter, WireType } from '@bufbuild/protobuf/wire';
import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { ignoreRules } from '@desk/database/schemas/ignore-rules.ts';
import { MAX_OTLP_BODY_BYTES, MAX_OTLP_UNPACKED_BYTES, OTLP_RETRY_SECONDS } from '@desk/http/routes/otlp.ts';
import { PUSH_ERRORS_PER_MINUTE, PUSH_REQUESTS_PER_MINUTE } from '@desk/http/routes/sender.ts';
import { MAX_OTLP_FIELDS, MAX_OTLP_GROUPS } from '@desk/utilities/otlp.ts';
import {
  JSON_TYPE,
  OTLP_PUBLIC_URL,
  OTLP_SOURCES,
  type OtlpAnswer,
  type OtlpDesk,
  PROTOBUF_TYPE,
  withOtlpDesk,
} from '@tests/fixtures/otlp-desk.ts';
import { jsonLog, jsonSpan, logsDocument, SHOP, stackOf, tracesDocument } from '@tests/fixtures/otlp-documents.ts';
import { refuseEvents } from '@tests/fixtures/refused-events.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const failure = { type: 'OrderLookupError', message: 'orders are gone', stack: stackOf('queryOrders') };
const MINUTE = 60_000;

type Part = [number, 'bytes' | 'varint' | 'fixed64' | 'fixed32', string | number | bigint | Uint8Array];

function protobuf(...parts: Part[]): Uint8Array<ArrayBuffer> {
  const writer = new BinaryWriter();
  for (const [field, kind, value] of parts) {
    if (kind === 'bytes') {
      writer.tag(field, WireType.LengthDelimited);
      writer.bytes(typeof value === 'object' ? value : new TextEncoder().encode(String(value)));
    } else if (kind === 'varint') writer.tag(field, WireType.Varint).uint32(Number(value));
    else if (kind === 'fixed64') writer.tag(field, WireType.Bit64).fixed64(BigInt(value.toString()));
    else writer.tag(field, WireType.Bit32).fixed32(Number(value));
  }
  return new Uint8Array(writer.finish());
}

const attribute = (key: string, value: string): Uint8Array =>
  protobuf([1, 'bytes', key], [2, 'bytes', protobuf([1, 'bytes', value])]);

const resource = protobuf(...Object.entries(SHOP).map(([key, value]): Part => [1, 'bytes', attribute(key, value)]));

function request(records: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const scope = protobuf(...records.map((record): Part => [2, 'bytes', record]));
  return protobuf([1, 'bytes', protobuf([1, 'bytes', resource], [2, 'bytes', scope])]);
}

function protoLog(nanos: bigint, body: string, extra: Part[] = []): Uint8Array<ArrayBuffer> {
  return protobuf(
    [1, 'fixed64', nanos],
    [2, 'varint', 17],
    [5, 'bytes', protobuf([1, 'bytes', body])],
    [6, 'bytes', attribute('exception.type', failure.type)],
    ...extra,
  );
}

function protoSpan(nanos: bigint): Uint8Array<ArrayBuffer> {
  const event = protobuf(
    [2, 'bytes', 'exception'],
    [3, 'bytes', attribute('exception.type', failure.type)],
    [3, 'bytes', attribute('exception.message', failure.message)],
    [3, 'bytes', attribute('exception.stacktrace', failure.stack)],
  );
  return protobuf(
    [1, 'bytes', new Uint8Array(16).fill(1)],
    [2, 'bytes', new Uint8Array(8).fill(2)],
    [5, 'bytes', 'SELECT orders'],
    [7, 'fixed64', nanos],
    [11, 'bytes', event],
    [15, 'bytes', protobuf([3, 'varint', 2])],
  );
}

function statusOf(answer: OtlpAnswer): { code: number; message: string } {
  const reader = new BinaryReader(answer.bytes);
  const status = { code: 0, message: '' };
  while (reader.pos < reader.len) {
    const [field] = reader.tag();
    if (field === 1) status.code = reader.int32();
    else status.message = reader.string();
  }
  return status;
}

function partialOf(answer: OtlpAnswer): { rejected: number; message: string } {
  const reader = new BinaryReader(answer.bytes);
  const [outer] = reader.tag();
  if (outer !== 1) throw new Error('no partial_success');
  const inner = new BinaryReader(reader.bytes());
  const partial = { rejected: 0, message: '' };
  while (inner.pos < inner.len) {
    const [field] = inner.tag();
    if (field === 1) partial.rejected = Number(inner.int64());
    else partial.message = inner.string();
  }
  return partial;
}

const now = (desk: OtlpDesk): bigint => desk.h.clock.now().epochNanoseconds;

const eventCount = async (desk: OtlpDesk): Promise<number> =>
  (await desk.h.db.select({ id: errorEvents.id }).from(errorEvents)).length;

const log = (desk: OtlpDesk, body = 'order failed', extra: Partial<Parameters<typeof jsonLog>[0]> = {}) =>
  jsonLog({ body, exception: failure, nanos: now(desk), ...extra });

const oneLog = (desk: OtlpDesk, body?: string) => logsDocument([log(desk, body)]);

const gzipped = (body: string | Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(gzipSync(body));

const FORMS = [
  { type: PROTOBUF_TYPE, compression: 'none' },
  { type: PROTOBUF_TYPE, compression: 'gzip' },
  { type: JSON_TYPE, compression: 'none' },
  { type: JSON_TYPE, compression: 'gzip' },
] as const;

describe('content types and compression', () => {
  test.concurrent.for(FORMS)('takes logs and traces as $type, $compression', async (form, { expect }) => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const json = form.type === JSON_TYPE;
      const send = (signal: 'logs' | 'traces', body: string | Uint8Array<ArrayBuffer>) =>
        desk.post(token, `/otlp/v1/${signal}`, form.compression === 'gzip' ? gzipped(body) : body, {
          'content-type': json ? `${form.type}; charset=utf-8` : form.type,
          ...(form.compression === 'gzip' ? { 'content-encoding': 'gzip' } : {}),
        });
      const span = { trace: 7, span: 1, name: 'SELECT orders', exception: failure, nanos: now(desk) };

      const logs = await send('logs', json ? JSON.stringify(oneLog(desk)) : request([protoLog(now(desk), 'broken')]));
      const traces = await send(
        'traces',
        json ? JSON.stringify(tracesDocument([jsonSpan(span)])) : request([protoSpan(now(desk))]),
      );

      for (const answer of [logs, traces]) {
        expect([answer.status, answer.headers.get('content-type'), answer.text]).toEqual([
          200,
          form.type,
          json ? '{}' : '',
        ]);
      }
      expect(await eventCount(desk)).toBe(2);
      const tickets = await desk.tickets();
      expect(tickets.map((ticket) => [ticket.exceptionType, ticket.environments])).toContainEqual([
        'OrderLookupError',
        ['staging'],
      ]);
    });
  });

  test.concurrent('refuses another content type and another compression with 415', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const body = JSON.stringify(oneLog(desk));
      const types = ['text/plain', 'application/protobuf', 'multipart/form-data', ''];
      const encodings = ['deflate', 'br', 'gzip, gzip', 'zstd', 'x-gzip'];

      for (const type of types) {
        const answer = await desk.post(token, '/otlp/v1/logs', body, { 'content-type': type });
        expect([type, answer.status]).toEqual([type, 415]);
      }
      for (const encoding of encodings) {
        const answer = await desk.post(token, '/otlp/v1/logs', gzipped(body), { 'content-encoding': encoding });
        expect([encoding, answer.status]).toEqual([encoding, 415]);
      }
      const identity = await desk.post(token, '/otlp/v1/logs', body, { 'content-encoding': 'identity' });

      expect(identity.status).toBe(200);
      expect(await eventCount(desk)).toBe(1);
    });
  });

  test.concurrent('answers 400, which a client does not retry, to bytes it cannot read', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const good = JSON.stringify(oneLog(desk));
      const proto = request([protoLog(now(desk), 'broken')]);
      const gzip = { 'content-encoding': 'gzip' };
      const binary = { 'content-type': PROTOBUF_TYPE };
      const cases: [string, string | Uint8Array<ArrayBuffer>, Record<string, string>][] = [
        ['not gzip at all', good, gzip],
        ['cut gzip', gzipped(good).slice(0, 40), gzip],
        ['gzip twice under one name', gzipped(gzipped(good)), gzip],
        ['cut json', good.slice(0, 50), {}],
        ['json list', '[1,2]', {}],
        ['json text', '"resourceLogs"', {}],
        ['json groups that are no list', '{"resourceLogs":{}}', {}],
        ['cut protobuf', proto.slice(0, proto.length - 5), binary],
        ['endless varint', new Uint8Array(32).fill(0xff), binary],
        ['json sent as protobuf', good, binary],
      ];

      for (const [name, body, headers] of cases) {
        const answer = await desk.post(token, '/otlp/v1/logs', body, headers);
        expect([name, answer.status, answer.headers.get('retry-after')]).toEqual([name, 400, null]);
      }
      const answer = await desk.post(token, '/otlp/v1/logs', proto.slice(0, 9), binary);
      expect(statusOf(answer)).toEqual({ code: 3, message: 'the body cannot be decoded' });
      expect(await eventCount(desk)).toBe(0);
    });
  });

  test.concurrent('refuses a body over 4 MB, and one that unpacks to more than 20 MB', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const bomb = gzipped(new Uint8Array(MAX_OTLP_UNPACKED_BYTES + 5 * 1024 * 1024));
      const gzip = { 'content-encoding': 'gzip', 'content-type': PROTOBUF_TYPE };

      const large = await desk.post(token, '/otlp/v1/logs', 'x'.repeat(MAX_OTLP_BODY_BYTES + 1));
      const unpacked = await desk.post(token, '/otlp/v1/traces', bomb, gzip);
      const many = await desk.post(token, '/otlp/v1/logs', `{"a":[${'{},'.repeat(1_000_001)}{}]}`);
      const metrics = await desk.post(token, '/otlp/v1/metrics', 'x'.repeat(MAX_OTLP_BODY_BYTES + 1));

      expect(bomb.length).toBeLessThan(MAX_OTLP_BODY_BYTES);
      expect([large.status, unpacked.status, many.status, metrics.status]).toEqual([413, 413, 413, 413]);
      expect(await eventCount(desk)).toBe(0);
    });
  });
});

describe('the work one body can cause', () => {
  const filled = (length: number, tag: number) => new Uint8Array(length).map((_, index) => (index % 2 === 0 ? tag : 0));
  const wrap = (field: number, inner: Uint8Array) => protobuf([field, 'bytes', inner]);

  test.concurrent('refuses millions of empty protobuf messages with 413, before unpacking them all', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const binary = { 'content-type': PROTOBUF_TYPE, 'content-encoding': 'gzip' };
      const groups = filled(4_000_000, 0x0a);
      const records = wrap(1, wrap(2, filled(4_000_000, 0x12)));
      const resources = filled(2 * (MAX_OTLP_GROUPS + 1), 0x0a);

      for (const [name, body] of [
        ['groups', groups],
        ['records', records],
        ['more resources than a program has', resources],
      ] as const) {
        const answer = await desk.post(token, '/otlp/v1/logs', gzipped(body), binary);
        expect([name, answer.status]).toEqual([name, 413]);
      }
      const allowed = await desk.post(token, '/otlp/v1/logs', gzipped(filled(2 * MAX_OTLP_GROUPS, 0x0a)), binary);

      expect(allowed.status).toBe(200);
      expect(await eventCount(desk)).toBe(0);
    });
  });

  test.concurrent('stops reading one record that is millions of attributes, and keeps the one before it', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const endless = filled(2 * MAX_OTLP_FIELDS + 1000, 0x32);

      const answer = await desk.post(
        token,
        '/otlp/v1/logs',
        gzipped(request([protoLog(now(desk), 'first'), endless])),
        {
          'content-type': PROTOBUF_TYPE,
          'content-encoding': 'gzip',
        },
      );

      expect([answer.status, partialOf(answer).rejected]).toEqual([200, 1]);
      expect(await eventCount(desk)).toBe(1);
    });
  });
});

describe('records that are broken or report no error', () => {
  test.concurrent('counts a broken record in partial_success and keeps the others, as json', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const document = logsDocument([
        log(desk, 'first'),
        'not an object',
        { ...log(desk, 'bad time'), timeUnixNano: 'yesterday' },
        { ...log(desk, 'bad number'), severityNumber: 'ERROR' },
        null,
        log(desk, 'last'),
      ]);
      const scopes = { resourceLogs: [...document.resourceLogs, 'no group', { scopeLogs: 'no list' }] };

      const answer = await desk.json(token, 'logs', scopes);

      expect([answer.status, JSON.parse(answer.text)]).toEqual([
        200,
        { partialSuccess: { rejectedLogRecords: '6', errorMessage: 'some records cannot be read' } },
      ]);
      expect(await eventCount(desk)).toBe(2);
    });
  });

  test.concurrent('counts a broken span, and skips unknown fields and wire types, as protobuf', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const unknown: Part[] = [
        [90, 'bytes', new Uint8Array([1, 2, 3])],
        [91, 'varint', 7],
        [92, 'fixed64', 8n],
        [93, 'fixed32', 9],
      ];
      const cut = new Uint8Array([0x2a, 0x50, 0x01]);
      const records = [protoLog(now(desk), 'first', unknown), cut, protoLog(now(desk), 'last')];

      const answer = await desk.post(token, '/otlp/v1/logs', request(records), { 'content-type': PROTOBUF_TYPE });

      expect([answer.status, partialOf(answer)]).toEqual([
        200,
        { rejected: 1, message: 'some records cannot be read' },
      ]);
      expect(await eventCount(desk)).toBe(2);
    });
  });

  test.concurrent('rejects a record that is too old or ahead of the clock', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const day = 86_400_000_000_000n;

      const answer = await desk.json(
        token,
        'logs',
        logsDocument([
          log(desk, 'old', { nanos: now(desk) - 8n * day }),
          log(desk, 'ahead', { nanos: now(desk) + day }),
          log(desk, 'no time', { nanos: 0n }),
        ]),
      );

      expect([answer.status, JSON.parse(answer.text).partialSuccess.rejectedLogRecords]).toEqual([200, '2']);
      expect(await eventCount(desk)).toBe(1);
    });
  });

  test.concurrent('drops what is no error, answers success and says so in the log once a minute', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const quiet = logsDocument([
        log(desk, 'info', { severity: 9 }),
        log(desk, 'warning', { severity: 13 }),
        log(desk, 'warning by text', { severity: 0, severityText: 'WARN' }),
        log(desk, 'nothing said', { severity: 0 }),
      ]);
      const passed = tracesDocument([jsonSpan({ trace: 1, span: 1, name: 'GET /', failed: false, nanos: now(desk) })]);
      const logged = () => desk.lines.filter((line) => line.msg.startsWith('desk otlp dropped'));

      const first = await desk.json(token, 'logs', quiet);
      const second = await desk.json(token, 'traces', passed);
      const once = logged().length;
      desk.h.clock.advance(MINUTE);
      await desk.json(token, 'logs', quiet);

      expect([first.status, first.text, second.status, second.text]).toEqual([200, '{}', 200, '{}']);
      expect([once, logged().length]).toEqual([1, 2]);
      expect(await eventCount(desk)).toBe(0);
    });
  });

  test.concurrent('takes the severity text when the number is missing', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const texts = ['error', 'ERROR', 'Error2', 'SEVERE', 'fatal', 'CRITICAL', 'errors', 'debug', ''];
      const records = texts.map((severityText) => log(desk, `said ${severityText}`, { severity: 0, severityText }));

      await desk.json(token, 'logs', logsDocument(records));

      expect(await eventCount(desk)).toBe(6);
    });
  });

  test.concurrent('answers metrics with success and stores nothing', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const binary = { 'content-type': PROTOBUF_TYPE };

      const json = await desk.json(token, 'metrics', { resourceMetrics: [{}] });
      const proto = await desk.post(token, '/otlp/v1/metrics', new Uint8Array([1, 2, 3]), binary);
      const text = await desk.post(token, '/otlp/v1/metrics', 'x', { 'content-type': 'text/plain' });
      const anonymous = await desk.post(null, '/otlp/v1/metrics', '{}');

      expect([json.status, json.text, proto.status, proto.bytes.length]).toEqual([200, '{}', 200, 0]);
      expect([text.status, anonymous.status]).toEqual([415, 401]);
      expect(await eventCount(desk)).toBe(0);
    });
  });
});

describe('who may send', () => {
  test.concurrent('takes only the token of an OTLP source that works', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const pushed = await desk.create('shop-api', {}, 'http');
      const body = JSON.stringify(oneLog(desk));
      const send = (bearer: string | null) => desk.post(bearer, '/otlp/v1/logs', body);

      const none = await send(null);
      const unknown = await send(`${token.slice(0, -4)}AAAA`);
      const otherKind = await send(pushed.token);
      const pushRoute = await desk.post(token, '/api/ingest/errors', JSON.stringify({ message: 'boom' }));
      await desk.admin(`${OTLP_SOURCES}/shop-otlp`, { method: 'PATCH', body: { revision: 1, enabled: false } });
      const off = await send(token);
      await desk.h.db
        .update(errorSources)
        .set({ enabled: true, settings: { origins: 'everything' } })
        .where(eq(errorSources.key, 'shop-otlp'));
      const broken = await send(token);

      expect([none.status, unknown.status, otherKind.status]).toEqual([401, 401, 403]);
      expect([none.headers.get('www-authenticate'), JSON.parse(none.text).code]).toEqual(['Bearer', 16]);
      expect([pushRoute.status, off.status, broken.status]).toEqual([403, 403, 409]);
      expect(await eventCount(desk)).toBe(0);
    });
  });

  test.concurrent('says why in protobuf to a protobuf client', async () => {
    await withOtlpDesk(async (desk) => {
      const answer = await desk.post(null, '/otlp/v1/traces', new Uint8Array(0), { 'content-type': PROTOBUF_TYPE });

      expect([answer.status, answer.headers.get('content-type')]).toEqual([401, PROTOBUF_TYPE]);
      expect(statusOf(answer)).toEqual({ code: 16, message: 'a source token is required in the authorization header' });
    });
  });

  test.concurrent('lets a browser send from an allowed origin only', async () => {
    await withOtlpDesk(async (desk) => {
      const origin = 'https://shop.example.test';
      const { token } = await desk.create('shop-otlp', { origins: origin });
      const preflight = (from: string) =>
        desk.request('/otlp/v1/traces', { method: 'OPTIONS', headers: { origin: from } });
      const body = JSON.stringify(oneLog(desk));

      const allowed = await preflight(origin);
      const refused = await preflight('https://evil.example.test');
      const sent = await desk.post(token, '/otlp/v1/logs', body, { origin });
      const foreign = await desk.post(token, '/otlp/v1/logs', body, { origin: 'https://evil.example.test' });

      expect([allowed.status, allowed.headers.get('access-control-allow-headers'), refused.status]).toEqual([
        204,
        'Authorization, Content-Type, Content-Encoding',
        403,
      ]);
      expect([sent.status, sent.headers.get('access-control-allow-origin'), foreign.status]).toEqual([
        200,
        origin,
        403,
      ]);
    });
  });

  test.concurrent('shows the three settings with the new token once', async () => {
    await withOtlpDesk(async (desk) => {
      const { token, otlpEnv } = await desk.create('shop-otlp');
      const listed = await desk.admin(`${OTLP_SOURCES}/shop-otlp`);

      expect(otlpEnv).toBe(
        [
          `OTEL_EXPORTER_OTLP_ENDPOINT=${OTLP_PUBLIC_URL}/otlp`,
          `OTEL_EXPORTER_OTLP_HEADERS=authorization=Bearer%20${token}`,
          'OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf',
        ].join('\n'),
      );
      expect(listed.text).not.toContain(token);
    });
  });
});

describe('limits and retries', () => {
  test.concurrent('allows 600 requests a minute, then answers 429 with Retry-After', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const statuses: number[] = [];
      while (statuses.length < PUSH_REQUESTS_PER_MINUTE) {
        const batch = Array.from({ length: 20 }, () => desk.json(token, 'logs', {}));
        statuses.push(...(await Promise.all(batch)).map((answer) => answer.status));
      }

      const over = await desk.json(token, 'logs', {});
      desk.h.clock.advance(MINUTE);
      const later = await desk.json(token, 'logs', {});

      expect(new Set(statuses)).toEqual(new Set([200]));
      expect([over.status, over.headers.get('retry-after'), JSON.parse(over.text).code]).toEqual([429, '60', 8]);
      expect(later.status).toBe(200);
    });
  });

  test.concurrent('takes 6,000 errors of one request, rejects the rest, and then asks to wait', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      await desk.h.db.insert(ignoreRules).values({
        id: desk.h.auth.ids.generate(),
        field: 'service',
        pattern: 'shop-api',
        reason: 'test',
        createdAt: desk.h.clock.nowDate(),
        createdBy: 'alice',
      });
      const many = Array.from({ length: PUSH_ERRORS_PER_MINUTE + 4000 }, () => log(desk));

      const first = await desk.json(token, 'logs', logsDocument(many));
      const over = await desk.json(token, 'logs', oneLog(desk));

      expect([first.status, JSON.parse(first.text).partialSuccess]).toEqual([
        200,
        {
          rejectedLogRecords: '4000',
          errorMessage: 'more than 6000 errors in one request; 6000 records ignored by an ignore rule',
        },
      ]);
      expect([over.status, over.headers.get('retry-after')]).toEqual([429, '60']);
    });
  });

  test.concurrent('warns about an ignore rule, and counts what it and the level dropped', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      await desk.h.db.insert(ignoreRules).values({
        id: desk.h.auth.ids.generate(),
        field: 'service',
        pattern: 'shop-api',
        reason: 'test',
        createdAt: desk.h.clock.nowDate(),
        createdBy: 'alice',
      });
      const tally = async () => {
        const [row] = await desk.h.db
          .select({ count: errorSources.ignoredCount, reason: errorSources.lastIgnoredReason })
          .from(errorSources)
          .where(eq(errorSources.key, 'shop-otlp'));
        return row;
      };
      const quiet = log(desk, 'quiet', { severity: 13 });

      const both = await desk.json(token, 'logs', logsDocument([quiet, log(desk)]));

      expect([both.status, JSON.parse(both.text).partialSuccess]).toEqual([
        200,
        { rejectedLogRecords: '0', errorMessage: '1 record ignored by an ignore rule' },
      ]);
      expect(await tally()).toEqual({ count: 2, reason: 'ignore_rule' });

      desk.h.clock.advance(MINUTE);
      const onlyQuiet = await desk.json(token, 'logs', logsDocument([quiet]));

      expect([onlyQuiet.status, JSON.parse(onlyQuiet.text)]).toEqual([200, {}]);
      expect(await tally()).toEqual({ count: 3, reason: 'level' });
    });
  });

  test.concurrent('asks for the export again when a ticket has to wait, and counts nothing twice', async () => {
    await withOtlpDesk(
      async (desk) => {
        const { token } = await desk.create('shop-otlp');
        const second = { type: 'CacheTimeout', message: 'cache did not answer' };
        const document = logsDocument([log(desk), log(desk, 'cache', { exception: second })]);

        const held = await desk.json(token, 'logs', document);
        const stillHeld = await desk.json(token, 'logs', document);
        const before = (await desk.tickets()).map((ticket) => ticket.count);
        desk.h.clock.advance(61 * MINUTE);
        const taken = await desk.json(token, 'logs', document);

        expect([held.status, stillHeld.status, taken.status]).toEqual([429, 429, 200]);
        expect(Number(held.headers.get('retry-after'))).toBeGreaterThan(0);
        expect(before).toEqual([1]);
        expect((await desk.tickets()).map((ticket) => ticket.count)).toEqual([1, 1]);
      },
      { newTicketsPerHour: 1 },
    );
  });

  test.concurrent('answers 503 when the database is busy, and keeps what it could store', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const allow = await refuseEvents(desk.h.db);
      const document = logsDocument([log(desk, 'fine'), log(desk, 'flaky')]);

      const busy = await desk.json(token, 'logs', document);
      await allow();
      const again = await desk.json(token, 'logs', document);

      expect([busy.status, busy.headers.get('retry-after'), JSON.parse(busy.text).code]).toEqual([
        503,
        String(OTLP_RETRY_SECONDS),
        14,
      ]);
      expect([again.status, again.text]).toEqual([200, '{}']);
      expect(await eventCount(desk)).toBe(2);
      expect((await desk.tickets()).map((ticket) => ticket.count).reduce((sum, count) => sum + count, 0)).toBe(2);
    });
  });

  test.concurrent('rejects a record the database never takes and keeps the others', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      await refuseEvents(desk.h.db);

      const answer = await desk.json(token, 'logs', logsDocument([log(desk, 'fine'), log(desk, 'poison')]));

      expect([answer.status, JSON.parse(answer.text).partialSuccess]).toEqual([
        200,
        { rejectedLogRecords: '1', errorMessage: 'some records cannot be stored' },
      ]);
      expect(await eventCount(desk)).toBe(1);
    });
  });
});

describe('what is taken from a record', () => {
  test.concurrent('stores no attribute that is not in the mapping', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const private_ = {
        'user.email': 'private-canary-1',
        'db.statement': 'private-canary-2',
        'http.request.header.cookie': 'private-canary-3',
      };
      const span = {
        trace: 1,
        span: 1,
        name: 'SELECT orders',
        exception: failure,
        attributes: private_,
        nanos: now(desk),
      };

      await desk.json(
        token,
        'logs',
        logsDocument([log(desk, 'x', { attributes: private_ })], { ...SHOP, ...private_ }),
      );
      await desk.json(token, 'traces', tracesDocument([jsonSpan(span)], { ...SHOP, ...private_ }));
      await desk.json(
        token,
        'logs',
        logsDocument([
          log(desk, 'y', {
            body: { kvlistValue: { values: [{ key: 'patient', value: { stringValue: 'private-canary-4' } }] } },
          }),
        ]),
      );

      const stored = JSON.stringify([
        await desk.h.db.select().from(errorEvents),
        await desk.h.db.query.tickets.findMany(),
        await desk.h.db.query.fingerprints.findMany(),
      ]);
      expect(await eventCount(desk)).toBe(3);
      expect(stored).not.toContain('private-canary');
    });
  });

  test.concurrent('uses the source key and environment when the record names none that fits', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const resources = [
        {},
        { 'service.name': 'unknown_service:node' },
        { 'service.name': 'no spaces or <tags>' },
        { 'service.name': 'shop-api', 'deployment.environment.name': 'Not Valid!' },
        { 'service.name': 'shop-web', 'deployment.environment': 'qa' },
      ];

      for (const [index, attributes] of resources.entries()) {
        await desk.json(token, 'logs', logsDocument([log(desk, `number ${index}`)], attributes));
      }

      const stored = await desk.h.db
        .select({ service: errorEvents.service, environment: errorEvents.environment })
        .from(errorEvents)
        .orderBy(errorEvents.createdAt, errorEvents.id);
      expect(stored.map((event) => [event.service, event.environment])).toEqual([
        ['shop-otlp', 'production'],
        ['shop-otlp', 'production'],
        ['shop-otlp', 'production'],
        ['shop-api', 'production'],
        ['shop-web', 'qa'],
      ]);
      const environments = (await desk.tickets()).flatMap((ticket) => ticket.environments);
      expect(new Set(environments)).toEqual(new Set(['production', 'qa']));
    });
  });

  test.concurrent('takes NUL, half surrogates and very deep values without failing', async () => {
    await withOtlpDesk(async (desk) => {
      const { token } = await desk.create('shop-otlp');
      const deep = '{"arrayValue":{"values":['.repeat(5000) + ']}}'.repeat(5000);
      const odd = jsonLog({
        body: 'nul \u0000 half \ud800 end',
        attributes: { 'exception.type': 'Bad\u0000Type', 'exception.message': 'half \udfff' },
        nanos: now(desk),
      });
      const document = JSON.stringify(logsDocument([odd]));
      const nested = `{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"severityNumber":17,"body":${deep},"attributes":[{"key":"exception.message","value":${deep}}]}]}]}]}`;
      let value = protobuf([1, 'bytes', 'leaf']);
      for (let depth = 0; depth < 5000; depth += 1) value = protobuf([5, 'bytes', protobuf([1, 'bytes', value])]);
      const proto = request([protobuf([2, 'varint', 17], [5, 'bytes', value])]);

      const texts = await desk.post(token, '/otlp/v1/logs', document);
      const json = await desk.post(token, '/otlp/v1/logs', nested);
      const binary = await desk.post(token, '/otlp/v1/logs', proto, { 'content-type': PROTOBUF_TYPE });

      expect([texts.status, json.status, binary.status]).toEqual([200, 200, 200]);
      expect(await eventCount(desk)).toBe(3);
    });
  });
});
