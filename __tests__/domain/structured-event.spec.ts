import { createHash } from 'node:crypto';
import {
  type ErrorEvent,
  type SanitizedErrorEvent,
  sanitizeErrorEvent,
  sanitizeStructuredEvent,
} from '@desk/domain/ingest.ts';
import { type IngestBatch, toStructuredEvent } from '@desk/domain/structured-event.ts';
import { STRUCTURED_MAX_OPERATION } from '@desk/domain/structured-wire.ts';
import { logRecordsToEvents } from '@desk/scan/adapters/victoria/logs.ts';
import { traceToEvents } from '@desk/scan/adapters/victoria/traces.ts';
import { allowStructured, type StructuredField } from '@desk/utilities/allowlist-formats.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { type FingerprintUtility, fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { type RedactUtility, redactUtility } from '@desk/utilities/redact.ts';
import { createScope } from '@pumped-fn/lite';
import { backendLogEvent, erroredSpanEvent, frontendOtlpEvent } from '@tests/fixtures/error-events.ts';
import { corpusHits, PHI_CORPUS, phiLadenEvent, phiMessageEvent } from '@tests/fixtures/phi-corpus.ts';
import { emitStructured, STRUCTURED_SERVICES, structuredDeps } from '@tests/fixtures/structured.ts';
import { victoriaFixtureData } from '@tests/fixtures/victoria.ts';
import { describe, expect, test } from 'vitest';

type Deps = { redact: RedactUtility; fingerprint: FingerprintUtility };

type Corpus = { deps: Deps; raw: { name: string; event: Record<string, unknown> }[] };

async function withCorpus(run: (corpus: Corpus) => void | Promise<void>): Promise<void> {
  const scope = createScope();
  try {
    const clock = await scope.resolve(dateUtility);
    const deps: Deps = {
      redact: await scope.resolve(redactUtility),
      fingerprint: await scope.resolve(fingerprintUtility),
    };
    const data = victoriaFixtureData();
    const traced = data.traces.flatMap((trace) =>
      ['shop-backend', 'shop-frontend', 'shop-worker'].flatMap(
        (service) => traceToEvents(clock, trace, { service, environment: 'development' }).events,
      ),
    );
    const fromVictoria: ErrorEvent[] = [...logRecordsToEvents(data.logs).events, ...traced];
    const named: Corpus['raw'] = [
      { name: 'backend log', event: backendLogEvent() },
      { name: 'frontend otlp log', event: frontendOtlpEvent() },
      { name: 'errored span', event: erroredSpanEvent() },
      { name: 'phi message event', event: phiMessageEvent(1) },
      { name: 'phi laden event', event: phiLadenEvent(2, { service: 'shop-backend' }) },
      {
        name: 'phi laden event without operation',
        event: phiLadenEvent(3, { service: 'shop-backend', operation: null }),
      },
      { name: 'empty message', event: backendLogEvent({ message: '' }) },
      { name: 'service the scanner could not name', event: backendLogEvent({ service: 'unknown' }) },
      { name: 'service nobody configured', event: backendLogEvent({ service: 'request-hub' }) },
      ...fromVictoria.map((event, index) => ({ name: `victoria fixture ${index}`, event: { ...event } })),
    ];
    await run({ deps, raw: named });
  } finally {
    await scope.dispose();
  }
}

function sanitised(deps: Deps, raw: Record<string, unknown>): SanitizedErrorEvent {
  const result = sanitizeErrorEvent(deps.redact.forProfile('healthcare-de'), raw);
  if (result.status !== 'ok') throw new Error('fixture did not sanitize');
  return result.event;
}

function atDesk(deps: Deps, raw: Record<string, unknown>): SanitizedErrorEvent {
  return sanitised(deps, sanitised(deps, raw));
}

const hashOf = (deps: Deps, event: SanitizedErrorEvent): string =>
  deps.fingerprint.hash(deps.fingerprint.keyParts(event));

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

