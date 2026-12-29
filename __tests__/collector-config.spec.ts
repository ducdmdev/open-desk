import { readFileSync } from 'node:fs';
import { COLLECTOR_ENV_KEYS, type CollectorConfigIssue, loadCollectorConfig } from '@desk/collector-config.ts';
import { ErrorSourceInputSchema } from '@desk/domain/error-sources.ts';
import { victoriaKind } from '@desk/scan/adapters/victoria/adapter.ts';
import { describe, expect, test } from 'vitest';

const TOKEN = `dsk_${'A1b2C3d4'.repeat(5)}xyz`;

const VALID = {
  DESK_CENTRAL_URL: 'https://errors.example.test',
  DESK_COLLECTOR_TOKEN: TOKEN,
  DESK_ERROR_SOURCE: 'staging',
  DESK_COLLECTOR_ENVIRONMENT_TAG: 'development',
  DESK_COLLECTOR_PAYLOAD: 'redacted',
  DESK_COLLECTOR_LOGS_URL: 'http://victoria-logs:9428',
  DESK_COLLECTOR_TRACES_URL: 'http://victoria-traces:10428',
  DESK_COLLECTOR_SERVICES: 'shop-backend, shop-frontend',
  DESK_COLLECTOR_STATE_DIR: '/var/lib/desk/collector',
  DESK_SCAN_INTERVAL: '60s',
  DESK_SCAN_BACKFILL: '1m',
  DESK_PORT: '3600',
  DESK_DEPLOYMENT: 'staging',
  APP_VERSION: '1.117.0',
} as const;

type Env = Record<string, string | undefined>;

function issuesOf(env: Env): CollectorConfigIssue[] {
  const result = loadCollectorConfig(env);
  return result.status === 'invalid' ? result.issues : [];
}

function keysOf(env: Env): string[] {
  return issuesOf(env).map((issue) => issue.key);
}

function without(...keys: string[]): Env {
  return Object.fromEntries(Object.entries(VALID).filter(([key]) => !keys.includes(key)));
}

