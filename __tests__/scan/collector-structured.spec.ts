import type { FakeJaegerTrace, FakeLogRecord } from '@scripts/fake-victoria.ts';
import { type CollectorHarness, withCollector } from '@tests/fixtures/collector-harness.ts';
import { corpusHits, PHI_CORPUS } from '@tests/fixtures/phi-corpus.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const STAGING_STRUCTURED = {
  environmentTag: 'development',
  environment: 'staging',
  payload: 'structured',
} as const;
const STAGING_REDACTED = { environmentTag: 'development', environment: 'staging', payload: 'redacted' } as const;
const PRODUCTION = {
  key: 'production',
  environmentTag: 'development',
  environment: 'production',
  payload: 'structured',
} as const;

const SentSchema = z.object({
  errorSourceKey: z.string(),
  payload: z.string(),
  events: z.array(
    z.object({
      message: z.string(),
      serviceVersion: z.string().nullish(),
      fingerprint: z.string().nullish(),
      exceptionMessage: z.string().nullish(),
      exceptionCause: z.string().nullish(),
      stacktrace: z.string().nullish(),
    }),
  ),
});

function sentBy(h: CollectorHarness, errorSourceKey: string) {
  return h
    .eventsRequests()
    .map((request) => SentSchema.parse(request.body))
    .filter((body) => body.errorSourceKey === errorSourceKey)
    .flatMap((body) => body.events);
}

describe('structured and redacted collectors on one central desk', () => {
  test.concurrent.each([
    ['redacted first', ['staging', 'production']],
    ['structured first', ['production', 'staging']],
  ] as const)(
    '%s: the same failures land on one fingerprint and one ticket each, with both environments',
    async (_name, order) => {
      await withCollector(
        async (h) => {
          const runs = {
            staging: h.build({ errorSourceKey: 'staging', payload: 'redacted' }),
            production: h.build({ errorSourceKey: 'production', payload: 'structured' }),
          };

          await runs[order[0]].collector.tick();
          await runs[order[1]].collector.tick();

          const rows = await h.rows();
          const production = rows.events.filter((row) => row.environment === 'production');
          const staging = rows.events.filter((row) => row.environment === 'staging');
          expect(h.eventsRequests().every((request) => request.status === 200)).toBe(true);
          expect(await h.counts()).toEqual({ events: 14, fingerprints: 6, tickets: 6 });
          expect(rows.fingerprints.map((row) => row.count).sort()).toEqual([2, 2, 2, 2, 2, 4]);
          expect(rows.fingerprints.map((row) => row.environments.join())).toEqual(Array(6).fill('production,staging'));
          expect(rows.tickets.map((row) => row.environments.join())).toEqual(Array(6).fill('production,staging'));
          expect(
            new Set(rows.fingerprints.filter((row) => row.keyParts.messageTemplate === '').map((row) => row.id)),
          ).toEqual(new Set(staging.filter((row) => row.messageRedacted === '').map((row) => row.fingerprintId)));
          expect(rows.fingerprints.filter((row) => row.keyParts.messageTemplate !== '').length).toBeGreaterThan(2);
          expect([production.length, staging.length]).toEqual([7, 7]);
          expect(new Set(production.map((row) => row.messageRedacted))).toEqual(new Set(['']));
          expect(staging.filter((row) => row.messageRedacted !== '').length).toBeGreaterThan(3);
          expect(sentBy(h, 'production').every((event) => event.message === '')).toBe(true);
          expect(sentBy(h, 'staging').filter((event) => event.message !== '').length).toBeGreaterThan(3);
          expect(sentBy(h, 'staging').every((event) => event.fingerprint == null)).toBe(true);
        },
        STAGING_REDACTED,
        [PRODUCTION],
      );
    },
  );
});

