import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope } from '@pumped-fn/lite';
import { describe, expect, test } from 'vitest';

type TextFixture = { name: string; input: string; expected: string };

const TEXT_FIXTURES: readonly TextFixture[] = [
  {
    name: 'email address',
    input: 'login failed for max.mustermann@example.de',
    expected: 'login failed for <email>',
  },
  {
    name: 'KVNR (Krankenversichertennummer)',
    input: 'coverage lookup failed for A123456789',
    expected: 'coverage lookup failed for <kvnr>',
  },
  {
    name: 'Rentenversicherungsnummer',
    input: 'pension check rejected 65170839J003',
    expected: 'pension check rejected <insurance-id>',
  },
  {
    name: 'German date of birth',
    input: 'birth date 12.04.1980 is in the future',
    expected: 'birth date <dob> is in the future',
  },
  {
    name: 'geburtsdatum key',
    input: 'invalid geburtsdatum=1980-04-12 for record',
    expected: 'invalid geburtsdatum=<dob>',
  },
  {
    name: 'grouped IBAN',
    input: 'SEPA mandate DE89 3704 0044 0532 0130 00 rejected',
    expected: 'SEPA mandate <iban> rejected',
  },
  {
    name: 'compact IBAN',
    input: 'debit DE89370400440532013000 failed',
    expected: 'debit <iban> failed',
  },
  {
    name: 'international phone number',
    input: 'SMS to +49 176 12345678 failed',
    expected: 'SMS to <phone> failed',
  },
  {
    name: 'national phone number with slash',
    input: 'Rückruf an 030/1234567 fehlgeschlagen',
    expected: 'Rückruf an <phone> fehlgeschlagen',
  },
  {
    name: 'national phone number with parentheses',
    input: 'Praxis (030) 123 456 78 nicht erreichbar',
    expected: 'Praxis <phone> nicht erreichbar',
  },
  {
    name: 'JSON name fields keep technical values',
    input: '{"firstName":"Erika","lastName":"Mustermann","status":"ACTIVE"}',
    expected: '{"firstName":"<name>","lastName":"<name>","status":"ACTIVE"}',
  },
  {
    name: 'patient= key/value up to the delimiter',
    input: 'lookup patient=Max Mustermann, tenant=t1',
    expected: 'lookup patient=<name>, tenant=t1',
  },
  {
    name: 'vorname / nachname keys',
    input: 'vorname: Jürgen; nachname: Groß-Müller',
    expected: 'vorname: <name>; nachname: <name>',
  },
  {
    name: 'dotted patient name key',
    input: 'patient.name=Erika Mustermann',
    expected: 'patient.name=<name>',
  },
  {
    name: 'street, house number, postcode and city',
    input: 'Lieferadresse Hauptstraße 12a, 10115 Berlin unbekannt',
    expected: 'Lieferadresse <address>, <address> unbekannt',
  },
  {
    name: 'salutation with academic title',
    input: 'Termin für Frau Dr. Schmidt storniert',
    expected: 'Termin für <name> storniert',
  },
  {
    name: 'capitalised name after "Patient"',
    input: 'Patient Max Mustermann not found',
    expected: 'Patient <name> not found',
  },
  {
    name: 'long digit run',
    input: 'account 12345678901 locked',
    expected: 'account <number> locked',
  },
  {
    name: 'free-text quoted value',
    input: 'Cannot book "Erika Musterfrau" into slot',
    expected: 'Cannot book "<str>" into slot',
  },
  {
    name: 'record key that is not an identifier',
    input: '{"Erika Musterfrau":{"visits":3}}',
    expected: '{"<key>":{"visits":3}}',
  },
  {
    name: 'midnight timestamp is a date, not an event time',
    input: '{"birthDate":"1980-04-12T00:00:00.000Z"}',
    expected: '{"birthDate":"<dob>"}',
  },
  {
    name: 'bare ISO date without a key',
    input: 'born 1980-04-12 per form',
    expected: 'born <date> per form',
  },
  {
    name: 'realistic backend log line with several identifiers',
    input:
      'failed to update patient profile: {"patientId":"0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b","name":"Erika Mustermann",' +
      '"email":"erika@web.de","phone":"+49 30 12345678","address":"Musterweg 5, 12345 Musterstadt",' +
      '"insuranceNumber":"B987654321","iban":"DE02120300000000202051"}',
    expected:
      'failed to update patient profile: {"patientId":"0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b","name":"<name>",' +
      '"email":"<email>","phone":"<phone>","address":"<address>",' +
      '"insuranceNumber":"<insurance-id>","iban":"<iban>"}',
  },
  {
    name: 'technical identifiers survive',
    input:
      'flow.realtime-get failed: KV key not found (trace 4bf92f3577b34da6a3ce929d0e0e4736) at ' +
      '2026-11-13T08:00:00.123Z service.name=shop-backend code AUTH-LOGIN_SESSION_EXPIRED',
    expected:
      'flow.realtime-get failed: KV key not found (trace 4bf92f3577b34da6a3ce929d0e0e4736) at ' +
      '2026-11-13T08:00:00.123Z service.name=shop-backend code AUTH-LOGIN_SESSION_EXPIRED',
  },
  {
    name: 'uuid and quoted topic survive',
    input: 'patientId 01234567-89ab-7cde-8f01-23456789abcd: unknown topic "shop.orders.list"',
    expected: 'patientId 01234567-89ab-7cde-8f01-23456789abcd: unknown topic "shop.orders.list"',
  },
  {
    name: 'nested JSON patient object keeps its structure',
    input: '{"data":{"patient":{"vorname":"Lena","nachname":"Schulz","geburtsdatum":"2001-09-30"}}}',
    expected: '{"data":{"patient":{"vorname":"<name>","nachname":"<name>","geburtsdatum":"<dob>"}}}',
  },
  {
    name: 'Postgres unique-violation detail',
    input:
      'duplicate key value violates unique constraint "patients_email_key" Key (email)=(erika@web.de) already exists.',
    expected:
      'duplicate key value violates unique constraint "patients_email_key" Key (email)=(<email>) already exists.',
  },
  {
    name: 'abbreviated salutation, short birth date and prefixed street',
    input: 'Hr. Meier, geb. 3.7.1955, wohnhaft Am Markt 3, 01067 Dresden',
    expected: '<name>, geb. <dob>, wohnhaft <address>, <address>',
  },
  {
    name: 'placeholder control characters in input cannot smuggle text past redaction',
    input: 'x \uE000Pa\uE000 erika@web.de',
    expected: 'x Pa <email>',
  },
];

