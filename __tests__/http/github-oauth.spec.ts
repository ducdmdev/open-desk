import { type AuthDeps, applyBootstrapAdminFromEnv } from '@desk/domain/auth.ts';
import { type AccessPolicy, resolveSession } from '@desk/domain/login.ts';
import { everyProject } from '@desk/domain/project-access.ts';
import { createApp } from '@desk/http/app.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import {
  createGithubOAuthTransport,
  FAKE_GITHUB_CLIENT_ID,
  FAKE_GITHUB_CLIENT_SECRET,
  githubOAuthTransport,
} from '@desk/resources/github-oauth-transport.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { randomUtility } from '@desk/utilities/random.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createFakeGithubOAuth } from '@scripts/fake-github-oauth.ts';
import { createTestDatabase, resolveAuthDeps } from '@tests/foundation.ts';
import type { Temporal } from 'temporal-polyfill';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const FAKE_URL = 'http://localhost:3599';
const SESSION_SECRET = 'session-secret-for-http-spec';
const ORG_OR_LIST: AccessPolicy = { mode: 'org-or-list', org: 'acme', allowedLogins: [] };

type CallInit = RequestInit & { cookie?: string; origin?: string; bearer?: string; forwardedFor?: string };

type Harness = {
  deps: AuthDeps;
  publicUrl: string;
  advance(duration: Temporal.DurationLike): void;
  call(path: string, init?: CallInit): Promise<Response>;
  signIn(login: string, returnTo?: string): Promise<SignIn>;
};

type SignIn = { start: Response; callback: Response; session: string | null };

type HarnessOptions = {
  publicUrl?: string;
  rateLimit?: { limit: number; windowSeconds: number };
  trustForwardedFor?: boolean;
};

function movableClock(base: DateUtility): { clock: DateUtility; advance(duration: Temporal.DurationLike): void } {
  let offset = base.now().since(base.now());
  const now = (): Temporal.Instant => base.now().add(offset);
  return {
    advance: (duration) => {
      offset = offset.add(duration);
    },
    clock: {
      ...base,
      now,
      nowMs: () => now().epochMilliseconds,
      nowIso: () => now().toString(),
      nowDate: () => base.toDate(now()),
    },
  };
}

function setCookies(response: Response): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const header of response.headers.getSetCookie()) {
    const [pair = ''] = header.split(';');
    const name = pair.slice(0, pair.indexOf('='));
    cookies.set(name, header);
  }
  return cookies;
}

function cookieValue(header: string | undefined): string | null {
  if (header === undefined) return null;
  const [pair = ''] = header.split(';');
  const value = pair.slice(pair.indexOf('=') + 1);
  return value === '' ? null : value;
}

async function withServer(options: HarnessOptions, run: (harness: Harness) => Promise<void>): Promise<void> {
  const publicUrl = options.publicUrl ?? 'http://localhost:3600';
  const database = await createTestDatabase('seeded');
  const bootScope = createScope();
  const fake = createFakeGithubOAuth({ random: await bootScope.resolve(randomUtility), org: 'acme' });
  const transport = createGithubOAuthTransport(
    {
      oauthBaseUrl: FAKE_URL,
      apiBaseUrl: FAKE_URL,
      clientId: FAKE_GITHUB_CLIENT_ID,
      clientSecret: FAKE_GITHUB_CLIENT_SECRET,
    },
    async (url, init) => fake.request(url, init),
  );
  const scope = createScope({
    presets: [preset(deskDatabaseUrl, database.url), preset(githubOAuthTransport, transport)],
  });
  try {
    const base = await resolveAuthDeps(scope);
    const time = movableClock(base.clock);
    const deps = { ...base, clock: time.clock };
    await applyBootstrapAdminFromEnv(deps, 'alice');
    const app = createApp({
      ...deps,
      version: 'test',
      publicUrl,
      bootstrapToken: null,
      resolveSession: (cookie) => resolveSession({ ...deps, sessionSecret: SESSION_SECRET }, cookie),
      login: { oauth: await scope.resolve(githubOAuthTransport), access: ORG_OR_LIST, sessionSecret: SESSION_SECRET },
      authRateLimit: options.rateLimit ?? { limit: 1000, windowSeconds: 60 },
      peerAddress: () => '198.51.100.1',
      trustForwardedFor: options.trustForwardedFor ?? false,
      projectAccess: everyProject,
    });
    const call = async (path: string, init: CallInit = {}): Promise<Response> => {
      const { cookie, origin, bearer, forwardedFor, headers, ...rest } = init;
      const merged = new Headers(headers);
      if (cookie !== undefined) merged.set('cookie', cookie);
      if (origin !== undefined) merged.set('origin', origin);
      if (bearer !== undefined) merged.set('authorization', `Bearer ${bearer}`);
      if (forwardedFor !== undefined) merged.set('x-forwarded-for', forwardedFor);
      if (rest.body !== undefined) merged.set('content-type', 'application/json');
      return app.request(path, { ...rest, headers: merged });
    };
    const signIn = async (login: string, returnTo = '/board'): Promise<SignIn> => {
      const start = await call(`/api/auth/github/start?returnTo=${encodeURIComponent(returnTo)}`);
      const authorize = new URL(start.headers.get('location') ?? '');
      const picked = await fake.request(`/login/oauth/authorize/select?${authorize.searchParams}&login=${login}`);
      const callbackUrl = new URL(picked.headers.get('location') ?? '');
      const stateCookie = setCookies(start).get('desk_oauth_state');
      const callback = await call(`${callbackUrl.pathname}${callbackUrl.search}`, {
        cookie: `desk_oauth_state=${cookieValue(stateCookie)}`,
      });
      return { start, callback, session: cookieValue(setCookies(callback).get('desk_session')) };
    };
    await run({ deps, publicUrl, advance: time.advance, call, signIn });
  } finally {
    await scope.dispose();
    await bootScope.dispose();
    await database.dispose();
  }
}

