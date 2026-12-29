import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));
const TOKEN = `dsk_${'Zq9'.repeat(14)}Z`;
const LineSchema = z.record(z.string(), z.unknown());
const HealthSchema = z.object({
  ok: z.boolean(),
  name: z.string(),
  version: z.string(),
  scan: z.object({ healthy: z.boolean() }),
});

function envFor(stateDir: string, port: number, overrides: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? '',
    DESK_CENTRAL_URL: 'http://127.0.0.1:1',
    DESK_COLLECTOR_TOKEN: TOKEN,
    DESK_ERROR_SOURCE: 'staging',
    DESK_COLLECTOR_ENVIRONMENT_TAG: 'development',
    DESK_COLLECTOR_PAYLOAD: 'redacted',
    DESK_COLLECTOR_LOGS_URL: 'http://127.0.0.1:1',
    DESK_COLLECTOR_STATE_DIR: stateDir,
    DESK_SCAN_INTERVAL: '10s',
    DESK_SCAN_BACKFILL: '1m',
    DESK_PORT: String(port),
    DESK_DEPLOYMENT: 'collector-main-spec',
    APP_VERSION: '9.9.9',
    ...overrides,
  };
}

type Exited = { code: number | null; stdout: string; stderr: string };

function start(env: Record<string, string>): { child: ChildProcess; output: () => string; exited: Promise<Exited> } {
  const child = spawn('bun', ['run', './src/collector-main.ts'], { cwd: PACKAGE_DIR, env });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk) => {
    stdout += String(chunk);
  });
  child.stderr?.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const exited = new Promise<Exited>((resolve) => {
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  return { child, output: () => stdout, exited };
}

function lines(stdout: string): Record<string, unknown>[] {
  return stdout
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => LineSchema.parse(JSON.parse(line)));
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function withStateDir(run: (stateDir: string) => Promise<void>): Promise<void> {
  const stateDir = await mkdtemp(join(tmpdir(), 'desk-collector-main-'));
  try {
    await run(stateDir);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
}

describe('collector-main refuses to start', () => {
  test.concurrent(
    'an http central URL with a host that is not loopback exits 1 and names the key, never the URL',
    async () => {
      await withStateDir(async (stateDir) => {
        const { exited } = start(envFor(stateDir, 0, { DESK_CENTRAL_URL: 'http://errors.example.test:3600' }));

        const { code, stdout, stderr } = await exited;

        expect(code).toBe(1);
        expect(lines(stdout)).toEqual([
          expect.objectContaining({
            level: 'error',
            'service.name': 'desk-collector',
            'deployment.environment': 'collector-main-spec',
            'error.source': 'startup.collector',
            code: 'invalid_collector_config',
            issues: ['DESK_CENTRAL_URL central_url_insecure'],
          }),
        ]);
        expect(stdout + stderr).not.toContain('errors.example.test');
      });
    },
  );

  test.concurrent('a missing token exits 1 naming the key and never prints another value', async () => {
    await withStateDir(async (stateDir) => {
      const env = envFor(stateDir, 0);
      const { DESK_COLLECTOR_TOKEN: _token, ...withoutToken } = env;

      const { code, stdout } = await start(withoutToken).exited;

      expect(code).toBe(1);
      expect(lines(stdout)).toEqual([expect.objectContaining({ issues: ['DESK_COLLECTOR_TOKEN missing'] })]);
    });
  });

  test.concurrent('a state directory that cannot be written exits 1 with its code', async () => {
    await withStateDir(async (stateDir) => {
      const { code, stdout } = await start(envFor(join(stateDir, 'missing', 'deeper'), 0)).exited;

      expect(code).toBe(1);
      expect(lines(stdout)).toEqual([
        expect.objectContaining({
          level: 'error',
          'error.source': 'startup.collector',
          code: 'state_dir_not_writable',
          errno: 'ENOENT',
        }),
      ]);
    });
  });
});

describe('collector-main running', () => {
  test.concurrent('the structured profile starts, serves /health and announces its profile', async () => {
    await withStateDir(async (stateDir) => {
      const port = await freePort();
      const { child, output, exited } = start(envFor(stateDir, port, { DESK_COLLECTOR_PAYLOAD: 'structured' }));

      await vi.waitFor(
        async () => {
          const response = await fetch(`http://127.0.0.1:${port}/health`);
          expect(response.status).toBe(200);
        },
        { timeout: 20_000 },
      );
      await vi.waitFor(() => expect(output()).toContain('(structured)'), { timeout: 20_000 });

      child.kill('SIGTERM');
      const { code } = await exited;

      expect(code).toBe(0);
    });
  });

  test.concurrent(
    'serves /health on its port while the central desk is unreachable and stops cleanly on SIGTERM',
    async () => {
      await withStateDir(async (stateDir) => {
        const port = await freePort();
        const { child, output, exited } = start(envFor(stateDir, port));

        await vi.waitFor(
          async () => {
            const response = await fetch(`http://127.0.0.1:${port}/health`);
            expect(response.status).toBe(200);
            expect(HealthSchema.parse(await response.json())).toEqual({
              ok: true,
              name: 'desk-collector',
              version: '9.9.9',
              scan: { healthy: true },
            });
          },
          { timeout: 20_000 },
        );
        await vi.waitFor(() => expect(output()).toContain('desk collector heartbeat failed'), { timeout: 20_000 });

        child.kill('SIGTERM');
        const { code, stdout } = await exited;

        expect(code).toBe(0);
        const written = lines(stdout);
        expect(written.every((line) => line['service.name'] === 'desk-collector')).toBe(true);
        expect(written.some((line) => line.code === 'network_error')).toBe(true);
        expect(stdout).not.toContain(TOKEN);
      });
    },
  );
});
