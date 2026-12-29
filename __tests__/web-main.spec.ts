import { type ChildProcess, spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));
const INDEX = '<!doctype html><html><body><div id="root"></div></body></html>';
const LineSchema = z.record(z.string(), z.unknown());
const HealthSchema = z.object({ ok: z.boolean(), name: z.string(), version: z.string() });

type Exited = { code: number | null; stdout: string; stderr: string };

let root = '';

function run(command: string, args: string[], cwd: string, env: Record<string, string>): ChildProcess {
  return spawn(command, args, { cwd, env });
}

function collect(child: ChildProcess): { output: () => string; exited: Promise<Exited> } {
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
  return { output: () => stdout, exited };
}

function baseEnv(): Record<string, string> {
  return { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
}

function start(env: Record<string, string>) {
  const child = run('bun', ['run', './dist/web-main.js'], root, { ...baseEnv(), ...env });
  return { child, ...collect(child) };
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

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'desk-web-main-'));
  await mkdir(join(root, 'dist', 'web', 'assets'), { recursive: true });
  await writeFile(join(root, 'dist', 'web', 'index.html'), INDEX);
  await writeFile(join(root, 'dist', 'web', 'assets', 'app-abc123.js'), 'console.log(1)');
  const build = collect(
    run(
      'bun',
      ['build', './src/web-main.ts', '--target=bun', '--outfile', join(root, 'dist', 'web-main.js')],
      PACKAGE_DIR,
      baseEnv(),
    ),
  );
  const built = await build.exited;
  expect(built.code, built.stderr).toBe(0);
}, 120_000);

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('web-main as the bundle the image ships (no node_modules beside it)', () => {
  test.concurrent('without a port and a version it exits 1 naming both keys', async () => {
    const { code, stdout } = await start({}).exited;

    expect(code).toBe(1);
    expect(lines(stdout)).toEqual([
      expect.objectContaining({
        level: 'error',
        'service.name': 'desk-web',
        'error.source': 'startup.web',
        code: 'invalid_web_config',
        issues: ['DESK_WEB_PORT missing', 'APP_VERSION missing'],
      }),
    ]);
  });

  test.concurrent('a port that is not a number exits 1 naming the key, never the value', async () => {
    const { code, stdout, stderr } = await start({ DESK_WEB_PORT: 'not-a-port-7f3a', APP_VERSION: '9.9.9' }).exited;

    expect(code).toBe(1);
    expect(lines(stdout)).toEqual([expect.objectContaining({ issues: ['DESK_WEB_PORT invalid'] })]);
    expect(stdout + stderr).not.toContain('not-a-port-7f3a');
  });

  test.concurrent(
    'serves the built UI beside it, its own /health and 404 JSON for /api and /mcp, and stops on SIGTERM',
    async () => {
      const port = await freePort();
      const { child, exited } = start({ DESK_WEB_PORT: String(port), APP_VERSION: '9.9.9' });
      const base = `http://127.0.0.1:${port}`;

      await vi.waitFor(
        async () => {
          const response = await fetch(`${base}/health`);
          expect(response.status).toBe(200);
          expect(HealthSchema.parse(await response.json())).toEqual({
            ok: true,
            name: 'desk-web',
            version: '9.9.9',
          });
        },
        { timeout: 20_000 },
      );
      const page = await fetch(`${base}/tickets/DESK-1`);
      const asset = await fetch(`${base}/assets/app-abc123.js`);
      const api = await fetch(`${base}/api/me`);
      const mcp = await fetch(`${base}/mcp`);

      expect([page.status, await page.text()]).toEqual([200, INDEX]);
      expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect([asset.status, await asset.text()]).toEqual([200, 'console.log(1)']);
      expect([api.status, await api.json()]).toEqual([404, { error: 'not_found' }]);
      expect([mcp.status, await mcp.json()]).toEqual([404, { error: 'not_found' }]);

      child.kill('SIGTERM');
      const { code } = await exited;

      expect(code).toBe(0);
    },
  );
});
