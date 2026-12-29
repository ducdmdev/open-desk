import { readFileSync } from 'node:fs';
import { type ErrorEvent, sanitizeErrorEvent } from '@desk/domain/ingest.ts';
import { logRecordsToEvents } from '@desk/scan/adapters/victoria/logs.ts';
import { traceToEvents } from '@desk/scan/adapters/victoria/traces.ts';
import { allowStructured, allowValue, type StructuredField } from '@desk/utilities/allowlist-formats.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope } from '@pumped-fn/lite';
import { parseLogsJson } from '@scripts/fake-victoria.ts';
import { backendLogEvent, erroredSpanEvent, frontendOtlpEvent } from '@tests/fixtures/error-events.ts';
import { PHI_CORPUS, phiMessageEvent } from '@tests/fixtures/phi-corpus.ts';
import { victoriaFixtureData } from '@tests/fixtures/victoria.ts';
import { describe, expect, test } from 'vitest';

type MeasuredField = Extract<
  StructuredField,
  'serviceVersion' | 'level' | 'operation' | 'errorCode' | 'exceptionType' | 'traceId' | 'spanId'
>;

const MEASURED_FIELDS: readonly MeasuredField[] = [
  'serviceVersion',
  'level',
  'operation',
  'errorCode',
  'exceptionType',
  'traceId',
  'spanId',
];

const MEASURED: Record<MeasuredField, readonly string[]> = {
  serviceVersion: ['0.0.0', 'development', 'e2e'],
  level: ['error'],
  operation: [
    'action.order.add-note',
    'console.error',
    'example.synthetic.topic',
    'flow.auth-session-token',
    'flow.billing-submit',
    'flow.orders-add-note',
    'flow.realtime-get',
    'flow.roles-deactivate',
    'realtime.realtime-kv.channel',
    'shop.eu.stock.get',
    'shop.orders.list',
  ],
  errorCode: [
    'AUTH-SESSION-TOKEN_ERROR_EXPIRED',
    'BILLING-SUBMIT_FAILED',
    'CATALOG_UPSTREAM-ERROR',
    'ORDERS-ADD-NOTE_VALIDATION_INVALID-INPUT',
    'ORDER_ADD-NOTE_FAILED',
    'REALTIME-GET_ERROR_NOT-FOUND',
    'REALTIME-GET_READ_FAILED',
    'realtime_failed',
  ],
  exceptionType: [
    'CatalogError',
    'ClosedConnectionError',
    'Error',
    'ORDERS-ADD-NOTE_VALIDATION_INVALID-INPUT',
    'REALTIME-GET_ERROR_NOT-FOUND',
    'ROLES-DEACTIVATE_CONFLICT_IN-USE',
    'TraceError',
    'ZodError',
  ],
  traceId: [
    '0123456789abcdef0123456789abcdef',
    '4bf92f3577b34da6a3ce929d0e0e4736',
    '5bf92f3577b34da6a3ce929d0e0e4737',
    '6bf92f3577b34da6a3ce929d0e0e4738',
    '7bf92f3577b34da6a3ce929d0e0e4739',
    'a7b075da57a033992b06e14d97f08391',
    'b8c186eb68b144aa3c17f25ea8019402',
    'c9d297fc79c255bb4d28036fb9120513',
    'd0e3a80d8ad366cc5e391470ca231624',
  ],
  spanId: [
    '00f067aa0ba902b7',
    '0123456789abcdef',
    '10f067aa0ba902b8',
    '1111111111111111',
    '20f067aa0ba902b9',
    '3333333333333333',
    '4444444444444444',
    '542189589832b287',
    '5555555555555555',
  ],
};