describe('loadCollectorConfig', () => {
  test.concurrent('turns a complete environment into the config of one scan target', () => {
    expect(loadCollectorConfig({ ...VALID })).toEqual({
      status: 'ok',
      config: {
        centralUrl: 'https://errors.example.test',
        token: TOKEN,
        errorSourceKey: 'staging',
        environmentTag: 'development',
        payload: 'redacted',
        target: {
          key: 'staging',
          services: ['shop-backend', 'shop-frontend'],
          source: expect.objectContaining({
            settings: {
              environmentTag: 'development',
              logsUrl: 'http://victoria-logs:9428',
              tracesUrl: 'http://victoria-traces:10428',
            },
            streams: ['logs', 'traces'],
          }),
        },
        stateDir: '/var/lib/desk/collector',
        intervalMs: 60_000,
        backfillMs: 60_000,
        port: 3600,
        deployment: 'staging',
        version: '1.117.0',
      },
    });
  });

  test.concurrent('takes the origin of the central URL, with or without a trailing slash', () => {
    for (const url of [
      'https://errors.example.test',
      'https://errors.example.test/',
      'HTTPS://Errors.Example.test:443',
    ]) {
      const result = loadCollectorConfig({ ...VALID, DESK_CENTRAL_URL: url });
      expect(result.status === 'ok' ? result.config.centralUrl : null).toBe('https://errors.example.test');
    }
  });

  test.concurrent(
    'one Victoria side is enough, and an empty service list stays empty, so every service is read',
    () => {
      const logsOnly = loadCollectorConfig({
        ...VALID,
        DESK_COLLECTOR_TRACES_URL: '',
        DESK_COLLECTOR_SERVICES: '',
        DESK_DEPLOYMENT: '',
        APP_VERSION: '',
      });
      const tracesOnly = loadCollectorConfig(without('DESK_COLLECTOR_LOGS_URL', 'DESK_COLLECTOR_SERVICES'));

      expect(logsOnly).toMatchObject({
        status: 'ok',
        config: {
          target: { source: { settings: { logsUrl: 'http://victoria-logs:9428' }, streams: ['logs'] }, services: [] },
          deployment: null,
          version: 'local',
        },
      });
      expect(tracesOnly).toMatchObject({
        status: 'ok',
        config: {
          target: { source: { settings: { tracesUrl: 'http://victoria-traces:10428' }, streams: ['traces'] } },
        },
      });
    },
  );

  test.concurrent.each([
    'DESK_CENTRAL_URL',
    'DESK_COLLECTOR_TOKEN',
    'DESK_ERROR_SOURCE',
    'DESK_COLLECTOR_ENVIRONMENT_TAG',
    'DESK_COLLECTOR_PAYLOAD',
    'DESK_COLLECTOR_STATE_DIR',
    'DESK_SCAN_INTERVAL',
    'DESK_SCAN_BACKFILL',
    'DESK_PORT',
  ])('a missing or empty %s is refused by name, with no default', (key) => {
    expect(issuesOf(without(key))).toEqual([{ key, code: 'missing' }]);
    expect(issuesOf({ ...VALID, [key]: '' })).toEqual([{ key, code: 'missing' }]);
  });

  test.concurrent('without either Victoria URL both keys are named', () => {
    expect(issuesOf({ ...VALID, DESK_COLLECTOR_LOGS_URL: '', DESK_COLLECTOR_TRACES_URL: undefined })).toEqual([
      { key: 'DESK_COLLECTOR_LOGS_URL', code: 'needs_logs_or_traces_url' },
      { key: 'DESK_COLLECTOR_TRACES_URL', code: 'needs_logs_or_traces_url' },
    ]);
  });

  test.concurrent.each([
    ['DESK_CENTRAL_URL', 'errors.example.test'],
    ['DESK_CENTRAL_URL', 'ftp://errors.example.test'],
    ['DESK_COLLECTOR_TOKEN', 'dsk_short'],
    ['DESK_COLLECTOR_TOKEN', `${TOKEN} `],
    ['DESK_COLLECTOR_TOKEN', `bearer-${TOKEN}`],
    ['DESK_ERROR_SOURCE', 'Staging'],
    ['DESK_ERROR_SOURCE', 'a'.repeat(64)],
    ['DESK_COLLECTOR_ENVIRONMENT_TAG', 'dev env'],
    ['DESK_COLLECTOR_ENVIRONMENT_TAG', 'a" OR 1:=1 "'],
    ['DESK_COLLECTOR_PAYLOAD', 'raw'],
    ['DESK_COLLECTOR_PAYLOAD', 'Redacted'],
    ['DESK_COLLECTOR_LOGS_URL', 'victoria-logs:9428'],
    ['DESK_COLLECTOR_LOGS_URL', 'http://user:pw@victoria-logs:9428'],
    ['DESK_COLLECTOR_LOGS_URL', 'http://victoria-logs:9428/?x=1'],
    ['DESK_COLLECTOR_TRACES_URL', 'file:///etc/passwd'],
    ['DESK_COLLECTOR_TRACES_URL', 'http://victoria-traces:10428/#frag'],
    ['DESK_COLLECTOR_SERVICES', 'shop-backend,bad name'],
    ['DESK_COLLECTOR_SERVICES', 'a"b'],
    ['DESK_COLLECTOR_SERVICES', Array.from({ length: 21 }, (_, index) => `svc-${index}`).join(',')],
    ['DESK_SCAN_INTERVAL', '5s'],
    ['DESK_SCAN_INTERVAL', '2h'],
    ['DESK_SCAN_INTERVAL', 'soon'],
    ['DESK_SCAN_BACKFILL', '30s'],
    ['DESK_SCAN_BACKFILL', '31d'],
    ['DESK_PORT', 'http'],
    ['DESK_PORT', '70000'],
    ['APP_VERSION', 'build of today'],
  ])('an invalid %s (%s) is refused by name', (key, value) => {
    expect(keysOf({ ...VALID, [key]: value })).toEqual([key]);
  });

  test.concurrent('reports every failing key at once', () => {
    expect(
      keysOf({
        ...without('DESK_COLLECTOR_TOKEN'),
        DESK_CENTRAL_URL: 'http://errors.example.test',
        DESK_SCAN_INTERVAL: '1s',
      }),
    ).toEqual(['DESK_CENTRAL_URL', 'DESK_COLLECTOR_TOKEN', 'DESK_SCAN_INTERVAL']);
  });

  test.concurrent('a placeholder of the example file is named as one', () => {
    expect(issuesOf({ ...VALID, DESK_COLLECTOR_TOKEN: '<token>' })).toEqual([
      { key: 'DESK_COLLECTOR_TOKEN', code: 'placeholder' },
    ]);
  });

  test.concurrent('an issue names its key and a short code and never carries a value', () => {
    const secrets = {
      DESK_CENTRAL_URL: 'http://secret-host.example.test/private-path?token=hunter2',
      DESK_COLLECTOR_TOKEN: 'dsk_secret-token-value',
      DESK_ERROR_SOURCE: 'Secret-Source-Key',
      DESK_COLLECTOR_ENVIRONMENT_TAG: 'secret tag',
      DESK_COLLECTOR_PAYLOAD: 'secret-payload',
      DESK_COLLECTOR_LOGS_URL: 'http://user:secret-password@logs.example.test',
      DESK_COLLECTOR_TRACES_URL: 'secret-traces',
      DESK_COLLECTOR_SERVICES: 'secret service',
      DESK_SCAN_INTERVAL: 'secret-interval',
      DESK_SCAN_BACKFILL: 'secret-backfill',
      DESK_PORT: 'secret-port',
      APP_VERSION: 'secret version',
    };

    const issues = issuesOf({ ...VALID, ...secrets });
    const text = JSON.stringify(issues);

    expect([...new Set(issues.map((issue) => issue.key))].sort()).toEqual(Object.keys(secrets).sort());
    for (const issue of issues) expect(issue.code).toMatch(/^[a-z_]{3,40}$/);
    for (const value of Object.values(secrets)) {
      expect(text).not.toContain(value);
      for (const word of value.split(/[ /:?=@]/).filter((part) => part.length > 5)) expect(text).not.toContain(word);
    }
  });
});

