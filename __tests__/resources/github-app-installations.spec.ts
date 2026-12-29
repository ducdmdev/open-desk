import { createGithubAppTransports, type GithubAppTransports } from '@desk/resources/github-app-transport.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { createScope } from '@pumped-fn/lite';
import { createFakeGithubApi, type FakeGithubApi } from '@tests/fixtures/fake-github-api.ts';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { Temporal } from 'temporal-polyfill';
import { describe, expect, test } from 'vitest';

const START = Temporal.Instant.from('2026-11-13T10:00:00Z');
const BASE = 'http://fake-github.test';
const SHOP = { owner: 'acme', name: 'shop' };
const KIOSK = { owner: 'acme', name: 'kiosk' };
const PORTAL = { owner: 'umbrella', name: 'portal' };
const MINUTE_MS = 60_000;
const INSTALL_URL = 'https://github.com/apps/desk-fake/installations/new';

type World = { fake: FakeGithubApi; clock: MutableClock; transports: GithubAppTransports };

async function world(): Promise<World> {
  const scope = createScope();
  const base = await scope.resolve(dateUtility);
  await scope.dispose();
  const clock = mutableClock(base, START);
  const fake = createFakeGithubApi(clock, { repos: ['acme/kiosk', 'umbrella/portal'] });
  const transports = createGithubAppTransports(
    { apiBaseUrl: BASE, appId: '1', privateKey: fake.privateKeyPem },
    (url, init) => fake.request(url, init),
    clock,
  );
  return { fake, clock, transports };
}

function read(w: World, repo: { owner: string; name: string }) {
  return w.transports.forRepo(repo).listIssues({ state: 'open', since: null, page: 1, etag: null });
}

function lookups(w: World): string[] {
  return w.fake.calls.filter((call) => call.path.endsWith('/installation')).map((call) => call.path);
}

function mints(w: World): string[] {
  return w.fake.calls.filter((call) => call.path.endsWith('/access_tokens')).map((call) => call.path);
}

