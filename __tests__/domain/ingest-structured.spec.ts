import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { ignoreRules } from '@desk/database/schemas/ignore-rules.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { type IngestDeps, ingestEvents, type SanitizedErrorEvent, sanitizeErrorEvent } from '@desk/domain/ingest.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { getTicket } from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { strictFreeTextGate } from '@desk/utilities/free-text-gate.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { backendLogEvent, erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { corpusHits, phiMessageEvent } from '@tests/fixtures/phi-corpus.ts';
import { defaultProjectId } from '@tests/fixtures/projects.ts';
import { emitStructured } from '@tests/fixtures/structured.ts';
import { createTestDatabase, insertErrorSource, resolveAuthDeps, testSourceColumns } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';

type Desk = { deps: IngestDeps; clock: MutableClock };

async function withDesk(run: (desk: Desk) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded', 'healthcare-de');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const clock = mutableClock(auth.clock, auth.clock.parseIso('2026-11-13T10:00:00Z'));
    const deps: IngestDeps = {
      db: auth.db,
      clock,
      ids: auth.ids,
      sourceKinds: auth.sourceKinds,
      events: createTicketEvents({ onListenerError: () => undefined }),
      redact: await scope.resolve(redactUtility),
      fingerprint: await scope.resolve(fingerprintUtility),
      access: SYSTEM_ACCESS,
    };
    await insertErrorSource(deps, 'staging', {
      environmentTag: 'development',
      environment: 'staging',
      payload: 'redacted',
    });
    await insertErrorSource(deps, 'production', {
      environmentTag: 'development',
      environment: 'production',
      payload: 'structured',
    });
    await insertErrorSource(deps, 'listed', {
      environmentTag: 'development',
      environment: 'listed',
      payload: 'structured',
      services: ['shop-backend'],
    });
    await run({ deps, clock });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

function okResult(result: Awaited<ReturnType<typeof ingestEvents>>) {
  if (result.status !== 'ok') throw new Error(`ingest returned ${result.status}`);
  return result;
}

function sanitised(desk: Desk, raw: Record<string, unknown>): SanitizedErrorEvent {
  const result = sanitizeErrorEvent(desk.deps.redact.forProfile('healthcare-de'), raw);
  if (result.status !== 'ok') throw new Error('fixture did not sanitize');
  return result.event;
}

function structured(desk: Desk, raw: Record<string, unknown>) {
  return emitStructured(desk.deps, sanitised(desk, raw));
}

const FRAMES = [
  { file: 'apps/backend/flows/realtime-get.ts', line: 12, function: 'readKv' },
  { file: 'apps/backend/flows/realtime-get.ts', line: 40, function: null },
];

const FAILURE = { frames: FRAMES };
const TEMPLATE = 'KV read failed for <phone> at <address>, <address>';

function failure(key: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return erroredSpanEvent({ naturalKey: key, ...FAILURE, ...overrides });
}

async function allRows(desk: Desk) {
  return {
    events: await desk.deps.db.select().from(errorEvents).orderBy(errorEvents.naturalKey),
    fingerprints: await desk.deps.db.select().from(fingerprints).orderBy(fingerprints.hash),
    tickets: await desk.deps.db.select().from(tickets),
  };
}

describe('a structured error source stores no free text', () => {
  test.concurrent(
    'message_redacted is empty, the supplied hash is the fingerprint and key_parts hold an empty template',
    async () => {
      await withDesk(async (desk) => {
        const event = structured(desk, failure('span|1'));

        const result = okResult(
          await ingestEvents(desk.deps, { errorSourceKey: 'production', payload: 'structured', events: [event] }),
        );

        const rows = await allRows(desk);
        const redactedHash = desk.deps.fingerprint.hash(desk.deps.fingerprint.keyParts(sanitised(desk, failure('x'))));
        expect(result).toMatchObject({ accepted: 1, duplicates: 0, ignored: 0, rejected: [], failed: 0 });
        expect(rows.events).toMatchObject([
          {
            messageRedacted: '',
            operation: 'flow.realtime-get',
            errorCode: 'REALTIME-GET_READ_FAILED',
            exceptionType: 'TraceError',
            environment: 'production',
            frames: FRAMES,
            traceId: '6bf92f3577b34da6a3ce929d0e0e4738',
          },
        ]);
        expect(rows.fingerprints).toMatchObject([
          {
            hash: event.fingerprint,
            keyParts: {
              service: 'shop-backend',
              kind: 'span',
              codeOrType: 'REALTIME-GET_READ_FAILED',
              operation: 'flow.realtime-get',
              failureKind: null,
              messageTemplate: '',
            },
            count: 1,
            environments: ['production'],
          },
        ]);
        expect(event.fingerprint).toBe(redactedHash);
        expect(JSON.stringify(rows)).not.toContain('KV read failed');
      });
    },
  );

  test.concurrent('the supplied fingerprint is trusted for this payload and never recomputed', async () => {
    await withDesk(async (desk) => {
      const supplied = 'f'.repeat(64);
      const event = { ...structured(desk, failure('span|1')), fingerprint: supplied };

      okResult(await ingestEvents(desk.deps, { errorSourceKey: 'production', payload: 'structured', events: [event] }));

      const [row] = await desk.deps.db.select().from(fingerprints);
      expect(desk.deps.fingerprint.hash(desk.deps.fingerprint.keyParts(sanitised(desk, failure('x'))))).not.toBe(
        supplied,
      );
      expect(row?.hash).toBe(supplied);
    });
  });

  test.concurrent('the operation is stored as sent, tokens included, and is not normalised a second time', async () => {
    await withDesk(async (desk) => {
      const event = { ...structured(desk, failure('span|1')), operation: '/retry/<n>/tenants/<n>' };

      okResult(await ingestEvents(desk.deps, { errorSourceKey: 'production', payload: 'structured', events: [event] }));

      const rows = await allRows(desk);
      expect(rows.events.map((row) => row.operation)).toEqual(['/retry/<n>/tenants/<n>']);
      expect(rows.fingerprints.map((row) => row.keyParts.operation)).toEqual(['/retry/<n>/tenants/<n>']);
    });
  });

  test.concurrent('an existing fingerprint row keeps its key_parts when a structured event meets it', async () => {
    await withDesk(async (desk) => {
      okResult(await ingestEvents(desk.deps, { errorSourceKey: 'staging', events: [failure('span|staging')] }));
      const before = (await allRows(desk)).fingerprints;
      desk.clock.advance(60_000);

      const result = okResult(
        await ingestEvents(desk.deps, {
          errorSourceKey: 'production',
          payload: 'structured',
          events: [structured(desk, failure('span|production'))],
        }),
      );

      const after = (await allRows(desk)).fingerprints;
      expect(result).toMatchObject({ accepted: 1, needsTriage: [] });
      expect(after).toHaveLength(1);
      expect(after[0]?.keyParts).toEqual(before[0]?.keyParts);
      expect(after[0]?.keyParts.messageTemplate).toBe(TEMPLATE);
      expect(after[0]).toMatchObject({ count: 2, environments: ['production', 'staging'] });
    });
  });
});

describe('the structured event rules', () => {
  test.concurrent(
    'a violating event is invalid_event and stored nowhere, the rest of the batch is stored',
    async () => {
      await withDesk(async (desk) => {
        const unique = (key: string, eventOverrides: Record<string, unknown> = {}) => ({
          ...structured(desk, failure(key, { errorCode: `UNIQUE_${key.replace(/\W/g, '_').toUpperCase()}` })),
          ...eventOverrides,
        });
        const {
          exceptionMessage: _a,
          exceptionCause: _b,
          stacktrace: _c,
          ...bare
        } = structured(desk, failure('span|bare'));
        const batch = [
          structured(desk, failure('span|first')),
          unique('span|text', { message: 'Abrechnung fehlgeschlagen für Erika Mustermann' }),
          unique('span|missing', { fingerprint: undefined }),
          unique('span|upper', { fingerprint: 'A'.repeat(64) }),
          unique('span|short', { fingerprint: 'a'.repeat(63) }),
          unique('span|long', { fingerprint: 'a'.repeat(65) }),
          unique('span|not-hex', { fingerprint: 'g'.repeat(64) }),
          unique('span|exception-message', { exceptionMessage: 'Erika Mustermann' }),
          unique('span|exception-cause', { exceptionCause: '{"name":"ZodError"}' }),
          unique('span|stacktrace', { stacktrace: 'Error: boom\n    at x (apps/backend/flows/x.ts:1:1)' }),
          bare,
          structured(desk, failure('span|last', { errorCode: 'OTHER_FAILED' })),
        ];

        const result = okResult(
          await ingestEvents(desk.deps, { errorSourceKey: 'production', payload: 'structured', events: batch }),
        );

        const rows = await allRows(desk);
        expect(result.accepted).toBe(3);
        expect(
          result.rejected.map((rejection) => [rejection.index, rejection.reason, rejection.issues[0]?.path]),
        ).toEqual([
          [1, 'invalid_event', ['message']],
          [2, 'invalid_event', ['fingerprint']],
          [3, 'invalid_event', ['fingerprint']],
          [4, 'invalid_event', ['fingerprint']],
          [5, 'invalid_event', ['fingerprint']],
          [6, 'invalid_event', ['fingerprint']],
          [7, 'invalid_event', ['exceptionMessage']],
          [8, 'invalid_event', ['exceptionCause']],
          [9, 'invalid_event', ['stacktrace']],
        ]);
        expect(result.results.map((entry) => entry.status)).toEqual([
          'accepted',
          ...Array.from({ length: 9 }, () => 'rejected'),
          'accepted',
          'accepted',
        ]);
        expect(JSON.stringify(result)).not.toMatch(/Mustermann|Abrechnung|ZodError/);
        expect(rows.events).toHaveLength(3);
        expect(rows.fingerprints.map((row) => [row.keyParts.codeOrType, row.count]).sort()).toEqual([
          ['OTHER_FAILED', 1],
          ['REALTIME-GET_READ_FAILED', 2],
        ]);
        expect(rows.tickets).toHaveLength(2);
        expect(rows.events.map((row) => row.messageRedacted)).toEqual(['', '', '']);
      });
    },
  );

  test.concurrent(
    'a value outside the format of its field is invalid_event and stored nowhere, whoever sent it',
    async () => {
      await withDesk(async (desk) => {
        const violations: [string, unknown][] = [
          ['level', 'Mustermann'],
          ['failureKind', 'Mustermann'],
          ['setupStep', 'Versichertennummer'],
          ['errorCode', 'E11.9'],
          ['errorCode', 'I10'],
          ['exceptionType', 'Mustermann'],
          ['exceptionType', 'Erika.Mustermann.Error'],
          ['serviceVersion', '12.04.1980'],
          ['serviceVersion', '12.04.80'],
          ['serviceVersion', '03.07.56'],
          ['serviceVersion', '1980.4.12'],
          ['serviceVersion', '1.2.03'],
          ['operation', '/12/04/1980'],
          ['operation', '/1980-04-12'],
          ['operation', 'D12-04-1980'],
          ['errorCode', 'D12_04_1980'],
          ['exceptionType', 'ERR_12_04_80'],
          ['operation', 'Erika Mustermann'],
          ['operation', 'E11.9'],
          ['operation', 'GET /patients/<kvnr>?name=<name>&dob=<dob>'],
          ['traceId', 'A123456789'],
          ['traceId', '4bf92f3577b34da6a3ce929d0e0e4736'.slice(0, 31)],
          ['spanId', 'B987654321'],
          ['naturalKey', 'logs|00000000000000001111aaaa2222bbbb3333cccc|2026-11-13T08:00:00.123456789Z|1'],
          ['naturalKey', 'A'.repeat(64)],
        ];
        const batch = [
          structured(desk, failure('span|first')),
          ...violations.map(([field, value], index) => ({
            ...structured(desk, failure(`span|${index}`, { errorCode: `UNIQUE_${index}` })),
            [field]: value,
          })),
        ];

        const result = okResult(
          await ingestEvents(desk.deps, { errorSourceKey: 'production', payload: 'structured', events: batch }),
        );

        const rows = await allRows(desk);
        expect(result.accepted).toBe(1);
        expect(
          result.rejected.map((rejection) => [rejection.index, rejection.issues.map((issue) => issue.path[0])]),
        ).toEqual(violations.map(([field], index) => [index + 1, [field]]));
        expect(rows.events).toHaveLength(1);
        expect(JSON.stringify(result)).not.toMatch(/Mustermann|A123456789|E11\.9/);
      });
    },
  );

  test.concurrent(
    'the fields the collector does not narrow are bound by the desk too: source, kind, digest, time and frame shape',
    async () => {
      await withDesk(async (desk) => {
        const violations: [string, unknown, string[]][] = [
          ['source', 'Erika Mustermann', ['source']],
          ['kind', 'metric', ['kind']],
          ['rawDigest', 'A'.repeat(64), ['rawDigest']],
          ['rawDigest', 'Erika Mustermann', ['rawDigest']],
          ['occurredAt', 'yesterday', ['occurredAt']],
          ['occurredAt', 'Erika Mustermann', ['occurredAt']],
          ['occurredAt', '12.04.1980', ['occurredAt']],
          ['frames', [{ file: 'apps/backend/flows/x.ts', line: 'E11.9' }], ['frames', '0', 'line']],
          ['frames', [{ file: 'apps/backend/flows/x.ts', line: -1 }], ['frames', '0', 'line']],
          ['frames', Array.from({ length: 21 }, () => ({ file: 'apps/backend/flows/x.ts', line: 1 })), ['frames']],
        ];
        const batch = [
          structured(desk, failure('span|first')),
          ...violations.map(([field, value], index) => ({
            ...structured(desk, failure(`span|${index}`, { errorCode: `UNIQUE_${index}` })),
            [field]: value,
          })),
        ];

        const result = okResult(
          await ingestEvents(desk.deps, { errorSourceKey: 'production', payload: 'structured', events: batch }),
        );

        const rows = await allRows(desk);
        expect(result.accepted).toBe(1);
        expect(result.rejected.map((rejection) => [rejection.index, rejection.issues[0]?.path])).toEqual(
          violations.map(([, , path], index) => [index + 1, path]),
        );
        expect(rows.events).toHaveLength(1);
        expect(JSON.stringify(result)).not.toMatch(/Mustermann|E11\.9/);
      });
    },
  );

  test.concurrent(
    'a frame outside the repository and a key the schema does not know are dropped by the desk, never stored',
    async () => {
      await withDesk(async (desk) => {
        const event = {
          ...structured(desk, failure('span|frames')),
          frames: [
            { file: '/home/erika/Mustermann.ts', line: 1, function: 'Mustermann' },
            { file: 'apps/backend/flows/x.ts', line: 3, function: 'Erika Mustermann' },
          ],
          patientName: 'Erika Mustermann',
          note: 'E11.9 Diabetes mellitus Typ 2',
        };

        const result = okResult(
          await ingestEvents(desk.deps, { errorSourceKey: 'production', payload: 'structured', events: [event] }),
        );

        const rows = await allRows(desk);
        expect(result).toMatchObject({ accepted: 1, rejected: [] });
        expect(rows.events.map((row) => row.frames)).toEqual([
          [{ file: 'apps/backend/flows/x.ts', line: 3, function: null }],
        ]);
        expect(JSON.stringify(rows)).not.toMatch(/Mustermann|E11\.9|Diabetes|erika/i);
      });
    },
  );

  test.concurrent(
    'an event whose environment is not the tag of its error source is invalid_event and stored nowhere, the rest is stored',
    async () => {
      await withDesk(async (desk) => {
        const event = (key: string, environment: string | null) => ({
          ...structured(desk, failure(key, { errorCode: `UNIQUE_${key.replace(/\W/g, '_').toUpperCase()}` })),
          environment,
        });
        const batch = [
          event('span|tag', 'development'),
          event('span|surname', 'Mustermann'),
          event('span|name', 'production'),
          event('span|null', null),
          event('span|case', 'Development'),
          event('span|space', 'development '),
        ];

        const result = okResult(
          await ingestEvents(desk.deps, { errorSourceKey: 'production', payload: 'structured', events: batch }),
        );

        const rows = await allRows(desk);
        expect(result.accepted).toBe(2);
        expect(result.rejected.map((rejection) => [rejection.index, rejection.issues])).toEqual([
          [1, [{ path: ['environment'], code: 'environment_mismatch' }]],
          [2, [{ path: ['environment'], code: 'environment_mismatch' }]],
          [4, [{ path: ['environment'], code: 'environment_mismatch' }]],
          [5, [{ path: ['environment'], code: 'environment_mismatch' }]],
        ]);
        expect(rows.events).toHaveLength(2);
        expect(rows.events.map((row) => row.environment)).toEqual(['production', 'production']);
        expect(JSON.stringify(rows)).not.toContain('Mustermann');
        expect(rows.fingerprints.flatMap((row) => row.environments)).toEqual(['production', 'production']);
      });
    },
  );

  test.concurrent(
    'with services listed on the error source an event of another service is invalid_event, without a list the general format applies',
    async () => {
      await withDesk(async (desk) => {
        const onService = (key: string, service: string) => ({
          ...structured(desk, failure(key, { service, errorCode: `UNIQUE_${key.replace(/\W/g, '_').toUpperCase()}` })),
        });
        const listed = await ingestEvents(desk.deps, {
          errorSourceKey: 'listed',
          payload: 'structured',
          events: [onService('span|a', 'shop-backend'), onService('span|b', 'shop-frontend')],
        });
        const open = await ingestEvents(desk.deps, {
          errorSourceKey: 'production',
          payload: 'structured',
          events: [
            onService('span|c', 'shop-frontend'),
            { ...onService('span|d', 'shop-backend'), service: 'Mustermann' },
            { ...onService('span|e', 'shop-backend'), service: 'erika_mustermann' },
          ],
        });

        const rows = await allRows(desk);
        expect(okResult(listed)).toMatchObject({ accepted: 1 });
        expect(okResult(listed).rejected.map((rejection) => rejection.issues)).toEqual([
          [{ path: ['service'], code: 'service_not_allowed' }],
        ]);
        expect(okResult(open)).toMatchObject({ accepted: 2 });
        expect(okResult(open).rejected.map((rejection) => [rejection.index, rejection.issues])).toEqual([
          [1, [{ path: ['service'], code: 'service_not_allowed' }]],
        ]);
        expect(rows.events.map((row) => row.service).sort()).toEqual([
          'erika_mustermann',
          'shop-backend',
          'shop-frontend',
        ]);
        expect(JSON.stringify(rows)).not.toContain('Mustermann');
      });
    },
  );

  test.concurrent(
    'a redacted collector error source keeps the environment its event carries: the binding is structured only',
    async () => {
      await withDesk(async (desk) => {
        const result = okResult(
          await ingestEvents(desk.deps, {
            errorSourceKey: 'staging',
            events: [failure('span|redacted', { environment: 'production' })],
          }),
        );

        const [row] = (await allRows(desk)).events;
        expect(result).toMatchObject({ accepted: 1, rejected: [] });
        expect(row?.environment).toBe('production');
      });
    },
  );

  test.concurrent('every narrowed field may be null and the event is stored with what it holds', async () => {
    await withDesk(async (desk) => {
      const event = {
        ...structured(desk, failure('span|nulls')),
        serviceVersion: null,
        environment: null,
        level: null,
        operation: null,
        errorCode: null,
        exceptionType: null,
        failureKind: null,
        setupStep: null,
        traceId: null,
        spanId: null,
        frames: [],
      };

      const result = okResult(
        await ingestEvents(desk.deps, { errorSourceKey: 'production', payload: 'structured', events: [event] }),
      );

      const rows = await allRows(desk);
      expect(result).toMatchObject({ accepted: 1, rejected: [], failed: 0 });
      expect(rows.fingerprints).toMatchObject([
        { hash: event.fingerprint, keyParts: { codeOrType: null, operation: null, messageTemplate: '' } },
      ]);
      expect(rows.events).toMatchObject([
        { operation: null, errorCode: null, exceptionType: null, environment: 'production', messageRedacted: '' },
      ]);
      expect(rows.tickets).toHaveLength(1);
    });
  });

  test.concurrent('the rules apply to a structured error source only, a redacted event keeps its text', async () => {
    await withDesk(async (desk) => {
      const result = okResult(
        await ingestEvents(desk.deps, {
          errorSourceKey: 'staging',
          events: [{ ...failure('span|redacted'), fingerprint: 'not a hash' }],
        }),
      );

      const [row] = (await allRows(desk)).events;
      expect(result).toMatchObject({ accepted: 1, rejected: [] });
      expect(row?.messageRedacted).toBe(TEMPLATE);
    });
  });

  test.concurrent('a redacted event ignores the fingerprint it carries and the desk recomputes it', async () => {
    await withDesk(async (desk) => {
      const supplied = 'a'.repeat(64);

      okResult(
        await ingestEvents(desk.deps, {
          errorSourceKey: 'staging',
          events: [{ ...failure('span|redacted'), fingerprint: supplied }],
        }),
      );

      const [row] = (await allRows(desk)).fingerprints;
      expect(row?.hash).toBe(desk.deps.fingerprint.hash(desk.deps.fingerprint.keyParts(sanitised(desk, failure('x')))));
      expect(row?.hash).not.toBe(supplied);
    });
  });

  test.concurrent('an error source the desk reads never trusts a hash, whatever the envelope declares', async () => {
    await withDesk(async (desk) => {
      await desk.deps.db.insert(errorSources).values({
        id: desk.deps.ids.generate(),
        projectId: await defaultProjectId(desk.deps.db),
        key: 'direct',
        displayName: 'direct',
        ...testSourceColumns('direct', { kind: 'victoria', environmentTag: 'development' }),
        createdAt: desk.deps.clock.nowDate(),
        createdBy: 'test',
      });
      const supplied = 'c'.repeat(64);

      const result = okResult(
        await ingestEvents(desk.deps, {
          errorSourceKey: 'direct',
          payload: 'structured',
          events: [{ ...structured(desk, failure('span|direct')), fingerprint: supplied }],
        }),
      );

      const rows = await allRows(desk);
      expect(result).toMatchObject({ accepted: 1, rejected: [] });
      expect(rows.fingerprints.map((row) => row.hash)).not.toContain(supplied);
      expect(rows.fingerprints.map((row) => row.keyParts.messageTemplate)).toEqual(['']);
    });
  });

  test.concurrent('a structured error source can never receive text, from a misbehaving collector either', async () => {
    await withDesk(async (desk) => {
      const text = [phiMessageEvent(1), phiMessageEvent(2), backendLogEvent()];
      const asStructured = text.map((raw, index) => ({
        ...structured(desk, raw),
        naturalKey: String(index).padStart(64, 'e'),
        message: 'Erika Mustermann, A123456789',
      }));

      const redacted = await ingestEvents(desk.deps, {
        errorSourceKey: 'production',
        payload: 'redacted',
        events: text,
      });
      const absent = await ingestEvents(desk.deps, { errorSourceKey: 'production', events: text });
      const withText = okResult(
        await ingestEvents(desk.deps, { errorSourceKey: 'production', payload: 'structured', events: asStructured }),
      );
      const unstructured = okResult(
        await ingestEvents(desk.deps, { errorSourceKey: 'production', payload: 'structured', events: text }),
      );

      const rows = await allRows(desk);
      expect(redacted).toEqual({ status: 'payload_mismatch' });
      expect(absent).toEqual({ status: 'payload_mismatch' });
      expect(withText).toMatchObject({ accepted: 0 });
      expect(withText.rejected.map((rejection) => rejection.issues.map((issue) => issue.path[0]))).toEqual([
        ['message'],
        ['message'],
        ['message'],
      ]);
      expect(unstructured).toMatchObject({ accepted: 0 });
      expect(unstructured.rejected).toHaveLength(3);
      expect(rows).toEqual({ events: [], fingerprints: [], tickets: [] });
    });
  });
});

describe('the template backfill', () => {
  test.concurrent(
    'a redacted event with the same hash gives a structured row its template and no other row changes',
    async () => {
      await withDesk(async (desk) => {
        okResult(
          await ingestEvents(desk.deps, {
            errorSourceKey: 'production',
            payload: 'structured',
            events: [
              structured(desk, failure('span|a')),
              structured(desk, failure('span|b', { errorCode: 'OTHER_FAILED', traceId: null })),
            ],
          }),
        );
        const before = (await allRows(desk)).fingerprints;
        const target = before.find((row) => row.keyParts.codeOrType === 'REALTIME-GET_READ_FAILED');
        const bystander = before.find((row) => row.keyParts.codeOrType === 'OTHER_FAILED');
        expect(before.map((row) => row.keyParts.messageTemplate)).toEqual(['', '']);
        desk.clock.advance(3_600_000);

        const result = okResult(
          await ingestEvents(desk.deps, { errorSourceKey: 'staging', events: [failure('span|staging')] }),
        );

        const after = (await allRows(desk)).fingerprints;
        const expected = desk.deps.fingerprint.keyParts(sanitised(desk, failure('x')));
        expect(result).toMatchObject({ accepted: 1, needsTriage: [] });
        expect(after.find((row) => row.id === target?.id)).toMatchObject({
          keyParts: expected,
          count: 2,
          environments: ['production', 'staging'],
          updatedBy: 'system',
        });
        expect(expected.messageTemplate).toBe(TEMPLATE);
        expect(after.find((row) => row.id === bystander?.id)).toEqual(bystander);
        expect(bystander?.updatedAt).toBeNull();
      });
    },
  );

  test.concurrent('a redacted event whose own template is empty replaces nothing', async () => {
    await withDesk(async (desk) => {
      const empty = failure('span|empty', { message: '' });
      const parts = desk.deps.fingerprint.keyParts(sanitised(desk, empty));
      const marker = { ...parts, operation: 'seeded.marker' };
      const now = desk.deps.clock.nowDate();
      await desk.deps.db.insert(fingerprints).values({
        id: desk.deps.ids.generate(),
        projectId: await defaultProjectId(desk.deps.db),
        hash: desk.deps.fingerprint.hash(parts),
        keyParts: marker,
        firstSeenAt: now,
        lastSeenAt: now,
        count: 1,
        createdAt: now,
        createdBy: 'test',
      });

      okResult(await ingestEvents(desk.deps, { errorSourceKey: 'staging', events: [empty] }));

      const [row] = (await allRows(desk)).fingerprints;
      expect(parts.messageTemplate).toBe('');
      expect(row).toMatchObject({ keyParts: marker, count: 2 });
    });
  });

  test.concurrent('a row that already has a template keeps it', async () => {
    await withDesk(async (desk) => {
      const parts = desk.deps.fingerprint.keyParts(sanitised(desk, failure('x')));
      const kept = { ...parts, messageTemplate: 'seeded template' };
      const now = desk.deps.clock.nowDate();
      await desk.deps.db.insert(fingerprints).values({
        id: desk.deps.ids.generate(),
        projectId: await defaultProjectId(desk.deps.db),
        hash: desk.deps.fingerprint.hash(parts),
        keyParts: kept,
        firstSeenAt: now,
        lastSeenAt: now,
        count: 1,
        createdAt: now,
        createdBy: 'test',
      });

      okResult(await ingestEvents(desk.deps, { errorSourceKey: 'staging', events: [failure('span|staging')] }));

      const [row] = (await allRows(desk)).fingerprints;
      expect(row?.keyParts).toEqual(kept);
    });
  });

  test.concurrent('a structured event never backfills a row, even one with an empty template', async () => {
    await withDesk(async (desk) => {
      const event = structured(desk, failure('span|production'));
      const parts = desk.deps.fingerprint.keyParts(sanitised(desk, failure('x')));
      const marker = { ...parts, operation: 'seeded.marker', messageTemplate: '' };
      const now = desk.deps.clock.nowDate();
      await desk.deps.db.insert(fingerprints).values({
        id: desk.deps.ids.generate(),
        projectId: await defaultProjectId(desk.deps.db),
        hash: event.fingerprint,
        keyParts: marker,
        firstSeenAt: now,
        lastSeenAt: now,
        count: 1,
        createdAt: now,
        createdBy: 'test',
      });

      okResult(await ingestEvents(desk.deps, { errorSourceKey: 'production', payload: 'structured', events: [event] }));

      const [row] = (await allRows(desk)).fingerprints;
      expect(row).toMatchObject({ keyParts: marker, count: 2 });
    });
  });
});

describe('one failure, two payload profiles', () => {
  test.concurrent.each([
    ['redacted first', ['staging', 'production']],
    ['structured first', ['production', 'staging']],
  ] as const)('%s: one fingerprint, one ticket, both environments and one triage request', async (_name, order) => {
    await withDesk(async (desk) => {
      const send = async (errorSourceKey: 'staging' | 'production') => {
        const raw = failure(`span|${errorSourceKey}`, {
          traceId:
            errorSourceKey === 'staging' ? '7bf92f3577b34da6a3ce929d0e0e4739' : '8bf92f3577b34da6a3ce929d0e0e473a',
        });
        return okResult(
          errorSourceKey === 'staging'
            ? await ingestEvents(desk.deps, { errorSourceKey, events: [raw] })
            : await ingestEvents(desk.deps, {
                errorSourceKey,
                payload: 'structured',
                events: [structured(desk, raw)],
              }),
        );
      };
      const first = await send(order[0]);
      desk.clock.advance(60_000);
      const second = await send(order[1]);

      const rows = await allRows(desk);
      const ticket = rows.tickets[0] === undefined ? null : await getTicket(desk.deps, rows.tickets[0].key);
      expect([first.needsTriage.length, second.needsTriage.length]).toEqual([1, 0]);
      expect(rows.fingerprints).toHaveLength(1);
      expect(rows.tickets).toHaveLength(1);
      expect(rows.events.map((row) => row.environment).sort()).toEqual(['production', 'staging']);
      expect(rows.fingerprints[0]).toMatchObject({
        count: 2,
        environments: ['production', 'staging'],
        keyParts: { messageTemplate: TEMPLATE },
      });
      expect(ticket?.environments).toEqual(['production', 'staging']);
      expect(rows.events.find((row) => row.environment === 'production')?.messageRedacted).toBe('');
      expect(rows.events.find((row) => row.environment === 'staging')?.messageRedacted).toBe(TEMPLATE);
    });
  });
});

describe('one failure read by the desk, sent redacted and sent structured', () => {
  test.concurrent(
    'every path ends on the same fingerprint, whatever the redactor leaves unchanged after its first pass',
    async () => {
      await withDesk(async (desk) => {
        await desk.deps.db.insert(errorSources).values({
          id: desk.deps.ids.generate(),
          projectId: await defaultProjectId(desk.deps.db),
          key: 'direct',
          displayName: 'direct',
          ...testSourceColumns('direct', { kind: 'victoria', environmentTag: 'development' }),
          createdAt: desk.deps.clock.nowDate(),
          createdBy: 'test',
        });
        const failures = [
          failure('a'),
          failure('b', { message: '12.04.1980A123456789', errorCode: 'PROBE_MESSAGE_ONE' }),
          failure('c', { message: 'job 12.04.1980A123456789 failed', errorCode: 'PROBE_MESSAGE_TWO' }),
          failure('d', { operation: '12.04.1980A123456789', errorCode: 'PROBE_OPERATION_ONE' }),
          failure('e', { operation: 'x 03.07.1956B987654321', errorCode: 'PROBE_OPERATION_TWO' }),
          failure('f', { operation: '1980-04-12A123456789', message: '1980-04-12A123456789', errorCode: 'PROBE_BOTH' }),
          failure('g', {
            operation: 'GET /patients/A123456789?name=Erika Mustermann&dob=12.04.1980',
            errorCode: 'E11.9',
            exceptionType: 'Mustermann',
            traceId: 'A123456789',
          }),
          phiMessageEvent(1, { naturalKey: 'h', frames: FRAMES }),
        ];

        for (const raw of failures) {
          const scanned = sanitised(desk, raw);
          okResult(await ingestEvents(desk.deps, { errorSourceKey: 'direct', events: [scanned] }));
          okResult(await ingestEvents(desk.deps, { errorSourceKey: 'staging', events: [scanned] }));
          okResult(
            await ingestEvents(desk.deps, {
              errorSourceKey: 'production',
              payload: 'structured',
              events: [emitStructured(desk.deps, scanned)],
            }),
          );
        }

        const rows = await allRows(desk);
        const expected = failures.map((raw) =>
          desk.deps.fingerprint.hash(desk.deps.fingerprint.keyParts(sanitised(desk, sanitised(desk, raw)))),
        );
        expect(new Set(expected).size).toBe(failures.length);
        expect(rows.fingerprints.map((row) => row.hash).sort()).toEqual([...expected].sort());
        expect(rows.fingerprints.map((row) => row.count)).toEqual(Array(failures.length).fill(3));
        expect(rows.tickets).toHaveLength(failures.length);
        expect(rows.events).toHaveLength(failures.length * 3);
      });
    },
  );
});

describe('a ticket opened by a structured event', () => {
  test.concurrent('has the system title, a frames-only excerpt and the usual summary', async () => {
    await withDesk(async (desk) => {
      okResult(
        await ingestEvents(desk.deps, {
          errorSourceKey: 'production',
          payload: 'structured',
          events: [structured(desk, failure('span|1'))],
        }),
      );

      const [row] = (await allRows(desk)).tickets;
      const ticket = row === undefined ? null : await getTicket(desk.deps, row.key);
      expect(ticket).toMatchObject({
        title: 'flow.realtime-get: REALTIME-GET_READ_FAILED',
        summary: 'Created by ingest from a span error in shop-backend on production.',
        environments: ['production'],
        evidence: {
          excerpt:
            '  at readKv (apps/backend/flows/realtime-get.ts:12)\n  at <anonymous> (apps/backend/flows/realtime-get.ts:40)',
          errorCode: 'REALTIME-GET_READ_FAILED',
          exceptionType: 'TraceError',
          traceIds: ['6bf92f3577b34da6a3ce929d0e0e4738'],
        },
      });
      expect(corpusHits(JSON.stringify(ticket))).toEqual([]);
    });
  });

  test.concurrent('falls back to the generic title word and an empty excerpt when nothing is left', async () => {
    await withDesk(async (desk) => {
      okResult(
        await ingestEvents(desk.deps, {
          errorSourceKey: 'production',
          payload: 'structured',
          events: [
            structured(
              desk,
              backendLogEvent({ operation: null, errorCode: null, exceptionType: null, level: 'error' }),
            ),
          ],
        }),
      );

      const [row] = (await allRows(desk)).tickets;
      const ticket = row === undefined ? null : await getTicket(desk.deps, row.key);
      expect(ticket).toMatchObject({ title: 'shop-backend: error', evidence: { excerpt: '' } });
    });
  });

  test.concurrent(
    'a redacted event with no message gets the same frames-only excerpt, without a blank first line',
    async () => {
      await withDesk(async (desk) => {
        okResult(
          await ingestEvents(desk.deps, { errorSourceKey: 'staging', events: [failure('span|1', { message: '' })] }),
        );

        const [row] = (await allRows(desk)).tickets;
        const ticket = row === undefined ? null : await getTicket(desk.deps, row.key);
        expect(ticket?.evidence?.excerpt).toBe(
          '  at readKv (apps/backend/flows/realtime-get.ts:12)\n  at <anonymous> (apps/backend/flows/realtime-get.ts:40)',
        );
      });
    },
  );
});

describe('ignore rules and structured events', () => {
  test.concurrent(
    'a rule on the message field cannot match a structured event, a rule on the operation can',
    async () => {
      await withDesk(async (desk) => {
        const rule = (field: 'message' | 'operation' | 'service', pattern: string) =>
          desk.deps.db.insert(ignoreRules).values({
            id: desk.deps.ids.generate(),
            field,
            pattern,
            reason: 'test',
            createdAt: desk.deps.clock.nowDate(),
            createdBy: 'test',
          });
        await rule('message', '*KV read failed*');
        await rule('message', '*');
        await rule('message', '');
        const event = structured(desk, failure('span|1'));

        const control = okResult(
          await ingestEvents(desk.deps, { errorSourceKey: 'staging', events: [failure('span|c')] }),
        );
        const kept = okResult(
          await ingestEvents(desk.deps, { errorSourceKey: 'production', payload: 'structured', events: [event] }),
        );
        await rule('operation', 'flow.realtime-get');
        const dropped = okResult(
          await ingestEvents(desk.deps, {
            errorSourceKey: 'production',
            payload: 'structured',
            events: [{ ...event, naturalKey: 'f'.repeat(64) }],
          }),
        );

        expect(control).toMatchObject({ accepted: 0, ignored: 1 });
        expect(kept).toMatchObject({ accepted: 1, ignored: 0 });
        expect(dropped).toMatchObject({ accepted: 0, ignored: 1 });
        expect((await allRows(desk)).events).toHaveLength(1);
      });
    },
  );

  test.concurrent('a rule on the service or the environment still applies to a structured event', async () => {
    await withDesk(async (desk) => {
      await desk.deps.db.insert(ignoreRules).values({
        id: desk.deps.ids.generate(),
        field: 'environment',
        pattern: 'production',
        reason: 'test',
        createdAt: desk.deps.clock.nowDate(),
        createdBy: 'test',
      });

      const result = okResult(
        await ingestEvents(desk.deps, {
          errorSourceKey: 'production',
          payload: 'structured',
          events: [structured(desk, failure('span|1'))],
        }),
      );

      expect(result).toMatchObject({ accepted: 0, ignored: 1 });
      expect(await allRows(desk)).toEqual({ events: [], fingerprints: [], tickets: [] });
    });
  });
});

describe('the free-text gate on the evidence of a structured ticket', () => {
  test.concurrent('its empty stored messages count as no evidence and never block a clean note', async () => {
    await withDesk(async (desk) => {
      okResult(
        await ingestEvents(desk.deps, {
          errorSourceKey: 'production',
          payload: 'structured',
          events: [structured(desk, failure('span|1'))],
        }),
      );
      const [event] = await desk.deps.db.select({ message: errorEvents.messageRedacted }).from(errorEvents);
      const [fingerprint] = await desk.deps.db.select({ keyParts: fingerprints.keyParts }).from(fingerprints);
      const evidence = [fingerprint?.keyParts.messageTemplate ?? 'unset', event?.message ?? 'unset'];
      const note = 'fixed by the retry change in the realtime read path, closing after the next deploy';

      expect(evidence).toEqual(['', '']);
      expect(strictFreeTextGate(desk.deps.redact.forProfile('healthcare-de'), note, evidence)).toEqual({ ok: true });
      expect(strictFreeTextGate(desk.deps.redact.forProfile('healthcare-de'), note, evidence)).toEqual(
        strictFreeTextGate(desk.deps.redact.forProfile('healthcare-de'), note, []),
      );
    });
  });
});
