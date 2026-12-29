import { apiTokens } from '@desk/database/schemas/api-tokens.ts';
import { oauthClients } from '@desk/database/schemas/oauth-clients.ts';
import { oauthGrants } from '@desk/database/schemas/oauth-grants.ts';
import { sessions } from '@desk/database/schemas/sessions.ts';
import { type AuthDeps, getUser, hashToken, verifyToken } from '@desk/domain/auth.ts';
import { everyProject } from '@desk/domain/project-access.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession, type SessionResolver } from '@desk/http/auth-middleware.ts';
import { errorAttributes } from '@desk/http/errors.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import {
  clockAt,
  createTestDatabase,
  insertErrorSource,
  insertUser,
  mintTokenFor,
  resolveAuthDeps,
} from '@tests/foundation.ts';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'http://localhost:3600';
const BOOTSTRAP_TOKEN = 'bootstrap-secret-for-tests';

type Harness = {
  deps: AuthDeps;
  sessions: Map<string, string>;
  call(path: string, init?: RequestInit & { bearer?: string; cookie?: string; origin?: string }): Promise<Response>;
};

function fakeSessionResolver(deps: AuthDeps, sessions: Map<string, string>): SessionResolver {
  return async (cookieValue) => {
    const userId = sessions.get(cookieValue);
    if (userId === undefined) return null;
    const user = await getUser(deps, userId);
    if (user === null || user.disabled) return null;
    return {
      via: 'session',
      sessionId: cookieValue,
      userId,
      handle: user.handle,
      role: user.role,
      expiresAt: deps.clock.now().add({ hours: 1 }),
    };
  };
}