const RAW_PHI = ['Erika', 'Mustermann', 'Musterfrau', 'Jürgen', 'Groß-Müller', '12.04.1980', 'A123456789', 'web.de'];

describe('redactUtility.redactText', () => {
  test.concurrent.each(TEXT_FIXTURES)('$name', async ({ input, expected }) => {
    const scope = createScope({});
    try {
      const redact = (await scope.resolve(redactUtility)).forProfile('healthcare-de');

      expect(redact.redactText(input)).toBe(expected);
    } finally {
      void scope.dispose();
    }
  });

  test.concurrent('is idempotent over every fixture and leaves no listed raw value behind', async () => {
    const scope = createScope({});
    try {
      const redact = (await scope.resolve(redactUtility)).forProfile('healthcare-de');

      const once = TEXT_FIXTURES.map((fixture) => redact.redactText(fixture.input));
      const twice = once.map((value) => redact.redactText(value));
      const leaks = once.filter((value) => RAW_PHI.some((raw) => value.includes(raw)));

      expect({ twice, leaks }).toEqual({ twice: once, leaks: [] });
    } finally {
      void scope.dispose();
    }
  });
});

describe('RESIDUAL LIMIT: a bare name in an exception message', () => {
  test.concurrent('a name with no cue word is not redacted, the same name after the cue word Patient is', async () => {
    const scope = createScope({});
    try {
      const redact = (await scope.resolve(redactUtility)).forProfile('healthcare-de');

      expect([
        redact.redactText('Max Mustermann secret detail'),
        redact.redactText('ValidationError: Max Mustermann secret detail'),
        redact.redactText('lookup failed for Max Mustermann'),
        redact.redactText('Patient Max Mustermann secret detail'),
      ]).toEqual([
        'Max Mustermann secret detail',
        'ValidationError: Max Mustermann secret detail',
        'lookup failed for Max Mustermann',
        'Patient <name> secret detail',
      ]);
    } finally {
      void scope.dispose();
    }
  });
});