describe('the profile handshake', () => {
  test.concurrent(
    'a structured collector against a redacted error source is refused and sends and reads nothing',
    async () => {
      await withCollector(async (h) => {
        const run = h.build({ payload: 'structured' });

        await run.collector.tick();
        await run.tickAfter(INTERVAL);

        expect(h.eventsRequests()).toEqual([]);
        expect(h.fake.requests).toEqual([]);
        expect(h.heartbeatRequests().map((request) => [request.status, request.answer])).toEqual([
          [409, { error: 'collector_config_mismatch', fields: ['payload'] }],
          [409, { error: 'collector_config_mismatch', fields: ['payload'] }],
        ]);
        expect(await run.health()).toMatchObject({ status: 503 });
        expect(await h.counts()).toEqual({ events: 0, fingerprints: 0, tickets: 0 });
      }, STAGING_REDACTED);
    },
  );

  test.concurrent(
    'a structured collector is accepted by a structured error source and says so in its heartbeat',
    async () => {
      await withCollector(async (h) => {
        const run = h.build({ payload: 'structured' });

        await run.collector.tick();

        expect(h.heartbeatRequests()[0]).toMatchObject({ status: 200, body: { payload: 'structured' } });
        expect(h.eventsRequests().map((request) => request.body)).toMatchObject(
          Array(h.eventsRequests().length).fill({ payload: 'structured' }),
        );
        expect(await h.counts()).toEqual({ events: 7, fingerprints: 6, tickets: 6 });
      }, STAGING_STRUCTURED);
    },
  );
});

const INTERVAL = 60_000;

const SENTENCE = PHI_CORPUS.join(', ');
const FREE_TEXT = `Abrechnung fehlgeschlagen für ${SENTENCE}`;
const ROUTE = 'GET /patients/A123456789?name=Erika Mustermann&dob=12.04.1980';
const NUMERIC_OPERATION = PHI_CORPUS.filter((item) => /[\d@]/.test(item)).join(' ');
const CAUSE = JSON.stringify({
  name: 'ZodError',
  message: JSON.stringify([
    { code: 'invalid_type', path: ['patient', 'Erika Mustermann'], input: 'A123456789', message: 'E11.9' },
    { code: 'invalid_format', path: ['diagnosis'], input: 'F32.1 mittelgradige depressive Episode' },
  ]),
});
const STACK = [
  `Error: ${FREE_TEXT}`,
  '    at bill (apps/backend/flows/realtime-get.ts:12:3)',
  '    at Erika Mustermann (apps/backend/flows/Erika Mustermann.ts:3:1)',
  '    at x (/home/A123456789/F32.1.ts:1:1)',
].join('\n');
const TRACE_ID = 'a7b075da57a033992b06e14d97f08391';

function phiLog(overrides: FakeLogRecord = {}): FakeLogRecord {
  return {
    _time: '2026-11-13T08:05:00.000Z',
    _stream_id: '00000000000000001111aaaa2222bbbb3333cccc',
    _stream: '{service_name="backend"}',
    _msg: FREE_TEXT,
    'service.name': 'shop-backend',
    'service.version': SENTENCE,
    'deployment.environment': 'development',
    level: 'error',
    'nats.topic': ROUTE,
    'error.code': SENTENCE,
    'exception.type': SENTENCE,
    'error.type': SENTENCE,
    'servicecall.setup_step': SENTENCE,
    'exception.message': FREE_TEXT,
    'exception.cause': CAUSE,
    'exception.stacktrace': STACK,
    err: JSON.stringify({ name: SENTENCE, code: SENTENCE, status: 500, responseBody: FREE_TEXT }),
    trace_id: '4bf92f3577b34da6a3ce929d0e0e4736',
    span_id: '00f067aa0ba902b7',
    ...overrides,
  };
}

function phiLogs(): FakeLogRecord[] {
  return [
    phiLog(),
    phiLog({
      _time: '2026-11-13T08:05:01.000Z',
      'nats.topic': NUMERIC_OPERATION,
      trace_id: '5bf92f3577b34da6a3ce929d0e0e4737',
    }),
    {
      _time: '2026-11-13T08:05:02.000Z',
      _stream_id: '00000000000000001111aaaa2222bbbb3333cccd',
      msg: FREE_TEXT,
      error: FREE_TEXT,
      'service.name': 'shop-backend',
      'deployment.environment': 'development',
      severity: 'ERROR',
      topic: ROUTE,
      code: SENTENCE,
      errorName: SENTENCE,
      source: NUMERIC_OPERATION,
      message: FREE_TEXT,
      traceId: '6bf92f3577b34da6a3ce929d0e0e4738',
      spanId: '10f067aa0ba902b8',
    },
  ];
}