async function withApp(
  options: { bootstrapToken?: string | null },
  run: (harness: Harness) => Promise<void>,
): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const deps = await resolveAuthDeps(scope);
    const sessions = new Map<string, string>();
    const app = createApp({
      login: UNUSED_LOGIN,
      ...deps,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: options.bootstrapToken ?? null,
      resolveSession: fakeSessionResolver(deps, sessions),
      projectAccess: everyProject,
    });
    await run({
      deps,
      sessions,
      call: async (path, init = {}) => {
        const { bearer, cookie, origin, headers, ...rest } = init;
        const merged = new Headers(headers);
        if (bearer !== undefined) merged.set('authorization', `Bearer ${bearer}`);
        if (cookie !== undefined) merged.set('cookie', `desk_session=${cookie}`);
        if (origin !== undefined) merged.set('origin', origin);
        if (rest.body !== undefined) merged.set('content-type', 'application/json');
        return app.request(path, { ...rest, headers: merged });
      },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

const json = (value: unknown): string => JSON.stringify(value);

const CreatedToken = z.object({
  plaintext: z.string().nonempty(),
  token: z.object({ id: z.string().nonempty(), prefix: z.string().nonempty(), errorSourceId: z.string().nullish() }),
});

const TokenList = z.object({ tokens: z.array(z.object({ id: z.string().nonempty() })) });

const SeenUsers = z.object({
  users: z.array(
    z.object({
      handle: z.string(),
      lastSeenAt: z.string().nullable(),
      lastBrowserAt: z.string().nullable(),
      lastClientAt: z.string().nullable(),
      lastClientName: z.string().nullable(),
      lastClientSignIn: z.boolean(),
    }),
  ),
});

describe('principal middleware', () => {
  test.concurrent('rejects requests without credentials with 401 and a Bearer challenge', async () => {
    await withApp({}, async ({ call }) => {
      const me = await call('/api/me');
      const usersList = await call('/api/users');
      const tokens = await call('/api/tokens');

      expect(me.status).toBe(401);
      expect(me.headers.get('www-authenticate')).toBe('Bearer');
      expect(await me.json()).toEqual({ error: 'unauthenticated' });
      expect(usersList.status).toBe(401);
      expect(tokens.status).toBe(401);
    });
  });

  test.concurrent('rejects unknown, malformed and non-bearer credentials as invalid_token', async () => {
    await withApp({}, async ({ call }) => {
      const unknown = await call('/api/me', { bearer: `dsk_${'A'.repeat(43)}` });
      const basic = await call('/api/me', { headers: { authorization: 'Basic YWxpY2U6cHc=' } });

      expect(unknown.status).toBe(401);
      expect(unknown.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
      expect(basic.status).toBe(401);
    });
  });

  test.concurrent('a valid token reaches /api/me; an expired one is refused', async () => {
    await withApp({}, async ({ deps, call }) => {
      const aliceId = await insertUser(deps, { login: 'alice', role: 'admin' });
      const valid = await mintTokenFor(deps, aliceId);
      const longAgo = clockAt(deps.clock, deps.clock.now().subtract({ hours: 24 * 3 }));
      const expired = await mintTokenFor({ ...deps, clock: longAgo }, aliceId, { ttlDays: 2 });

      const ok = await call('/api/me', { bearer: valid });
      const refused = await call('/api/me', { bearer: expired });

      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ id: aliceId, handle: 'alice', role: 'admin', via: 'token' });
      expect(refused.status).toBe(401);
    });
  });

  test.concurrent('a revoked token fails on the very next request', async () => {
    await withApp({}, async ({ deps, call }) => {
      const bobId = await insertUser(deps, { login: 'bob', role: 'member' });
      const token = await mintTokenFor(deps, bobId);
      const listed = TokenList.parse(await (await call('/api/tokens', { bearer: token })).json());
      const tokenId = listed.tokens[0]?.id ?? '';

      const revoke = await call(`/api/tokens/${tokenId}`, { method: 'DELETE', bearer: token });
      const after = await call('/api/me', { bearer: token });

      expect(revoke.status).toBe(200);
      expect(after.status).toBe(401);
    });
  });

  test.concurrent('a session principal must send the public Origin on mutating requests', async () => {
    await withApp({}, async ({ deps, sessions, call }) => {
      const aliceId = await insertUser(deps, { login: 'alice', role: 'admin' });
      sessions.set('alice-session', aliceId);
      const body = json({ name: 'laptop', ttlDays: 30 });

      const missing = await call('/api/tokens', { method: 'POST', cookie: 'alice-session', body });
      const foreign = await call('/api/tokens', {
        method: 'POST',
        cookie: 'alice-session',
        origin: 'https://evil.example',
        body,
      });
      const read = await call('/api/tokens', { cookie: 'alice-session' });

      expect(missing.status).toBe(403);
      expect(await missing.json()).toEqual({ error: 'origin_mismatch' });
      expect(foreign.status).toBe(403);
      expect(read.status).toBe(200);
    });
  });
});

describe('role guards', () => {
  test.concurrent('admin-only routes answer 403 to members and collectors, 200 to admins', async () => {
    await withApp({}, async ({ deps, call }) => {
      const adminId = await insertUser(deps, { login: 'alice', role: 'admin' });
      const memberId = await insertUser(deps, { login: 'bob', role: 'member' });
      const errorSourceId = await insertErrorSource(deps, 'staging');
      const collectorId = await insertUser(deps, { login: 'collector-staging', role: 'collector' });
      const admin = await mintTokenFor(deps, adminId);
      const member = await mintTokenFor(deps, memberId);
      const collector = await mintTokenFor(deps, collectorId, { errorSourceId });

      const asMember = await call('/api/users', { bearer: member });
      const asCollector = await call('/api/users', { bearer: collector });
      const collectorTokens = await call('/api/tokens', { bearer: collector });
      const collectorMe = await call('/api/me', { bearer: collector });
      const asAdmin = await call('/api/users', { bearer: admin });

      expect(asMember.status).toBe(403);
      expect(await asMember.json()).toEqual({ error: 'forbidden' });
      expect(asCollector.status).toBe(403);
      expect(collectorTokens.status).toBe(403);
      expect(await collectorMe.json()).toMatchObject({ role: 'collector', errorSourceId });
      expect(asAdmin.status).toBe(200);
      expect(await asAdmin.json()).toMatchObject({
        users: expect.arrayContaining([expect.objectContaining({ id: memberId })]),
      });
    });
  });
});

describe('POST /api/auth/bootstrap', () => {
  test.concurrent('promotes the login once; the second call is 409', async () => {
    await withApp({ bootstrapToken: BOOTSTRAP_TOKEN }, async ({ deps, call }) => {
      const wrong = await call('/api/auth/bootstrap', {
        method: 'POST',
        body: json({ bootstrapToken: 'nope', githubLogin: 'alice' }),
      });
      const first = await call('/api/auth/bootstrap', {
        method: 'POST',
        body: json({ bootstrapToken: BOOTSTRAP_TOKEN, githubLogin: 'alice' }),
      });
      const second = await call('/api/auth/bootstrap', {
        method: 'POST',
        body: json({ bootstrapToken: BOOTSTRAP_TOKEN, githubLogin: 'mallory' }),
      });

      expect(wrong.status).toBe(403);
      expect(first.status).toBe(201);
      const created = z
        .object({ id: z.string().nonempty(), handle: z.string(), role: z.string() })
        .parse(await first.json());
      expect(created).toMatchObject({ handle: 'alice', role: 'admin' });
      expect(second.status).toBe(409);
      expect(await second.json()).toEqual({ error: 'bootstrap_used' });
      const me = await call('/api/me', { bearer: await mintTokenFor(deps, created.id) });
      expect(await me.json()).toMatchObject({ handle: 'alice', role: 'admin', via: 'token' });
    });
  });

  test.concurrent('is 404 when no bootstrap token is configured', async () => {
    await withApp({ bootstrapToken: null }, async ({ call }) => {
      const response = await call('/api/auth/bootstrap', {
        method: 'POST',
        body: json({ bootstrapToken: BOOTSTRAP_TOKEN, githubLogin: 'alice' }),
      });

      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'bootstrap_disabled' });
    });
  });
});

