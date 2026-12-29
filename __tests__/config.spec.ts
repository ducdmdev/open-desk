import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { loadDeskConfig, readDeskConfig } from '@desk/config.ts';
import { describe, expect, test } from 'vitest';
import { parse } from 'yaml';
import { ZodError } from 'zod';

const coreEnv = {
  DESK_PORT: '3600',
  DESK_DATABASE_URL: 'postgresql://desk:desk@localhost:5443/desk',
  DESK_PUBLIC_URL: 'http://localhost:3600',
} as const;

const baseEnv = {
  ...coreEnv,
  DESK_SESSION_SECRET: 'session-secret-for-tests',
  DESK_AUTH_PROVIDER: 'fake',
  DESK_GITHUB_ALLOW_MODE: 'org',
  DESK_GITHUB_ORG: 'acme',
  GITHUB_OAUTH_BASE_URL: 'http://localhost:3599',
  GITHUB_API_BASE_URL: 'http://localhost:3599',
} as const;

const appEnv = {
  GITHUB_APP_ID: '12345',
  GITHUB_APP_PRIVATE_KEY: 'pem-body',
  GITHUB_API_BASE_URL: 'https://api.github.com',
} as const;

const FEATURES_OFF = {
  agent: false,
  githubApp: false,
  attachments: false,
  telemetryTools: false,
};