function prng(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

const OPERATION_PIECES = [
  'GET ',
  'POST ',
  '/',
  '/',
  ':',
  '.',
  '-',
  '_',
  '=',
  '&',
  '?',
  ' ',
  '"',
  "'",
  '<n>',
  '<id>',
  '<ts>',
  '<hex>',
  '<str>',
  '<name>',
  '1',
  '42',
  '2026-11-13T08:00:00Z',
  '12.04.1980',
  'abc',
  'Patient ',
  'name=',
  'dob=',
  'patient:',
  'tel=',
  'mail=',
  'ort=',
  'a1b2c3d4e5f6',
  '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
  'http://x.test',
  'https://host:8443/p/q',
  '$SYS.REQ',
  'shop.eu.stock.get',
  'flow.realtime-get',
  'x@y.de',
  'A123456789',
  '030 98765432',
  'Hauptstraße 12',
  '10115 Berlin',
  'Erika Mustermann',
  'Herr Mustermann',
  '\t',
  '\n',
  'DE89370400440532013000',
  '{',
  '}',
  '[',
  ']',
  ',',
  ';',
  '|',
];

function generatedOperations(count: number): string[] {
  const next = prng(20261122);
  return Array.from({ length: count }, () => {
    const length = 1 + Math.floor(next() * 9);
    return Array.from({ length }, () => OPERATION_PIECES[Math.floor(next() * OPERATION_PIECES.length)]).join('');
  });
}

const NARROWED: readonly StructuredField[] = [
  'level',
  'failureKind',
  'setupStep',
  'errorCode',
  'exceptionType',
  'serviceVersion',
  'operation',
  'traceId',
  'spanId',
];

const DESK_BINDINGS = [
  { environmentTag: 'development', services: [] },
  { environmentTag: 'development', services: STRUCTURED_SERVICES },
] as const;

const NON_IDEMPOTENT = [
  '12.04.1980A123456789',
  'job 12.04.1980A123456789 failed',
  'x 03.07.1956B987654321',
  '1980-04-12A123456789',
];

describe('hash first, then narrow', () => {
  test.concurrent(
    'the fingerprint is the hash the desk computes for the same event arriving redacted or read by the desk, over the whole corpus',
    async () => {
      await withCorpus(({ deps, raw }) => {
        let sent = 0;
        for (const { name, event } of raw) {
          const outcome = toStructuredEvent(structuredDeps(deps), sanitised(deps, event));
          if (outcome.status !== 'ok') continue;
          sent += 1;

          expect({ name, hash: outcome.event.fingerprint }).toEqual({ name, hash: hashOf(deps, atDesk(deps, event)) });
        }
        expect(sent).toBeGreaterThan(10);
      });
    },
  );

  test.concurrent.each(['message', 'operation'] as const)(
    'a string the redactor does not leave unchanged in the %s still gets the hash of the desk, which sanitises twice',
    async (field) => {
      await withCorpus(({ deps }) => {
        for (const probe of NON_IDEMPOTENT) {
          const raw = backendLogEvent({ [field]: probe });
          const onePass = sanitised(deps, raw);

          const outcome = toStructuredEvent(structuredDeps(deps), onePass);

          expect(
            deps.redact
              .forProfile('healthcare-de')
              .redactText(deps.redact.forProfile('healthcare-de').redactText(probe)),
          ).not.toBe(deps.redact.forProfile('healthcare-de').redactText(probe));
          expect(hashOf(deps, onePass)).not.toBe(hashOf(deps, atDesk(deps, raw)));
          expect(outcome).toMatchObject({ status: 'ok', event: { fingerprint: hashOf(deps, atDesk(deps, raw)) } });
        }
      });
    },
  );

  test.concurrent('a value the wire nulls is still in the hash: narrowing happens after hashing', async () => {
    await withCorpus(({ deps }) => {
      const route = 'GET /patients/A123456789?name=Erika Mustermann&dob=12.04.1980';
      const raw = phiMessageEvent(1, { operation: route, errorCode: 'E11.9', exceptionType: 'Mustermann' });
      const real = atDesk(deps, raw);

      const outcome = toStructuredEvent(structuredDeps(deps), sanitised(deps, raw));

      expect(outcome.status).toBe('ok');
      if (outcome.status !== 'ok') return;
      const { event } = outcome;
      expect([event.operation, event.errorCode, event.exceptionType]).toEqual([null, null, null]);
      expect(real.errorCode).toBe('E11.9');
      expect(event.fingerprint).toBe(hashOf(deps, real));
      expect(event.fingerprint).not.toBe(
        hashOf(deps, { ...real, operation: null, errorCode: null, exceptionType: null }),
      );
    });
  });
});

describe('toStructuredEvent', () => {
  test.concurrent(
    'sends only what the wire allows: every field is null or passes its format, nothing else is left',
    async () => {
      await withCorpus(({ deps, raw }) => {
        let sent = 0;
        let notSent = 0;
        for (const { name, event } of raw) {
          const original = sanitised(deps, event);
          const settled = atDesk(deps, event);

          const outcome = toStructuredEvent(structuredDeps(deps), original);

          if (outcome.status !== 'ok') {
            notSent += 1;
            expect({ name, reason: outcome.reason }).toEqual({ name, reason: 'service_not_configured' });
            expect({ name, listed: STRUCTURED_SERVICES.includes(settled.service) }).toEqual({ name, listed: false });
            continue;
          }
          sent += 1;
          const wire = outcome.event;
          expect({ name, text: [wire.message, wire.exceptionMessage, wire.exceptionCause, wire.stacktrace] }).toEqual({
            name,
            text: ['', null, null, null],
          });
          expect({ name, naturalKey: wire.naturalKey }).toEqual({ name, naturalKey: sha256(original.naturalKey) });
          expect({ name, service: STRUCTURED_SERVICES.includes(wire.service) }).toEqual({ name, service: true });
          expect({ name, environment: [null, 'development'].includes(wire.environment) }).toEqual({
            name,
            environment: true,
          });
          for (const field of NARROWED) {
            const value = wire[field];
            expect({ name, field, ok: value === null || allowStructured(field, value) === value }).toEqual({
              name,
              field,
              ok: true,
            });
            expect({ name, field, same: value === null || value === settled[field] }).toEqual({
              name,
              field,
              same: true,
            });
          }
          expect({ name, frames: wire.frames }).toEqual({ name, frames: settled.frames });
        }
        expect(sent).toBeGreaterThan(10);
        expect(notSent).toBeGreaterThan(1);
      });
    },
  );

  test.concurrent('a collector that lists no service sends every service with a well-formed name', async () => {
    await withCorpus(({ deps }) => {
      const open = structuredDeps(deps, { services: [] });

      expect([
        toStructuredEvent(open, sanitised(deps, backendLogEvent({ service: 'request-hub' }))),
        toStructuredEvent(open, sanitised(deps, backendLogEvent({ service: 'Mustermann' }))),
      ]).toMatchObject([
        { status: 'ok', event: { service: 'request-hub' } },
        { status: 'rejected', reason: 'service_not_configured' },
      ]);
    });
  });

  test.concurrent('an event whose service is not configured is not sent, whatever else it holds', async () => {
    await withCorpus(({ deps }) => {
      const only = ['shop-backend'];

      const foreign = toStructuredEvent(
        structuredDeps(deps, { services: only }),
        sanitised(deps, backendLogEvent({ service: 'shop-frontend' })),
      );
      const unknown = toStructuredEvent(
        structuredDeps(deps, { services: only }),
        sanitised(deps, backendLogEvent({ service: 'Mustermann' })),
      );
      const configured = toStructuredEvent(
        structuredDeps(deps, { services: only }),
        sanitised(deps, backendLogEvent()),
      );

      expect(foreign).toEqual({ status: 'rejected', reason: 'service_not_configured' });
      expect(unknown).toEqual({ status: 'rejected', reason: 'service_not_configured' });
      expect(configured.status).toBe('ok');
    });
  });

  test.concurrent('the environment is the configured tag or null, never another value', async () => {
    await withCorpus(({ deps }) => {
      const send = (environment: string | null) =>
        emitStructured(deps, sanitised(deps, backendLogEvent({ environment }))).environment;

      expect([send('development'), send('production'), send('e2e'), send(null)]).toEqual([
        'development',
        null,
        null,
        null,
      ]);
    });
  });

  test.concurrent.each([
    'Mustermann',
    'Erika Mustermann',
    'Development',
    'DEVELOPMENT',
    'development2',
    'development.local',
    'dev',
    'A123456789',
    '12.04.1980',
    'Patientin Erika Mustermann, E11.9',
  ])('the environment %s is sent as null: only the configured tag leaves the collector', async (name) => {
    await withCorpus(({ deps }) => {
      const wire = emitStructured(deps, sanitised(deps, backendLogEvent({ environment: name })));

      expect(wire.environment).toBeNull();
      expect(corpusHits(JSON.stringify(wire))).toEqual([]);
    });
  });

  test.concurrent('the tag is the error source tag the collector is configured with, whatever its value', async () => {
    await withCorpus(({ deps }) => {
      const send = (environment: string, environmentTag: string) =>
        emitStructured(deps, sanitised(deps, backendLogEvent({ environment })), { environmentTag }).environment;

      expect([send('prod-eu', 'prod-eu'), send('prod-eu', 'development'), send('development', 'prod-eu')]).toEqual([
        'prod-eu',
        null,
        null,
      ]);
    });
  });

  test.concurrent.each([
    '12.04.80',
    '03.07.56',
    'v12.04.80',
    '12.04.80-rc.1',
    '1.2.03',
    '1980.4.12',
    '2026.11.22',
    '12.04',
  ])('a service version shaped like a date, %s, is sent as null and changes no hash', async (version) => {
    await withCorpus(({ deps }) => {
      const dated = backendLogEvent({ serviceVersion: version });
      const legitimate = backendLogEvent({ serviceVersion: '1.117.0' });
      const absent = backendLogEvent({ serviceVersion: null });

      const wire = emitStructured(deps, sanitised(deps, dated));

      expect(sanitised(deps, dated).serviceVersion).toBe(version);
      expect(wire.serviceVersion).toBeNull();
      expect(JSON.stringify(wire)).not.toContain(version);
      expect(wire.fingerprint).toBe(hashOf(deps, atDesk(deps, dated)));
      expect(wire.fingerprint).toBe(emitStructured(deps, sanitised(deps, legitimate)).fingerprint);
      expect(wire.fingerprint).toBe(emitStructured(deps, sanitised(deps, absent)).fingerprint);
    });
  });

  test.concurrent('the natural key is sent as its SHA-256, not as it is', async () => {
    await withCorpus(({ deps }) => {
      const key = 'logs|00000000000000001111aaaa2222bbbb3333cccc|2026-11-13T08:00:00.123456789Z|3c4b5a6d7e8f9a0b|1';

      const wire = emitStructured(deps, sanitised(deps, backendLogEvent({ naturalKey: key })));

      expect(wire.naturalKey).toBe(sha256(key));
      expect(wire.naturalKey).toMatch(/^[0-9a-f]{64}$/);
      expect(JSON.stringify(wire)).not.toContain('00000000000000001111aaaa2222bbbb3333cccc');
    });
  });

  test.concurrent.each([
    ['a trace id of 32 hex characters', '4bf92f3577b34da6a3ce929d0e0e4736', '4bf92f3577b34da6a3ce929d0e0e4736'],
    ['the same in upper case', '4BF92F3577B34DA6A3CE929D0E0E4736', '4bf92f3577b34da6a3ce929d0e0e4736'],
    ['10 hex characters', 'A123456789', null],
    ['8 hex characters', '1a2b3c4d', null],
    ['16 hex characters (a span id)', '00f067aa0ba902b7', null],
    ['31 hex characters', '4bf92f3577b34da6a3ce929d0e0e473', null],
    ['33 hex characters', '4bf92f3577b34da6a3ce929d0e0e47361', null],
    ['32 characters, one of them not hex', '4bf92f3577b34da6a3ce929d0e0e473g', null],
  ])('trace id: %s', async (_name, traceId, expected) => {
    await withCorpus(({ deps }) => {
      expect(emitStructured(deps, sanitised(deps, backendLogEvent({ traceId }))).traceId).toBe(expected);
    });
  });

  test.concurrent.each([
    ['a span id of 16 hex characters', '00f067aa0ba902b7', '00f067aa0ba902b7'],
    ['10 hex characters', 'B987654321', null],
    ['32 hex characters (a trace id)', '4bf92f3577b34da6a3ce929d0e0e4736', null],
    ['15 hex characters', '00f067aa0ba902b', null],
    ['17 hex characters', '00f067aa0ba902b7a', null],
  ])('span id: %s', async (_name, spanId, expected) => {
    await withCorpus(({ deps }) => {
      expect(emitStructured(deps, sanitised(deps, backendLogEvent({ spanId }))).spanId).toBe(expected);
    });
  });

  test.concurrent(
    'level, failure kind and setup step come from the closed sets the desk publishes from, anything else is null',
    async () => {
      await withCorpus(({ deps }) => {
        const closed = emitStructured(
          deps,
          sanitised(deps, backendLogEvent({ level: 'FATAL', failureKind: 'no-responders', setupStep: 'credentials' })),
        );
        const open = emitStructured(
          deps,
          sanitised(
            deps,
            backendLogEvent({ level: 'Geburtsdatum', failureKind: 'Mustermann', setupStep: 'Versichertennummer' }),
          ),
        );

        expect([closed.level, closed.failureKind, closed.setupStep]).toEqual(['fatal', 'no-responders', 'credentials']);
        expect([open.level, open.failureKind, open.setupStep]).toEqual([null, null, null]);
      });
    },
  );

  test.concurrent('the PHI route is not sent as an operation and keeps the hash of the real route', async () => {
    await withCorpus(({ deps }) => {
      const route = 'GET /patients/A123456789?name=Erika Mustermann&dob=12.04.1980';
      const original = sanitised(deps, phiMessageEvent(1, { operation: route }));

      const wire = emitStructured(deps, original);

      expect(original.operation).toBe('GET /patients/<kvnr>?name=<name>&dob=<dob>');
      expect(deps.fingerprint.keyParts(atDesk(deps, phiMessageEvent(1, { operation: route }))).operation).toBe(
        'GET /patients/<kvnr>?name=<name>&dob=<ts>',
      );
      expect(wire.operation).toBeNull();
      expect(wire.fingerprint).toBe(hashOf(deps, atDesk(deps, phiMessageEvent(1, { operation: route }))));
    });
  });

  test.concurrent.each([
    ['shop.eu.stock.get', 'shop.eu.stock.get'],
    ['flow.realtime-get', 'flow.realtime-get'],
    ['/auth/login/password-reset', '/auth/login/password-reset'],
    ['/api/patients/123456/diagnoses/7', '/api/patients/<n>/diagnoses/<n>'],
    ['/api/tenants/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b/rooms', '/api/tenants/<id>/rooms'],
    ['GET /patients/<n>', null],
    ['E11.9', null],
    ['Erika Mustermann', null],
    ['flow.step1', 'flow.step1'],
    ['app.i18n.load', 'app.i18n.load'],
    ['flow.step11', null],
    ['/patients/p4711', null],
    ['/patients/i10', null],
  ])('operation %s is sent as %s', async (operation, expected) => {
    await withCorpus(({ deps }) => {
      expect(emitStructured(deps, sanitised(deps, backendLogEvent({ operation }))).operation).toBe(expected);
    });
  });

  test.concurrent('an operation longer than the bound is null, not cut', async () => {
    await withCorpus(({ deps }) => {
      const operation = `/${Array.from({ length: 140 }, (_, index) => index % 9).join('/')}`;
      const original = sanitised(deps, backendLogEvent({ operation }));

      const wire = emitStructured(deps, original);

      expect(original.operation?.length).toBeLessThanOrEqual(300);
      expect(wire.operation).toBeNull();
      expect(STRUCTURED_MAX_OPERATION).toBe(120);
      expect(wire.fingerprint).toBe(hashOf(deps, atDesk(deps, backendLogEvent({ operation }))));
    });
  });

  test.concurrent('the corpus in every field is never in the event, which is sent or not sent', async () => {
    await withCorpus(({ deps }) => {
      let sent = 0;
      for (const entry of [...PHI_CORPUS, PHI_CORPUS.join(', '), PHI_CORPUS.join(' ')]) {
        const raw = backendLogEvent({
          naturalKey: `logs|${entry}|${entry}|1`,
          serviceVersion: entry,
          environment: entry,
          level: entry,
          operation: entry,
          errorCode: entry,
          exceptionType: entry,
          failureKind: entry,
          setupStep: entry,
          traceId: entry,
          spanId: entry,
        });
        const first = sanitizeErrorEvent(deps.redact.forProfile('healthcare-de'), raw);
        if (first.status !== 'ok') continue;

        const outcome = toStructuredEvent(structuredDeps(deps), first.event);

        if (outcome.status !== 'ok') continue;
        sent += 1;
        expect({ entry, hits: corpusHits(JSON.stringify(outcome.event)) }).toEqual({ entry, hits: [] });
      }
      expect(sent).toBeGreaterThan(20);
    });
  });
});

const ASCII_FOLDS: readonly (readonly [string, string])[] = [
  ['ß', 'ss'],
  ['ü', 'ue'],
  ['ö', 'oe'],
  ['ä', 'ae'],
  ['ı', 'i'],
];

function wordsOf(entry: string): string[] {
  const folded = ASCII_FOLDS.reduce((text, [from, to]) => text.replaceAll(from, to), entry.toLowerCase());
  return folded
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== '');
}