describe('/api/tokens', () => {
  test.concurrent('a token cannot mint a token', async () => {
    await withApp({}, async ({ deps, call }) => {
      const adminId = await insertUser(deps, { login: 'alice', role: 'admin' });
      const token = await mintTokenFor(deps, adminId);

      const response = await call('/api/tokens', {
        method: 'POST',
        bearer: token,
        origin: PUBLIC_URL,
        body: json({ name: 'laptop', ttlDays: 30 }),
      });

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'session_required' });
    });
  });

  test.concurrent('a session mints a token shown once; only its hash is stored', async () => {
    await withApp({}, async ({ deps, sessions, call }) => {
      const bobId = await insertUser(deps, { login: 'bob', role: 'member' });
      sessions.set('bob-session', bobId);

      const response = await call('/api/tokens', {
        method: 'POST',
        cookie: 'bob-session',
        origin: PUBLIC_URL,
        body: json({ name: 'laptop', ttlDays: 30 }),
      });

      expect(response.status).toBe(201);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const created = CreatedToken.parse(await response.json());
      expect(created.plaintext).toMatch(/^dsk_/);
      const rows = await deps.db.execute<Record<string, unknown>>(sql`select * from api_tokens`);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.token_hash).toBe(hashToken(created.plaintext));
      expect(JSON.stringify(rows)).not.toContain(created.plaintext.slice(8));
      const listed = await call('/api/tokens', { cookie: 'bob-session' });
      expect(JSON.stringify(await listed.json())).not.toContain(created.plaintext.slice(8));
      const me = await call('/api/me', { bearer: created.plaintext });
      expect(await me.json()).toMatchObject({ handle: 'bob', role: 'member', via: 'token' });
    });
  });

  test.concurrent('a member cannot mint an admin or collector token', async () => {
    await withApp({}, async ({ deps, sessions, call }) => {
      const bobId = await insertUser(deps, { login: 'bob', role: 'member' });
      await insertErrorSource(deps, 'staging');
      sessions.set('bob-session', bobId);
      const post = (body: unknown) =>
        call('/api/tokens', { method: 'POST', cookie: 'bob-session', origin: PUBLIC_URL, body: json(body) });

      const admin = await post({ name: 'x', ttlDays: 30, scopes: ['admin'] });
      const collector = await post({ name: 'x', ttlDays: 30, scopes: ['collector'], errorSourceKey: 'staging' });
      const tooLong = await post({ name: 'x', ttlDays: 366 });

      expect(admin.status).toBe(403);
      expect(await admin.json()).toEqual({ error: 'scope_exceeds_role' });
      expect(collector.status).toBe(403);
      expect(tooLong.status).toBe(400);
    });
  });

  test.concurrent('an admin mints a collector token bound to an existing error source', async () => {
    await withApp({}, async ({ deps, sessions, call }) => {
      const adminId = await insertUser(deps, { login: 'alice', role: 'admin' });
      const errorSourceId = await insertErrorSource(deps, 'staging');
      sessions.set('alice-session', adminId);
      const post = (body: unknown) =>
        call('/api/tokens', { method: 'POST', cookie: 'alice-session', origin: PUBLIC_URL, body: json(body) });

      const missingKey = await post({ name: 'collector', ttlDays: 90, scopes: ['collector'] });
      const unknown = await post({ name: 'collector', ttlDays: 90, scopes: ['collector'], errorSourceKey: 'nowhere' });
      const ok = await post({ name: 'collector', ttlDays: 90, scopes: ['collector'], errorSourceKey: 'staging' });

      expect(missingKey.status).toBe(400);
      expect(unknown.status).toBe(404);
      expect(ok.status).toBe(201);
      const created = CreatedToken.parse(await ok.json());
      expect(created.token.errorSourceId).toBe(errorSourceId);
      const me = await call('/api/me', { bearer: created.plaintext });
      expect(await me.json()).toMatchObject({ handle: 'collector-staging', role: 'collector', errorSourceId });
      const listed = await call('/api/tokens', { cookie: 'alice-session' });
      expect(await listed.json()).toMatchObject({ tokens: [expect.objectContaining({ id: created.token.id })] });
    });
  });

  test.concurrent("a member cannot revoke someone else's token", async () => {
    await withApp({}, async ({ deps, call }) => {
      const aliceId = await insertUser(deps, { login: 'alice', role: 'admin' });
      const bobId = await insertUser(deps, { login: 'bob', role: 'member' });
      const aliceToken = await mintTokenFor(deps, aliceId);
      const bobToken = await mintTokenFor(deps, bobId);
      const aliceList = TokenList.parse(await (await call('/api/tokens', { bearer: aliceToken })).json());

      const response = await call(`/api/tokens/${aliceList.tokens[0]?.id ?? ''}`, {
        method: 'DELETE',
        bearer: bobToken,
      });

      expect(response.status).toBe(404);
      expect((await call('/api/me', { bearer: aliceToken })).status).toBe(200);
    });
  });
});

