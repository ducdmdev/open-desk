import { readFile } from 'node:fs/promises';
import { readDeskConfig } from '@desk/config.ts';
import { demoPlaceOf, deskEnv, welcome } from '@scripts/demo.ts';
import { createShopVersions, FIXED_VERSION } from '@scripts/example-shop.ts';
import { describe, test } from 'vitest';

const ADDRESS = 'http://localhost:5185';

const env = (publicUrl: string) =>
  deskEnv({
    publicUrl,
    databaseUrl: 'postgresql://desk@127.0.0.1:5432/desk',
    sessionSecret: 'a'.repeat(64),
    appKey: 'pem',
    version: '1.2.3',
  });

describe('the demo', () => {
  test.concurrent('sends the same paths to the server as the entry of an installation', async ({ expect }) => {
    const caddy = await readFile('deploy/Caddyfile', 'utf8');
    const listed = /^\s*@server path (.+)$/mu.exec(caddy)?.[1]?.trim().split(/\s+/u) ?? [];

    expect(listed.length).toBeGreaterThan(10);
    expect(listed.filter((path) => demoPlaceOf(path.replace('*', 'x')) !== 'desk')).toEqual([]);
  });

  test.concurrent('leaves every page to the web UI, also the ones next to the stand-in sign-in', async ({ expect }) => {
    const app = await readFile('web/src/app.tsx', 'utf8');
    const pages = [...app.matchAll(/path: '(\/[^']*)'/gu)].map((match) => (match[1] ?? '').replace(/:[^/]+/gu, 'x'));

    expect(pages).toContain('/login');
    expect(
      [...pages, '/', '/settings/people', '/assets/index.js'].filter((path) => demoPlaceOf(path) !== 'web'),
    ).toEqual([]);
    expect(demoPlaceOf('/login/oauth/authorize')).toBe('sign-in');
    expect(demoPlaceOf('/user/memberships/orgs/acme')).toBe('sign-in');
    expect(demoPlaceOf('/demo/release')).toBe('release');
  });

  test.concurrent('starts the server with settings it accepts, and with the stand-in sign-in', ({ expect }) => {
    const read = readDeskConfig(env(ADDRESS));

    expect(read).toMatchObject({
      status: 'ok',
      config: { publicUrl: ADDRESS, auth: { provider: 'fake', oauthBaseUrl: ADDRESS }, agent: null },
    });
  });

  test.concurrent('cannot start as a production server', ({ expect }) => {
    expect(readDeskConfig({ ...env(ADDRESS), NODE_ENV: 'production' }).status).toBe('invalid');
  });

  test.concurrent('names its own address in every line it prints', ({ expect }) => {
    const text = welcome('http://localhost:8080', 'dsp_of_the_demo');

    expect(text).toContain('claude mcp add --transport http desk http://localhost:8080/mcp');
    expect(text).toContain('curl -X POST http://localhost:8080/demo/release');
    expect(text).toContain("curl http://localhost:8080/api/ingest/errors -H 'Authorization: Bearer dsp_of_the_demo'");
    expect(text).not.toContain('5185');
  });

  test.concurrent('production runs the fix only after the release', async ({ expect }) => {
    const versions = createShopVersions();
    const runs = async (place: string) => versions.answer(new Request(`http://127.0.0.1:3596/${place}`)).json();

    expect(await runs('production')).toEqual({ appVersion: '2.4.1' });
    versions.release('production', FIXED_VERSION);
    expect(await runs('production')).toEqual({ appVersion: FIXED_VERSION });
    expect(await runs('staging')).toEqual({ appVersion: '2.4.1' });
    expect(versions.answer(new Request('http://127.0.0.1:3596/other')).status).toBe(404);
  });
});