const ZOD_V4_CAUSE = JSON.stringify({
  name: 'ZodError',
  message: JSON.stringify(
    [
      {
        expected: 'string',
        code: 'invalid_type',
        path: ['patient', 'name'],
        message: 'Invalid input: expected string, received number',
      },
      {
        origin: 'string',
        code: 'invalid_format',
        format: 'date',
        path: ['patient', 'birthDate'],
        message: 'Invalid ISO date',
        input: '12.04.1980',
      },
      {
        code: 'invalid_value',
        values: ['a', 'b'],
        path: ['status'],
        message: 'Invalid option',
        input: 'Max Mustermann',
      },
      {
        expected: 'number',
        code: 'invalid_type',
        path: ['tags', 'Erika Musterfrau', 0],
        message: 'Invalid input: expected number, received string',
        received: 'Erika',
      },
    ],
    null,
    2,
  ),
});

describe('redactUtility.reduceCause', () => {
  test.concurrent('reduces a serialized zod v4 ZodError to path and code only', async () => {
    const scope = createScope({});
    try {
      const redact = (await scope.resolve(redactUtility)).forProfile('healthcare-de');

      const issues = redact.reduceCause(ZOD_V4_CAUSE);

      expect(issues).toEqual([
        { path: ['patient', 'name'], code: 'invalid_type' },
        { path: ['patient', 'birthDate'], code: 'invalid_format' },
        { path: ['status'], code: 'invalid_value' },
        { path: ['tags', '<key>', 0], code: 'invalid_type' },
      ]);
      expect(JSON.stringify(issues)).not.toMatch(/Erika|Mustermann|12\.04\.1980|received|input/);
    } finally {
      void scope.dispose();
    }
  });

  test.concurrent('accepts the zod v3 { issues } shape and a bare issue array', async () => {
    const scope = createScope({});
    try {
      const redact = (await scope.resolve(redactUtility)).forProfile('healthcare-de');

      const v3 = redact.reduceCause(JSON.stringify({ issues: [{ code: 'too_small', path: ['kvnr'], minimum: 10 }] }));
      const bare = redact.reduceCause(JSON.stringify([{ code: 'custom', path: [], params: { name: 'Erika' } }]));

      expect({ v3, bare }).toEqual({
        v3: [{ path: ['kvnr'], code: 'too_small' }],
        bare: [{ path: [], code: 'custom' }],
      });
    } finally {
      void scope.dispose();
    }
  });

  test.concurrent('keeps an error code and drops any other cause shape entirely', async () => {
    const scope = createScope({});
    try {
      const redact = (await scope.resolve(redactUtility)).forProfile('healthcare-de');

      expect({
        code: redact.reduceCause(JSON.stringify({ code: 'AUTH-LOGIN_SESSION_EXPIRED', patient: 'Erika' })),
        data: redact.reduceCause(JSON.stringify({ patient: { name: 'Erika Mustermann', dob: '12.04.1980' } })),
        text: redact.reduceCause('Erika Mustermann'),
        badCode: redact.reduceCause(JSON.stringify({ code: 'Erika Mustermann' })),
      }).toEqual({ code: [{ path: [], code: 'AUTH-LOGIN_SESSION_EXPIRED' }], data: [], text: [], badCode: [] });
    } finally {
      void scope.dispose();
    }
  });

  test.concurrent('caps the number of issues at ten', async () => {
    const scope = createScope({});
    try {
      const redact = (await scope.resolve(redactUtility)).forProfile('healthcare-de');
      const many = Array.from({ length: 25 }, (_, index) => ({ code: 'invalid_type', path: ['rows', index] }));

      expect(redact.reduceCause(JSON.stringify(many))).toHaveLength(10);
    } finally {
      void scope.dispose();
    }
  });
});

const NODE_STACK = [
  'Error: patient Max Mustermann not found (erika@web.de)',
  '    at loadPatient (/app/apps/backend/flows/patient-profile-get.ts:42:11)',
  '    at async Object.factory (/app/apps/backend/flows/patient-profile-get.ts:88:5)',
  '    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)',
  '    at run (/app/node_modules/@pumped-fn/lite/dist/index.js:10:3)',
  '    at /app/packages/shared/src/x.ts:7:1',
  '    at a (/app/apps/backend/a.ts:1:1)',
  '    at b (/app/apps/backend/b.ts:2:1)',
  '    at c (/app/apps/backend/c.ts:3:1)',
].join('\n');