const pascal = (words: readonly string[]): string =>
  words.map((word) => `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`).join('');

const SHAPES: Record<'errorCode' | 'exceptionType' | 'operation', (words: string[]) => string[]> = {
  errorCode: (words) => [words.join('_'), words.join('_').toUpperCase()],
  exceptionType: (words) => [`${pascal(words)}Error`, words.join('_').toUpperCase()],
  operation: (words) => [
    words.join('.'),
    words.join('-'),
    `/patients/${words.join('-')}`,
    `patients.${words.join('-')}`,
  ],
};

const RESIDUAL_ERROR_CODE = [
  'Erika Mustermann',
  'Hans-Jürgen Weißgerber',
  'Özlem Yıldırım',
  'Hauptstraße 12',
  'Lindenallee 7a',
  'erika.mustermann@web.de',
  'hj.weissgerber@t-online.de',
  'E11.9',
  'F32.1',
  'Diabetes mellitus Typ 2',
  'mittelgradige depressive Episode',
  'essentielle Hypertonie',
];

const RESIDUAL_EXCEPTION_TYPE = [
  'Erika Mustermann',
  'Mustermann',
  'Hans-Jürgen Weißgerber',
  'Weißgerber',
  'Özlem Yıldırım',
  'Yıldırım',
  'Hauptstraße 12',
  'Lindenallee 7a',
  'erika.mustermann@web.de',
  'hj.weissgerber@t-online.de',
  'E11.9',
  'F32.1',
  'I10',
  'Diabetes mellitus Typ 2',
  'mittelgradige depressive Episode',
  'essentielle Hypertonie',
  'Versichertennummer',
  'Geburtsdatum',
];

