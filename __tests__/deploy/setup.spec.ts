import { spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serverIssues } from '@scripts/check-deployment.ts';
import { describe, expect, test } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../deploy/setup.sh', import.meta.url));
const SECRET = 'pa$$ "wo\'rd $HOME #1';
const MADE_SECRETS = ['DESK_SESSION_SECRET', 'DESK_DB_PASSWORD', 'DESK_STORE_ROOT_PASSWORD', 'DESK_S3_SECRET_KEY'];

type Checkout = {
  setup(args: readonly string[], input?: string): { status: number | null; output: string };
  envFile: string;
  settings(): Promise<Record<string, string>>;
};

function parseSettings(text: string): Record<string, string> {
  return Object.fromEntries(
    [...text.matchAll(/^([A-Z0-9_]+)='((?:\\'|[^'])*)'$/gmu)].map((match) => [
      match[1] ?? '',
      (match[2] ?? '').replaceAll("\\'", "'"),
    ]),
  );
}

async function withCheckout(run: (checkout: Checkout) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'desk-setup-'));
  try {
    await mkdir(join(root, 'deploy'));
    await mkdir(join(root, 'bin'));
    await copyFile(SCRIPT, join(root, 'deploy/setup.sh'));
    await writeFile(join(root, 'bin/docker'), '#!/bin/sh\nexit 0\n');
    await chmod(join(root, 'bin/docker'), 0o755);
    const envFile = join(root, 'deploy/.env');
    await run({
      envFile,
      setup: (args, input) => {
        const result = spawnSync('sh', [join(root, 'deploy/setup.sh'), ...args], {
          env: { PATH: `${join(root, 'bin')}:${process.env.PATH ?? ''}` },
          input: input ?? '',
          encoding: 'utf8',
        });
        return { status: result.status, output: `${result.stdout}${result.stderr}` };
      },
      settings: async () => parseSettings(await readFile(envFile, 'utf8')),
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const asked = ['--address', 'https://desk.example.test', '--admin', 'alice', '--client-id', 'Iv1.client'];

describe('deploy/setup.sh', () => {
  test.concurrent.for(['setup.sh', 'backup.sh', 'restore.sh', 'start.sh'])(
    'deploy/%s can be run the way the documentation writes it',
    async (name, { expect }) => {
      expect((await stat(fileURLToPath(new URL(`../../deploy/${name}`, import.meta.url)))).mode & 0o111).toBe(0o111);
    },
  );

  test.concurrent('writes settings that pass the check, readable by the owner only', async ({ expect }) => {
    await withCheckout(async ({ setup, settings, envFile }) => {
      const result = setup(asked, `${SECRET}\n`);

      expect(result.status).toBe(0);
      expect(result.output).toContain('https://desk.example.test/api/auth/github/callback');
      expect((await stat(envFile)).mode & 0o777).toBe(0o600);
      const written = await settings();
      expect(written.GITHUB_CLIENT_SECRET).toBe(SECRET);
      expect(written).toMatchObject({ DESK_BIND: '0.0.0.0', DESK_HTTP_PORT: '80', DESK_HTTPS_PORT: '443' });
      expect(written.COMPOSE_FILE).toBeUndefined();
      expect(
        serverIssues({
          ...written,
          DESK_PORT: '3600',
          DESK_DATABASE_URL: 'postgresql://desk@postgres:5432/desk',
          DESK_AUTH_PROVIDER: 'github',
          DESK_GITHUB_ALLOW_MODE: 'list',
          DESK_GITHUB_ALLOWED_LOGINS: written.DESK_BOOTSTRAP_ADMIN_LOGIN,
          GITHUB_OAUTH_BASE_URL: 'https://github.com',
          GITHUB_API_BASE_URL: 'https://api.github.com',
          DESK_S3_ENDPOINT: 'http://store:9000',
          DESK_S3_BUCKET: 'desk-attachments',
          DESK_S3_ACCESS_KEY: 'desk-server',
        }),
      ).toEqual([]);
    });
  });

  test.concurrent('makes its own secrets, different every time, and prints none of them', async ({ expect }) => {
    await withCheckout(async (first) => {
      await withCheckout(async (second) => {
        const output = first.setup(asked, `${SECRET}\n`).output;
        second.setup(asked, `${SECRET}\n`);
        const [a, b] = [await first.settings(), await second.settings()];

        for (const key of MADE_SECRETS) {
          expect(a[key]).toMatch(/^[0-9a-f]{32,64}$/u);
          expect(a[key]).not.toBe(b[key]);
          expect(output).not.toContain(a[key]);
        }
        expect(output).not.toContain(SECRET);
      });
    });
  });

  test.concurrent('never overwrites a settings file', async ({ expect }) => {
    await withCheckout(async ({ setup, envFile }) => {
      await writeFile(envFile, 'kept\n');

      const result = setup(asked, `${SECRET}\n`);

      expect(result.status).toBe(1);
      expect(result.output).toContain('is not overwritten');
      expect(await readFile(envFile, 'utf8')).toBe('kept\n');
    });
  });

  test.concurrent('refuses the client secret as an argument and does not repeat it', async ({ expect }) => {
    await withCheckout(async ({ setup, envFile }) => {
      const result = setup([...asked, '--client-secret', 'typed-on-the-command-line']);

      expect(result.status).toBe(1);
      expect(result.output).not.toContain('typed-on-the-command-line');
      await expect(stat(envFile)).rejects.toThrow();
    });
  });

  test.concurrent('asks for what is not given, and reads an own-proxy trial on localhost', async ({ expect }) => {
    await withCheckout(async ({ setup, settings }) => {
      const result = setup(['--own-proxy'], 'http://localhost:8080\nalice\nIv1.client\nclient-secret\n');

      expect(result.status).toBe(0);
      expect(await settings()).toMatchObject({
        DESK_PUBLIC_URL: 'http://localhost:8080',
        DESK_BOOTSTRAP_ADMIN_LOGIN: 'alice',
        GITHUB_CLIENT_ID: 'Iv1.client',
        GITHUB_CLIENT_SECRET: 'client-secret',
        DESK_BIND: '127.0.0.1',
        DESK_HTTP_PORT: '8080',
        COMPOSE_FILE: 'compose.yml:compose.own-proxy.yml',
      });
    });
  });

  test.concurrent.each([
    ['plain http on a public host', ['--address', 'http://desk.example.test'], 'only for a trial on localhost'],
    ['an address with a path', ['--address', 'https://desk.example.test/desk'], 'nothing else'],
    ['an admin that is no login', ['--admin', 'alice smith'], 'must be a GitHub login'],
    ['a placeholder as client id', ['--client-id', '<from GitHub>'], 'still a placeholder'],
  ])('refuses %s and writes nothing', async (_case, override, sentence) => {
    await withCheckout(async ({ setup, envFile }) => {
      const result = setup([...asked, ...override], 'client-secret\n');

      expect(result.status).toBe(1);
      expect(result.output).toContain(sentence);
      await expect(stat(envFile)).rejects.toThrow();
    });
  });

  test.concurrent('refuses an empty client secret', async ({ expect }) => {
    await withCheckout(async ({ setup, envFile }) => {
      expect(setup(asked, '\n').status).toBe(1);
      await expect(stat(envFile)).rejects.toThrow();
    });
  });
});
