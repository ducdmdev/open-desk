import { everyProject } from '@desk/domain/project-access.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { dbCursorStore } from '@desk/scan/cursor.ts';
import { createScanLoop } from '@desk/scan/scanner.ts';
import { dbSink } from '@desk/scan/sink.ts';
import { DEFAULT_SCAN_LIMITS } from '@desk/scan/source.ts';
import { dbScanTargets } from '@desk/scan/targets.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { FAKE_LOGS_URL, FAKE_TRACES_URL, fixtureVictoria } from '@tests/fixtures/victoria.ts';
import {
  changeSourceSettings,
  createTestDatabase,
  insertUser,
  mintTokenFor,
  resolveAuthDeps,
} from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

type Call = (path: string, init?: { method?: string; bearer?: string; body?: unknown }) => Promise<Response>;
type Harness = {
  call: Call;
  adminToken: string;
  memberToken: string;
  changeSettings(key: string, changes: Record<string, unknown>): Promise<void>;
};

async function withApp(run: (harness: Harness) => Promise<void>, options: { scanner: boolean } = { scanner: true }) {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const deps = await resolveAuthDeps(scope);
    const base = await scope.resolve(dateUtility);
    const fixed = base.parseIso('2026-11-13T08:10:00Z');
    const clock = {
      ...base,
      now: () => fixed,
      nowMs: () => fixed.epochMilliseconds,
      nowIso: () => fixed.toString(),
      nowDate: () => base.toDate(fixed),
    };
    const ticketEvents = createTicketEvents({ onListenerError: () => undefined });
    const redact = await scope.resolve(redactUtility);
    const fingerprint = await scope.resolve(fingerprintUtility);
    const { fetch } = fixtureVictoria(clock);
    const loop = createScanLoop(
      {
        fetch,
        clock,
        redact,
        cursors: dbCursorStore({ db: deps.db, clock, ids: deps.ids }),
        sink: dbSink({
          db: deps.db,
          clock,
          ids: deps.ids,
          events: ticketEvents,
          redact,
          fingerprint,
          sourceKinds: deps.sourceKinds,
        }),
        limits: { ...DEFAULT_SCAN_LIMITS, backfillMs: 24 * 3_600_000 },
        targets: dbScanTargets(deps.db, SOURCE_KINDS),
        timer: { after: () => () => undefined },
      },
      { intervalMs: 60_000, maxBackoffMs: 900_000 },
    );
    const app = createApp({
      login: UNUSED_LOGIN,
      ...deps,
      clock,
      version: 'test',
      publicUrl: 'http://localhost:3600',
      bootstrapToken: null,
      resolveSession: noSession,
      ticketEvents,
      ...(options.scanner ? { scan: loop } : {}),
      projectAccess: everyProject,
    });
    const adminId = await insertUser(deps, { login: 'alice', role: 'admin' });
    const memberId = await insertUser(deps, { login: 'bob', role: 'member' });
    await run({
      changeSettings: (key, changes) => changeSourceSettings(deps.db, key, changes),
      adminToken: await mintTokenFor(deps, adminId),
      memberToken: await mintTokenFor(deps, memberId),
      call: async (path, init = {}) => {
        const headers = new Headers();
        if (init.bearer !== undefined) headers.set('authorization', `Bearer ${init.bearer}`);
        if (init.body !== undefined) headers.set('content-type', 'application/json');
        return app.request(path, {
          method: init.method ?? 'GET',
          headers,
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        });
      },
    });
    await loop.stop();
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

const DEV_SETTINGS = { logsUrl: FAKE_LOGS_URL, tracesUrl: FAKE_TRACES_URL, environmentTag: 'development' };

const DEV_SOURCE = {
  key: 'local-fake',
  displayName: 'Local fake Victoria',
  kind: 'victoria',
  environment: 'dev',
  services: ['shop-backend', 'shop-frontend'],
  settings: DEV_SETTINGS,
};

const GRAFANA = {
  url: 'https://grafana.example.com',
  logsDatasourceUid: 'victoria-logs',
  tracesDatasourceUid: 'victoria-traces',
};

const ErrorSourceBody = z.object({
  errorSource: z.object({
    key: z.string(),
    kind: z.string(),
    enabled: z.boolean(),
    services: z.array(z.string()),
    settings: z.record(z.string(), z.unknown()),
  }),
});

const STAGING_SETTINGS = { environmentTag: 'development', payload: 'redacted' };

const STAGING_COLLECTOR = {
  key: 'staging',
  displayName: 'Shop staging',
  kind: 'collector',
  environment: 'staging',
  settings: STAGING_SETTINGS,
};

function devWith(settings: Record<string, unknown>) {
  return { ...DEV_SOURCE, settings: { ...DEV_SETTINGS, ...settings } };
}

function stagingWith(settings: Record<string, unknown>) {
  return { ...STAGING_COLLECTOR, settings: { ...STAGING_SETTINGS, ...settings } };
}

function refusalOf(field: string, code: string) {
  return { error: 'invalid_request', issues: [{ path: ['settings', field], code }] };
}

const StatusBody = z.object({
  errorSource: z.object({ key: z.string() }),
  cursors: z.array(
    z.object({
      source: z.string(),
      watermarkAt: z.string().nullable(),
      lastRunAt: z.string().nullable(),
      lastError: z.string().nullable(),
      seenKeys: z.number(),
    }),
  ),
  loop: z.object({ running: z.boolean() }).nullable(),
});

describe('error sources REST', () => {
  test.concurrent(
    'a source is reached only under its own project, and its list shows health and the last error',
    async () => {
      await withApp(async ({ call, adminToken, memberToken }) => {
        await call('/api/projects', { method: 'POST', bearer: adminToken, body: { key: 'KIOSK', name: 'kiosk' } });
        await call('/api/projects/DESK/error-sources', { method: 'POST', bearer: adminToken, body: DEV_SOURCE });
        const Listed = z.object({
          errorSources: z.array(
            z.object({
              key: z.string(),
              project: z.string(),
              environment: z.string(),
              health: z.string(),
              lastErrorAt: z.string().nullable(),
            }),
          ),
        });
        const listed = async (project: string) =>
          Listed.parse(await (await call(`/api/projects/${project}/error-sources`, { bearer: memberToken })).json())
            .errorSources;
        const elsewhere = '/api/projects/KIOSK/error-sources/local-fake';
        const admin = { bearer: adminToken };

        const before = await listed('DESK');
        await call('/api/projects/DESK/error-sources/local-fake/scan-now', { method: 'POST', bearer: adminToken });
        const after = await listed('DESK');
        const refused = [
          await call(elsewhere, { method: 'PATCH', body: { revision: 1, enabled: false }, ...admin }),
          await call(`${elsewhere}?revision=1`, { method: 'DELETE', ...admin }),
          await call(`${elsewhere}/status`, admin),
          await call(`${elsewhere}/scan-now`, { method: 'POST', ...admin }),
        ];
        const unknownList = await call('/api/projects/NOPE/error-sources', admin);
        const unknownCreate = await call('/api/projects/NOPE/error-sources', {
          method: 'POST',
          body: { ...DEV_SOURCE, key: 'other' },
          ...admin,
        });

        expect(before).toEqual([
          { key: 'local-fake', project: 'DESK', environment: 'dev', health: 'waiting', lastErrorAt: null },
        ]);
        expect(after).toMatchObject([{ health: 'healthy', lastErrorAt: expect.stringContaining('2026-11-13') }]);
        expect(await listed('KIOSK')).toEqual([]);
        for (const response of refused) {
          expect([response.status, await response.json()]).toEqual([404, { error: 'error_source_not_found' }]);
        }
        expect([unknownList.status, await unknownList.json()]).toEqual([404, { error: 'project_not_found' }]);
        expect([unknownCreate.status, await unknownCreate.json()]).toEqual([404, { error: 'project_not_found' }]);
        expect(await listed('DESK')).toHaveLength(1);
      });
    },
  );

  test.concurrent('admins create, edit and delete error sources; members only read', async () => {
    await withApp(async ({ call, adminToken, memberToken }) => {
      const forbidden = await call('/api/projects/DESK/error-sources', {
        method: 'POST',
        bearer: memberToken,
        body: DEV_SOURCE,
      });
      const created = await call('/api/projects/DESK/error-sources', {
        method: 'POST',
        bearer: adminToken,
        body: DEV_SOURCE,
      });
      const duplicate = await call('/api/projects/DESK/error-sources', {
        method: 'POST',
        bearer: adminToken,
        body: DEV_SOURCE,
      });
      const invalid = await call('/api/projects/DESK/error-sources', {
        method: 'POST',
        bearer: adminToken,
        body: { ...devWith({ logsUrl: null, tracesUrl: null }), key: 'x2' },
      });
      const listed = await call('/api/projects/DESK/error-sources', { bearer: memberToken });
      const patched = await call('/api/projects/DESK/error-sources/local-fake', {
        method: 'PATCH',
        bearer: adminToken,
        body: { revision: 1, enabled: false },
      });
      const memberPatch = await call('/api/projects/DESK/error-sources/local-fake', {
        method: 'PATCH',
        bearer: memberToken,
        body: { revision: 2, enabled: true },
      });
      const unknownField = await call('/api/projects/DESK/error-sources/local-fake', {
        method: 'PATCH',
        bearer: adminToken,
        body: { revision: 2, key: 'renamed' },
      });
      const deleted = await call('/api/projects/DESK/error-sources/local-fake?revision=2', {
        method: 'DELETE',
        bearer: adminToken,
      });
      const missing = await call('/api/projects/DESK/error-sources/local-fake?revision=2', {
        method: 'DELETE',
        bearer: adminToken,
      });

      expect(forbidden.status).toBe(403);
      expect(created.status).toBe(201);
      expect(ErrorSourceBody.parse(await created.json()).errorSource).toMatchObject({
        key: 'local-fake',
        enabled: true,
      });
      expect(duplicate.status).toBe(409);
      expect(await duplicate.json()).toEqual({ error: 'error_source_key_taken' });
      expect(invalid.status).toBe(400);
      expect(listed.status).toBe(200);
      expect(await listed.json()).toMatchObject({ errorSources: [{ key: 'local-fake' }] });
      expect(patched.status).toBe(200);
      expect(ErrorSourceBody.parse(await patched.json()).errorSource.enabled).toBe(false);
      expect(memberPatch.status).toBe(403);
      expect(unknownField.status).toBe(400);
      expect(deleted.status).toBe(200);
      expect(missing.status).toBe(404);
    });
  });

  test.concurrent('refuses Victoria URLs carrying credentials, so members can never read them back', async () => {
    await withApp(async ({ call, adminToken, memberToken }) => {
      const withPassword = await call('/api/projects/DESK/error-sources', {
        method: 'POST',
        bearer: adminToken,
        body: devWith({ logsUrl: 'http://reader:s3cret@victoria-logs.test' }),
      });
      const created = await call('/api/projects/DESK/error-sources', {
        method: 'POST',
        bearer: adminToken,
        body: DEV_SOURCE,
      });
      const withQueryToken = await call('/api/projects/DESK/error-sources/local-fake', {
        method: 'PATCH',
        bearer: adminToken,
        body: { revision: 1, settings: devWith({ tracesUrl: 'http://victoria-traces.test/?token=s3cret' }).settings },
      });
      const listed = await call('/api/projects/DESK/error-sources', { bearer: memberToken });

      expect(withPassword.status).toBe(400);
      expect(created.status).toBe(201);
      expect(withQueryToken.status).toBe(400);
      expect(JSON.stringify(await listed.json())).not.toContain('s3cret');
    });
  });

  test.concurrent('scan-now runs a scan, opens tickets, and the status shows the advanced watermark', async () => {
    await withApp(async ({ call, adminToken, memberToken }) => {
      await call('/api/projects/DESK/error-sources', { method: 'POST', bearer: adminToken, body: DEV_SOURCE });

      const memberScan = await call('/api/projects/DESK/error-sources/local-fake/scan-now', {
        method: 'POST',
        bearer: memberToken,
      });
      const scan = await call('/api/projects/DESK/error-sources/local-fake/scan-now', {
        method: 'POST',
        bearer: adminToken,
      });
      const ticketList = await call('/api/tickets', { bearer: memberToken });
      const status = await call('/api/projects/DESK/error-sources/local-fake/status', { bearer: memberToken });
      const unknown = await call('/api/projects/DESK/error-sources/nope/scan-now', {
        method: 'POST',
        bearer: adminToken,
      });

      expect(memberScan.status).toBe(403);
      expect(scan.status).toBe(200);
      expect(await scan.json()).toMatchObject({
        report: {
          errorSourceKey: 'local-fake',
          sources: [
            { source: 'logs', status: 'ok', accepted: 4 },
            { source: 'traces', status: 'ok', accepted: 3 },
          ],
        },
      });
      expect(await ticketList.json()).toMatchObject({ total: 6 });
      const body = StatusBody.parse(await status.json());
      expect(body.cursors.map((cursor) => [cursor.source, cursor.watermarkAt, cursor.lastError])).toEqual([
        ['logs', '2026-11-13T08:10:00Z', null],
        ['traces', '2026-11-13T08:10:00Z', null],
      ]);
      expect(body.loop).toMatchObject({ running: false });
      expect(unknown.status).toBe(404);
    });
  });

  test.concurrent('scan-now explains why it cannot run', async () => {
    await withApp(async ({ call, adminToken, changeSettings }) => {
      const create = (body: unknown) =>
        call('/api/projects/DESK/error-sources', { method: 'POST', bearer: adminToken, body });
      const scanNow = async (key: string) => {
        const response = await call(`/api/projects/DESK/error-sources/${key}/scan-now`, {
          method: 'POST',
          bearer: adminToken,
        });
        return [response.status, await response.json()];
      };
      await create({ ...DEV_SOURCE, enabled: false });
      await create(STAGING_COLLECTOR);
      await create({ ...DEV_SOURCE, key: 'unfit' });
      await changeSettings('unfit', { retired: 'yes' });

      expect(await scanNow('local-fake')).toEqual([409, { error: 'error_source_disabled' }]);
      expect(await scanNow('staging')).toEqual([409, { error: 'not_supported', kind: 'collector' }]);
      expect(await scanNow('unfit')).toEqual([409, { error: 'error_source_broken' }]);
    });
  });

  test.concurrent('without a scanner, scan-now says so and the status has no loop state', async () => {
    await withApp(
      async ({ call, adminToken }) => {
        await call('/api/projects/DESK/error-sources', { method: 'POST', bearer: adminToken, body: DEV_SOURCE });
        const scan = await call('/api/projects/DESK/error-sources/local-fake/scan-now', {
          method: 'POST',
          bearer: adminToken,
        });
        const status = await call('/api/projects/DESK/error-sources/local-fake/status', { bearer: adminToken });
        expect([scan.status, await scan.json()]).toEqual([409, { error: 'scan_not_configured' }]);
        expect(StatusBody.parse(await status.json())).toMatchObject({ cursors: [], loop: null });
      },
      { scanner: false },
    );
  });

  test.concurrent('a wrong setting is refused as a schema error of the kind that names the field', async () => {
    await withApp(async ({ call, adminToken, memberToken }) => {
      const create = async (body: unknown) => {
        const response = await call('/api/projects/DESK/error-sources', { method: 'POST', bearer: adminToken, body });
        return [response.status, await response.json()];
      };

      const noPayload = await create(stagingWith({ payload: undefined }));
      const nullPayload = await create(stagingWith({ payload: null }));
      const unknownProfile = await create(stagingWith({ payload: 'full' }));
      const victoriaWithPayload = await create(devWith({ payload: 'redacted' }));
      const unknownKind = await create({ ...DEV_SOURCE, kind: 'loki' });
      const afterRefusals = await call('/api/projects/DESK/error-sources', { bearer: memberToken });
      const collector = await create(STAGING_COLLECTOR);
      const victoria = await create(DEV_SOURCE);
      const listed = await call('/api/projects/DESK/error-sources', { bearer: memberToken });

      expect(noPayload).toEqual([400, refusalOf('payload', 'invalid_value')]);
      expect(nullPayload).toEqual([400, refusalOf('payload', 'invalid_value')]);
      expect(unknownProfile).toEqual([400, refusalOf('payload', 'invalid_value')]);
      expect(victoriaWithPayload).toEqual([400, refusalOf('payload', 'unrecognized_keys')]);
      expect(unknownKind).toEqual([
        400,
        { error: 'invalid_request', issues: [{ path: ['kind'], code: 'unknown_kind' }] },
      ]);
      expect(await afterRefusals.json()).toMatchObject({ errorSources: [] });
      expect(collector).toMatchObject([201, { errorSource: { settings: STAGING_SETTINGS } }]);
      expect(victoria).toMatchObject([201, { errorSource: { settings: DEV_SETTINGS } }]);
      expect(await listed.json()).toMatchObject({
        errorSources: [
          { key: 'local-fake', kind: 'victoria', settings: DEV_SETTINGS },
          { key: 'staging', kind: 'collector', settings: STAGING_SETTINGS },
        ],
      });
    });
  });

  test.concurrent('a patch is judged by the schema of the kind of the row it produces', async () => {
    await withApp(async ({ call, adminToken }) => {
      await call('/api/projects/DESK/error-sources', { method: 'POST', bearer: adminToken, body: STAGING_COLLECTOR });
      await call('/api/projects/DESK/error-sources', { method: 'POST', bearer: adminToken, body: DEV_SOURCE });
      const Revisions = z.object({ errorSources: z.array(z.object({ key: z.string(), revision: z.number() })) });
      const patch = async (key: string, body: Record<string, unknown>) => {
        const listed = await call('/api/projects/DESK/error-sources', { bearer: adminToken });
        const revision = Revisions.parse(await listed.json()).errorSources.find((source) => source.key === key);
        const response = await call(`/api/projects/DESK/error-sources/${key}`, {
          method: 'PATCH',
          bearer: adminToken,
          body: { revision: revision?.revision, ...body },
        });
        return [response.status, await response.json()];
      };

      const noPayload = await patch('staging', { settings: { environmentTag: 'development' } });
      const kindAlone = await patch('local-fake', { kind: 'collector' });
      const payloadOnVictoria = await patch('local-fake', { settings: devWith({ payload: 'structured' }).settings });
      const oldField = await patch('staging', { payload: 'structured' });
      const profile = await patch('staging', { settings: stagingWith({ payload: 'structured' }).settings });
      const toCollector = await patch('local-fake', { kind: 'collector', settings: STAGING_SETTINGS });
      const toVictoria = await patch('staging', { kind: 'victoria', settings: DEV_SETTINGS });

      expect(noPayload).toEqual([400, refusalOf('payload', 'invalid_value')]);
      expect(kindAlone[0]).toBe(400);
      expect(payloadOnVictoria).toEqual([400, refusalOf('payload', 'unrecognized_keys')]);
      expect(oldField[0]).toBe(400);
      expect(profile).toMatchObject([200, { errorSource: { settings: { payload: 'structured' } } }]);
      expect(toCollector).toMatchObject([200, { errorSource: { kind: 'collector', settings: STAGING_SETTINGS } }]);
      expect(toVictoria).toMatchObject([200, { errorSource: { kind: 'victoria', settings: DEV_SETTINGS } }]);
    });
  });

  test.concurrent(
    'the Grafana setting is stored, shown to members, changed and cleared, and a collector source may not hold it',
    async () => {
      await withApp(async ({ call, adminToken, memberToken }) => {
        const patch = (key: string, body: unknown) =>
          call(`/api/projects/DESK/error-sources/${key}`, { method: 'PATCH', bearer: adminToken, body });

        const created = await call('/api/projects/DESK/error-sources', {
          method: 'POST',
          bearer: adminToken,
          body: devWith({ grafana: GRAFANA }),
        });
        const collectorWithGrafana = await call('/api/projects/DESK/error-sources', {
          method: 'POST',
          bearer: adminToken,
          body: stagingWith({ grafana: GRAFANA }),
        });
        const insecure = await call('/api/projects/DESK/error-sources', {
          method: 'POST',
          bearer: adminToken,
          body: { ...devWith({ grafana: { ...GRAFANA, url: 'http://grafana.example.com' } }), key: 'x2' },
        });
        await call('/api/projects/DESK/error-sources', { method: 'POST', bearer: adminToken, body: STAGING_COLLECTOR });
        const listed = await call('/api/projects/DESK/error-sources', { bearer: memberToken });
        const cleared = await patch('local-fake', { revision: 1, settings: DEV_SETTINGS });

        expect([created.status, ErrorSourceBody.parse(await created.json()).errorSource.settings]).toEqual([
          201,
          { ...DEV_SETTINGS, grafana: GRAFANA },
        ]);
        expect([collectorWithGrafana.status, await collectorWithGrafana.json()]).toEqual([
          400,
          refusalOf('grafana', 'unrecognized_keys'),
        ]);
        expect(insecure.status).toBe(400);
        expect(await listed.json()).toMatchObject({
          errorSources: [
            { key: 'local-fake', settings: { grafana: GRAFANA } },
            { key: 'staging', settings: STAGING_SETTINGS },
          ],
        });
        expect([cleared.status, ErrorSourceBody.parse(await cleared.json()).errorSource.settings]).toEqual([
          200,
          DEV_SETTINGS,
        ]);
      });
    },
  );

  test.concurrent(
    'the list names every kind with the fields its settings have, which the web form is built from',
    async () => {
      await withApp(async ({ call, memberToken }) => {
        const Kinds = z.object({
          kinds: z.array(
            z.object({ kind: z.string(), pulls: z.boolean(), fields: z.array(z.object({ name: z.string() })) }),
          ),
        });
        const listed = await call('/api/projects/DESK/error-sources', { bearer: memberToken });

        const { kinds } = Kinds.parse(await listed.json());

        expect(kinds.map((kind) => [kind.kind, kind.pulls])).toEqual([
          ['victoria', true],
          ['collector', false],
          ['http', false],
          ['otlp', false],
        ]);
        expect(kinds[1]?.fields.map((field) => field.name)).toEqual(['environmentTag', 'payload', 'tracesUiUrl']);
        expect(kinds[2]?.fields.map((field) => field.name)).toEqual(['origins']);
        expect(kinds[3]?.fields.map((field) => field.name)).toEqual(['origins']);
      });
    },
  );
});