async function fixtureValues(): Promise<Record<MeasuredField, string[]>> {
  const scope = createScope();
  try {
    const clock = await scope.resolve(dateUtility);
    const redact = (await scope.resolve(redactUtility)).forProfile('healthcare-de');
    const data = victoriaFixtureData();
    const live = parseLogsJson(
      readFileSync(new URL('../fixtures/victoria/live-shapes.ndjson', import.meta.url), 'utf8'),
    );
    const events: ErrorEvent[] = [...logRecordsToEvents(data.logs).events, ...logRecordsToEvents(live).events];
    for (const trace of data.traces) {
      const services = new Set(Object.values(trace.processes).map((process) => process.serviceName));
      for (const service of services) {
        for (const environment of [null, 'development', 'e2e']) {
          events.push(...traceToEvents(clock, trace, { service, environment }).events);
        }
      }
    }
    const named: Record<string, unknown>[] = [
      backendLogEvent(),
      frontendOtlpEvent(),
      erroredSpanEvent(),
      phiMessageEvent(1),
    ];
    const seen: Record<MeasuredField, Set<string>> = {
      serviceVersion: new Set(),
      level: new Set(),
      operation: new Set(),
      errorCode: new Set(),
      exceptionType: new Set(),
      traceId: new Set(),
      spanId: new Set(),
    };
    for (const raw of [...events, ...named]) {
      const first = sanitizeErrorEvent(redact, raw);
      if (first.status !== 'ok') continue;
      const second = sanitizeErrorEvent(redact, first.event);
      if (second.status !== 'ok') continue;
      for (const field of MEASURED_FIELDS) {
        const value = second.event[field];
        if (value !== null) seen[field].add(value);
      }
    }
    return {
      serviceVersion: [...seen.serviceVersion].sort(),
      level: [...seen.level].sort(),
      operation: [...seen.operation].sort(),
      errorCode: [...seen.errorCode].sort(),
      exceptionType: [...seen.exceptionType].sort(),
      traceId: [...seen.traceId].sort(),
      spanId: [...seen.spanId].sort(),
    };
  } finally {
    await scope.dispose();
  }
}

describe('the real values of the fixtures', () => {
  test.concurrent('are the measured table, and every one passes the structured format of its field', async () => {
    const values = await fixtureValues();

    expect(values).toEqual(MEASURED);
    for (const field of MEASURED_FIELDS) {
      expect({ field, refused: values[field].filter((value) => allowStructured(field, value) !== value) }).toEqual({
        field,
        refused: [],
      });
    }
  });

  test.concurrent.each([
    ['operation', '$SYS.REQ.USER.AUTH'],
    ['operation', 'kioskeffect.exampleOperation'],
    ['operation', 'servicecall-build'],
    ['operation', '/auth/login/password-reset'],
    ['operation', '/auth/login/credentials'],
    ['operation', '/api/patients/<n>/diagnoses/<n>'],
    ['operation', '/api/tenants/<id>/rooms'],
    ['errorCode', 'VALIDATION_ERROR'],
    ['errorCode', 'EMPLOYEES-P2-51-EVIDENCE_ERROR_NOT-FOUND'],
    ['errorCode', 'EMPLOYEES-RESET-PASSWORD_TECHNICAL_2FA-RESET-FAILED'],
    ['exceptionType', 'TypeError'],
    ['exceptionType', 'DOMException'],
    ['serviceVersion', '1.117.0'],
    ['serviceVersion', 'v1.2.3'],
    ['serviceVersion', '1.2.3-rc.1'],
    ['serviceVersion', 'abc123def4567890abc123def4567890abc12345'],
    ['serviceVersion', 'staging'],
    ['level', 'fatal'],
    ['failureKind', 'no-responders'],
    ['failureKind', 'disconnected'],
    ['failureKind', 'credentials-unavailable'],
    ['setupStep', 'prepare'],
  ] as const)('a shape the repository documents is accepted: %s %s', (field, value) => {
    expect(allowStructured(field, value)).toBe(value);
  });
});