describe('redactUtility.extractFrames', () => {
  test.concurrent('keeps at most five app/package frames and never the message line', async () => {
    const scope = createScope({});
    try {
      const redact = (await scope.resolve(redactUtility)).forProfile('healthcare-de');

      const frames = redact.extractFrames(NODE_STACK);

      expect(frames).toEqual([
        { file: 'apps/backend/flows/patient-profile-get.ts', line: 42, function: 'loadPatient' },
        { file: 'apps/backend/flows/patient-profile-get.ts', line: 88, function: 'Object.factory' },
        { file: 'packages/shared/src/x.ts', line: 7, function: null },
        { file: 'apps/backend/a.ts', line: 1, function: 'a' },
        { file: 'apps/backend/b.ts', line: 2, function: 'b' },
      ]);
      expect(JSON.stringify(frames)).not.toMatch(/Mustermann|erika/);
    } finally {
      void scope.dispose();
    }
  });

  test.concurrent('reads Firefox-style frames and strips the origin and query', async () => {
    const scope = createScope({});
    try {
      const redact = (await scope.resolve(redactUtility)).forProfile('healthcare-de');

      const frames = redact.extractFrames(
        'loadPatient@http://localhost:5174/apps/frontend/app/models/patients.ts?t=123:10:5\n' +
          '@https://shop.example.com/assets/index-abc.js:1:2000',
      );

      expect(frames).toEqual([{ file: 'apps/frontend/app/models/patients.ts', line: 10, function: 'loadPatient' }]);
    } finally {
      void scope.dispose();
    }
  });
});

describe('redactUtility.filterFrames', () => {
  test.concurrent(
    'applies the same app-path and function-name rules to frames a collector already parsed',
    async () => {
      const scope = createScope({});
      try {
        const redact = (await scope.resolve(redactUtility)).forProfile('healthcare-de');

        const frames = redact.filterFrames([
          { file: 'apps/backend/flows/x.ts', line: 3, function: 'run' },
          { file: '/home/erika/notes.txt', line: 1, function: null },
          { file: 'node_modules/apps/fake.js', line: 2, function: 'x' },
          { file: 'https://host/packages/ui/button.tsx?v=1', line: -4, function: 'Erika Mustermann; drop table' },
        ]);

        expect(frames).toEqual([
          { file: 'apps/backend/flows/x.ts', line: 3, function: 'run' },
          { file: 'packages/ui/button.tsx', line: null, function: null },
        ]);
      } finally {
        void scope.dispose();
      }
    },
  );
});

describe('redactUtility frame and cause hardening', () => {
  test.concurrent('drops frames whose path or function name carries personal data or is over-long', async () => {
    const scope = createScope({});
    try {
      const redact = (await scope.resolve(redactUtility)).forProfile('healthcare-de');
      const longFile = `apps/backend/${'a'.repeat(1_200)}.ts`;

      const parsed = redact.extractFrames(
        [
          '    at Object.Erika Mustermann (/app/apps/backend/x.ts:1:1)',
          '    at load (/app/apps/backend/erika@web.de.ts:2:1)',
          `    at long (/app/${longFile}:3:1)`,
          '    at ok (/app/apps/backend/ok.ts:4:1)',
        ].join('\n'),
      );
      const given = redact.filterFrames([{ file: longFile, line: 1, function: 'x' }]);

      expect({ parsed, given }).toEqual({
        parsed: [
          { file: 'apps/backend/x.ts', line: 1, function: null },
          { file: 'apps/backend/ok.ts', line: 4, function: 'ok' },
        ],
        given: [],
      });
    } finally {
      void scope.dispose();
    }
  });

  test.concurrent('a top-level cause code that looks like an insurance number is dropped', async () => {
    const scope = createScope({});
    try {
      const redact = (await scope.resolve(redactUtility)).forProfile('healthcare-de');

      expect({
        kvnr: redact.reduceCause(JSON.stringify({ code: 'A123456789' })),
        word: redact.reduceCause(JSON.stringify({ code: 'MUSTERMANN' })),
      }).toEqual({ kvnr: [], word: [] });
    } finally {
      void scope.dispose();
    }
  });
});
