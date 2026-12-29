import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { everyProject } from '@desk/domain/project-access.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { createTestDatabase, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, test } from 'vitest';

const read = (path: string) => readFile(fileURLToPath(new URL(`../../${path}`, import.meta.url)), 'utf8');

async function serverPaths(): Promise<string[]> {
  const database = await createTestDatabase('migrated');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const app = createApp({
      ...(await resolveAuthDeps(scope)),
      version: 'test',
      publicUrl: 'http://localhost:3600',
      bootstrapToken: null,
      resolveSession: noSession,
      login: UNUSED_LOGIN,
      projectAccess: everyProject,
      ingest: { redact: await scope.resolve(redactUtility), fingerprint: await scope.resolve(fingerprintUtility) },
      mcp: () => ({ fetch: async () => new Response(null) }),
    });
    const registered = app.routes.map((route) => route.path.replace(/:[^/]+/gu, 'x').replace(/\*/gu, 'x'));
    return [...new Set(registered)];
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function entrySendsToServer(): Promise<(path: string) => boolean> {
  const listed =
    /^\s*@server path (.+)$/mu
      .exec(await read('deploy/Caddyfile'))?.[1]
      ?.trim()
      .split(/\s+/u) ?? [];
  return (path) =>
    listed.some((pattern) => (pattern.endsWith('*') ? path.startsWith(pattern.slice(0, -1)) : path === pattern));
}

async function documentedProxySendsToServer(): Promise<(path: string) => boolean> {
  const location = /^\s*location ~ (\S+) \{$/mu.exec(await read('docs/install.md'))?.[1] ?? '(?!)';
  const pattern = new RegExp(location, 'u');
  return (path) => pattern.test(path);
}

async function webPaths(): Promise<string[]> {
  const source = await read('web/src/app.tsx');
  const pages = [...source.matchAll(/path: '(\/[^']*)'/gu)].map((match) => (match[1] ?? '').replace(/:[^/]+/gu, 'x'));
  return ['/', '/assets/index.js', '/favicon.svg', '/theme-boot.js', '/settings/projects', ...pages];
}

describe('the entry in front of a deployed desk', () => {
  test.concurrent('every path the server serves reaches the server, not the web server', async ({ expect }) => {
    const paths = await serverPaths();
    const toServer = await entrySendsToServer();

    expect(paths).toContain('/mcp');
    expect(paths).toContain('/otlp/v1/logs');
    expect(paths.filter((path) => !toServer(path))).toEqual([]);
  });

  test.concurrent('every page and file of the web UI reaches the web server', async ({ expect }) => {
    const pages = await webPaths();
    const toServer = await entrySendsToServer();

    expect(pages).toContain('/connect/authorize');
    expect(pages.filter((path) => toServer(path))).toEqual([]);
  });

  test.concurrent('the nginx example for an own proxy splits the paths the same way', async ({ expect }) => {
    const paths = [...(await serverPaths()), ...(await webPaths()), '/apixyz', '/healthz', '/.well-known/x'];
    const entry = await entrySendsToServer();
    const own = await documentedProxySendsToServer();

    expect(paths.filter((path) => own(path) !== entry(path))).toEqual([]);
  });

  test.concurrent('an update replaces the entry: its settings are part of its image', async ({ expect }) => {
    const compose = await read('deploy/compose.yml');

    expect(compose).not.toMatch(/^\s*- \.{1,2}\//mu);
    expect(compose).toMatch(/^ {2}entry:\n(?: {4}.*\n)*? {6}target: entry$/mu);
    expect(await read('deploy/Dockerfile')).toMatch(
      /^FROM caddy:\S+ AS entry\nCOPY deploy\/Caddyfile \/etc\/caddy\/Caddyfile$/mu,
    );
    expect(await read('.dockerignore')).toContain('!deploy/Caddyfile\n');
  });

  test.concurrent(
    'scripts, styles and answers of the server travel compressed, a stream does not',
    async ({ expect }) => {
      const caddy = await read('deploy/Caddyfile');
      const nginx = await read('docs/install.md');

      expect(caddy).toMatch(/^\s*@answers path \/api\/\*$/mu);
      expect(caddy).toMatch(/handle @server \{\s+encode @answers zstd gzip\s+reverse_proxy server:3600/u);
      expect(caddy).toMatch(/handle \{\s+encode zstd gzip\s+reverse_proxy web:3601/u);
      expect(nginx).toMatch(/gzip on;\s+gzip_types text\/css text\/javascript application\/json image\/svg\+xml;/u);
    },
  );
});