const RESIDUAL_OPERATION = [
  'Erika Mustermann',
  'Mustermann',
  'Hans-Jürgen Weißgerber',
  'Weißgerber',
  'Özlem Yıldırım',
  'Yıldırım',
  'Lindenallee 7a',
  'erika.mustermann@web.de',
  'hj.weissgerber@t-online.de',
  'mittelgradige depressive Episode',
  'essentielle Hypertonie',
  'Versichertennummer',
  'Geburtsdatum',
];

describe('RESIDUAL LIMIT, open question 1 of C4b: a value shaped like a legitimate one cannot be told apart', () => {
  test.concurrent('no corpus entry reaches the wire as it is, in any of the fields the formats govern', async () => {
    await withCorpus(({ deps }) => {
      const reached: [string, string][] = [];
      for (const entry of [...PHI_CORPUS, PHI_CORPUS.join(', '), PHI_CORPUS.join(' ')]) {
        for (const field of ['errorCode', 'exceptionType', 'operation', 'serviceVersion'] as const) {
          const first = sanitizeErrorEvent(
            deps.redact.forProfile('healthcare-de'),
            backendLogEvent({ [field]: entry }),
          );
          if (first.status !== 'ok') continue;
          const outcome = toStructuredEvent(structuredDeps(deps), first.event);
          if (outcome.status === 'ok' && outcome.event[field] !== null) reached.push([field, entry]);
        }
      }

      expect(reached).toEqual([]);
    });
  });

  test.concurrent(
    'a corpus entry spelled as an identifier does, and these are exactly the entries that do',
    async () => {
      await withCorpus(({ deps }) => {
        const reached: Record<'errorCode' | 'exceptionType' | 'operation', string[]> = {
          errorCode: [],
          exceptionType: [],
          operation: [],
        };
        for (const entry of PHI_CORPUS) {
          for (const field of ['errorCode', 'exceptionType', 'operation'] as const) {
            const spelled = SHAPES[field](wordsOf(entry));
            const passes = spelled.some((variant) => {
              const first = sanitizeErrorEvent(
                deps.redact.forProfile('healthcare-de'),
                backendLogEvent({ [field]: variant }),
              );
              if (first.status !== 'ok') return false;
              const outcome = toStructuredEvent(structuredDeps(deps), first.event);
              return outcome.status === 'ok' && spelled.includes(outcome.event[field] ?? '');
            });
            if (passes) reached[field].push(entry);
          }
        }

        expect(reached).toEqual({
          errorCode: RESIDUAL_ERROR_CODE,
          exceptionType: RESIDUAL_EXCEPTION_TYPE,
          operation: RESIDUAL_OPERATION,
        });
      });
    },
  );
});