describe('/api/users', () => {
  test.concurrent('an admin disables a user, which kills their tokens; the last admin is protected', async () => {
    await withApp({}, async ({ deps, call }) => {
      const adminId = await insertUser(deps, { login: 'alice', role: 'admin' });
      const bobId = await insertUser(deps, { login: 'bob', role: 'member' });
      const admin = await mintTokenFor(deps, adminId);
      const bob = await mintTokenFor(deps, bobId);

      const disable = await call(`/api/users/${bobId}`, {
        method: 'PATCH',
        bearer: admin,
        body: json({ disabled: true }),
      });
      const selfDemote = await call(`/api/users/${adminId}`, {
        method: 'PATCH',
        bearer: admin,
        body: json({ role: 'member' }),
      });
      const empty = await call(`/api/users/${bobId}`, { method: 'PATCH', bearer: admin, body: json({}) });
      const toCollector = await call(`/api/users/${bobId}`, {
        method: 'PATCH',
        bearer: admin,
        body: json({ role: 'collector' }),
      });

      expect(disable.status).toBe(200);
      expect(await disable.json()).toMatchObject({ user: { id: bobId, disabled: true } });
      expect((await call('/api/me', { bearer: bob })).status).toBe(401);
      expect(selfDemote.status).toBe(409);
      expect(await selfDemote.json()).toEqual({ error: 'last_admin' });
      expect(empty.status).toBe(400);
      expect(toCollector.status).toBe(400);
    });
  });

  test.concurrent('only an admin puts an account in the team, which /api/me then reports', async () => {
    await withApp({}, async ({ deps, call }) => {
      const adminId = await insertUser(deps, { login: 'alice', role: 'admin' });
      const bobId = await insertUser(deps, { login: 'bob', role: 'member' });
      const collectorId = await insertUser(deps, { login: 'collector-dev', role: 'collector' });
      const admin = await mintTokenFor(deps, adminId);
      const bob = await mintTokenFor(deps, bobId);
      const mark = (userId: string, bearer: string) =>
        call(`/api/users/${userId}`, { method: 'PATCH', bearer, body: json({ internalTeam: true }) });
      const seenByBob = async () => (await call('/api/me', { bearer: bob })).json();

      const before = await seenByBob();
      const byMember = await mark(bobId, bob);
      const collector = await mark(collectorId, admin);
      const byAdmin = await mark(bobId, admin);

      expect(before).toMatchObject({ githubVisible: false });
      expect(byMember.status).toBe(403);
      expect(await collector.json()).toEqual({ error: 'collector_user' });
      expect(await byAdmin.json()).toMatchObject({ user: { id: bobId, internalTeam: true } });
      expect(await seenByBob()).toMatchObject({ githubVisible: true });
    });
  });

  test.concurrent('the list says when a browser and a client were last used, and which client', async () => {
    await withApp({}, async ({ deps, call }) => {
      const adminId = await insertUser(deps, { login: 'alice', role: 'admin' });
      const bobId = await insertUser(deps, { login: 'bob', role: 'member' });
      await insertUser(deps, { login: 'carol', role: 'member' });
      const admin = await mintTokenFor(deps, adminId);
      const at = (day: number) => new Date(`2026-03-${String(day).padStart(2, '0')}T10:00:00.000Z`);
      for (const [name, used] of [
        ['Claude Code', at(5)],
        ['Cursor', at(12)],
        ['bob laptop', at(8)],
        ['never used', null],
      ] as const) {
        await mintTokenFor(deps, bobId, { name });
        await deps.db.update(apiTokens).set({ lastUsedAt: used }).where(eq(apiTokens.name, name));
      }
      await deps.db
        .update(apiTokens)
        .set({ deletedAt: at(13), revokedAt: at(13) })
        .where(eq(apiTokens.name, 'Cursor'));
      await deps.db.insert(oauthClients).values({
        id: 'client-cursor',
        name: 'Cursor',
        redirectUris: ['http://127.0.0.1/callback'],
        createdAt: at(1),
        createdBy: 'test',
      });
      await deps.db.insert(oauthGrants).values({
        id: 'grant-cursor',
        clientId: 'client-cursor',
        userId: bobId,
        role: 'member',
        expiresAt: at(28),
        absoluteExpiresAt: at(28),
        createdAt: at(1),
        createdBy: bobId,
      });
      await deps.db.update(apiTokens).set({ oauthGrantId: 'grant-cursor' }).where(eq(apiTokens.name, 'Cursor'));
      for (const [id, seen] of [
        ['session-1', at(2)],
        ['session-2', at(20)],
      ] as const) {
        await deps.db.insert(sessions).values({
          id,
          userId: bobId,
          secretHash: id,
          lastSeenAt: seen,
          expiresAt: at(28),
          absoluteExpiresAt: at(28),
          createdAt: at(1),
          createdBy: bobId,
        });
      }

      const listed = await call('/api/users', { bearer: admin });
      const { users: people } = SeenUsers.parse(await listed.json());
      const of = (handle: string) => people.find((person) => person.handle === handle);

      expect(of('bob')).toEqual({
        handle: 'bob',
        lastSeenAt: '2026-03-20T10:00:00Z',
        lastBrowserAt: '2026-03-20T10:00:00Z',
        lastClientAt: '2026-03-12T10:00:00Z',
        lastClientName: 'Cursor',
        lastClientSignIn: true,
      });
      expect(of('alice')).toMatchObject({ lastBrowserAt: null, lastClientName: 'test token', lastClientSignIn: false });
      expect(of('alice')?.lastSeenAt).toBe(of('alice')?.lastClientAt);
      expect(of('carol')).toEqual({
        handle: 'carol',
        lastSeenAt: null,
        lastBrowserAt: null,
        lastClientAt: null,
        lastClientName: null,
        lastClientSignIn: false,
      });
    });
  });
});

