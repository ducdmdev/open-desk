import { type FingerprintInput, type FingerprintUtility, fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { createScope } from '@pumped-fn/lite';
import { describe, expect, test } from 'vitest';

type TemplateFixture = { name: string; input: string; expected: string };

const TEMPLATE_FIXTURES: readonly TemplateFixture[] = [
  {
    name: 'uuid, ISO timestamp and integer',
    input: 'Session 0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b expired at 2026-11-13T08:00:00.123Z after 3600 s',
    expected: 'Session <id> expired at <ts> after <n> s',
  },
  {
    name: 'hex run of eight or more with a digit',
    input: 'token deadbeefcafe1234 rejected, retry 2',
    expected: 'token <hex> rejected, retry <n>',
  },
  {
    name: 'quoted strings and emails',
    input: 'user "erika" with mail erika@web.de missing',
    expected: 'user <str> with mail <email> missing',
  },
  {
    name: 'absolute path',
    input: 'cannot open /var/lib/app/data/file-17.json: ENOENT',
    expected: 'cannot open <path>: ENOENT',
  },
  {
    name: 'URL origins and ports are environment noise',
    input: 'fetch https://staging.example.com:8443/apps/frontend/a.ts failed',
    expected: 'fetch <origin>/apps/frontend/a.ts failed',
  },
  {
    name: 'a host and port without a scheme is environment noise too',
    input: 'nats-ws disconnected from nats.staging.example.com:443',
    expected: 'nats-ws disconnected from <origin>',
  },
  {
    name: 'another environment host gives the same template',
    input: 'nats-ws disconnected from nats-ws-shop.example.com:443',
    expected: 'nats-ws disconnected from <origin>',
  },
  {
    name: 'an IPv4 address with a port is an origin',
    input: 'connect ECONNREFUSED 10.0.12.7:4222',
    expected: 'connect ECONNREFUSED <origin>',
  },
  {
    name: 'a dotted name followed by a colon and a number is not a host',
    input: 'step flow.auth-login failed: 3 retries, code TRI.x:12',
    expected: 'step flow.auth-login failed: <n> retries, code TRI.x:<n>',
  },
  {
    name: 'redacted dates count as timestamps',
    input: 'failed at <date> for <dob>',
    expected: 'failed at <ts> for <ts>',
  },
  {
    name: 'redaction tokens stay as they are and whitespace collapses',
    input: '  lookup  failed for <kvnr>\n and <name>  ',
    expected: 'lookup failed for <kvnr> and <name>',
  },
];

const BASE: FingerprintInput = {
  service: 'shop-backend',
  kind: 'span',
  errorCode: 'AUTH-LOGIN_SESSION_EXPIRED',
  exceptionType: 'TraceError',
  operation: 'flow.auth-session-token',
  failureKind: null,
  message: 'session 0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b expired at 2026-11-13T08:00:00.123Z',
};

describe('fingerprintUtility.normalizeMessage', () => {
  test.concurrent.each(TEMPLATE_FIXTURES)('$name', async ({ input, expected }) => {
    const scope = createScope({});
    try {
      const fingerprint = await scope.resolve(fingerprintUtility);

      expect(fingerprint.normalizeMessage(input)).toBe(expected);
    } finally {
      void scope.dispose();
    }
  });
});

describe('fingerprintUtility.keyParts + hash', () => {
  test.concurrent('prefers error.code over exception.type and normalises the operation', async () => {
    const scope = createScope({});
    try {
      const fingerprint = await scope.resolve(fingerprintUtility);

      expect({
        withCode: fingerprint.keyParts(BASE),
        typeOnly: fingerprint.keyParts({ ...BASE, errorCode: null, operation: 'tenant.42.orders.get' }),
      }).toEqual({
        withCode: {
          service: 'shop-backend',
          kind: 'span',
          codeOrType: 'AUTH-LOGIN_SESSION_EXPIRED',
          operation: 'flow.auth-session-token',
          failureKind: null,
          messageTemplate: 'session <id> expired at <ts>',
        },
        typeOnly: {
          service: 'shop-backend',
          kind: 'span',
          codeOrType: 'TraceError',
          operation: 'tenant.<n>.orders.get',
          failureKind: null,
          messageTemplate: 'session <id> expired at <ts>',
        },
      });
    } finally {
      void scope.dispose();
    }
  });

  test.concurrent('the same bug on dev and staging, with different ids and times, has one hash', async () => {
    const scope = createScope({});
    try {
      const fingerprint = await scope.resolve(fingerprintUtility);
      const staging: FingerprintInput = {
        ...BASE,
        message: 'session 0190ffff-0000-7000-8000-000000000001 expired at 2026-12-01T23:59:59.999Z',
      };

      expect(fingerprint.hash(fingerprint.keyParts(staging))).toBe(fingerprint.hash(fingerprint.keyParts(BASE)));
    } finally {
      void scope.dispose();
    }
  });

  test.concurrent('a different code, operation, kind, service or failure kind is a different hash', async () => {
    const scope = createScope({});
    try {
      const fingerprint = await scope.resolve(fingerprintUtility);
      const hashOf = (input: FingerprintInput) => fingerprint.hash(fingerprint.keyParts(input));
      const hashes = [
        hashOf(BASE),
        hashOf({ ...BASE, errorCode: 'AUTH-LOGIN_INVALID' }),
        hashOf({ ...BASE, operation: 'flow.auth-login' }),
        hashOf({ ...BASE, kind: 'log' }),
        hashOf({ ...BASE, service: 'shop-worker' }),
        hashOf({ ...BASE, failureKind: 'timeout' }),
        hashOf({ ...BASE, failureKind: 'setup' }),
      ];

      expect(new Set(hashes).size).toBe(hashes.length);
    } finally {
      void scope.dispose();
    }
  });

  test.concurrent('the hash is pinned so a collector and the central server always agree', async () => {
    const scope = createScope({});
    try {
      const fingerprint = await scope.resolve(fingerprintUtility);

      expect(fingerprint.hash(fingerprint.keyParts(BASE))).toBe(
        'b33c6099b2d073a425a6d270d9038d1fbf3d7a9f1b122f156df2370a7017242b',
      );
    } finally {
      void scope.dispose();
    }
  });
});

const ROUTE_OPERATION_FIXTURES: readonly { name: string; operation: string; expected: string }[] = [
  {
    name: 'a version segment stays and a number segment goes',
    operation: '/api/v12/orders/42',
    expected: '/api/v12/orders/<n>',
  },
  {
    name: 'a route template stays as it is',
    operation: '/auth/login/password-reset',
    expected: '/auth/login/password-reset',
  },
  {
    name: 'a masked record key stays a mask',
    operation: '/api/admin/tenants/<key>',
    expected: '/api/admin/tenants/<key>',
  },
  { name: 'an integer in a route is masked', operation: '/api/x/42/y', expected: '/api/x/<n>/y' },
  {
    name: 'a uuid in a route is masked',
    operation: '/api/x/550e8400-e29b-41d4-a716-446655440000/y',
    expected: '/api/x/<id>/y',
  },
  { name: 'a hex run in a route is masked', operation: '/api/x/deadbeefcafe1234/y', expected: '/api/x/<hex>/y' },
  { name: 'an email in a route is masked', operation: '/api/x/erika@web.de/y', expected: '/api/x/<email>/y' },
  { name: 'a quoted string in a route is masked', operation: `/api/x/"erika"/y`, expected: '/api/x/<str>/y' },
];

const NATS_OPERATION_FIXTURES: readonly { name: string; operation: string; expected: string }[] = [
  { name: 'a NATS topic', operation: 'shop.orders.list', expected: 'shop.orders.list' },
  { name: 'a flow span name', operation: 'flow.auth-session-token', expected: 'flow.auth-session-token' },
  { name: 'an integer segment', operation: 'tenant.42.orders.get', expected: 'tenant.<n>.orders.get' },
  {
    name: 'a uuid segment',
    operation: 'flow.stock-get.0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
    expected: 'flow.stock-get.<id>',
  },
  { name: 'a source file path', operation: 'src/flows/auth.ts', expected: 'src/flows/auth.ts' },
  { name: 'a console source', operation: 'console.error', expected: 'console.error' },
];

describe('fingerprintUtility.keyParts operation', () => {
  test.concurrent.each(ROUTE_OPERATION_FIXTURES)('$name', async ({ operation, expected }) => {
    const scope = createScope({});
    try {
      const fingerprint = await scope.resolve(fingerprintUtility);

      expect(fingerprint.keyParts({ ...BASE, operation }).operation).toBe(expected);
    } finally {
      void scope.dispose();
    }
  });

  test.concurrent.each(NATS_OPERATION_FIXTURES)('keeps $name exactly as before', async ({ operation, expected }) => {
    const scope = createScope({});
    try {
      const fingerprint = await scope.resolve(fingerprintUtility);

      expect(fingerprint.keyParts({ ...BASE, operation }).operation).toBe(expected);
    } finally {
      void scope.dispose();
    }
  });

  test.concurrent('the same error code on two HTTP routes is two fingerprints', async () => {
    const scope = createScope({});
    try {
      const fingerprint = await scope.resolve(fingerprintUtility);
      const hashOf = (operation: string) =>
        fingerprint.hash(fingerprint.keyParts({ ...BASE, kind: 'log', errorCode: 'VALIDATION_ERROR', operation }));

      expect(hashOf('/auth/login/password-reset')).not.toBe(hashOf('/auth/login/credentials'));
      expect(hashOf('/api/admin/tenants/<key>')).not.toBe(hashOf('/api/admin/tenants'));
    } finally {
      void scope.dispose();
    }
  });

  test.concurrent('an id that slipped into a route path still collapses to one fingerprint', async () => {
    const scope = createScope({});
    try {
      const fingerprint = await scope.resolve(fingerprintUtility);
      const hashOf = (operation: string) => fingerprint.hash(fingerprint.keyParts({ ...BASE, operation }));

      expect(hashOf('/api/x/550e8400-e29b-41d4-a716-446655440000/y')).toBe(
        hashOf('/api/x/0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b/y'),
      );
    } finally {
      void scope.dispose();
    }
  });

  test.concurrent('the message template of a route-carrying event is normalised exactly as before', async () => {
    const scope = createScope({});
    try {
      const fingerprint = await scope.resolve(fingerprintUtility);
      const message = 'cannot open /var/lib/app/data/file-17.json via https://a.example:8443/x';

      expect(fingerprint.keyParts({ ...BASE, operation: '/auth/login/password-reset', message }).messageTemplate).toBe(
        'cannot open <path> via <origin>/x',
      );
    } finally {
      void scope.dispose();
    }
  });
});

type NumberFixture = { input: string; expected: string };

const asWritten = (input: string): NumberFixture => ({ input, expected: input });

const NAMES_AND_CODES: readonly NumberFixture[] = [
  'flow.step11',
  'flow.step12',
  'flow.step1',
  'utf8',
  'http2',
  'k8s',
  'eu-central-1a',
  'HTTP 5xx',
  '10k rows',
  '3D model',
  '3retries',
  'sha256',
  'E1001',
  'P2002',
  'TS2345',
  'HTTP404',
  '42P01',
  '42S02',
  '08P01',
].map(asWritten);

const IDS: readonly NumberFixture[] = [
  { input: 'user12345', expected: 'user<n>' },
  { input: 'SKU1234567', expected: 'SKU<n>' },
  { input: 'AADSTS50011', expected: 'AADSTS<n>' },
  { input: '20261227T141532Z', expected: '<n>T<n>Z' },
];

const WITH_A_UNIT: readonly NumberFixture[] = [
  ...['5ms', '950ms', '1523ms', '1,523ms', '1,5s', '1.5s', '150.123µs', '1m30s', '1h2m3.5s', '2h'].map((duration) => ({
    input: `after ${duration}`,
    expected: 'after <n>',
  })),
  ...['3012msec', '250msecs', '1second', '30seconds', '1minute', '5minutes', '1hour', '2hours', '1day', '3days'].map(
    (duration) => ({ input: `after ${duration}`, expected: 'after <n>' }),
  ),
  ...['512MB', '1.5GiB', '20kB', '300B', '1byte', '300bytes'].map((size) => ({ input: size, expected: '<n>' })),
];

const HEXADECIMAL: readonly NumberFixture[] = [
  { input: 'object at 0x7f8b1c2d3e50', expected: 'object at <hex>' },
  { input: 'at 0x16f3c2a00', expected: 'at <hex>' },
  ...['0x80070005', '0x8007000E', '0x1F4'].map(asWritten),
];

const ALONE: readonly NumberFixture[] = [
  { input: 'object <42>', expected: 'object <<n>>' },
  { input: 'object <4217>', expected: 'object <<n>>' },
  { input: 'v12.3.1', expected: 'v12.<n>.<n>' },
  { input: '3600 s', expected: '<n> s' },
  { input: '30 seconds', expected: '<n> seconds' },
  { input: 'step 3', expected: 'step <n>' },
  { input: 'step-3', expected: 'step-<n>' },
  { input: 'step_3', expected: 'step_<n>' },
  { input: 'tenant.42.orders', expected: 'tenant.<n>.orders' },
  { input: '50%', expected: '<n>%' },
  { input: '3.14', expected: '<n>.<n>' },
  { input: '2026-12-27', expected: '<n>-<n>-<n>' },
];

const TOKENS_OF_THE_PRIVACY_RULES: readonly NumberFixture[] = [
  '<ts>',
  '<n>',
  '<icd10>',
  '<email> <iban> <card> <phone> <kvnr> <insurance-id> <name> <address> <number> <str> <key> <secret>',
].map(asWritten);

async function withFingerprint(run: (fingerprint: FingerprintUtility) => void): Promise<void> {
  const scope = createScope({});
  try {
    run(await scope.resolve(fingerprintUtility));
  } finally {
    void scope.dispose();
  }
}

describe('a number stays or goes as a whole', () => {
  test.concurrent.each([
    ...NAMES_AND_CODES,
    ...IDS,
    ...WITH_A_UNIT,
    ...HEXADECIMAL,
    ...ALONE,
    ...TOKENS_OF_THE_PRIVACY_RULES,
  ])('$input is written $expected', async ({ input, expected }) => {
    await withFingerprint((fingerprint) => {
      expect(fingerprint.normalizeMessage(input)).toBe(expected);
    });
  });

  test.concurrent('what the rules made of a text, they leave as it is', async () => {
    await withFingerprint((fingerprint) => {
      const texts = [
        ...[...NAMES_AND_CODES, ...IDS, ...WITH_A_UNIT, ...HEXADECIMAL, ...ALONE].map(({ input }) => input),
        ...TEMPLATE_FIXTURES.map(({ input }) => input),
        '12ms123456x',
        'g123456abcdef12',
        '1.5x123456',
        'x12345.5s',
        'took 1,523ms at 0x7f8b1c2d3e50 for user12345 in step11 of v12.3.1',
      ];
      const once = texts.map((text) => fingerprint.normalizeMessage(text));

      expect(once.map((text) => fingerprint.normalizeMessage(text))).toEqual(once);
    });
  });
});