describe('RESIDUAL LIMIT, service versions: a date that is also a valid semantic version is sent', () => {
  test.concurrent.each(['12.4.80', '3.7.56', '4.12.80', '80.4.12', '26.11.22', 'v12.4.80', '12.4.80-rc.1'])(
    '%s reaches the wire, and these are the shapes (d.m.yy, m.d.yy, yy.m.d without a zero)',
    async (version) => {
      await withCorpus(({ deps }) => {
        const wire = emitStructured(deps, sanitised(deps, backendLogEvent({ serviceVersion: version })));

        expect(wire.serviceVersion).toBe(version);
      });
    },
  );
});

describe('RESIDUAL LIMIT, frames: a repository frame is sent as the redactor leaves it', () => {
  test.concurrent(
    'a bare token as the function or the file name of a repository frame passes, and these are the entries',
    async () => {
      await withCorpus(({ deps }) => {
        const reached: Record<'function' | 'file', string[]> = { function: [], file: [] };
        for (const entry of PHI_CORPUS) {
          const stacks = {
            function: `Error: x\n    at ${entry} (apps/backend/flows/x.ts:12:3)`,
            file: `Error: x\n    at fn (apps/backend/flows/${entry}.ts:3:1)`,
          };
          for (const kind of ['function', 'file'] as const) {
            const first = sanitizeErrorEvent(
              deps.redact.forProfile('healthcare-de'),
              backendLogEvent({ stacktrace: stacks[kind] }),
            );
            if (first.status !== 'ok') continue;
            const outcome = toStructuredEvent(structuredDeps(deps), first.event);
            if (outcome.status === 'ok' && corpusHits(JSON.stringify(outcome.event.frames)).length > 0) {
              reached[kind].push(entry);
            }
          }
        }

        expect(reached).toEqual({
          function: [
            'Mustermann',
            '12.04.80',
            '03.07.56',
            'E11.9',
            'F32.1',
            'I10',
            'Versichertennummer',
            'Geburtsdatum',
          ],
          file: [
            'Mustermann',
            '12.04.1980',
            '03/07/1956',
            '12.04.80',
            '03.07.56',
            'E11.9',
            'F32.1',
            'I10',
            'Versichertennummer',
            'Geburtsdatum',
          ],
        });
      });
    },
  );
});