describe('POST /api/users', () => {
  test.concurrent(
    'an admin invites a GitHub login; a repeat, a bad login, a deleted login and a member are refused',
    async () => {
      await withApp({}, async ({ deps, call }) => {
        const adminId = await insertUser(deps, { login: 'alice', role: 'admin' });
        const bobId = await insertUser(deps, { login: 'bob', role: 'member' });
        const goneId = await insertUser(deps, { login: 'gone', role: 'member' });
        await deps.db.execute(sql`update users set deleted_at = now(), deleted_by = 'test' where id = ${goneId}`);
        const admin = await mintTokenFor(deps, adminId);
        const bob = await mintTokenFor(deps, bobId);
        const invite = (bearer: string, body: unknown) =>
          call('/api/users', { method: 'POST', bearer, body: json(body) });

        const created = await invite(admin, { githubLogin: 'Outsider' });
        const repeat = await invite(admin, { githubLogin: 'outsider', role: 'admin' });
        const existing = await invite(admin, { githubLogin: 'bob', role: 'admin' });
        const invalid = await invite(admin, { githubLogin: '-bad-' });
        const deleted = await invite(admin, { githubLogin: 'gone' });
        const asMember = await invite(bob, { githubLogin: 'someone' });
        const customer = await invite(admin, { githubLogin: 'customer', internalTeam: false });

        expect(created.status).toBe(201);
        expect(await created.json()).toMatchObject({
          created: true,
          user: {
            handle: 'Outsider',
            githubLogin: 'Outsider',
            role: 'member',
            invitedAt: expect.any(String),
            internalTeam: true,
          },
        });
        expect(await customer.json()).toMatchObject({ user: { handle: 'customer', internalTeam: false } });
        expect(repeat.status).toBe(409);
        expect(await repeat.json()).toMatchObject({ error: 'already_invited', user: { role: 'member' } });
        expect(existing.status).toBe(200);
        expect(await existing.json()).toMatchObject({ created: false, user: { id: bobId, role: 'admin' } });
        expect(invalid.status).toBe(400);
        expect(await invalid.json()).toEqual({ error: 'invalid_login' });
        expect(deleted.status).toBe(409);
        expect(await deleted.json()).toEqual({ error: 'login_taken' });
        expect(asMember.status).toBe(403);
      });
    },
  );
});