const tag = (key: string, value: string) => ({ key, type: 'string', value });

function phiTrace(): FakeJaegerTrace {
  return {
    traceID: TRACE_ID,
    processes: {
      p1: {
        serviceName: 'shop-backend',
        tags: [tag('deployment.environment', 'development'), tag('service.version', SENTENCE)],
      },
    },
    spans: [
      {
        traceID: TRACE_ID,
        spanID: '542189589832b287',
        operationName: ROUTE,
        startTime: Date.parse('2026-11-13T08:06:00Z') * 1000,
        duration: 1000,
        processID: 'p1',
        references: [],
        warnings: null,
        tags: [
          tag('error', 'true'),
          tag('error.code', SENTENCE),
          tag('exception.type', SENTENCE),
          tag('error.type', SENTENCE),
          tag('servicecall.setup_step', SENTENCE),
          tag('exception.message', FREE_TEXT),
          tag('otel.status_description', FREE_TEXT),
          tag('exception.cause', CAUSE),
          tag('exception.stacktrace', STACK),
        ],
        logs: [{ timestamp: 1, fields: [tag('exception.message', FREE_TEXT)] }],
      },
    ],
  };
}

const STREAM_ID_CHARS = 120;

function injectedLog(entry: string, index: number, overrides: FakeLogRecord = {}): FakeLogRecord {
  return phiLog({
    _time: `2026-11-13T08:05:${String(index).padStart(2, '0')}.000Z`,
    _stream_id: entry.slice(0, STREAM_ID_CHARS),
    _stream: entry,
    _msg: entry,
    msg: entry,
    message: entry,
    'service.version': entry,
    severity: entry,
    'nats.topic': entry,
    topic: entry,
    source: entry,
    'error.source': entry,
    'error.code': entry,
    code: entry,
    errorCode: entry,
    'exception.type': entry,
    errorName: entry,
    'error.type': entry,
    'servicecall.setup_step': entry,
    'exception.message': entry,
    'exception.cause': entry,
    'exception.stacktrace': entry,
    err: entry,
    error: entry,
    trace_id: entry,
    traceId: entry,
    'trace.id': entry,
    span_id: entry,
    spanId: entry,
    'span.id': entry,
    ...overrides,
  });
}

function injectedTrace(entry: string, index: number): FakeJaegerTrace {
  return {
    traceID: entry,
    processes: {
      p1: {
        serviceName: 'shop-backend',
        tags: [tag('deployment.environment', 'development'), tag('service.version', entry)],
      },
    },
    spans: [
      {
        traceID: entry,
        spanID: entry,
        operationName: entry,
        startTime: (Date.parse('2026-11-13T08:06:00Z') + index * 1000) * 1000,
        duration: 1000,
        processID: 'p1',
        references: [],
        warnings: null,
        tags: [
          tag('error', 'true'),
          tag('error.code', entry),
          tag('exception.type', entry),
          tag('error.type', entry),
          tag('servicecall.setup_step', entry),
          tag('exception.message', entry),
          tag('otel.status_description', entry),
          tag('exception.cause', entry),
          tag('exception.stacktrace', entry),
        ],
        logs: [{ timestamp: 1, fields: [tag('exception.message', entry)] }],
      },
    ],
  };
}

function everyRequestBody(h: CollectorHarness): string[] {
  return h.requests.map((request) => request.raw);
}