describe('the round trip through the central sanitiser', () => {
  test.concurrent('the event a redacted collector emits comes back unchanged', async () => {
    await withCorpus(({ deps, raw }) => {
      for (const { name, event } of raw) {
        const emitted = sanitised(deps, event);

        expect({ name, result: sanitizeErrorEvent(deps.redact.forProfile('healthcare-de'), emitted) }).toEqual({
          name,
          result: { status: 'ok', event: emitted },
        });
      }
    });
  });

  test.concurrent(
    'the event a structured collector emits comes back unchanged and passes the desk formats',
    async () => {
      await withCorpus(({ deps, raw }) => {
        let sent = 0;
        for (const { name, event } of raw) {
          const outcome = toStructuredEvent(structuredDeps(deps), sanitised(deps, event));
          if (outcome.status !== 'ok') continue;
          sent += 1;

          for (const binding of DESK_BINDINGS) {
            expect({ name, result: sanitizeStructuredEvent(deps, outcome.event, binding) }).toEqual({
              name,
              result: { status: 'ok', event: outcome.event },
            });
          }
        }
        expect(sent).toBeGreaterThan(10);
      });
    },
  );

  test.concurrent('whatever an operation looks like, what is sent comes back unchanged from the desk', async () => {
    await withCorpus(({ deps }) => {
      const operations = [
        'GET /patients/A123456789?name=Erika Mustermann&dob=12.04.1980',
        "GET /search?mail='x@y.de'",
        'GET /search?name=1\n[',
        'shop.eu.stock.get',
        '/auth/login/password-reset',
        'GET /api/patients/123456/diagnoses/7',
        '/api/patients/123456/diagnoses/7',
        ...generatedOperations(4_000),
      ];
      const changed: string[] = [];
      let kept = 0;

      for (const operation of operations) {
        const outcome = toStructuredEvent(structuredDeps(deps), sanitised(deps, backendLogEvent({ operation })));
        if (outcome.status !== 'ok') throw new Error('backend log event not sent');
        const atDeskResult = sanitizeStructuredEvent(deps, outcome.event, DESK_BINDINGS[0]);
        if (outcome.event.operation !== null) kept += 1;
        if (atDeskResult.status !== 'ok' || atDeskResult.event.operation !== outcome.event.operation) {
          changed.push(operation);
        }
      }

      expect(changed).toEqual([]);
      expect(kept).toBeGreaterThan(20);
    });
  });
});