describe('the closed sets', () => {
  test.concurrent.each([
    ['level', ['trace', 'debug', 'info', 'warn', 'warning', 'error', 'fatal', 'ERROR', 'Geburtsdatum', 'err']],
    [
      'failureKind',
      [
        'timeout',
        'no-responders',
        'connection-closed',
        'disconnected',
        'request',
        'envelope-decode',
        'envelope-shape',
        'response-parse',
        'setup',
        'unauthenticated',
        'unknown',
        'credentials-unavailable',
        'scope-key-missing',
        'request-invalid',
        'Mustermann',
        'timeouts',
      ],
    ],
    ['setupStep', ['connection', 'credentials', 'prepare', 'Versichertennummer', 'prepare2']],
  ] as const)('%s is exactly the set the desk publishes from', (field, values) => {
    for (const value of values) {
      expect({ value, structured: allowStructured(field, value) }).toEqual({
        value,
        structured: allowValue(field, value),
      });
    }
  });
});

describe('where allowValue is looser than the structured wire needs', () => {
  test.concurrent.each([
    ['operation', 'E11.9'],
    ['operation', 'F32.1'],
    ['operation', '12.04.1980'],
    ['operation', '1980-04-12'],
    ['serviceVersion', '12.04.1980'],
    ['serviceVersion', '1.4.1980'],
    ['serviceVersion', '12.04.80'],
    ['serviceVersion', '03.07.56'],
    ['serviceVersion', '1980.4.12'],
    ['serviceVersion', '2026.11.22'],
    ['serviceVersion', '1.2.3-rc.01'],
    ['serviceVersion', '03098765432'],
    ['serviceVersion', 'a123456789'],
    ['serviceVersion', 'de89370400440532013000'],
    ['serviceVersion', '1.2.3-Mustermann'],
    ['exceptionType', 'Erika.Mustermann.Error'],
    ['exceptionType', 'mustermannError'],
    ['exceptionType', 'Mustermann_Error'],
  ] as const)('%s %s passes allowValue and not the structured format', (field, value) => {
    expect(allowValue(field, value)).toBe(value);
    expect(allowStructured(field, value)).toBeNull();
  });

  test.concurrent.each([
    ['errorCode', 'realtime_failed'],
    ['exceptionType', 'REALTIME-GET_ERROR_NOT-FOUND'],
    ['serviceVersion', 'e2e'],
  ] as const)('%s %s is a real value that allowValue refuses and the structured format accepts', (field, value) => {
    expect(allowValue(field, value)).toBeNull();
    expect(allowStructured(field, value)).toBe(value);
  });

  test.concurrent.each([
    ['exceptionType', 'Mustermann'],
    ['errorCode', 'I10'],
    ['errorCode', 'E11.9'],
    ['errorCode', 'F32.1'],
  ] as const)('%s %s is refused by allowValue already, the amendment text was wrong about it', (field, value) => {
    expect(allowValue(field, value)).toBeNull();
    expect(allowStructured(field, value)).toBeNull();
  });
});