describe('a structured collector sends no free text', () => {
  test.concurrent(
    'the German PHI corpus in every field the sources read is in no request body, nor is any message text',
    async () => {
      await withCollector(async (h) => {
        h.fake.setLogs(phiLogs());
        h.fake.setTraces([phiTrace()]);
        const run = h.build({ payload: 'structured' });

        await run.collector.tick();
        await run.tickAfter(INTERVAL);

        const bodies = everyRequestBody(h);
        const events = sentBy(h, 'staging');
        expect(h.eventsRequests().length).toBeGreaterThan(0);
        expect(h.heartbeatRequests().length).toBeGreaterThan(1);
        expect(await h.counts()).toMatchObject({ events: 4 });
        expect(events).toHaveLength(4);
        expect(
          events.map((event) => [
            event.message,
            event.exceptionMessage ?? null,
            event.exceptionCause ?? null,
            event.stacktrace ?? null,
          ]),
        ).toEqual(Array(4).fill(['', null, null, null]));
        expect(events.every((event) => /^[0-9a-f]{64}$/.test(event.fingerprint ?? ''))).toBe(true);
        expect(bodies.flatMap((body) => corpusHits(body))).toEqual([]);
        expect(bodies.filter((body) => /Abrechnung|fehlgeschlagen|ZodError|invalid_type/.test(body))).toEqual([]);
        expect((await h.rows()).events.map((row) => row.messageRedacted)).toEqual(['', '', '', '']);
      }, STAGING_STRUCTURED);
    },
  );

  test.concurrent(
    'every corpus entry in every field the sources read is in no request body and in no row of the desk',
    async () => {
      await withCollector(async (h) => {
        const entries = [...PHI_CORPUS, SENTENCE];
        h.fake.setLogs([
          ...entries.map((entry, index) => injectedLog(entry, index)),
          injectedLog(SENTENCE, entries.length, {
            'service.name': SENTENCE,
            'deployment.environment': SENTENCE,
            level: SENTENCE,
          }),
        ]);
        h.fake.setTraces(entries.map((entry, index) => injectedTrace(entry, index)));
        const run = h.build({ payload: 'structured' });

        await run.collector.tick();
        await run.tickAfter(INTERVAL);

        const rows = await h.rows();
        expect(h.eventsRequests().length).toBeGreaterThan(0);
        expect(h.eventsRequests().every((request) => request.status === 200)).toBe(true);
        expect(await h.counts()).toMatchObject({ events: entries.length * 2 });
        expect(sentBy(h, 'staging')).toHaveLength(entries.length * 2);
        expect(sentBy(h, 'staging').every((event) => event.message === '')).toBe(true);
        expect(everyRequestBody(h).flatMap((body) => corpusHits(body))).toEqual([]);
        expect(corpusHits(JSON.stringify(rows))).toEqual([]);
      }, STAGING_STRUCTURED);
    },
  );
});

const DATE_VERSIONS = [
  '12.04.80',
  '03.07.56',
  'v12.04.80',
  '12.04.80-rc.1',
  '1.2.03',
  '1980.4.12',
  '1980.04.12',
  '2026.11.22',
  '4.12.1980',
  '12.04.1980',
  '12.04',
];

function datedTrace(version: string, index: number): FakeJaegerTrace {
  const trace = phiTrace();
  const hex = (digit: string, length: number) => `${index.toString(16)}${digit.repeat(length)}`.slice(0, length);
  return {
    ...trace,
    traceID: hex('c', 32),
    processes: {
      p1: {
        serviceName: 'shop-backend',
        tags: [tag('deployment.environment', 'development'), tag('service.version', version)],
      },
    },
    spans: trace.spans.map((span) => ({
      ...span,
      traceID: hex('c', 32),
      spanID: hex('d', 16),
      startTime: (Date.parse('2026-11-13T08:06:00Z') + (index + 1) * 1000) * 1000,
    })),
  };
}

