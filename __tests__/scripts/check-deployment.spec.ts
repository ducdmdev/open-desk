import { collectorIssues, refusalText, serverIssues } from '@scripts/check-deployment.ts';
import { describe, expect, test } from 'vitest';

const complete = {
  DESK_PORT: '3600',
  DESK_DATABASE_URL: 'postgresql://desk@postgres:5432/desk',
  DESK_PUBLIC_URL: 'https://desk.example.test',
  DESK_SESSION_SECRET: 'a'.repeat(64),
  DESK_BOOTSTRAP_ADMIN_LOGIN: 'alice',
  DESK_DB_PASSWORD: 'db-password-value',
  DESK_STORE_ROOT_PASSWORD: 'root-password-value',
  DESK_AUTH_PROVIDER: 'github',
  DESK_GITHUB_ALLOW_MODE: 'list',
  DESK_GITHUB_ALLOWED_LOGINS: 'alice',
  GITHUB_OAUTH_BASE_URL: 'https://github.com',
  GITHUB_API_BASE_URL: 'https://api.github.com',
  GITHUB_CLIENT_ID: 'client-id',
  GITHUB_CLIENT_SECRET: 'pa$$ "wo\'rd with spaces',
  DESK_S3_ENDPOINT: 'http://store:9000',
  DESK_S3_BUCKET: 'desk-attachments',
  DESK_S3_ACCESS_KEY: 'desk-server',
  DESK_S3_SECRET_KEY: 'store-secret-value',
} as const;

const REQUIRED = [
  'DESK_PUBLIC_URL',
  'DESK_SESSION_SECRET',
  'DESK_BOOTSTRAP_ADMIN_LOGIN',
  'GITHUB_CLIENT_ID',
  'GITHUB_CLIENT_SECRET',
  'DESK_DB_PASSWORD',
  'DESK_STORE_ROOT_PASSWORD',
  'DESK_S3_SECRET_KEY',
] as const;

describe('the settings of a deployed desk', () => {
  test.concurrent('complete settings pass, whatever characters a secret holds', () => {
    expect(serverIssues({ ...complete })).toEqual([]);
  });

  test.concurrent.each(REQUIRED)('%s missing is named', (key) => {
    expect(serverIssues({ ...complete, [key]: '' }).join('\n')).toContain(key);
    expect(serverIssues({ ...complete, [key]: undefined }).join('\n')).toContain(key);
  });

  test.concurrent.each(REQUIRED)('%s left as the placeholder of the example file is refused', (key) => {
    expect(serverIssues({ ...complete, [key]: '<random>' })).toContain(
      `${key} still holds the placeholder of the example file`,
    );
  });

  test.concurrent('an admin placeholder does not also report the allow list that was copied from it', () => {
    const issues = serverIssues({
      ...complete,
      DESK_BOOTSTRAP_ADMIN_LOGIN: '<github-login>',
      DESK_GITHUB_ALLOWED_LOGINS: '<github-login>',
    });

    expect(issues).toEqual(['DESK_BOOTSTRAP_ADMIN_LOGIN still holds the placeholder of the example file']);
  });

  test.concurrent.each([
    ['DESK_SESSION_SECRET', 'short', 'DESK_SESSION_SECRET must have at least 32 characters'],
    ['DESK_STORE_ROOT_PASSWORD', 'short', 'DESK_STORE_ROOT_PASSWORD must have at least 8 characters'],
    ['DESK_S3_SECRET_KEY', 'short', 'DESK_S3_SECRET_KEY must have at least 8 characters'],
    ['DESK_BOOTSTRAP_ADMIN_LOGIN', 'not a login', 'DESK_BOOTSTRAP_ADMIN_LOGIN is not a GitHub login'],
    ['DESK_PUBLIC_URL', 'http://desk.example.test', 'plain http'],
    ['DESK_PUBLIC_URL', 'https://desk.example.test/', 'without a path'],
    ['DESK_PUBLIC_URL', 'https://desk.example.test:8443', 'DESK_HTTPS_PORT must name the same port'],
  ])('%s set to "%s" is refused', (key, value, sentence) => {
    expect(serverIssues({ ...complete, [key]: value }).join('\n')).toContain(sentence);
  });

  test.concurrent('a trial on localhost, another published port and an own proxy are accepted', () => {
    const trial = { ...complete, DESK_PUBLIC_URL: 'http://localhost:8080', DESK_HTTP_PORT: '8080' };
    const behindProxy = { ...complete, DESK_PUBLIC_URL: 'https://desk.example.test:8443', DESK_OWN_PROXY: 'true' };

    expect(serverIssues(trial)).toEqual([]);
    expect(serverIssues(behindProxy)).toEqual([]);
  });

  test.concurrent('the refusal names keys and never a value', () => {
    const issues = serverIssues({ ...complete, DESK_PUBLIC_URL: 'ftp://secret-host', DESK_SESSION_SECRET: 'tiny' });
    const text = refusalText(issues, 'deploy/.env');

    expect(text).toContain('The desk does not start because of these settings:');
    expect(text).toContain('Change deploy/.env and start again.');
    for (const value of ['secret-host', 'tiny', 'db-password-value', 'root-password-value', 'store-secret-value']) {
      expect(text).not.toContain(value);
    }
  });

  test.concurrent('a collector names its missing and placeholder keys', () => {
    const issues = collectorIssues({
      DESK_CENTRAL_URL: '<https://desk.example.com>',
      DESK_COLLECTOR_STATE_DIR: '/state',
      DESK_PORT: '3601',
    });

    expect(issues).toContain('DESK_CENTRAL_URL still holds the placeholder of the example file');
    expect(issues).toContain('DESK_COLLECTOR_TOKEN is not set');
    expect(issues).toContain('DESK_ERROR_SOURCE is not set');
  });
});
