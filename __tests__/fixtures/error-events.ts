export type ErrorEventFixture = Record<string, unknown>;

export const PHI_STRINGS = [
  'Erika',
  'Mustermann',
  'Musterfrau',
  'erika@web.de',
  '12.04.1980',
  'A123456789',
  'DE89370400440532013000',
  '+49 176 12345678',
  'Hauptstraße 12',
] as const;

const ZOD_CAUSE_WITH_PHI = JSON.stringify({
  name: 'ZodError',
  message: JSON.stringify([
    {
      code: 'invalid_type',
      expected: 'string',
      path: ['patient', 'lastName'],
      message: 'Invalid input: expected string, received number',
      input: 'Erika Mustermann',
    },
    { code: 'invalid_format', format: 'date', path: ['patient', 'birthDate'], input: '12.04.1980' },
    { code: 'invalid_type', path: ['contacts', 'Erika Musterfrau'], received: 'erika@web.de' },
  ]),
});

export function backendLogEvent(overrides: ErrorEventFixture = {}): ErrorEventFixture {
  return {
    source: 'logs',
    kind: 'log',
    naturalKey: 'logs|stream-backend|2026-11-13T08:00:00.123456789Z|1',
    rawDigest: 'a'.repeat(64),
    occurredAt: '2026-11-13T08:00:00.123456789Z',
    service: 'shop-backend',
    serviceVersion: 'development',
    environment: 'development',
    level: 'error',
    operation: null,
    errorCode: null,
    exceptionType: null,
    message:
      'realtime-get failed for patient=Erika Mustermann, kvnr A123456789: KV key not found (tenant 0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b)',
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    spanId: '00f067aa0ba902b7',
    ...overrides,
  };
}

export function frontendOtlpEvent(overrides: ErrorEventFixture = {}): ErrorEventFixture {
  return {
    source: 'logs',
    kind: 'log',
    naturalKey: 'logs|stream-frontend|2026-11-13T08:01:00.000Z|1',
    rawDigest: 'b'.repeat(64),
    occurredAt: '2026-11-13T08:01:00.000Z',
    service: 'shop-frontend',
    serviceVersion: 'development',
    environment: 'development',
    level: 'ERROR',
    operation: 'shop.orders.list',
    errorCode: null,
    exceptionType: 'Error',
    message: 'servicecall shop.orders.list failed: build',
    exceptionMessage: 'servicecall shop.orders.list failed: build for erika@web.de',
    exceptionCause: ZOD_CAUSE_WITH_PHI,
    stacktrace: [
      'Error: servicecall shop.orders.list failed: build for Erika Mustermann, IBAN DE89370400440532013000',
      '    at buildErr (http://localhost:5174/apps/frontend/app/resources/shop-api/_internal/service-call.ts:78:21)',
      '    at http://localhost:5174/node_modules/.vite/deps/chunk.js:1:1',
    ].join('\n'),
    traceId: '5bf92f3577b34da6a3ce929d0e0e4737',
    spanId: null,
    ...overrides,
  };
}

export function erroredSpanEvent(overrides: ErrorEventFixture = {}): ErrorEventFixture {
  return {
    source: 'traces',
    kind: 'span',
    naturalKey: '6bf92f3577b34da6a3ce929d0e0e4738|10f067aa0ba902b8',
    rawDigest: 'c'.repeat(64),
    occurredAt: '2026-11-13T08:02:00.000Z',
    service: 'shop-backend',
    serviceVersion: 'development',
    environment: 'development',
    level: null,
    operation: 'flow.realtime-get',
    errorCode: 'REALTIME-GET_READ_FAILED',
    exceptionType: 'TraceError',
    message: 'KV read failed for +49 176 12345678 at Hauptstraße 12, 10115 Berlin',
    traceId: '6bf92f3577b34da6a3ce929d0e0e4738',
    spanId: '10f067aa0ba902b8',
    ...overrides,
  };
}