describe('loadDeskConfig', () => {
  test.concurrent('parses the required keys and leaves every optional integration off', () => {
    const config = loadDeskConfig({ ...baseEnv });

    expect(config).toEqual({
      port: 3600,
      databaseUrl: 'postgresql://desk:desk@localhost:5443/desk',
      publicUrl: 'http://localhost:3600',
      sessionSecret: 'session-secret-for-tests',
      appVersion: null,
      auth: { provider: 'fake', oauthBaseUrl: 'http://localhost:3599', apiBaseUrl: 'http://localhost:3599' },
      access: { mode: 'org', org: 'acme', allowedLogins: [] },
      bootstrap: { token: null, adminLogin: null },
      agent: null,
      githubApp: null,
      issues: { syncIntervalMs: 300_000 },
      scan: null,
      attachments: { storage: null, maxBytes: 10_485_760, perTicket: 20 },
      trustForwardedFor: false,
      features: FEATURES_OFF,
    });
  });

  test.concurrent(
    'DESK_FEATURE_TELEMETRY_TOOLS is off when unset, empty or false, on only for true, and refuses anything else',
    () => {
      const telemetry = (value: string | undefined) =>
        loadDeskConfig({ ...baseEnv, DESK_FEATURE_TELEMETRY_TOOLS: value }).features.telemetryTools;

      expect([telemetry(undefined), telemetry(''), telemetry('false'), telemetry('true')]).toEqual([
        false,
        false,
        false,
        true,
      ]);
      expect(() => telemetry('yes')).toThrow();
    },
  );

  test.concurrent('a desk without sign-in settings does not start, and every missing key is named', () => {
    expect(readDeskConfig({ ...coreEnv })).toEqual({
      status: 'invalid',
      issues: ['DESK_SESSION_SECRET is not set', 'DESK_AUTH_PROVIDER is not set', 'DESK_GITHUB_ALLOW_MODE is not set'],
    });
    expect(
      readDeskConfig({ ...baseEnv, DESK_AUTH_PROVIDER: 'github', DESK_GITHUB_ORG: '', GITHUB_OAUTH_BASE_URL: '' }),
    ).toEqual({
      status: 'invalid',
      issues: [
        'GITHUB_OAUTH_BASE_URL is not set',
        'GITHUB_CLIENT_ID is not set',
        'GITHUB_CLIENT_SECRET is not set',
        'DESK_GITHUB_ORG is not set',
      ],
    });
    expect(readDeskConfig({ ...baseEnv }).status).toBe('ok');
  });

  test.concurrent('the GitHub App needs its id, its private key and GITHUB_API_BASE_URL', () => {
    const config = loadDeskConfig({ ...baseEnv, ...appEnv });
    expect(config.githubApp).toEqual({
      appId: '12345',
      privateKey: 'pem-body',
      apiBaseUrl: 'https://api.github.com',
    });
    expect(config.features.githubApp).toBe(true);

    expect(() => loadDeskConfig({ ...baseEnv, ...appEnv, GITHUB_APP_ID: '' })).toThrow();
    expect(() => loadDeskConfig({ ...baseEnv, ...appEnv, GITHUB_APP_PRIVATE_KEY: '' })).toThrow();
    expect(() => loadDeskConfig({ ...baseEnv, ...appEnv, GITHUB_API_BASE_URL: '' })).toThrow();
    expect(loadDeskConfig({ ...baseEnv }).githubApp).toBeNull();
  });

  test.concurrent('issue timing: unset means a 5m sync, and it must not be shorter than 10s', () => {
    expect(loadDeskConfig({ ...baseEnv, DESK_ISSUE_SYNC_INTERVAL: '30s' }).issues).toEqual({ syncIntervalMs: 30_000 });
    expect(() => loadDeskConfig({ ...baseEnv, DESK_ISSUE_SYNC_INTERVAL: '1s' })).toThrow();
  });

  test.concurrent.each([
    'DESK_PORT',
    'DESK_DATABASE_URL',
    'DESK_PUBLIC_URL',
    'DESK_SESSION_SECRET',
    'DESK_AUTH_PROVIDER',
    'DESK_GITHUB_ALLOW_MODE',
    'GITHUB_OAUTH_BASE_URL',
    'GITHUB_API_BASE_URL',
  ])('throws when the required key %s is missing', (key) => {
    const env = Object.fromEntries(Object.entries(baseEnv).filter(([name]) => name !== key));

    expect(() => loadDeskConfig(env)).toThrow();
  });

  test.concurrent('throws when a required key is present but empty', () => {
    expect(() => loadDeskConfig({ ...baseEnv, DESK_SESSION_SECRET: '' })).toThrow();
  });

  test.concurrent('requires the GitHub OAuth client credentials when the provider is github', () => {
    expect(() => loadDeskConfig({ ...baseEnv, DESK_AUTH_PROVIDER: 'github' })).toThrow();

    const config = loadDeskConfig({
      ...baseEnv,
      DESK_AUTH_PROVIDER: 'github',
      GITHUB_CLIENT_ID: 'Iv1.client',
      GITHUB_CLIENT_SECRET: 'client-secret',
      GITHUB_OAUTH_BASE_URL: 'https://github.com',
      GITHUB_API_BASE_URL: 'https://api.github.com',
    });
    expect(config.auth).toEqual({
      provider: 'github',
      clientId: 'Iv1.client',
      clientSecret: 'client-secret',
      oauthBaseUrl: 'https://github.com',
      apiBaseUrl: 'https://api.github.com',
    });
  });

  test.concurrent('the fake provider reads users from the sign-in URL and leaves the API URL to the GitHub App', () => {
    const config = loadDeskConfig({ ...baseEnv, ...appEnv, GITHUB_API_BASE_URL: 'http://127.0.0.1:3597' });

    expect(config.auth).toEqual({
      provider: 'fake',
      oauthBaseUrl: 'http://localhost:3599',
      apiBaseUrl: 'http://localhost:3599',
    });
    expect(config.githubApp?.apiBaseUrl).toBe('http://127.0.0.1:3597');
  });

  test.concurrent('.env.example is a complete local desk', () => {
    const fromRoot = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
    const config = loadDeskConfig(parseEnv(fromRoot('.env.example')));
    const storage = config.attachments.storage;

    expect(config.features).toEqual({ ...FEATURES_OFF, attachments: true });
    expect(config.auth.provider).toBe('fake');
    expect(config.scan).toMatchObject({ enabled: true, intervalMs: 10_000 });
    expect(parse(fromRoot('examples/dev.yaml'))).toMatchObject({
      sources: [
        { kind: 'victoria', settings: { logsUrl: 'http://127.0.0.1:3598', tracesUrl: 'http://127.0.0.1:3598' } },
      ],
    });
    for (const line of [
      `S3_BUCKET: ${storage?.bucket}`,
      `S3_ACCESS_KEY: ${storage?.accessKey}`,
      `S3_SECRET_KEY: ${storage?.secretKey}`,
    ]) {
      expect(fromRoot('compose.dev.yml')).toContain(line);
    }
  });

  test.concurrent('trusts X-Forwarded-For only when explicitly told to', () => {
    expect(loadDeskConfig({ ...baseEnv, DESK_TRUST_FORWARDED_FOR: 'true' }).trustForwardedFor).toBe(true);
    expect(loadDeskConfig({ ...baseEnv, DESK_TRUST_FORWARDED_FOR: '' }).trustForwardedFor).toBe(false);
    expect(() => loadDeskConfig({ ...baseEnv, DESK_TRUST_FORWARDED_FOR: 'yes' })).toThrow();
  });

  test.concurrent('rejects provider base URLs that are not URLs', () => {
    expect(() => loadDeskConfig({ ...baseEnv, GITHUB_OAUTH_BASE_URL: 'github.com' })).toThrow();
  });

  test.concurrent('refuses the fake identity provider in production', () => {
    expect(() => loadDeskConfig({ ...baseEnv, NODE_ENV: 'production' })).toThrow();
  });

  test.concurrent('a placeholder of an example file is not a setting, a secret with angle brackets inside is', () => {
    expect(readDeskConfig({ ...baseEnv, DESK_SESSION_SECRET: '<random>' })).toEqual({
      status: 'invalid',
      issues: ['DESK_SESSION_SECRET still holds the placeholder of the example file'],
    });
    expect(readDeskConfig({ ...baseEnv, DESK_SESSION_SECRET: 'a<b>c' }).status).toBe('ok');
  });

  test.concurrent('list mode needs at least one allowed login and does not need the org', () => {
    expect(() => loadDeskConfig({ ...baseEnv, DESK_GITHUB_ALLOW_MODE: 'list', DESK_GITHUB_ORG: undefined })).toThrow();

    const config = loadDeskConfig({
      ...baseEnv,
      DESK_GITHUB_ALLOW_MODE: 'list',
      DESK_GITHUB_ORG: undefined,
      DESK_GITHUB_ALLOWED_LOGINS: ' alice, bob ,,',
    });
    expect(config.access).toEqual({ mode: 'list', org: null, allowedLogins: ['alice', 'bob'] });
  });

  test.concurrent('org modes need the org', () => {
    expect(() => loadDeskConfig({ ...baseEnv, DESK_GITHUB_ORG: '' })).toThrow();
    expect(() =>
      loadDeskConfig({ ...baseEnv, DESK_GITHUB_ALLOW_MODE: 'org-or-list', DESK_GITHUB_ORG: undefined }),
    ).toThrow();
  });

  test.concurrent('an Anthropic key alone turns the agent on: model and daily limit are set in Settings', () => {
    const config = loadDeskConfig({ ...baseEnv, ANTHROPIC_API_KEY: 'sk-ant-test' });

    expect(config.agent).toEqual({ apiKey: 'sk-ant-test' });
    expect(config.features.agent).toBe(true);
  });

  test.concurrent('empty optional keys count as unset', () => {
    const config = loadDeskConfig({
      ...baseEnv,
      ANTHROPIC_API_KEY: '',
      GITHUB_APP_ID: '',
      GITHUB_APP_PRIVATE_KEY: '',
      DESK_BOOTSTRAP_TOKEN: '',
    });
    expect(config.features).toEqual(FEATURES_OFF);
    expect(config.bootstrap).toEqual({ token: null, adminLogin: null });
  });

  test.concurrent('a partial GitHub App configuration fails instead of silently disabling the feature', () => {
    expect(() => loadDeskConfig({ ...baseEnv, GITHUB_APP_ID: '12345' })).toThrow();
    expect(() => loadDeskConfig({ ...baseEnv, GITHUB_APP_PRIVATE_KEY: 'pem-body' })).toThrow();
  });

  test.concurrent.each(['not-a-port', '', '   ', '3600.5', '-1', '70000'])('rejects the port %j', (port) => {
    expect(() => loadDeskConfig({ ...baseEnv, DESK_PORT: port })).toThrow();
  });

  test.concurrent('scanning is off until DESK_SCAN_ENABLED is set, and then needs the interval and backfill', () => {
    const scanEnv = { DESK_SCAN_ENABLED: 'true', DESK_SCAN_INTERVAL: '60s', DESK_SCAN_BACKFILL: '24h' };
    expect(loadDeskConfig({ ...baseEnv, ...scanEnv }).scan).toEqual({
      enabled: true,
      intervalMs: 60_000,
      backfillMs: 86_400_000,
    });
    expect(
      loadDeskConfig({ ...baseEnv, ...scanEnv, DESK_SCAN_ENABLED: 'false', DESK_SCAN_INTERVAL: '5m' }).scan,
    ).toEqual({ enabled: false, intervalMs: 300_000, backfillMs: 86_400_000 });
    expect(
      loadDeskConfig({ ...baseEnv, DESK_SCAN_ENABLED: '', DESK_SCAN_INTERVAL: '', DESK_SCAN_BACKFILL: '' }).scan,
    ).toBeNull();
    expect(loadDeskConfig({ ...baseEnv, DESK_SCAN_INTERVAL: '60s', DESK_SCAN_BACKFILL: '24h' }).scan).toBeNull();
    expect(() => loadDeskConfig({ ...baseEnv, DESK_SCAN_ENABLED: 'true' })).toThrow();
    expect(() => loadDeskConfig({ ...baseEnv, DESK_SCAN_ENABLED: 'false', DESK_SCAN_INTERVAL: '60s' })).toThrow();
  });

  test.concurrent.each([
    ['DESK_SCAN_INTERVAL', '60'],
    ['DESK_SCAN_INTERVAL', '5s'],
    ['DESK_SCAN_INTERVAL', '2h'],
    ['DESK_SCAN_BACKFILL', '31d'],
    ['DESK_SCAN_BACKFILL', '1w'],
    ['DESK_SCAN_ENABLED', 'yes'],
  ])('rejects %s=%j', (key, value) => {
    const scanEnv = { DESK_SCAN_ENABLED: 'true', DESK_SCAN_INTERVAL: '60s', DESK_SCAN_BACKFILL: '24h' };
    expect(() => loadDeskConfig({ ...baseEnv, ...scanEnv, [key]: value })).toThrow();
  });

  describe('attachment storage', () => {
    const storageEnv = {
      DESK_S3_ENDPOINT: 'http://desk-minio:9000',
      DESK_S3_BUCKET: 'desk-attachments',
      DESK_S3_ACCESS_KEY: 'desk-app',
      DESK_S3_SECRET_KEY: 'secret-for-tests',
    } as const;

    test.concurrent('no storage key leaves attachments off with the default limits', () => {
      const config = loadDeskConfig({ ...baseEnv });

      expect(config.attachments).toEqual({ storage: null, maxBytes: 10_485_760, perTicket: 20 });
      expect(config.features.attachments).toBe(false);
      expect(loadDeskConfig({ ...baseEnv, DESK_S3_ENDPOINT: '', DESK_S3_BUCKET: '' }).features.attachments).toBe(false);
    });

    test.concurrent('the four storage keys turn attachments on with region us-east-1 and the default limits', () => {
      const config = loadDeskConfig({ ...baseEnv, ...storageEnv });

      expect(config.attachments).toEqual({
        storage: {
          endpoint: 'http://desk-minio:9000',
          bucket: 'desk-attachments',
          accessKey: 'desk-app',
          secretKey: 'secret-for-tests',
          region: 'us-east-1',
        },
        maxBytes: 10_485_760,
        perTicket: 20,
      });
      expect(config.features.attachments).toBe(true);
    });

    test.concurrent('the region and both limits are overridable', () => {
      const config = loadDeskConfig({
        ...baseEnv,
        ...storageEnv,
        DESK_S3_REGION: 'eu-central-1',
        DESK_ATTACHMENT_MAX_BYTES: '1048576',
        DESK_ATTACHMENTS_PER_TICKET: '5',
      });

      expect(config.attachments.storage?.region).toBe('eu-central-1');
      expect(config.attachments.maxBytes).toBe(1_048_576);
      expect(config.attachments.perTicket).toBe(5);
    });

    test.each(Object.keys(storageEnv))('storage without %s is a start-up error that never prints a value', (key) => {
      const partial: Record<string, string> = { ...baseEnv, ...storageEnv };
      delete partial[key];
      const failure = (() => {
        try {
          loadDeskConfig(partial);
          return null;
        } catch (error) {
          return error;
        }
      })();

      expect(failure).toBeInstanceOf(ZodError);
      expect(String(failure instanceof ZodError ? JSON.stringify(failure.issues) : '')).not.toContain(
        storageEnv.DESK_S3_SECRET_KEY,
      );
      expect(failure instanceof ZodError ? failure.issues.map((issue) => issue.path.join('.')) : []).toEqual([key]);
    });

    test.each([
      ['DESK_ATTACHMENT_MAX_BYTES', '0'],
      ['DESK_ATTACHMENT_MAX_BYTES', '26214401'],
      ['DESK_ATTACHMENT_MAX_BYTES', '10 MiB'],
      ['DESK_ATTACHMENTS_PER_TICKET', '0'],
      ['DESK_ATTACHMENTS_PER_TICKET', '101'],
      ['DESK_ATTACHMENTS_PER_TICKET', '-1'],
      ['DESK_S3_ENDPOINT', 'desk-minio:9000'],
      ['DESK_S3_BUCKET', 'Not A Bucket'],
    ])('rejects %s=%j', (key, value) => {
      expect(() => loadDeskConfig({ ...baseEnv, ...storageEnv, [key]: value })).toThrow(ZodError);
    });

    test.concurrent('accepts the limit bounds', () => {
      const bounds = loadDeskConfig({
        ...baseEnv,
        DESK_ATTACHMENT_MAX_BYTES: '26214400',
        DESK_ATTACHMENTS_PER_TICKET: '100',
      });
      expect(bounds.attachments.maxBytes).toBe(26_214_400);
      expect(bounds.attachments.perTicket).toBe(100);
      expect(
        loadDeskConfig({ ...baseEnv, DESK_ATTACHMENT_MAX_BYTES: '1', DESK_ATTACHMENTS_PER_TICKET: '1' }).attachments,
      ).toEqual({ storage: null, maxBytes: 1, perTicket: 1 });
    });
  });
});