const Me = z.object({
  handle: z.string(),
  role: z.string(),
  via: z.string(),
  githubLogin: z.string().nullable(),
  avatarUrl: z.string().nullable(),
});
const SessionList = z.object({ sessions: z.array(z.object({ id: z.string().nonempty(), handle: z.string() })) });
const CreatedToken = z.object({ plaintext: z.string() });

describe('GET /api/auth/github/start', () => {
  test.concurrent('redirects to the provider with client id, callback, state and an S256 challenge', async () => {
    await withServer({}, async ({ call, publicUrl }) => {
      const response = await call('/api/auth/github/start?returnTo=/board');
      const location = new URL(response.headers.get('location') ?? '');
      const stateCookie = setCookies(response).get('desk_oauth_state') ?? '';

      expect(response.status).toBe(302);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(`${location.origin}${location.pathname}`).toBe(`${FAKE_URL}/login/oauth/authorize`);
      expect(location.searchParams.get('client_id')).toBe(FAKE_GITHUB_CLIENT_ID);
      expect(location.searchParams.get('redirect_uri')).toBe(`${publicUrl}/api/auth/github/callback`);
      expect(location.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(location.searchParams.get('code_challenge_method')).toBe('S256');
      expect(cookieValue(stateCookie)).toBe(location.searchParams.get('state'));
      expect(stateCookie).toMatch(/HttpOnly/);
      expect(stateCookie).toMatch(/SameSite=Lax/);
      expect(stateCookie).toMatch(/Path=\/api\/auth\/github/);
      expect(stateCookie).toMatch(/Max-Age=600/);
    });
  });
});

describe('GET /api/auth/github/callback', () => {
  test.concurrent('signs alice in: session cookie flags, redirect to returnTo, /api/me via session', async () => {
    await withServer({}, async ({ call, signIn }) => {
      const { callback, session } = await signIn('alice', '/board');
      const cookies = setCookies(callback);
      const sessionCookie = cookies.get('desk_session') ?? '';

      const me = await call('/api/me', { cookie: `desk_session=${session}` });

      expect(callback.status).toBe(302);
      expect(callback.headers.get('location')).toBe('/board');
      expect(sessionCookie).toMatch(/HttpOnly/);
      expect(sessionCookie).toMatch(/SameSite=Lax/);
      expect(sessionCookie).toMatch(/Path=\//);
      expect(sessionCookie).toMatch(/Max-Age=2592000/);
      expect(sessionCookie).not.toMatch(/Secure/);
      expect(cookies.get('desk_oauth_state')).toMatch(/Max-Age=0/);
      expect(me.status).toBe(200);
      expect(Me.parse(await me.json())).toEqual({
        handle: 'alice',
        role: 'admin',
        via: 'session',
        githubLogin: 'alice',
        avatarUrl: 'https://avatars.example.test/alice.png',
      });
    });
  });

  test.concurrent('marks the session cookie Secure when the public URL is https', async () => {
    await withServer({ publicUrl: 'https://localhost:3600' }, async ({ signIn }) => {
      const { callback } = await signIn('bob');

      expect(setCookies(callback).get('desk_session')).toMatch(/; Secure/);
    });
  });

  test.concurrent.each([
    ['mallory (not a member)', 'mallory'],
    ['carol (pending membership)', 'carol'],
  ])('refuses %s with /login?error=not-allowed and no session', async (_label, login) => {
    await withServer({}, async ({ call, signIn }) => {
      const { callback, session } = await signIn(login);
      const me = await call('/api/me');

      expect(callback.status).toBe(302);
      expect(callback.headers.get('location')).toBe('/login?error=not-allowed');
      expect(session).toBeNull();
      expect(me.status).toBe(401);
    });
  });

  test.concurrent(
    'two tabs: only the sign-in that was started last is finished, and both reach their goal',
    async () => {
      await withServer({}, async ({ call, signIn }) => {
        const first = await call('/api/auth/github/start?returnTo=%2Ftickets%2FSHOP-1%3Fat%3Dnew');
        const second = await call('/api/auth/github/start?returnTo=%2Fboard');
        const stateOf = (started: Response) => new URL(started.headers.get('location') ?? '').searchParams.get('state');
        const held = `desk_oauth_state=${cookieValue(setCookies(second).get('desk_oauth_state'))}`;

        const late = await call(`/api/auth/github/callback?state=${stateOf(first)}&code=anything`, { cookie: held });
        const again = await signIn('alice', '/tickets/SHOP-1?at=new');

        expect(late.headers.get('location')).toBe('/login?error=state');
        expect(again.callback.headers.get('location')).toBe('/tickets/SHOP-1?at=new');
      });
    },
  );

  test.concurrent('refuses a callback whose state is not bound to this browser', async () => {
    await withServer({}, async ({ call }) => {
      const start = await call('/api/auth/github/start?returnTo=/board');
      const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';

      const noCookie = await call(`/api/auth/github/callback?code=abc&state=${state}`);
      const otherCookie = await call(`/api/auth/github/callback?code=abc&state=${state}`, {
        cookie: 'desk_oauth_state=someone-elses-state',
      });

      expect(noCookie.headers.get('location')).toBe('/login?error=state');
      expect(otherCookie.headers.get('location')).toBe('/login?error=state');
    });
  });

  test.concurrent('maps a provider denial or a bad code to /login?error=provider', async () => {
    await withServer({}, async ({ call }) => {
      const start = await call('/api/auth/github/start');
      const state = new URL(start.headers.get('location') ?? '').searchParams.get('state') ?? '';
      const cookie = `desk_oauth_state=${state}`;

      const denied = await call(`/api/auth/github/callback?error=access_denied&state=${state}`, { cookie });
      const badCode = await call(`/api/auth/github/callback?code=not-issued&state=${state}`, { cookie });

      expect(denied.headers.get('location')).toBe('/login?error=provider');
      expect(badCode.headers.get('location')).toBe('/login?error=provider');
    });
  });

  test.concurrent.each(['https://evil.example/board', '//evil.example/board', '/\\evil.example'])(
    'never redirects off-origin for returnTo=%s',
    async (returnTo) => {
      await withServer({}, async ({ signIn }) => {
        const { callback, session } = await signIn('bob', returnTo);

        expect(session).not.toBeNull();
        expect(callback.headers.get('location')).toBe('/');
      });
    },
  );
});

describe('session-authenticated API calls', () => {
  test.concurrent('a mutating call needs the public Origin; a token can never mint a token', async () => {
    await withServer({}, async ({ call, signIn, publicUrl }) => {
      const { session } = await signIn('bob');
      const cookie = `desk_session=${session}`;
      const body = JSON.stringify({ name: 'laptop', ttlDays: 30 });

      const withOrigin = await call('/api/tokens', { method: 'POST', cookie, origin: publicUrl, body });
      const withoutOrigin = await call('/api/tokens', { method: 'POST', cookie, body });
      const foreignOrigin = await call('/api/tokens', { method: 'POST', cookie, origin: 'https://evil.example', body });
      const { plaintext } = CreatedToken.parse(await withOrigin.json());
      const tokenMintsToken = await call('/api/tokens', { method: 'POST', bearer: plaintext, body });

      expect(withOrigin.status).toBe(201);
      expect(plaintext).toMatch(/^dsk_/);
      expect(withoutOrigin.status).toBe(403);
      expect(foreignOrigin.status).toBe(403);
      expect(tokenMintsToken.status).toBe(403);
    });
  });

  test.concurrent('logout revokes the session and clears the cookie; the old cookie is then refused', async () => {
    await withServer({}, async ({ call, signIn, publicUrl }) => {
      const { session } = await signIn('bob');
      const cookie = `desk_session=${session}`;

      const noOrigin = await call('/api/auth/logout', { method: 'POST', cookie });
      const logout = await call('/api/auth/logout', { method: 'POST', cookie, origin: publicUrl });
      const me = await call('/api/me', { cookie });

      expect(noOrigin.status).toBe(403);
      expect(logout.status).toBe(204);
      expect(setCookies(logout).get('desk_session')).toMatch(/Max-Age=0/);
      expect(me.status).toBe(401);
    });
  });

  test.concurrent('an admin lists and revokes sessions; a member may not', async () => {
    await withServer({}, async ({ call, signIn, publicUrl }) => {
      const alice = `desk_session=${(await signIn('alice')).session}`;
      const bob = `desk_session=${(await signIn('bob')).session}`;

      const asMember = await call('/api/sessions', { cookie: bob });
      const listed = SessionList.parse(await (await call('/api/sessions', { cookie: alice })).json());
      const bobSession = listed.sessions.find((entry) => entry.handle === 'bob')?.id ?? '';
      const revoke = await call(`/api/sessions/${bobSession}`, { method: 'DELETE', cookie: alice, origin: publicUrl });
      const missing = await call('/api/sessions/nope', { method: 'DELETE', cookie: alice, origin: publicUrl });
      const bobAfter = await call('/api/me', { cookie: bob });

      expect(asMember.status).toBe(403);
      expect(listed.sessions.map((entry) => entry.handle).sort()).toEqual(['alice', 'bob']);
      expect(revoke.status).toBe(200);
      expect(missing.status).toBe(404);
      expect(bobAfter.status).toBe(401);
    });
  });
});

describe('rate limit on /api/auth/*', () => {
  test.concurrent('answers 429 with Retry-After past the limit per client, then recovers', async () => {
    const options = { rateLimit: { limit: 2, windowSeconds: 60 }, trustForwardedFor: true };
    await withServer(options, async ({ call, advance }) => {
      const first = await call('/api/auth/github/start', { forwardedFor: '203.0.113.9' });
      const second = await call('/api/auth/github/start', { forwardedFor: '203.0.113.9' });
      const third = await call('/api/auth/github/start', { forwardedFor: '203.0.113.9' });
      const otherClient = await call('/api/auth/github/start', { forwardedFor: '203.0.113.10' });
      const notAuth = await call('/api/me', { forwardedFor: '203.0.113.9' });
      advance({ seconds: 61 });
      const recovered = await call('/api/auth/github/start', { forwardedFor: '203.0.113.9' });

      expect([first.status, second.status]).toEqual([302, 302]);
      expect(third.status).toBe(429);
      expect(Number(third.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(await third.json()).toEqual({ error: 'rate_limited' });
      expect(otherClient.status).toBe(302);
      expect(notAuth.status).toBe(401);
      expect(recovered.status).toBe(302);
    });
  });

  test.concurrent('behind a trusted proxy keys on the last X-Forwarded-For hop, not a client-chosen one', async () => {
    await withServer({ rateLimit: { limit: 1, windowSeconds: 60 }, trustForwardedFor: true }, async ({ call }) => {
      const first = await call('/api/auth/github/start', { forwardedFor: '10.0.0.1, 203.0.113.9' });
      const spoofed = await call('/api/auth/github/start', { forwardedFor: '10.0.0.2, 203.0.113.9' });
      const noHeader = await call('/api/auth/github/start');

      expect(first.status).toBe(302);
      expect(spoofed.status).toBe(429);
      expect(noHeader.status).toBe(302);
    });
  });

  test.concurrent('without a trusted proxy a rotated X-Forwarded-For does not buy a fresh bucket', async () => {
    await withServer({ rateLimit: { limit: 1, windowSeconds: 60 } }, async ({ call }) => {
      const first = await call('/api/auth/github/start', { forwardedFor: '203.0.113.1' });
      const rotated = await call('/api/auth/github/start', { forwardedFor: '203.0.113.2' });

      expect(first.status).toBe(302);
      expect(rotated.status).toBe(429);
    });
  });
});