describe('the German PHI corpus as a value', () => {
  const SENTENCE = PHI_CORPUS.join(', ');
  const NUMERIC_OPERATION = PHI_CORPUS.filter((item) => /[\d@]/.test(item)).join(' ');
  const FIELDS: readonly StructuredField[] = [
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

  test.concurrent('no entry, no sentence of entries and no variant of the case passes any field', () => {
    const passing: [StructuredField, string][] = [];
    for (const value of [...PHI_CORPUS, SENTENCE, NUMERIC_OPERATION]) {
      for (const field of FIELDS) {
        for (const variant of [value, value.toLowerCase(), value.toUpperCase()]) {
          if (allowStructured(field, variant) !== null) passing.push([field, variant]);
        }
      }
    }

    expect(passing).toEqual([]);
  });
});

describe('a trace id and a span id', () => {
  test.concurrent.each([
    ['traceId', 'a'.repeat(32), true],
    ['traceId', 'a'.repeat(31), false],
    ['traceId', 'a'.repeat(33), false],
    ['traceId', 'a'.repeat(10), false],
    ['traceId', 'a'.repeat(16), false],
    ['traceId', 'A'.repeat(32), false],
    ['spanId', 'a'.repeat(16), true],
    ['spanId', 'a'.repeat(15), false],
    ['spanId', 'a'.repeat(17), false],
    ['spanId', 'a'.repeat(32), false],
    ['spanId', 'g'.repeat(16), false],
  ] as const)('%s of %s is accepted: %s', (field, value, accepted) => {
    expect(allowStructured(field, value)).toBe(accepted ? value : null);
  });
});

const REFUSED_VERSIONS = [
  '12.04.80',
  '03.07.56',
  'v12.04.80',
  '01.2.3',
  '1.02.3',
  '1.2.03',
  '00.0.0',
  '0.00.0',
  '0.0.00',
  '12.04.80-rc.1',
  '1.2.3-rc.01',
  '1.2.3-dev.007',
  '1.2.3-beta.00',
  '1980.4.12',
  '1980.04.12',
  '2026.11.22',
  '2026.11.22-rc.1',
  'v2026.11.22',
  '1000.0.0',
  '4.12.1980',
  '12.4.1980',
  '12.04.1980',
  '1.2.1000',
  '12.04',
  '12.4',
  '1.4',
  '1980',
  '1980.4',
  '1.2.3.4',
  '12.4.80.1',
  '12.04.80.1',
  '1980-04-12',
  '12-04-1980',
  '12/04/1980',
  '12_04_1980',
  '12.04.80 ',
  ' 12.4.80',
  '1.2.3-rc.1000',
  '1.2.3-12.04.80',
  '1.2.3+12.04.80',
  '1.2.3-Mustermann',
  '1.2.3-rc.1.2',
  '1.2.3-RC.1',
] as const;

const ACCEPTED_VERSIONS = [
  '0.0.0',
  '0.1.0',
  '1.2.3',
  '1.117.0',
  '1.115.12',
  '999.999.999',
  'v1.2.3',
  '1.2.3-rc',
  '1.2.3-rc.0',
  '1.2.3-rc.1',
  '1.2.3-beta.12',
  '1.2.3-canary.999',
  'development',
  'local',
  'staging',
  'production',
  'e2e',
  'abc123def4567890abc123def4567890abc12345',
] as const;

describe('a service version shaped like a date', () => {
  test.concurrent.each(REFUSED_VERSIONS)('%s is refused', (value) => {
    expect(allowStructured('serviceVersion', value)).toBeNull();
  });

  test.concurrent.each(ACCEPTED_VERSIONS)('%s is accepted', (value) => {
    expect(allowStructured('serviceVersion', value)).toBe(value);
  });

  test.concurrent('no numeric component of a version has a leading zero, in the core or in a pre-release', () => {
    const withZeros: string[] = [];
    for (const core of ['1.2.3', '0.0.0', '10.20.30']) {
      const [major = '', minor = '', patch = ''] = core.split('.');
      for (const candidate of [
        `0${major}.${minor}.${patch}`,
        `${major}.0${minor}.${patch}`,
        `${major}.${minor}.0${patch}`,
        `${core}-rc.0${major}`,
        `${core}-rc.00`,
      ]) {
        if (allowStructured('serviceVersion', candidate) !== null) withZeros.push(candidate);
      }
    }

    expect(withZeros).toEqual([]);
  });
});

describe('RESIDUAL LIMIT, service versions: a date that is also a valid semantic version cannot be told apart', () => {
  test.concurrent.each([
    ['d.m.yy', '12.4.80'],
    ['d.m.yy, one digit each', '3.7.56'],
    ['m.d.yy', '4.12.80'],
    ['yy.m.d', '80.4.12'],
    ['yy.mm.dd without a zero', '26.11.22'],
    ['the same with a v', 'v12.4.80'],
    ['the same with a pre-release', '12.4.80-rc.1'],
  ])('%s: %s passes, because 12.4.80 is a legitimate version number too', (_shape, value) => {
    expect(allowStructured('serviceVersion', value)).toBe(value);
  });
});

const DATE_AND_ID_SHAPES = [
  '12.04.80',
  '03.07.56',
  '12.04.1980',
  '04.12.1980',
  '1980-04-12',
  '1980.04.12',
  '12-04-1980',
  '12_04_1980',
  '12/04/1980',
  '03/07/1956',
  '12.04.',
  '1234567890',
  'A123456789',
  'Z123456789',
  'a123456789',
  'KVNR_A123456789',
  'D12-04-1980',
  'D12_04_1980',
  'D12_04_80',
  'A_12_04_1980',
  'ERR_12_04_80',
  'ERR-12-04-1980_FAILED',
  'err_12_04_1980',
  'D_1980_04_12',
  'x.d12-04-80',
  'a.b-12-04-80',
  '/12/04/1980',
  '/12/04/80',
  '/12.04.1980',
  '/1980-04-12',
  '/x/12/04/1980',
  '/12',
  '/04',
] as const;

const STRUCTURED_FIELDS: readonly StructuredField[] = [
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

describe('a date, a KVNR-like value and an identifier spelled from one, in every structured field', () => {
  test.concurrent.each(DATE_AND_ID_SHAPES)('%s passes no field', (value) => {
    expect(STRUCTURED_FIELDS.filter((field) => allowStructured(field, value) !== null)).toEqual([]);
  });

  test.concurrent.each(DATE_AND_ID_SHAPES.flatMap((value) => [value.toUpperCase(), value.toLowerCase()]))(
    'the case variant %s passes no field',
    (value) => {
      expect(STRUCTURED_FIELDS.filter((field) => allowStructured(field, value) !== null)).toEqual([]);
    },
  );
});

describe('an operation: no component made of digits only, which the fingerprint normaliser could never send', () => {
  test.concurrent.each([
    '/12/04/1980',
    '/api/patients/12/diagnoses',
    '/api/2/users',
    '/api/v1.2/users',
    '/p2-51-evidence',
    'flow.employees-p2-51-evidence',
    'flow.billing-2024-01',
    'billing.v1_2',
  ])('%s is refused', (value) => {
    expect(allowStructured('operation', value)).toBeNull();
  });

  test.concurrent.each([
    '/api/v1/users',
    '/auth/2fa/reset',
    '/api/patients/<n>/diagnoses/<n>',
    '/api/tenants/<id>/rooms',
    '/files/<hex>',
    'flow.user-2fa-reset',
    'flow.billing-p2',
    'action.order.add-note',
    '$SYS.REQ.USER.AUTH',
  ])('%s is accepted', (value) => {
    expect(allowStructured('operation', value)).toBe(value);
  });
});

describe('an error code and an exception type: no two numeric components side by side', () => {
  test.concurrent.each([
    'ERR_12_04_1980',
    'ERR_12_04',
    'ERR-12-04_FAILED',
    'REQUEST_FAILED_2026_11_22',
    'd12_04_1980',
    'request_12_04',
    'a_1980_04_12',
  ])('%s is refused as an error code', (value) => {
    expect(allowStructured('errorCode', value)).toBeNull();
  });

  test.concurrent.each(['ERR_12_04_1980', 'ERR-12-04_FAILED', 'REQUEST_FAILED_2026_11_22'])(
    '%s is refused as an exception type',
    (value) => {
      expect(allowStructured('exceptionType', value)).toBeNull();
    },
  );

  test.concurrent.each([
    'EMPLOYEES-P2-51-EVIDENCE_ERROR_NOT-FOUND',
    'EMPLOYEES-RESET-PASSWORD_TECHNICAL_2FA-RESET-FAILED',
    'HTTP_404',
    'REQUEST_FAILED_500',
    'ERROR_1980',
    'realtime_failed',
    'request_2fa_failed',
  ])('%s is accepted: one numeric component is a code, not a date', (value) => {
    expect(allowStructured('errorCode', value)).toBe(value);
  });
});