describe('POST /api/users for somebody the desk already knows', () => {
  test.concurrent('raises the role and refuses a locked out person with the user', async () => {
    await withApp({}, async ({ deps, call }) => {
      const adminId = await insertUser(deps, { login: 'alice', role: 'admin' });
      const bobId = await insertUser(deps, { login: 'bob', role: 'member' });
      const carolId = await insertUser(deps, { login: 'carol', role: 'member', disabled: true });
      const admin = await mintTokenFor(deps, adminId);
      const invite = (body: unknown) => call('/api/users', { method: 'POST', bearer: admin, body: json(body) });

      const raised = await invite({ githubLogin: 'bob', role: 'admin' });
      const lockedOut = await invite({ githubLogin: 'carol', role: 'admin' });

      expect(raised.status).toBe(200);
      expect(await raised.json()).toMatchObject({ created: false, user: { id: bobId, role: 'admin' } });
      expect(lockedOut.status).toBe(409);
      expect(await lockedOut.json()).toMatchObject({
        error: 'user_locked_out',
        user: { id: carolId, role: 'member', disabled: true, invitedAt: null },
      });
    });
  });

  test.concurrent('says of somebody who has been here that they are, and changes nothing', async () => {
    await withApp({}, async ({ deps, call }) => {
      const adminId = await insertUser(deps, { login: 'alice', role: 'admin' });
      const bobId = await insertUser(deps, { login: 'bob', role: 'member', verified: true });
      const admin = await mintTokenFor(deps, adminId);

      const again = await call('/api/users', {
        method: 'POST',
        bearer: admin,
        body: json({ githubLogin: 'bob', role: 'admin' }),
      });

      expect(again.status).toBe(200);
      expect(await again.json()).toMatchObject({
        created: false,
        here: true,
        user: { id: bobId, role: 'member', invitedAt: null },
      });
    });
  });
});

describe('error handling', () => {
  test.concurrent('a failing query answers 500 without echoing or describing the token hash', async () => {
    const database = await createTestDatabase('empty');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const deps = await resolveAuthDeps(scope);
      const app = createApp({
        login: UNUSED_LOGIN,
        ...deps,
        version: 'test',
        publicUrl: PUBLIC_URL,
        bootstrapToken: null,
        resolveSession: noSession,
        projectAccess: everyProject,
      });
      const token = `dsk_${'B'.repeat(43)}`;
      const raw = await verifyToken(deps, token).then(
        () => null,
        (error: unknown) => error,
      );

      const response = await app.request('/api/me', { headers: { authorization: `Bearer ${token}` } });

      expect(String(raw)).toContain(hashToken(token));
      expect(JSON.stringify(errorAttributes(raw))).not.toContain(hashToken(token));
      expect(errorAttributes(raw)).toMatchObject({ code: '42P01' });
      expect(response.status).toBe(500);
      expect(await response.text()).toBe(json({ error: 'internal_error' }));
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });
});
