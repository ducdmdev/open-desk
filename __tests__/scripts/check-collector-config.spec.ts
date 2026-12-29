import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkCollectorConfig } from '@scripts/check-collector-config.ts';
import { describe, expect, test } from 'vitest';

const PACKAGE_DIR = fileURLToPath(new URL('../..', import.meta.url));
const TOKEN = `dsk_${'Zq9'.repeat(14)}Z`;

const VALID = {
  DESK_CENTRAL_URL: 'https://errors.example.test',
  DESK_COLLECTOR_TOKEN: TOKEN,
  DESK_ERROR_SOURCE: 'staging',
  DESK_COLLECTOR_ENVIRONMENT_TAG: 'development',
  DESK_COLLECTOR_PAYLOAD: 'redacted',
  DESK_COLLECTOR_LOGS_URL: 'http://victoria-logs:9428',
  DESK_COLLECTOR_STATE_DIR: '/var/lib/desk/collector',
  DESK_SCAN_INTERVAL: '60s',
  DESK_SCAN_BACKFILL: '1m',
  DESK_PORT: '3600',
} as const;

function runScript(env: Record<string, string>) {
  return spawnSync('bun', ['run', './scripts/check-collector-config.ts'], {
    cwd: PACKAGE_DIR,
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', ...env },
    encoding: 'utf8',
  });
}

describe('check-collector-config script', () => {
  test.concurrent('accepts a complete collector environment', () => {
    expect(checkCollectorConfig({ ...VALID })).toEqual({ status: 'ok' });
  });

  test.concurrent('names the failing keys with a short code and never echoes a value', () => {
    const result = checkCollectorConfig({
      ...VALID,
      DESK_CENTRAL_URL: 'http://secret-host.example.test',
      DESK_COLLECTOR_TOKEN: 'dsk_secret-token',
      DESK_PORT: 'secret-port',
    });

    expect(result).toEqual({
      status: 'invalid',
      issues: ['DESK_CENTRAL_URL: central_url_insecure', 'DESK_COLLECTOR_TOKEN: invalid', 'DESK_PORT: invalid'],
    });
    expect(JSON.stringify(result)).not.toMatch(/secret/);
  });

  test.concurrent('run as a program it exits 1 and prints the keys, or exits 0 and says ok', () => {
    const refused = runScript({
      ...VALID,
      DESK_COLLECTOR_PAYLOAD: 'full',
      DESK_COLLECTOR_TOKEN: 'secret-token',
    });
    const accepted = runScript({ ...VALID });
    const structured = runScript({ ...VALID, DESK_COLLECTOR_PAYLOAD: 'structured' });

    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain('[config] DESK_COLLECTOR_TOKEN: invalid');
    expect(refused.stderr).toContain('[config] DESK_COLLECTOR_PAYLOAD: invalid');
    expect(refused.stderr + refused.stdout).not.toContain('secret-token');
    expect(accepted.status).toBe(0);
    expect(accepted.stdout).toContain('desk collector config ok');
    expect(structured.status).toBe(0);
    expect(structured.stdout).toContain('desk collector config ok');
  });
});
