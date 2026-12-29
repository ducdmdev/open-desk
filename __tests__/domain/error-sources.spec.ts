import { errorSources } from '@desk/database/schemas/error-sources.ts';
import {
  createErrorSource,
  deleteErrorSource,
  ErrorSourceInputSchema,
  ErrorSourcePatchSchema,
  findScanTarget,
  getErrorSource,
  knownServices,
  listErrorSources,
  listScanTargets,
  type UpdateErrorSourceResult,
  updateErrorSource,
} from '@desk/domain/error-sources.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { openSource } from '@desk/domain/source-kinds.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { changeSourceSettings, createTestDatabase, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';

const GRAFANA = {
  url: 'https://grafana.example.com',
  logsDatasourceUid: 'victoria-logs',
  tracesDatasourceUid: 'victoria-traces',
};

const DEV_SETTINGS = {
  logsUrl: 'http://victoria-logs:9428',
  tracesUrl: 'http://victoria-traces:10428',
  environmentTag: 'development',
};

const DEV = {
  key: 'dev',
  displayName: 'Dev (hosted)',
  kind: 'victoria',
  environment: 'development',
  settings: DEV_SETTINGS,
};

const STAGING_SETTINGS = { environmentTag: 'development', payload: 'redacted' };

const STAGING = {
  key: 'staging',
  displayName: 'Shop staging',
  kind: 'collector',
  environment: 'staging',
  settings: STAGING_SETTINGS,
};

function devWith(settings: Record<string, unknown>) {
  return { ...DEV, settings: { ...DEV_SETTINGS, ...settings } };
}

function stagingWith(settings: Record<string, unknown>) {
  return { ...STAGING, settings: { ...STAGING_SETTINGS, ...settings } };
}

function checked(entry: { kind: string; settings: unknown }) {
  const input = ErrorSourceInputSchema.safeParse(entry);
  const opened = openSource(SOURCE_KINDS, entry);
  return {
    accepted: input.success && opened.status === 'ok',
    issues: opened.status === 'ok' ? [] : opened.issues,
  };
}

async function revisionOf(deps: Parameters<typeof getErrorSource>[0], key: string): Promise<number> {
  return (await getErrorSource(deps, key))?.revision ?? 1;
}

function settingsOf(result: UpdateErrorSourceResult) {
  if (result.status !== 'updated') throw new Error(`not updated: ${result.status}`);
  return result.errorSource.settings;
}

async function withDb(run: (deps: Awaited<ReturnType<typeof resolveAuthDeps>>) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    await run(await resolveAuthDeps(scope));
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

describe('what an error source may hold', () => {
  test.concurrent.each([
    ['a collector source without payload', stagingWith({ payload: undefined }), 'payload', 'invalid_value'],
    ['a collector source with a null payload', stagingWith({ payload: null }), 'payload', 'invalid_value'],
    ['a payload profile that does not exist', stagingWith({ payload: 'full' }), 'payload', 'invalid_value'],
    ['a victoria source with a payload', devWith({ payload: 'structured' }), 'payload', 'unrecognized_keys'],
    [
      'a collector source with a VictoriaLogs URL',
      stagingWith({ logsUrl: DEV_SETTINGS.logsUrl }),
      'logsUrl',
      'unrecognized_keys',
    ],
  ])('refuses %s as a schema error of its kind that names the field', (_name, errorSource, field, code) => {
    expect(checked(errorSource).issues).toEqual([{ path: ['settings', field], code }]);
  });

  test.concurrent('refuses a kind that does not exist on the kind field', () => {
    expect(checked({ ...DEV, kind: 'loki' }).issues).toEqual([{ path: ['kind'], code: 'unknown_kind' }]);
  });

  test.concurrent.each([
    ['a victoria source without any URL', devWith({ logsUrl: null, tracesUrl: null })],
    ['a non-http URL', devWith({ logsUrl: 'file:///etc/passwd' })],
    ['a logs URL that does not parse', devWith({ logsUrl: 'victoria logs' })],
    ['a traces UI URL that does not parse', devWith({ tracesUiUrl: 'grafana' })],
    ['a LogsQL-breaking service name', { ...DEV, services: ['a") OR *'] }],
    ['an unknown field', { ...DEV, token: 'x' }],
    ['an unknown setting', devWith({ token: 'x' })],
    ['a setting next to the common fields', { ...DEV, logsUrl: DEV_SETTINGS.logsUrl }],
    ['a logs URL with a username and password', devWith({ logsUrl: 'http://reader:s3cret@vl:9428' })],
    ['a traces URL with a username only', devWith({ tracesUrl: 'https://token@vt:10428' })],
    ['a logs URL with a query token', devWith({ logsUrl: 'http://vl:9428/?access_token=abc' })],
    ['a traces URL with a fragment', devWith({ tracesUrl: 'http://vt:10428/#token=abc' })],
    ['a traces UI URL with credentials', devWith({ tracesUiUrl: 'https://u:p@grafana.example' })],
    ['a LogsQL-breaking environment name', { ...DEV, environment: 'staging" OR *' }],
    ['a LogsQL-breaking environment tag', devWith({ environmentTag: 'staging" OR *' })],
    ['an empty environment name', { ...DEV, environment: '' }],
  ])('rejects %s', (_label, entry) => {
    expect(checked(entry).accepted).toBe(false);
  });

  test.concurrent('never repeats a refused value in its issues', () => {
    const refused = checked(devWith({ logsUrl: 'http://reader:s3cret@vl:9428', environmentTag: 'st s3cret' }));

    expect(refused.accepted).toBe(false);
    expect(JSON.stringify(refused.issues)).not.toContain('s3cret');
  });
});

describe('error source environment name', () => {
  test.concurrent('create and patch set and keep the environment, which cannot be cleared', async () => {
    await withDb(async (deps) => {
      const created = await createErrorSource(
        { ...deps, access: SYSTEM_ACCESS },
        {
          project: 'DESK',
          input: { ...DEV, environment: 'staging' },
          actor: 'alice',
        },
      );
      expect(created).toMatchObject({ status: 'created', errorSource: { environment: 'staging' } });
      expect(
        await updateErrorSource(
          { ...deps, access: SYSTEM_ACCESS },
          {
            project: 'DESK',
            key: 'dev',
            revision: await revisionOf({ ...deps, access: SYSTEM_ACCESS }, 'dev'),
            patch: { enabled: false },
            actor: 'alice',
          },
        ),
      ).toMatchObject({
        errorSource: { environment: 'staging' },
      });
      expect(
        await updateErrorSource(
          { ...deps, access: SYSTEM_ACCESS },
          {
            project: 'DESK',
            key: 'dev',
            revision: await revisionOf({ ...deps, access: SYSTEM_ACCESS }, 'dev'),
            patch: { environment: 'stage-2' },
            actor: 'alice',
          },
        ),
      ).toMatchObject({ errorSource: { settings: { environmentTag: 'development' }, environment: 'stage-2' } });
      expect(
        await updateErrorSource(
          { ...deps, access: SYSTEM_ACCESS },
          {
            project: 'DESK',
            key: 'dev',
            revision: await revisionOf({ ...deps, access: SYSTEM_ACCESS }, 'dev'),
            patch: { environment: null },
            actor: 'alice',
          },
        ),
      ).toMatchObject({ errorSource: { environment: 'stage-2' } });
      expect(ErrorSourcePatchSchema.safeParse({ revision: 1, environment: 'bad name' }).success).toBe(false);
    });
  });
});

describe('error source grafana setting', () => {
  const REFUSED_GRAFANA: [string, unknown][] = [
    ['an http URL', { ...GRAFANA, url: 'http://grafana.example.com' }],
    ['a URL with credentials', { ...GRAFANA, url: 'https://reader:s3cret@grafana.example.com' }],
    ['a URL with a query', { ...GRAFANA, url: 'https://grafana.example.com/?orgId=1' }],
    ['a datasource uid with a space', { ...GRAFANA, logsDatasourceUid: 'victoria logs' }],
    ['no traces datasource uid', { url: GRAFANA.url, logsDatasourceUid: GRAFANA.logsDatasourceUid }],
    ['an unknown key', { ...GRAFANA, token: 'x' }],
  ];

  test.concurrent.each(REFUSED_GRAFANA)('refuses %s', (_label, grafana) => {
    expect(checked(devWith({ grafana })).accepted).toBe(false);
  });

  test.concurrent('a patch and a create refuse the same values and store nothing', async () => {
    await withDb(async (deps) => {
      const scoped = { ...deps, access: SYSTEM_ACCESS };
      await createErrorSource(scoped, { project: 'DESK', input: DEV, actor: 'alice' });

      for (const [index, [, grafana]] of REFUSED_GRAFANA.entries()) {
        const { settings } = devWith({ grafana });
        const patched = await updateErrorSource(scoped, {
          project: 'DESK',
          key: 'dev',
          revision: await revisionOf(scoped, 'dev'),
          patch: { settings },
          actor: 'alice',
        });
        const created = await createErrorSource(scoped, {
          project: 'DESK',
          input: { ...DEV, key: `x${index}`, settings },
          actor: 'alice',
        });
        expect([patched.status, created.status]).toEqual(['invalid_settings', 'invalid_settings']);
      }
      expect((await listErrorSources(scoped)).map((source) => [source.key, source.settings])).toEqual([
        ['dev', DEV_SETTINGS],
      ]);
    });
  });

  test.concurrent('create and patch set, keep, replace and clear it', async () => {
    await withDb(async (deps) => {
      const scoped = { ...deps, access: SYSTEM_ACCESS };
      const patch = async (value: Parameters<typeof updateErrorSource>[1]['patch']) =>
        updateErrorSource(scoped, {
          project: 'DESK',
          key: 'dev',
          revision: await revisionOf(scoped, 'dev'),
          patch: value,
          actor: 'alice',
        });

      const created = await createErrorSource(scoped, {
        project: 'DESK',
        input: devWith({ grafana: GRAFANA }),
        actor: 'alice',
      });
      expect(created).toMatchObject({ status: 'created', errorSource: { settings: { grafana: GRAFANA } } });
      expect(settingsOf(await patch({ enabled: false }))).toEqual({ ...DEV_SETTINGS, grafana: GRAFANA });
      const moved = { ...GRAFANA, url: 'https://grafana.example.test/grafana/' };
      expect(settingsOf(await patch({ settings: devWith({ grafana: moved }).settings }))).toEqual({
        ...DEV_SETTINGS,
        grafana: moved,
      });
      expect(settingsOf(await patch({ settings: devWith({ grafana: null }).settings }))).toEqual(DEV_SETTINGS);
    });
  });

  test.concurrent('a collector source is refused it, in its settings, in the patch and on the merged row', async () => {
    expect(checked(stagingWith({ grafana: GRAFANA })).issues).toEqual([
      { path: ['settings', 'grafana'], code: 'unrecognized_keys' },
    ]);
    await withDb(async (deps) => {
      const scoped = { ...deps, access: SYSTEM_ACCESS };
      const patch = async (value: Parameters<typeof updateErrorSource>[1]['patch']) =>
        updateErrorSource(scoped, {
          project: 'DESK',
          key: 'dev',
          revision: await revisionOf(scoped, 'dev'),
          patch: value,
          actor: 'alice',
        });
      await createErrorSource(scoped, { project: 'DESK', input: devWith({ grafana: GRAFANA }), actor: 'alice' });

      const kept = await patch({ kind: 'collector' });
      expect(kept).toMatchObject({ status: 'invalid_settings' });
      if (kept.status !== 'invalid_settings') throw new Error('expected a refusal');
      expect(kept.issues.map((issue) => issue.path.join('.')).sort()).toEqual([
        'settings.grafana',
        'settings.logsUrl',
        'settings.payload',
        'settings.tracesUrl',
      ]);
      expect(await patch({ kind: 'collector', settings: STAGING_SETTINGS })).toMatchObject({
        status: 'updated',
        errorSource: { kind: 'collector', settings: STAGING_SETTINGS },
      });
    });
  });
});

describe('error source rows', () => {
  test.concurrent('the payload profile is stored, shown, and a change of it updates the row', async () => {
    await withDb(async (deps) => {
      const scoped = { ...deps, access: SYSTEM_ACCESS };
      await createErrorSource(scoped, { project: 'DESK', input: STAGING, actor: 'alice' });
      await updateErrorSource(scoped, {
        project: 'DESK',
        key: 'staging',
        revision: await revisionOf(scoped, 'staging'),
        patch: { settings: stagingWith({ payload: 'structured' }).settings },
        actor: 'bob',
      });

      const [row] = await deps.db.select().from(errorSources);
      expect(row).toMatchObject({ settings: { payload: 'structured' }, updatedBy: 'bob' });
      expect(await listErrorSources(scoped)).toMatchObject([{ key: 'staging', settings: { payload: 'structured' } }]);
    });
  });

  test.concurrent('updateErrorSource judges the merged row by the schema of its kind', async () => {
    await withDb(async (deps) => {
      const scoped = { ...deps, access: SYSTEM_ACCESS };
      await createErrorSource(scoped, { project: 'DESK', input: DEV, actor: 'alice' });
      await createErrorSource(scoped, { project: 'DESK', input: STAGING, actor: 'alice' });
      const patch = async (key: string, value: Parameters<typeof updateErrorSource>[1]['patch']) =>
        updateErrorSource(scoped, {
          project: 'DESK',
          key,
          revision: await revisionOf(scoped, key),
          patch: value,
          actor: 'alice',
        });
      const named = async (key: string, value: Parameters<typeof updateErrorSource>[1]['patch']) => {
        const result = await patch(key, value);
        if (result.status !== 'invalid_settings') return result.status;
        return result.issues.map((issue) => issue.path.join('.')).sort();
      };

      expect(await named('staging', { settings: { environmentTag: 'development' } })).toEqual(['settings.payload']);
      expect(await named('dev', { kind: 'collector' })).toEqual([
        'settings.logsUrl',
        'settings.payload',
        'settings.tracesUrl',
      ]);
      expect(await named('dev', { settings: devWith({ payload: 'redacted' }).settings })).toEqual(['settings.payload']);
      expect(await named('staging', { kind: 'victoria' })).toEqual(['settings.logsUrl', 'settings.payload']);
      expect(await patch('staging', { settings: stagingWith({ payload: 'structured' }).settings })).toMatchObject({
        status: 'updated',
        errorSource: { settings: { payload: 'structured' } },
      });
      expect(await patch('dev', { kind: 'collector', settings: STAGING_SETTINGS })).toMatchObject({
        status: 'updated',
        errorSource: { kind: 'collector', settings: STAGING_SETTINGS },
      });
    });
  });

  test.concurrent('the patch schema takes settings as one object and leaves what is in it to the kind', () => {
    expect(ErrorSourcePatchSchema.safeParse({ revision: 1, settings: { anything: 1 } }).success).toBe(true);
    expect(ErrorSourcePatchSchema.safeParse({ revision: 1, settings: ['a'] }).success).toBe(false);
    expect(ErrorSourcePatchSchema.safeParse({ revision: 1, payload: 'redacted' }).success).toBe(false);
    expect(ErrorSourcePatchSchema.safeParse({ settings: { anything: 1 } }).success).toBe(false);
    expect(ErrorSourcePatchSchema.safeParse({ revision: 1 }).success).toBe(false);
  });

  test.concurrent('create, update and soft-delete keep the Victoria URL rule and the key unique', async () => {
    await withDb(async (deps) => {
      const created = await createErrorSource(
        { ...deps, access: SYSTEM_ACCESS },
        {
          project: 'DESK',
          input: DEV,
          actor: 'alice',
        },
      );
      expect(created).toMatchObject({ status: 'created', errorSource: { key: 'dev', services: [], enabled: true } });
      expect(
        await createErrorSource({ ...deps, access: SYSTEM_ACCESS }, { project: 'DESK', input: DEV, actor: 'alice' }),
      ).toEqual({
        status: 'key_taken',
      });

      expect(
        await updateErrorSource(
          { ...deps, access: SYSTEM_ACCESS },
          {
            project: 'DESK',
            key: 'dev',
            revision: await revisionOf({ ...deps, access: SYSTEM_ACCESS }, 'dev'),
            patch: { settings: { environmentTag: 'development' } },
            actor: 'alice',
          },
        ),
      ).toEqual({
        status: 'invalid_settings',
        issues: [{ path: ['settings', 'logsUrl'], code: 'needs_logs_or_traces_url' }],
      });
      const updated = await updateErrorSource(
        { ...deps, access: SYSTEM_ACCESS },
        {
          project: 'DESK',
          key: 'dev',
          revision: await revisionOf({ ...deps, access: SYSTEM_ACCESS }, 'dev'),
          patch: { enabled: false },
          actor: 'alice',
        },
      );
      expect(updated).toMatchObject({ status: 'updated', errorSource: { enabled: false } });
      expect(
        await updateErrorSource(
          { ...deps, access: SYSTEM_ACCESS },
          {
            project: 'DESK',
            key: 'nope',
            revision: await revisionOf({ ...deps, access: SYSTEM_ACCESS }, 'nope'),
            patch: { enabled: true },
            actor: 'alice',
          },
        ),
      ).toEqual({
        status: 'not_found',
      });

      expect(
        await deleteErrorSource(
          { ...deps, access: SYSTEM_ACCESS },
          {
            project: 'DESK',
            key: 'dev',
            revision: await revisionOf({ ...deps, access: SYSTEM_ACCESS }, 'dev'),
            actor: 'alice',
          },
        ),
      ).toEqual({
        status: 'deleted',
      });
      expect(
        await deleteErrorSource(
          { ...deps, access: SYSTEM_ACCESS },
          {
            project: 'DESK',
            key: 'dev',
            revision: await revisionOf({ ...deps, access: SYSTEM_ACCESS }, 'dev'),
            actor: 'alice',
          },
        ),
      ).toEqual({
        status: 'not_found',
      });
      expect(await listErrorSources({ ...deps, access: SYSTEM_ACCESS })).toEqual([]);
    });
  });

  test.concurrent('scan targets are the enabled, live error sources of a kind the desk reads', async () => {
    await withDb(async (deps) => {
      await createErrorSource(
        { ...deps, access: SYSTEM_ACCESS },
        {
          project: 'DESK',
          input: DEV,
          actor: 'alice',
        },
      );
      await createErrorSource(
        { ...deps, access: SYSTEM_ACCESS },
        {
          project: 'DESK',
          input: { ...DEV, key: 'off', enabled: false, services: ['shop-backend'] },
          actor: 'alice',
        },
      );
      await createErrorSource(
        { ...deps, access: SYSTEM_ACCESS },
        {
          project: 'DESK',
          input: STAGING,
          actor: 'alice',
        },
      );
      const find = (key: string) => findScanTarget(deps.db, key, SYSTEM_ACCESS, SOURCE_KINDS);

      expect(await listScanTargets(deps.db, SYSTEM_ACCESS, SOURCE_KINDS)).toEqual([
        {
          key: 'dev',
          services: [],
          privacy: 'standard',
          source: expect.objectContaining({
            settings: DEV_SETTINGS,
            environmentTag: 'development',
            streams: ['logs', 'traces'],
            payload: null,
          }),
        },
      ]);
      expect(await find('dev')).toMatchObject({ status: 'ok', target: { key: 'dev' } });
      expect(await find('off')).toEqual({ status: 'disabled' });
      expect(await find('staging')).toEqual({ status: 'not_supported', kind: 'collector' });
      expect(await find('none')).toEqual({ status: 'not_found' });
    });
  });

  test.concurrent('a row whose settings no longer fit is broken and stops nothing else', async () => {
    await withDb(async (deps) => {
      const scoped = { ...deps, access: SYSTEM_ACCESS };
      await createErrorSource(scoped, { project: 'DESK', input: DEV, actor: 'alice' });
      await createErrorSource(scoped, { project: 'DESK', input: { ...DEV, key: 'old' }, actor: 'alice' });
      await changeSourceSettings(deps.db, 'old', { logsUrl: null, tracesUrl: null, retired: 'yes' });
      const broken: string[] = [];

      const targets = await listScanTargets(deps.db, SYSTEM_ACCESS, SOURCE_KINDS, (found) => broken.push(found.key));

      expect(targets.map((target) => target.key)).toEqual(['dev']);
      expect(broken).toEqual(['old']);
      expect(await findScanTarget(deps.db, 'old', SYSTEM_ACCESS, SOURCE_KINDS)).toEqual({ status: 'broken' });
      expect((await listErrorSources(scoped)).map((source) => [source.key, source.issues])).toEqual([
        ['dev', null],
        [
          'old',
          [
            { path: ['settings', 'retired'], code: 'unrecognized_keys' },
            { path: ['settings', 'logsUrl'], code: 'needs_logs_or_traces_url' },
          ],
        ],
      ]);
      const renamed = await updateErrorSource(scoped, {
        project: 'DESK',
        key: 'old',
        revision: await revisionOf(scoped, 'old'),
        patch: { displayName: 'Old' },
        actor: 'alice',
      });
      expect(renamed).toMatchObject({ status: 'updated', errorSource: { displayName: 'Old' } });
      const repaired = await updateErrorSource(scoped, {
        project: 'DESK',
        key: 'old',
        revision: await revisionOf(scoped, 'old'),
        patch: { settings: DEV_SETTINGS },
        actor: 'alice',
      });
      expect(repaired).toMatchObject({ status: 'updated', errorSource: { issues: null } });
    });
  });

  test.concurrent('an error source without services names none, so every service counts as known', async () => {
    await withDb(async (deps) => {
      expect((await knownServices(deps.db, SYSTEM_ACCESS)).has('request-hub')).toBe(false);

      await createErrorSource({ ...deps, access: SYSTEM_ACCESS }, { project: 'DESK', input: DEV, actor: 'alice' });

      expect(await listScanTargets(deps.db, SYSTEM_ACCESS, SOURCE_KINDS)).toMatchObject([{ key: 'dev', services: [] }]);
      expect(await findScanTarget(deps.db, 'dev', SYSTEM_ACCESS, SOURCE_KINDS)).toMatchObject({
        status: 'ok',
        target: { services: [] },
      });
      expect((await knownServices(deps.db, SYSTEM_ACCESS)).has('request-hub')).toBe(true);
    });
  });

  test.concurrent('an error source with an explicit services list scans and knows exactly that list', async () => {
    await withDb(async (deps) => {
      await createErrorSource(
        { ...deps, access: SYSTEM_ACCESS },
        {
          project: 'DESK',
          input: { ...devWith({ environmentTag: 'lab' }), key: 'lab', services: ['kiosk'] },
          actor: 'alice',
        },
      );

      expect(await listScanTargets(deps.db, SYSTEM_ACCESS, SOURCE_KINDS)).toMatchObject([
        { key: 'lab', services: ['kiosk'] },
      ]);
      expect(await findScanTarget(deps.db, 'lab', SYSTEM_ACCESS, SOURCE_KINDS)).toMatchObject({
        status: 'ok',
        target: { services: ['kiosk'] },
      });
      const known = await knownServices(deps.db, SYSTEM_ACCESS);
      expect([known.has('kiosk'), known.has('shop-backend')]).toEqual([true, false]);
    });
  });
});