describe('the central URL', () => {
  test.concurrent.each([
    'http://localhost:3600',
    'http://127.0.0.1:3600',
    'http://[::1]:3600',
    'http://LOCALHOST',
    'https://errors.example.test',
    'https://127.0.0.1:3600',
  ])('%s is accepted', (url) => {
    expect(loadCollectorConfig({ ...VALID, DESK_CENTRAL_URL: url }).status).toBe('ok');
  });

  test.concurrent.each([
    'http://errors.example.test',
    'http://errors.example.test:3600',
    'http://10.0.0.5:3600',
    'http://localhost.example.test',
    'http://127.0.0.1.example.test',
    'http://127.0.0.2:3600',
    'http://0.0.0.0:3600',
    'http://localhost@errors.example.test',
    'http://[::2]:3600',
  ])('%s is refused as insecure', (url) => {
    expect(issuesOf({ ...VALID, DESK_CENTRAL_URL: url }).map((issue) => issue.code)).toContain('central_url_insecure');
  });

  test.concurrent.each([
    'https://errors.example.test/api',
    'https://errors.example.test/api/',
    'https://errors.example.test?x=1',
    'https://errors.example.test/#frag',
    'https://user@errors.example.test',
    'https://user:secret@errors.example.test',
    'http://user:secret@localhost:3600',
    'http://localhost:3600/x',
  ])('%s is refused because it is not a bare origin', (url) => {
    expect(issuesOf({ ...VALID, DESK_CENTRAL_URL: url })).toEqual([
      { key: 'DESK_CENTRAL_URL', code: 'central_url_not_origin' },
    ]);
  });
});

