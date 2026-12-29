import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { ensureCollectorUser } from '@desk/domain/auth.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { backendLogEvent, erroredSpanEvent, frontendOtlpEvent } from '@tests/fixtures/error-events.ts';
import { type LoggedLine, recordingLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { corpusHits } from '@tests/fixtures/phi-corpus.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import {
  createTestDatabase,
  type ErrorSourceOptions,
  insertErrorSource,
  insertUser,
  mintTokenFor,
  resolveAuthDeps,
} from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

type Harness = {
  devCollector: string;
  stagingCollector: string;
  adminToken: string;
  addCollector(key: string, options: ErrorSourceOptions): Promise<string>;
  addKioskProject(): Promise<void>;
  storedEvents(): Promise<number>;
  storedRows(): Promise<string>;
  lines: LoggedLine[];
  post(body: unknown, bearer?: string): Promise<Response>;
  heartbeat(body: unknown, bearer: string): Promise<Response>;
  get(path: string, bearer: string): Promise<Response>;
};

async function withApp(run: (harness: Harness) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  const recorded = recordingLog();
  try {
    const deps = await resolveAuthDeps(scope);
    const app = createApp({
      login: UNUSED_LOGIN,
      ...deps,
      version: 'test',
      publicUrl: 'http://localhost:3600',
      bootstrapToken: null,
      resolveSession: noSession,
      ingest: {
        redact: await scope.resolve(redactUtility),
        fingerprint: await scope.resolve(fingerprintUtility),
        log: recorded.log,
      },
      projectAccess: everyProject,
    });
    await insertErrorSource(deps, 'dev');
    await insertErrorSource(deps, 'staging');
    const collectorToken = async (errorSourceKey: string): Promise<string> => {
      const collector = await ensureCollectorUser(
        { ...deps, access: SYSTEM_ACCESS },
        { errorSourceKey, actor: 'test' },
      );
      if (collector.status !== 'ok') throw new Error(`no collector for ${errorSourceKey}`);
      return mintTokenFor(deps, collector.userId, { errorSourceId: collector.errorSourceId });
    };
    const adminId = await insertUser(deps, { login: 'alice', role: 'admin' });
    await run({
      addKioskProject: () => insertProjects(deps, [{ key: 'KIOSK', name: 'kiosk', isDefault: false, repos: [] }]),
      addCollector: async (key, options) => {
        await insertErrorSource(deps, key, options);
        return collectorToken(key);
      },
      storedEvents: async () => (await deps.db.select({ id: errorEvents.id }).from(errorEvents)).length,
      storedRows: async () => JSON.stringify(await deps.db.select().from(errorEvents)),
      lines: recorded.lines,
      devCollector: await collectorToken('dev'),
      stagingCollector: await collectorToken('staging'),
      adminToken: await mintTokenFor(deps, adminId),
      post: async (body, bearer) => {
        const headers = new Headers({ 'content-type': 'application/json' });
        if (bearer !== undefined) headers.set('authorization', `Bearer ${bearer}`);
        return app.request('/api/ingest/events', {
          method: 'POST',
          headers,
          body: typeof body === 'string' ? body : JSON.stringify(body),
        });
      },
      heartbeat: async (body, bearer) =>
        app.request('/api/ingest/heartbeat', {
          method: 'POST',
          headers: new Headers({ 'content-type': 'application/json', authorization: `Bearer ${bearer}` }),
          body: JSON.stringify(body),
        }),
      get: async (path, bearer) => app.request(path, { headers: { authorization: `Bearer ${bearer}` } }),
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

const IngestResponse = z.object({
  accepted: z.number(),
  duplicates: z.number(),
  ignored: z.number(),
  rejected: z.array(
    z.object({
      index: z.number(),
      reason: z.string(),
      issues: z.array(z.object({ path: z.array(z.string()), code: z.string() })),
    }),
  ),
  results: z.array(z.object({ index: z.number(), status: z.string() })),
});

const TicketList = z.object({
  tickets: z.array(
    z.object({
      key: z.string(),
      environments: z.array(z.string()),
      occurrences: z.object({ count: z.number() }).nullable(),
    }),
  ),
});

const THREE_EVENTS = [backendLogEvent(), frontendOtlpEvent(), erroredSpanEvent()];

describe('POST /api/ingest/events of sources in two projects', () => {
  const Filed = z.object({
    tickets: z.array(
      z.object({
        key: z.string(),
        project: z.object({ key: z.string() }),
        environments: z.array(z.string()),
        occurrences: z.object({ count: z.number() }).nullable(),
      }),
    ),
  });

  test.concurrent('the same error gets one ticket per project, each with its own count', async () => {
    await withApp(async ({ devCollector, adminToken, addKioskProject, addCollector, post, get }) => {
      await addKioskProject();
      const production = await addCollector('production', {});
      const kiosk = await addCollector('kiosk-dev', { project: 'KIOSK', environment: 'dev' });
      const events = [backendLogEvent()];

      await post({ errorSourceKey: 'dev', events }, devCollector);
      await post({ errorSourceKey: 'production', events }, production);
      await post({ errorSourceKey: 'kiosk-dev', events }, kiosk);
      const list = await get('/api/tickets?sort=key&direction=asc', adminToken);

      expect(
        Filed.parse(await list.json()).tickets.map((ticket) => [
          ticket.project.key,
          ticket.environments.sort(),
          ticket.occurrences?.count,
        ]),
      ).toEqual([
        ['DESK', ['dev', 'production'], 2],
        ['KIOSK', ['dev'], 1],
      ]);
    });
  });

  test.concurrent('a token of a source of one project cannot send for a source of another', async () => {
    await withApp(async ({ devCollector, addKioskProject, addCollector, post, storedEvents }) => {
      await addKioskProject();
      const kiosk = await addCollector('kiosk-dev', { project: 'KIOSK' });

      const intoKiosk = await post({ errorSourceKey: 'kiosk-dev', events: [backendLogEvent()] }, devCollector);
      const intoDesk = await post({ errorSourceKey: 'dev', events: [backendLogEvent()] }, kiosk);

      expect([intoKiosk.status, await intoKiosk.json()]).toEqual([403, { error: 'error_source_mismatch' }]);
      expect([intoDesk.status, await intoDesk.json()]).toEqual([403, { error: 'error_source_mismatch' }]);
      expect(await storedEvents()).toBe(0);
    });
  });
});

describe('POST /api/ingest/events', () => {
  test.concurrent('a collector posts three events, reposts them as duplicates, and tickets list them', async () => {
    await withApp(async ({ devCollector, adminToken, post, get }) => {
      const first = await post({ errorSourceKey: 'dev', events: THREE_EVENTS }, devCollector);
      const again = await post({ errorSourceKey: 'dev', events: THREE_EVENTS }, devCollector);
      const list = await get('/api/tickets?sort=key&direction=asc', adminToken);

      expect(first.status).toBe(200);
      expect(IngestResponse.parse(await first.json())).toMatchObject({ accepted: 3, duplicates: 0, rejected: [] });
      expect(IngestResponse.parse(await again.json())).toMatchObject({ accepted: 0, duplicates: 3, rejected: [] });
      expect(
        TicketList.parse(await list.json()).tickets.map((ticket) => [ticket.environments, ticket.occurrences?.count]),
      ).toEqual([
        [['dev'], 1],
        [['dev'], 1],
        [['dev'], 1],
      ]);
    });
  });

  test.concurrent('only collector tokens may post, and only for their own error source', async () => {
    await withApp(async ({ devCollector, stagingCollector, adminToken, post }) => {
      const body = { errorSourceKey: 'dev', events: [backendLogEvent()] };

      const statuses = {
        anonymous: (await post(body)).status,
        admin: (await post(body, adminToken)).status,
        otherErrorSource: await post(body, stagingCollector),
        unknownErrorSource: (await post({ ...body, errorSourceKey: 'prod' }, devCollector)).status,
      };

      expect({ ...statuses, otherErrorSource: statuses.otherErrorSource.status }).toEqual({
        anonymous: 401,
        admin: 403,
        otherErrorSource: 403,
        unknownErrorSource: 403,
      });
      expect(await statuses.otherErrorSource.json()).toEqual({ error: 'error_source_mismatch' });
    });
  });

  test.concurrent('a schema-invalid item is rejected by index with a 207, the valid ones land', async () => {
    await withApp(async ({ devCollector, post }) => {
      const response = await post(
        { errorSourceKey: 'dev', events: [backendLogEvent(), { ...erroredSpanEvent(), occurredAt: 'yesterday' }] },
        devCollector,
      );

      const body = IngestResponse.parse(await response.json());
      expect(response.status).toBe(207);
      expect(body).toMatchObject({
        accepted: 1,
        rejected: [{ index: 1, reason: 'invalid_event', issues: [{ path: ['occurredAt'] }] }],
        results: [
          { index: 0, status: 'accepted' },
          { index: 1, status: 'rejected' },
        ],
      });
    });
  });

  test.concurrent('a malformed envelope is a 400 without touching the database', async () => {
    await withApp(async ({ devCollector, post }) => {
      const statuses = [
        (await post('not json', devCollector)).status,
        (await post({ errorSourceKey: 'dev', events: 'nope' }, devCollector)).status,
        (await post({ events: [] }, devCollector)).status,
        (await post({ errorSourceKey: 'dev', events: Array.from({ length: 501 }, () => ({})) }, devCollector)).status,
      ];

      expect(statuses).toEqual([400, 400, 400, 400]);
    });
  });

  test.concurrent(
    'a batch whose payload profile differs from the collector error source gets 409 and stores nothing',
    async () => {
      await withApp(async ({ addCollector, post, storedEvents }) => {
        const redacted = await addCollector('redacted-desk', { payload: 'redacted' });
        const structured = await addCollector('structured-desk', { payload: 'structured' });
        const events = [backendLogEvent(), erroredSpanEvent()];

        const declaredWrong = await post({ errorSourceKey: 'redacted-desk', payload: 'structured', events }, redacted);
        const absentForStructured = await post({ errorSourceKey: 'structured-desk', events }, structured);
        const declaredRedactedForStructured = await post(
          { errorSourceKey: 'structured-desk', payload: 'redacted', events },
          structured,
        );

        expect([declaredWrong.status, await declaredWrong.json()]).toEqual([409, { error: 'payload_mismatch' }]);
        expect([absentForStructured.status, await absentForStructured.json()]).toEqual([
          409,
          { error: 'payload_mismatch' },
        ]);
        expect(declaredRedactedForStructured.status).toBe(409);
        expect(await storedEvents()).toBe(0);
      });
    },
  );

  test.concurrent(
    'a structured error source gets a 207 for an event that carries text and stores only the structured ones',
    async () => {
      await withApp(async ({ addCollector, post, storedEvents }) => {
        const structured = await addCollector('structured-desk', {
          payload: 'structured',
          environmentTag: 'development',
        });
        const clean = {
          ...erroredSpanEvent(),
          naturalKey: 'b'.repeat(64),
          message: '',
          fingerprint: 'a'.repeat(64),
        };
        const withMessage = { ...clean, naturalKey: 'c'.repeat(64), message: 'KV read failed for Erika Mustermann' };
        const withoutHash = { ...clean, naturalKey: 'd'.repeat(64), fingerprint: null };

        const response = await post(
          { errorSourceKey: 'structured-desk', payload: 'structured', events: [clean, withMessage, withoutHash] },
          structured,
        );

        const body = IngestResponse.parse(await response.json());
        expect(response.status).toBe(207);
        expect(body).toMatchObject({
          accepted: 1,
          rejected: [
            { index: 1, reason: 'invalid_event', issues: [{ path: ['message'] }] },
            { index: 2, reason: 'invalid_event', issues: [{ path: ['fingerprint'] }] },
          ],
          results: [
            { index: 0, status: 'accepted' },
            { index: 1, status: 'rejected' },
            { index: 2, status: 'rejected' },
          ],
        });
        expect(JSON.stringify(body)).not.toContain('Mustermann');
        expect(await storedEvents()).toBe(1);
      });
    },
  );

  test.concurrent('an absent payload means redacted, and a matching declaration is accepted', async () => {
    await withApp(async ({ addCollector, post, storedEvents }) => {
      const redacted = await addCollector('redacted-desk', { payload: 'redacted' });
      const legacy = await addCollector('legacy-desk', { payload: null });

      const absent = await post({ errorSourceKey: 'redacted-desk', events: [backendLogEvent()] }, redacted);
      const declared = await post(
        { errorSourceKey: 'redacted-desk', payload: 'redacted', events: [frontendOtlpEvent()] },
        redacted,
      );
      const legacyAbsent = await post({ errorSourceKey: 'legacy-desk', events: [erroredSpanEvent()] }, legacy);

      expect([absent.status, declared.status, legacyAbsent.status]).toEqual([200, 200, 200]);
      expect(await storedEvents()).toBe(3);
    });
  });

  test.concurrent(
    'the error source check comes first: a mismatching batch for another error source is 403, not 409',
    async () => {
      await withApp(async ({ addCollector, devCollector, post, storedEvents }) => {
        await addCollector('structured-desk', { payload: 'structured' });

        const response = await post({ errorSourceKey: 'structured-desk', events: [backendLogEvent()] }, devCollector);

        expect([response.status, await response.json()]).toEqual([403, { error: 'error_source_mismatch' }]);
        expect(await storedEvents()).toBe(0);
      });
    },
  );

  test.concurrent('a payload value outside the two profiles is a 400', async () => {
    await withApp(async ({ devCollector, post }) => {
      const response = await post({ errorSourceKey: 'dev', payload: 'full', events: [] }, devCollector);

      expect(response.status).toBe(400);
    });
  });
});

const HEARTBEAT = {
  collectorVersion: '1.117.0',
  intervalMs: 60_000,
  sources: [{ source: 'logs', watermarkAt: '2026-11-13T08:00:00.000Z', failures: 0, lastError: null }],
};

function structuredEvent(index: number, overrides: Record<string, unknown> = {}) {
  return {
    ...erroredSpanEvent(),
    naturalKey: index.toString(16).padStart(64, 'b'),
    message: '',
    fingerprint: index.toString(16).padStart(64, 'a'),
    errorCode: `UNIQUE_${index}`,
    ...overrides,
  };
}

describe('a structured error source binds the environment of an event', () => {
  test.concurrent(
    'a correct heartbeat does not make a foreign environment acceptable: the event is invalid_event and stored nowhere',
    async () => {
      await withApp(async ({ addCollector, heartbeat, post, storedEvents, storedRows }) => {
        const token = await addCollector('production', {
          environmentTag: 'development',
          environment: 'production',
          payload: 'structured',
        });
        const correct = {
          errorSourceKey: 'production',
          environmentTag: 'development',
          payload: 'structured',
          ...HEARTBEAT,
        };

        const beat = await heartbeat(correct, token);
        const response = await post(
          {
            errorSourceKey: 'production',
            payload: 'structured',
            events: [
              structuredEvent(1),
              structuredEvent(2, { environment: 'Mustermann' }),
              structuredEvent(3, { environment: 'production' }),
              structuredEvent(4, { environment: null }),
              structuredEvent(5, { environment: 'Erika Mustermann' }),
            ],
          },
          token,
        );

        const body = IngestResponse.parse(await response.json());
        expect(beat.status).toBe(200);
        expect(response.status).toBe(207);
        expect(body.accepted).toBe(2);
        expect(body.rejected).toEqual([
          { index: 1, reason: 'invalid_event', issues: [{ path: ['environment'], code: 'environment_mismatch' }] },
          { index: 2, reason: 'invalid_event', issues: [{ path: ['environment'], code: 'environment_mismatch' }] },
          { index: 4, reason: 'invalid_event', issues: [{ path: ['environment'], code: 'environment_mismatch' }] },
        ]);
        expect(body.results.map((entry) => entry.status)).toEqual([
          'accepted',
          'rejected',
          'rejected',
          'accepted',
          'rejected',
        ]);
        expect(await storedEvents()).toBe(2);
        expect(await storedRows()).not.toMatch(/Mustermann/);
        expect(JSON.stringify(body)).not.toMatch(/Mustermann/);
      });
    },
  );

  test.concurrent(
    'a redacted collector error source is not bound: its events keep the environment they carry',
    async () => {
      await withApp(async ({ addCollector, post, storedRows }) => {
        const token = await addCollector('staging-push', { environmentTag: 'development', payload: 'redacted' });

        const response = await post(
          {
            errorSourceKey: 'staging-push',
            payload: 'redacted',
            events: [backendLogEvent({ environment: 'production' })],
          },
          token,
        );

        expect(response.status).toBe(200);
        expect(await storedRows()).toContain('"environment":"production"');
      });
    },
  );
});

describe('a structured error source binds the service of an event', () => {
  test.concurrent(
    'with a list of services on the error source a service outside it is invalid_event; without one the general format applies',
    async () => {
      await withApp(async ({ addCollector, post, storedEvents }) => {
        const listed = await addCollector('listed', {
          environmentTag: 'development',
          payload: 'structured',
          services: ['shop-backend'],
        });
        const open = await addCollector('open', { environmentTag: 'development', payload: 'structured' });

        const onList = await post(
          {
            errorSourceKey: 'listed',
            payload: 'structured',
            events: [
              structuredEvent(1),
              structuredEvent(2, { service: 'shop-frontend' }),
              structuredEvent(3, { service: 'mustermann' }),
            ],
          },
          listed,
        );
        const withoutList = await post(
          {
            errorSourceKey: 'open',
            payload: 'structured',
            events: [
              structuredEvent(4),
              structuredEvent(5, { service: 'shop-frontend' }),
              structuredEvent(6, { service: 'Mustermann' }),
              structuredEvent(7, { service: 'Erika_Mustermann' }),
            ],
          },
          open,
        );

        const first = IngestResponse.parse(await onList.json());
        const second = IngestResponse.parse(await withoutList.json());
        expect(first.rejected.map((entry) => [entry.index, entry.issues])).toEqual([
          [1, [{ path: ['service'], code: 'service_not_allowed' }]],
          [2, [{ path: ['service'], code: 'service_not_allowed' }]],
        ]);
        expect(second.rejected.map((entry) => [entry.index, entry.issues.map((issue) => issue.path)])).toEqual([
          [2, [['service']]],
          [3, [['service']]],
        ]);
        expect([first.accepted, second.accepted]).toEqual([1, 2]);
        expect(await storedEvents()).toBe(3);
      });
    },
  );
});

describe('a structured error source refuses what the real collector can never send', () => {
  test.concurrent.each([
    ['serviceVersion', '12.04.80'],
    ['serviceVersion', '03.07.56'],
    ['serviceVersion', '1980.4.12'],
    ['operation', '/12/04/1980'],
    ['operation', '/1980-04-12'],
    ['operation', 'D12-04-1980'],
    ['errorCode', 'D12_04_1980'],
    ['exceptionType', 'ERR_12_04_80'],
  ])('%s %s is invalid_event at its own path, nothing is stored', async (field, value) => {
    await withApp(async ({ addCollector, post, storedEvents, storedRows }) => {
      const token = await addCollector('production', { environmentTag: 'development', payload: 'structured' });

      const response = await post(
        {
          errorSourceKey: 'production',
          payload: 'structured',
          events: [structuredEvent(1, { [field]: value })],
        },
        token,
      );

      const body = IngestResponse.parse(await response.json());
      expect(response.status).toBe(207);
      expect(body.rejected.map((entry) => entry.issues.map((issue) => issue.path))).toEqual([[[field]]]);
      expect(await storedEvents()).toBe(0);
      expect(await storedRows()).not.toContain(value);
    });
  });
});

describe('a batch with rejected events is logged once per request (known gap)', () => {
  test.concurrent(
    'one warn with the error source key, the profile, the count and the distinct field paths and codes, never a value',
    async () => {
      await withApp(async ({ addCollector, post, lines }) => {
        const token = await addCollector('production', { environmentTag: 'development', payload: 'structured' });

        const response = await post(
          {
            errorSourceKey: 'production',
            payload: 'structured',
            events: [
              structuredEvent(1),
              structuredEvent(2, { environment: 'Erika Mustermann' }),
              structuredEvent(3, { environment: 'Hans-Jürgen Weißgerber' }),
              structuredEvent(4, { serviceVersion: '12.04.80', operation: 'GET /patients/A123456789' }),
              structuredEvent(5, { message: 'Abrechnung fehlgeschlagen für Erika Mustermann' }),
              structuredEvent(6, { frames: [{ file: 'apps/backend/x.ts', line: 'E11.9' }] }),
            ],
          },
          token,
        );

        expect(response.status).toBe(207);
        const warnings = lines.filter((line) => line.level === 'warn');
        expect(lines).toHaveLength(1);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]?.msg).toBe(
          'desk ingest rejected events of a collector error source; they are stored nowhere',
        );
        expect(Object.keys(warnings[0]?.attributes ?? {}).sort()).toEqual([
          'errorSourceKey',
          'issues',
          'payload',
          'rejected',
        ]);
        expect(warnings[0]?.attributes).toMatchObject({
          errorSourceKey: 'production',
          payload: 'structured',
          rejected: 5,
        });
        expect(warnings[0]?.attributes?.issues).toEqual([
          { path: 'environment', code: 'environment_mismatch' },
          { path: 'serviceVersion', code: 'custom' },
          { path: 'operation', code: 'custom' },
          { path: 'message', code: 'invalid_value' },
          { path: 'frames.*.line', code: 'invalid_type' },
        ]);
        expect(corpusHits(JSON.stringify(lines))).toEqual([]);
        expect(JSON.stringify(lines)).not.toMatch(/Mustermann|A123456789|12\.04\.80|E11\.9|Abrechnung/);
      });
    },
  );

  test.concurrent('a redacted collector error source is logged the same way, with its own profile', async () => {
    await withApp(async ({ addCollector, post, lines }) => {
      const token = await addCollector('staging-push', { environmentTag: 'development', payload: 'redacted' });

      await post(
        {
          errorSourceKey: 'staging-push',
          events: [backendLogEvent(), { ...erroredSpanEvent(), occurredAt: 'Erika Mustermann' }],
        },
        token,
      );

      expect(lines).toEqual([
        {
          level: 'warn',
          msg: 'desk ingest rejected events of a collector error source; they are stored nowhere',
          attributes: {
            errorSourceKey: 'staging-push',
            payload: 'redacted',
            rejected: 1,
            issues: [{ path: 'occurredAt', code: 'invalid_format' }],
          },
        },
      ]);
    });
  });

  test.concurrent(
    'an error source the desk reads is no collector error source: its rejected events are answered but not logged here',
    async () => {
      await withApp(async ({ addCollector, post, lines }) => {
        const token = await addCollector('direct-dev', { environmentTag: 'development', kind: 'victoria' });

        const response = await post(
          {
            errorSourceKey: 'direct-dev',
            events: [backendLogEvent(), { ...erroredSpanEvent(), occurredAt: 'yesterday' }],
          },
          token,
        );

        expect(response.status).toBe(207);
        expect(lines).toEqual([]);
      });
    },
  );

  test.concurrent('nothing is logged for a clean batch, a duplicate, a payload mismatch or a 403', async () => {
    await withApp(async ({ addCollector, devCollector, stagingCollector, post, lines }) => {
      const token = await addCollector('production', { environmentTag: 'development', payload: 'structured' });
      const clean = { errorSourceKey: 'production', payload: 'structured', events: [structuredEvent(1)] };

      await post(clean, token);
      await post(clean, token);
      await post({ ...clean, payload: 'redacted' }, token);
      await post(clean, stagingCollector);
      await post({ errorSourceKey: 'dev', events: [backendLogEvent()] }, devCollector);

      expect(lines).toEqual([]);
    });
  });
});