describe('a service version shaped like a date is never sent', () => {
  test.concurrent(
    'in the logs and in the traces: null on the wire, in no request body, in no row of the desk, one fingerprint',
    async () => {
      await withCollector(async (h) => {
        h.fake.setLogs(
          DATE_VERSIONS.map((version, index) =>
            phiLog({
              _time: `2026-11-13T08:05:${String(index).padStart(2, '0')}.000Z`,
              _stream_id: `00000000000000001111aaaa2222bbbb3333${index.toString(16).padStart(4, '0')}`,
              'service.version': version,
              trace_id: index.toString(16).padStart(32, 'e'),
              span_id: index.toString(16).padStart(16, 'f'),
            }),
          ),
        );
        h.fake.setTraces(DATE_VERSIONS.map((version, index) => datedTrace(version, index)));
        const run = h.build({ payload: 'structured' });

        await run.collector.tick();
        await run.tickAfter(INTERVAL);

        const rows = await h.rows();
        const sent = sentBy(h, 'staging');
        expect(h.eventsRequests().every((request) => request.status === 200)).toBe(true);
        expect(sent).toHaveLength(DATE_VERSIONS.length * 2);
        expect(sent.map((event) => event.serviceVersion ?? null)).toEqual(Array(DATE_VERSIONS.length * 2).fill(null));
        expect(rows.events).toHaveLength(DATE_VERSIONS.length * 2);
        expect(rows.events.map((row) => row.serviceVersion)).toEqual(Array(DATE_VERSIONS.length * 2).fill(null));
        const bodies = everyRequestBody(h).join('\n');
        for (const version of DATE_VERSIONS) {
          expect({ version, inBodies: bodies.includes(version) }).toEqual({ version, inBodies: false });
          expect({ version, inRows: JSON.stringify(rows).includes(version) }).toEqual({ version, inRows: false });
        }
        expect(new Set(sent.map((event) => event.fingerprint)).size).toBe(2);
        expect(rows.fingerprints).toHaveLength(2);
      }, STAGING_STRUCTURED);
    },
  );

  test.concurrent('the hash of an event does not depend on a version the wire narrows away', async () => {
    await withCollector(async (h) => {
      h.fake.setLogs([
        phiLog({ _time: '2026-11-13T08:05:00.000Z', 'service.version': '12.04.80' }),
        phiLog({
          _time: '2026-11-13T08:05:01.000Z',
          _stream_id: '00000000000000001111aaaa2222bbbb3333cccd',
          'service.version': '1.117.0',
        }),
        phiLog({
          _time: '2026-11-13T08:05:02.000Z',
          _stream_id: '00000000000000001111aaaa2222bbbb3333ccce',
          'service.version': 'development',
        }),
      ]);
      h.fake.setTraces([]);
      const run = h.build({ payload: 'structured' });

      await run.collector.tick();

      const sent = sentBy(h, 'staging');
      expect(sent.map((event) => event.serviceVersion ?? null).sort()).toEqual(['1.117.0', 'development', null]);
      expect(new Set(sent.map((event) => event.fingerprint)).size).toBe(1);
    }, STAGING_STRUCTURED);
  });
});

describe('a systematic rejection by the desk is logged on both sides (known gap)', () => {
  const REJECTED = 'desk central rejected events as invalid; they are not stored';
  const DESK_REJECTED = 'desk ingest rejected events of a collector error source; they are stored nowhere';

  test.concurrent(
    'a collector whose services differ from the error source list: the desk logs one warn per request, the collector one per batch',
    async () => {
      await withCollector(
        async (h) => {
          const run = h.build({ payload: 'structured' });

          await run.collector.tick();

          const requests = h.eventsRequests();
          const rejectedByDesk = requests.flatMap((request) => {
            const answer = z.object({ rejected: z.array(z.unknown()) }).parse(request.answer);
            return answer.rejected.length > 0 ? [answer.rejected.length] : [];
          });
          const collectorWarnings = run.lines.filter((line) => line.msg === REJECTED);
          const deskWarnings = h.deskLines.filter((line) => line.msg === DESK_REJECTED);
          expect(requests.map((request) => request.status)).toContain(207);
          expect(rejectedByDesk.length).toBeGreaterThan(0);
          expect(collectorWarnings.map((line) => line.attributes)).toEqual(
            rejectedByDesk.map((rejected) => ({ errorSourceKey: 'staging', rejected })),
          );
          expect(deskWarnings.map((line) => line.attributes)).toEqual(
            rejectedByDesk.map((rejected) => ({
              errorSourceKey: 'staging',
              payload: 'structured',
              rejected,
              issues: [{ path: 'service', code: 'service_not_allowed' }],
            })),
          );
          expect(h.deskLines.filter((line) => line.level === 'error')).toEqual([]);
          expect((await h.rows()).events.every((row) => row.service === 'shop-frontend')).toBe(true);
          expect(corpusHits(JSON.stringify([run.lines, h.deskLines]))).toEqual([]);
        },
        { ...STAGING_STRUCTURED, services: ['shop-frontend'] },
      );
    },
  );
});