describe('the error source fields', () => {
  const CASES: [string, Env][] = [
    ['a clean target', {}],
    ['a service with a quote', { DESK_COLLECTOR_SERVICES: 'a"b' }],
    ['a tag with a space', { DESK_COLLECTOR_ENVIRONMENT_TAG: 'dev env' }],
    ['credentials in the logs URL', { DESK_COLLECTOR_LOGS_URL: 'http://u:p@victoria-logs:9428' }],
    ['a query in the traces URL', { DESK_COLLECTOR_TRACES_URL: 'http://victoria-traces:10428/?a=b' }],
    ['a non-http traces URL', { DESK_COLLECTOR_TRACES_URL: 'ftp://victoria-traces' }],
    ['an error source key with capitals', { DESK_ERROR_SOURCE: 'Staging' }],
    ['twenty-one services', { DESK_COLLECTOR_SERVICES: Array.from({ length: 21 }, (_, i) => `s${i}`).join(',') }],
  ];

  test.concurrent.each(CASES)('%s is judged as the error source schema judges it', (_name, override) => {
    const env: Env = { ...VALID, ...override };
    const services = (env.DESK_COLLECTOR_SERVICES ?? '').split(',').map((name) => name.trim());
    const settings = {
      environmentTag: env.DESK_COLLECTOR_ENVIRONMENT_TAG,
      logsUrl: env.DESK_COLLECTOR_LOGS_URL,
      tracesUrl: env.DESK_COLLECTOR_TRACES_URL,
    };
    const asErrorSource = ErrorSourceInputSchema.safeParse({
      key: env.DESK_ERROR_SOURCE,
      displayName: 'x',
      kind: 'victoria',
      environment: env.DESK_COLLECTOR_ENVIRONMENT_TAG,
      services,
      settings,
    });
    const asSettings = victoriaKind().open(settings);

    expect(loadCollectorConfig(env).status === 'ok').toBe(asErrorSource.success && asSettings.status === 'ok');
  });
});

describe('the payload profile', () => {
  test.concurrent.each(['redacted', 'structured'] as const)('%s is accepted and reaches the config', (payload) => {
    const result = loadCollectorConfig({ ...VALID, DESK_COLLECTOR_PAYLOAD: payload });

    expect(result).toMatchObject({ status: 'ok', config: { payload } });
  });

  test.concurrent('a missing profile and a profile outside the two are named, with every other failing key', () => {
    expect(issuesOf(without('DESK_COLLECTOR_PAYLOAD'))).toEqual([{ key: 'DESK_COLLECTOR_PAYLOAD', code: 'missing' }]);
    expect(issuesOf({ ...VALID, DESK_COLLECTOR_PAYLOAD: 'full', DESK_PORT: 'x' })).toEqual([
      { key: 'DESK_COLLECTOR_PAYLOAD', code: 'invalid' },
      { key: 'DESK_PORT', code: 'invalid' },
    ]);
  });
});

describe('.env.collector.example', () => {
  const example = readFileSync(new URL('../.env.collector.example', import.meta.url), 'utf8');
  const values = Object.fromEntries(
    example
      .split('\n')
      .filter((line) => /^[A-Z][A-Z0-9_]*=/.test(line))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );

  test.concurrent('lists every collector key and nothing else', () => {
    expect(Object.keys(values).sort()).toEqual([...COLLECTOR_ENV_KEYS].sort());
  });

  test.concurrent('loads once a minted token is added', () => {
    expect(loadCollectorConfig({ ...values, DESK_COLLECTOR_TOKEN: TOKEN }).status).toBe('ok');
  });

  test.concurrent('carries no token, so a copy cannot ship a secret', () => {
    expect(values.DESK_COLLECTOR_TOKEN).toBe('');
  });
});