describe('installations of the GitHub App', () => {
  test.concurrent('the installation is looked up once per owner and each owner gets its own token', async () => {
    const w = await world();

    for (const repo of [SHOP, KIOSK, PORTAL, SHOP, PORTAL]) expect((await read(w, repo)).status).toBe('ok');

    expect(lookups(w)).toEqual(['/repos/acme/shop/installation', '/repos/umbrella/portal/installation']);
    expect(mints(w)).toEqual(['/app/installations/1/access_tokens', '/app/installations/2/access_tokens']);
    expect(w.fake.foreignTokenCalls).toEqual([]);
  });

  test.concurrent(
    'a missing installation is remembered for 5 minutes without a request, then found after the install',
    async () => {
      const w = await world();
      w.fake.uninstall('umbrella');

      expect(await read(w, PORTAL)).toEqual({ status: 'http_error', code: 403 });
      expect(w.transports.statusOf(PORTAL)).toEqual({
        state: 'app_not_installed',
        lastReadAt: null,
        installUrl: INSTALL_URL,
      });
      const asked = w.fake.calls.length;

      w.clock.advance(4 * MINUTE_MS);
      expect(await read(w, PORTAL)).toEqual({ status: 'http_error', code: 403 });
      expect(w.transports.paused(PORTAL)).toBe(true);
      expect(w.fake.calls).toHaveLength(asked);

      w.fake.install('umbrella');
      w.clock.advance(MINUTE_MS);
      expect(w.transports.paused(PORTAL)).toBe(false);
      expect((await read(w, PORTAL)).status).toBe('ok');
      expect(w.transports.statusOf(PORTAL)).toEqual({
        state: 'connected',
        lastReadAt: w.clock.nowIso(),
        installUrl: null,
      });
    },
  );

  test.concurrent('a token answer 404 drops the cached installation once and looks the new one up', async () => {
    const w = await world();
    expect((await read(w, PORTAL)).status).toBe('ok');
    w.fake.uninstall('umbrella');
    w.fake.install('umbrella');

    expect((await read(w, PORTAL)).status).toBe('ok');

    expect(mints(w)).toEqual([
      '/app/installations/2/access_tokens',
      '/app/installations/2/access_tokens',
      '/app/installations/3/access_tokens',
    ]);
    expect(lookups(w)).toHaveLength(2);
  });

  test.concurrent('a removed installation turns into app_not_installed on the next read', async () => {
    const w = await world();
    await read(w, PORTAL);
    w.fake.uninstall('umbrella');

    expect(await read(w, PORTAL)).toEqual({ status: 'http_error', code: 403 });
    expect(w.transports.statusOf(PORTAL).state).toBe('app_not_installed');
  });

  test.concurrent('a repository left out of an installation is not installed, its sibling stays read', async () => {
    const w = await world();
    w.fake.uninstall('acme/kiosk');

    expect((await read(w, SHOP)).status).toBe('ok');
    expect(await read(w, KIOSK)).toEqual({ status: 'http_error', code: 404 });

    expect(w.transports.statusOf(KIOSK).state).toBe('app_not_installed');
    expect(w.transports.statusOf(SHOP).state).toBe('connected');
    expect(w.transports.paused(KIOSK)).toBe(true);
    expect(w.transports.paused(SHOP)).toBe(false);
  });

  test.concurrent('a repository GitHub answers 404 for while the App is installed is not_found', async () => {
    const w = await world();
    w.fake.failWith(404, { match: 'GET /repos/acme/shop/issues' });

    expect(await read(w, SHOP)).toEqual({ status: 'http_error', code: 404 });

    expect(w.transports.statusOf(SHOP)).toEqual({ state: 'not_found', lastReadAt: null, installUrl: INSTALL_URL });
    expect((await read(w, SHOP)).status).toBe('ok');
    expect(w.transports.statusOf(SHOP).state).toBe('connected');
  });

  test.concurrent('a refused read names the missing permission until that read works again', async () => {
    const w = await world();
    w.fake.failWith(403, {
      headers: { 'x-accepted-github-permissions': 'pull_requests=read' },
      match: 'GET /repos/acme/shop/pulls',
    });
    expect((await w.transports.forRepo(SHOP).listPulls({ state: 'open', page: 1, etag: null })).status).toBe(
      'http_error',
    );
    expect((await read(w, SHOP)).status).toBe('ok');

    expect(w.transports.statusOf(SHOP)).toEqual({
      state: 'permission_missing',
      permissions: ['pull_requests'],
      lastReadAt: w.clock.nowIso(),
      installUrl: null,
    });

    await w.transports.forRepo(SHOP).listPulls({ state: 'open', page: 1, etag: null });
    expect(w.transports.statusOf(SHOP).state).toBe('connected');
  });

  test.concurrent('a rate limit holds back the repositories of one owner only, and says until when', async () => {
    const w = await world();
    await read(w, SHOP);
    await read(w, PORTAL);
    w.fake.rateLimitOwner('acme', 90);

    expect(await read(w, SHOP)).toEqual({ status: 'rate_limited', retryAfterMs: 90_000 });
    const asked = w.fake.calls.length;
    expect(await read(w, KIOSK)).toEqual({ status: 'rate_limited', retryAfterMs: 90_000 });
    expect(w.fake.calls).toHaveLength(asked);
    expect([w.transports.paused(SHOP), w.transports.paused(PORTAL)]).toEqual([true, false]);
    expect(w.transports.statusOf(SHOP)).toEqual({
      state: 'rate_limited',
      until: w.clock.now().add({ milliseconds: 90_000 }).toString(),
      lastReadAt: START.toString(),
      installUrl: null,
    });
    expect((await read(w, PORTAL)).status).toBe('ok');

    w.fake.rateLimitOwner('acme', null);
    w.clock.advance(90_000);
    expect((await read(w, SHOP)).status).toBe('ok');
    expect(w.transports.statusOf(SHOP).state).toBe('connected');
  });

  test.concurrent('a repository that was never asked for is not_read_yet', async () => {
    const w = await world();

    expect(w.transports.statusOf(SHOP)).toEqual({ state: 'not_read_yet', lastReadAt: null, installUrl: null });
  });
});