describe('the desk binds a structured event to its error source', () => {
  const BINDING = { environmentTag: 'development', services: [] } as const;
  const LISTED = { environmentTag: 'development', services: ['shop-backend', 'shop-frontend'] } as const;

  const wireOf = (deps: Deps, overrides: Record<string, unknown> = {}) => ({
    ...emitStructured(deps, sanitised(deps, backendLogEvent())),
    ...overrides,
  });

  test.concurrent.each([
    ['a surname', 'Mustermann'],
    ['a full name', 'Erika Mustermann'],
    ['another environment', 'production'],
    ['the environment name instead of the tag', 'staging'],
    ['the tag in capitals', 'Development'],
    ['the tag with a trailing space', 'development '],
    ['the tag with a leading space', ' development'],
    ['a longer value that starts with the tag', 'development-Mustermann'],
    ['an empty string', ''],
  ])('an environment that is %s is invalid at the environment path and stored nowhere', async (_name, environment) => {
    await withCorpus(({ deps }) => {
      const result = sanitizeStructuredEvent(deps, wireOf(deps, { environment }), BINDING);

      expect(result).toEqual({ status: 'invalid', issues: [{ path: ['environment'], code: 'environment_mismatch' }] });
    });
  });

  test.concurrent(
    'an environment that is null, absent or exactly the tag of the error source is accepted',
    async () => {
      await withCorpus(({ deps }) => {
        const { environment: _removed, ...absent } = wireOf(deps);

        const accepted = [
          sanitizeStructuredEvent(deps, wireOf(deps, { environment: 'development' }), BINDING),
          sanitizeStructuredEvent(deps, wireOf(deps, { environment: null }), BINDING),
          sanitizeStructuredEvent(deps, absent, BINDING),
          sanitizeStructuredEvent(deps, wireOf(deps, { environment: 'prod-eu' }), {
            environmentTag: 'prod-eu',
            services: [],
          }),
        ];

        expect(accepted.map((result) => result.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
      });
    },
  );

  test.concurrent(
    'with a list of services on the error source, a service outside it is invalid at the service path',
    async () => {
      await withCorpus(({ deps }) => {
        const foreign = sanitizeStructuredEvent(deps, wireOf(deps, { service: 'shop-worker' }), LISTED);
        const surname = sanitizeStructuredEvent(deps, wireOf(deps, { service: 'mustermann' }), LISTED);
        const listed = sanitizeStructuredEvent(deps, wireOf(deps, { service: 'shop-frontend' }), LISTED);

        expect(foreign).toEqual({ status: 'invalid', issues: [{ path: ['service'], code: 'service_not_allowed' }] });
        expect(surname).toEqual({ status: 'invalid', issues: [{ path: ['service'], code: 'service_not_allowed' }] });
        expect(listed.status).toBe('ok');
      });
    },
  );

  test.concurrent.each([
    ['a capitalised name', 'Mustermann'],
    ['a name with a space', 'Erika Mustermann'],
    ['an address', 'Hauptstrasse 12'],
    ['a long digit run', 'x1234567'],
    ['an empty string', ''],
    ['a value past the bound', 'a'.repeat(121)],
  ])('without a list of services the general service format applies: %s is invalid', async (_name, service) => {
    await withCorpus(({ deps }) => {
      const result = sanitizeStructuredEvent(deps, wireOf(deps, { service }), BINDING);

      expect(result.status).toBe('invalid');
      expect(JSON.stringify(result)).not.toContain('Mustermann');
    });
  });

  test.concurrent.each(['shop-backend', 'kiosk', 'example-stack-scheduler-1', 'unknown', 'a.b_c-d'])(
    'without a list of services, %s passes the general service format',
    async (service) => {
      await withCorpus(({ deps }) => {
        expect(sanitizeStructuredEvent(deps, wireOf(deps, { service }), BINDING).status).toBe('ok');
      });
    },
  );

  test.concurrent('a format issue and a binding issue are reported together, by path and code only', async () => {
    await withCorpus(({ deps }) => {
      const result = sanitizeStructuredEvent(
        deps,
        wireOf(deps, { environment: 'Erika Mustermann', serviceVersion: '12.04.80' }),
        BINDING,
      );

      expect(result).toEqual({
        status: 'invalid',
        issues: [
          { path: ['serviceVersion'], code: 'custom' },
          { path: ['environment'], code: 'environment_mismatch' },
        ],
      });
    });
  });

  test.concurrent.each([
    '/12/04/1980',
    '/12.04.1980',
    '/1980-04-12',
    '/12/04/80',
    '/api/patients/12/diagnoses',
    'D12-04-1980',
    'a.b-12-04-80',
    'flow.billing-2024-01',
  ])('a dated operation, %s: the collector never sends it, the desk refuses it', async (operation) => {
    await withCorpus(({ deps }) => {
      const sent = emitStructured(deps, sanitised(deps, backendLogEvent({ operation }))).operation;

      const refused = sanitizeStructuredEvent(deps, wireOf(deps, { operation }), BINDING);

      expect(sent === null || sent.includes('<n>')).toBe(true);
      expect(sent).not.toBe(operation);
      expect(refused).toEqual({ status: 'invalid', issues: [{ path: ['operation'], code: 'custom' }] });
    });
  });
});

describe('the structured wire type', () => {
  test.concurrent('a structured batch cannot be built from sanitised events', async () => {
    await withCorpus(({ deps, raw }) => {
      const events: readonly SanitizedErrorEvent[] = raw.map(({ event }) => sanitised(deps, event));
      const sendable = events.filter((event) => STRUCTURED_SERVICES.includes(event.service));

      // @ts-expect-error a structured batch holds StructuredErrorEvent, whose message is the literal ''
      const wrong: IngestBatch = { payload: 'structured', events };
      const right: IngestBatch = {
        payload: 'structured',
        events: sendable.map((event) => emitStructured(deps, event)),
      };

      expect(wrong.events).toHaveLength(raw.length);
      expect(right.events.every((event) => event.message === '')).toBe(true);
    });
  });
});
