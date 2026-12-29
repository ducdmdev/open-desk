import { checkDeskConfig } from '@scripts/check-config.ts';
import { describe, expect, test } from 'vitest';

const productionEnv = {
  NODE_ENV: 'production',
  DESK_PORT: '3600',
  DESK_DATABASE_URL: 'postgresql://desk:pw@desk-postgres:5432/desk',
  DESK_PUBLIC_URL: 'https://desk.example.test',
  DESK_SESSION_SECRET: 'session-secret-for-tests',
  DESK_AUTH_PROVIDER: 'github',
  DESK_GITHUB_ALLOW_MODE: 'org-or-list',
  DESK_GITHUB_ORG: 'acme',
  GITHUB_OAUTH_BASE_URL: 'https://github.com',
  GITHUB_API_BASE_URL: 'https://api.github.com',
  GITHUB_CLIENT_ID: 'client-id',
  GITHUB_CLIENT_SECRET: 'client-secret-value',
} as const;

describe('check-config script', () => {
  test.concurrent('accepts a complete production env', () => {
    expect(checkDeskConfig({ ...productionEnv })).toEqual({ status: 'ok' });
  });

  test.concurrent('accepts an agent key on its own', () => {
    expect(checkDeskConfig({ ...productionEnv, ANTHROPIC_API_KEY: 'sk-ant-secret' })).toEqual({ status: 'ok' });
  });

  test.concurrent.each([
    ['an unknown allow mode', { DESK_GITHUB_ALLOW_MODE: 'everyone' }, 'DESK_GITHUB_ALLOW_MODE'],
    ['a missing session secret', { DESK_SESSION_SECRET: '' }, 'DESK_SESSION_SECRET is not set'],
    ['a malformed public URL', { DESK_PUBLIC_URL: 'desk.example.test' }, 'DESK_PUBLIC_URL'],
    ['a partial GitHub App', { GITHUB_APP_ID: '123' }, 'GITHUB_APP_PRIVATE_KEY'],
    ['the fake provider under production', { DESK_AUTH_PROVIDER: 'fake' }, 'NODE_ENV'],
  ])('refuses %s and names the key', (_case, override, key) => {
    const result = checkDeskConfig({ ...productionEnv, ...override });

    expect(result.status).toBe('invalid');
    expect(result.status === 'invalid' ? result.issues.join('\n') : '').toContain(key);
  });

  test.concurrent('never echoes a value into the issues', () => {
    const result = checkDeskConfig({
      ...productionEnv,
      DESK_PUBLIC_URL: 'not-a-url-but-a-secret',
      ANTHROPIC_API_KEY: 'sk-ant-secret',
    });

    expect(result.status).toBe('invalid');
    const text = result.status === 'invalid' ? result.issues.join('\n') : '';
    expect(text).not.toContain('not-a-url-but-a-secret');
    expect(text).not.toContain('sk-ant-secret');
    expect(text).not.toContain('client-secret-value');
  });
});
