import { createHash } from 'node:crypto';
import { oauthStates } from '@desk/database/schemas/oauth-states.ts';
import { sessions } from '@desk/database/schemas/sessions.ts';
import { users } from '@desk/database/schemas/users.ts';
import { inviteUser } from '@desk/domain/auth.ts';
import {
  type AccessPolicy,
  completeLogin,
  type LoginDeps,
  type LoginResult,
  listSessions,
  resolveSession,
  revokeSession,
  sanitizeReturnTo,
  startLogin,
} from '@desk/domain/login.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import {
  type GithubOAuthResult,
  type GithubOAuthTransport,
  type GithubUser,
  githubOAuthTransport,
} from '@desk/resources/github-oauth-transport.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { clockAt, createTestDatabase, resolveAuthDeps } from '@tests/foundation.ts';
import { eq, sql } from 'drizzle-orm';
import type { Temporal } from 'temporal-polyfill';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'http://localhost:3600';
const SESSION_SECRET = 'session-secret-for-login-spec';
const ORG_ONLY: AccessPolicy = { mode: 'org', org: 'acme', allowedLogins: [] };

type Persona = { id: number; login: string; membership: 'active' | 'pending' | null };

const PERSONAS: readonly Persona[] = [
  { id: 1001, login: 'alice', membership: 'active' },
  { id: 1002, login: 'bob', membership: 'active' },
  { id: 1003, login: 'mallory', membership: null },
  { id: 1004, login: 'carol', membership: 'pending' },
  { id: 1005, login: 'dave', membership: 'active' },
];

type Scripted = GithubOAuthTransport & {
  exchanges: { code: string; codeVerifier: string; redirectUri: string }[];
  failExchange: boolean;
  failMembership: boolean;
};

function scriptedTransport(): Scripted {
  const tokens = new Map<string, Persona>();
  let issued = 0;
  const transport: Scripted = {
    exchanges: [],
    failExchange: false,
    failMembership: false,
    authorizeUrl: ({ state, codeChallenge, redirectUri }) =>
      `https://github.test/login/oauth/authorize?${new URLSearchParams({
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        redirect_uri: redirectUri,
      })}`,
    exchangeCode: async (input) => {
      transport.exchanges.push(input);
      if (transport.failExchange) return { status: 'error', code: 'oauth_refused', httpStatus: 200 };
      const persona = PERSONAS.find((candidate) => `code-${candidate.login}` === input.code);
      if (persona === undefined) return { status: 'error', code: 'oauth_refused', httpStatus: 200 };
      issued += 1;
      const accessToken = `ghu_scripted_${persona.login}_${issued}`;
      tokens.set(accessToken, persona);
      return { status: 'ok', data: { accessToken, expiresIn: 28800 } };
    },
    getUser: async (accessToken): Promise<GithubOAuthResult<GithubUser>> => {
      const persona = tokens.get(accessToken);
      if (persona === undefined) return { status: 'error', code: 'http_error', httpStatus: 401 };
      return {
        status: 'ok',
        data: {
          id: persona.id,
          login: persona.login,
          name: `${persona.login} name`,
          avatarUrl: `https://avatars.test/${persona.login}.png`,
          email: null,
        },
      };
    },
    getOrgMembership: async (accessToken, org) => {
      if (transport.failMembership) return { status: 'error', code: 'http_error', httpStatus: 403 };
      const persona = tokens.get(accessToken);
      if (persona === undefined) return { status: 'error', code: 'http_error', httpStatus: 401 };
      if (org !== 'acme' || persona.membership === null) return { status: 'ok', data: null };
      return { status: 'ok', data: { state: persona.membership } };
    },
  };
  return transport;
}

type Harness = {
  deps: LoginDeps;
  transport: Scripted;
  at(instant: Temporal.Instant): LoginDeps;
  login(login: string, deps?: LoginDeps): Promise<LoginResult>;
};

async function withLogin(access: AccessPolicy, run: (harness: Harness) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const transport = scriptedTransport();
  const scope = createScope({
    presets: [preset(deskDatabaseUrl, database.url), preset(githubOAuthTransport, transport)],
  });
  try {
    const authDeps = await resolveAuthDeps(scope);
    const oauth = await scope.resolve(githubOAuthTransport);
    const deps: LoginDeps = { ...authDeps, oauth, access, publicUrl: PUBLIC_URL, sessionSecret: SESSION_SECRET };
    await run({
      deps,
      transport,
      at: (instant) => ({ ...deps, clock: clockAt(authDeps.clock, instant) }),
      login: async (login, override = deps) => {
        const started = await startLogin(override, { returnTo: '/board' });
        return completeLogin(override, {
          state: started.state,
          expectedState: started.state,
          code: `code-${login}`,
          userAgent: 'vitest',
        });
      },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

function sessionOf(result: LoginResult) {
  if (result.status !== 'ok') throw new Error(`expected a session, got refusal ${result.reason}`);
  return result.session;
}

const SessionHashRow = z.object({ secretHash: z.string() });

describe('startLogin', () => {
  test.concurrent('stores a hashed state with the PKCE verifier and redirects with its S256 challenge', async () => {
    await withLogin(ORG_ONLY, async ({ deps }) => {
      const started = await startLogin(deps, { returnTo: '/board?view=mine' });
      const redirect = new URL(started.redirect);
      const [row] = await deps.db.select().from(oauthStates).where(eq(oauthStates.id, started.stateRow.id));

      expect(row).toBeDefined();
      expect(row?.stateHash).not.toBe(started.state);
      expect(row?.returnTo).toBe('/board?view=mine');
      expect(redirect.searchParams.get('state')).toBe(started.state);
      expect(redirect.searchParams.get('redirect_uri')).toBe(`${PUBLIC_URL}/api/auth/github/callback`);
      expect(redirect.searchParams.get('code_challenge')).toBe(
        createHash('sha256')
          .update(row?.codeVerifier ?? '')
          .digest('base64url'),
      );
      expect(row?.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(started.stateRow.expiresAt.since(deps.clock.now()).total('minutes')).toBeCloseTo(10, 0);
    });
  });
});

describe('stale OAuth states', () => {
  test.concurrent('a new login soft-deletes states expired for over a day and keeps the row', async () => {
    await withLogin(ORG_ONLY, async ({ deps, at }) => {
      const old = await startLogin(at(deps.clock.now().subtract({ hours: 48 })), { returnTo: '/' });
      const fresh = await startLogin(deps, { returnTo: '/' });
      const rows = await deps.db.select().from(oauthStates);

      expect(rows.find((row) => row.id === old.stateRow.id)?.deletedBy).toBe('system:github-login');
      expect(rows.find((row) => row.id === old.stateRow.id)?.deletedAt).not.toBeNull();
      expect(rows.find((row) => row.id === fresh.stateRow.id)?.deletedAt).toBeNull();
    });
  });
});

describe('sanitizeReturnTo', () => {
  test.concurrent.each([
    ['/board', '/board'],
    ['/tickets/DESK-1?tab=history#c2', '/tickets/DESK-1?tab=history#c2'],
    ['//evil.example/x', '/'],
    ['/\\evil.example', '/'],
    ['https://evil.example/board', '/'],
    ['http://localhost:3600/board', '/'],
    ['board', '/'],
    ['/a/..//evil.example/path', '/'],
    ['/a/%2e%2e//evil.example/path', '/'],
    ['/a/..\\/evil.example', '/'],
    ['/board\nSet-Cookie: x', '/'],
    ['', '/'],
    [null, '/'],
  ])('keeps only same-origin paths: %j → %s', (input, expected) => {
    expect(sanitizeReturnTo(PUBLIC_URL, input)).toBe(expected);
  });
});

describe('completeLogin', () => {
  test.concurrent('an active org member gets a member user, a session and the return path', async () => {
    await withLogin(ORG_ONLY, async ({ deps, transport }) => {
      const started = await startLogin(deps, { returnTo: '/board' });
      const [stateRow] = await deps.db.select().from(oauthStates).where(eq(oauthStates.id, started.stateRow.id));

      const result = await completeLogin(deps, {
        state: started.state,
        expectedState: started.state,
        code: 'code-bob',
        userAgent: 'vitest',
      });
      const session = sessionOf(result);
      const [user] = await deps.db.select().from(users).where(eq(users.id, session.userId));
      const principal = await resolveSession(deps, session.cookieValue);

      expect(result).toMatchObject({ status: 'ok', returnTo: '/board' });
      expect(transport.exchanges).toEqual([
        {
          code: 'code-bob',
          codeVerifier: stateRow?.codeVerifier,
          redirectUri: `${PUBLIC_URL}/api/auth/github/callback`,
        },
      ]);
      expect(user).toMatchObject({
        handle: 'bob',
        githubLogin: 'bob',
        githubId: 1002,
        role: 'member',
        internalTeam: true,
        displayName: 'bob name',
        avatarUrl: 'https://avatars.test/bob.png',
      });
      expect(principal).toMatchObject({ via: 'session', userId: session.userId, handle: 'bob', role: 'member' });
    });
  });

  test.concurrent('refuses a state that does not match the browser, an unknown state and a replay', async () => {
    await withLogin(ORG_ONLY, async ({ deps }) => {
      const started = await startLogin(deps, { returnTo: '/' });
      const base = { code: 'code-bob', userAgent: null };

      const mismatch = await completeLogin(deps, { ...base, state: started.state, expectedState: 'other' });
      const missingCookie = await completeLogin(deps, { ...base, state: started.state, expectedState: null });
      const unknown = await completeLogin(deps, { ...base, state: 'not-a-state', expectedState: 'not-a-state' });
      const first = await completeLogin(deps, { ...base, state: started.state, expectedState: started.state });
      const replay = await completeLogin(deps, { ...base, state: started.state, expectedState: started.state });

      expect(mismatch).toMatchObject({ status: 'refused', reason: 'state' });
      expect(missingCookie).toMatchObject({ status: 'refused', reason: 'state' });
      expect(unknown).toMatchObject({ status: 'refused', reason: 'state' });
      expect(first.status).toBe('ok');
      expect(replay).toMatchObject({ status: 'refused', reason: 'state' });
    });
  });

  test.concurrent('refuses a state older than ten minutes', async () => {
    await withLogin(ORG_ONLY, async ({ deps, at }) => {
      const started = await startLogin(deps, { returnTo: '/' });
      const later = at(deps.clock.now().add({ minutes: 11 }));

      const result = await completeLogin(later, {
        state: started.state,
        expectedState: started.state,
        code: 'code-bob',
        userAgent: null,
      });

      expect(result).toMatchObject({ status: 'refused', reason: 'state' });
    });
  });

  test.concurrent('under org mode a non-member and a pending member are refused and never stored', async () => {
    await withLogin(ORG_ONLY, async ({ deps, login }) => {
      const mallory = await login('mallory');
      const carol = await login('carol');
      const stored = await deps.db.select({ handle: users.handle }).from(users);

      expect(mallory).toMatchObject({ status: 'refused', reason: 'not_allowed' });
      expect(carol).toMatchObject({ status: 'refused', reason: 'not_allowed' });
      expect(stored).toEqual([]);
    });
  });

  test.concurrent('under list mode a listed non-member passes and an unlisted org member does not', async () => {
    await withLogin({ mode: 'list', org: null, allowedLogins: ['Mallory'] }, async ({ login }) => {
      expect((await login('mallory')).status).toBe('ok');
      expect(await login('bob')).toMatchObject({ status: 'refused', reason: 'not_allowed' });
    });
  });

  test.concurrent('under org-or-list an extra login passes without org membership; pending still fails', async () => {
    await withLogin({ mode: 'org-or-list', org: 'acme', allowedLogins: ['mallory'] }, async ({ login }) => {
      expect((await login('mallory')).status).toBe('ok');
      expect((await login('bob')).status).toBe('ok');
      expect(await login('carol')).toMatchObject({ status: 'refused', reason: 'not_allowed' });
    });
  });

  test.concurrent(
    'under org mode an invited non-member passes, keeps the invited role and needs no membership read',
    async () => {
      await withLogin(ORG_ONLY, async ({ deps, login, transport }) => {
        const invite = await inviteUser(deps, {
          githubLogin: 'Mallory',
          role: 'admin',
          internalTeam: false,
          actor: 'test',
        });
        transport.failMembership = true;

        const session = sessionOf(await login('mallory'));
        const [row] = await deps.db.select().from(users).where(eq(users.id, session.userId));

        expect(invite).toMatchObject({ status: 'invited', created: true });
        expect(row).toMatchObject({
          role: 'admin',
          githubId: 1003,
          githubLogin: 'mallory',
          invitedBy: 'test',
          internalTeam: false,
        });
        expect(await login('carol')).toMatchObject({ status: 'refused', reason: 'provider' });
      });
    },
  );

  test.concurrent.each([
    ['a disabled invite', { githubId: null, disabled: true }],
    ['an invite already linked to another GitHub account', { githubId: 9999, disabled: false }],
  ])('%s does not let the login in', async (_label, existing) => {
    await withLogin(ORG_ONLY, async ({ deps, login }) => {
      await deps.db.insert(users).values({
        id: deps.ids.generate(),
        handle: 'mallory',
        githubLogin: 'mallory',
        role: 'member',
        invitedAt: deps.clock.nowDate(),
        invitedBy: 'test',
        createdAt: deps.clock.nowDate(),
        createdBy: 'test',
        ...existing,
      });

      expect(await login('mallory')).toMatchObject({ status: 'refused', reason: 'not_allowed' });
    });
  });

  test.concurrent('provider failures on the exchange or the membership read are refused as provider', async () => {
    await withLogin(ORG_ONLY, async ({ login, transport }) => {
      transport.failExchange = true;
      const exchange = await login('bob');
      transport.failExchange = false;
      transport.failMembership = true;
      const membership = await login('bob');

      expect(exchange).toMatchObject({ status: 'refused', reason: 'provider' });
      expect(membership).toMatchObject({ status: 'refused', reason: 'provider' });
    });
  });

  test.concurrent('links a bootstrap pre-authorised row by lower(github_login) and keeps its admin role', async () => {
    await withLogin(ORG_ONLY, async ({ deps, login }) => {
      const adminId = deps.ids.generate();
      await deps.db.insert(users).values({
        id: adminId,
        handle: 'Alice',
        githubLogin: 'Alice',
        role: 'admin',
        createdAt: deps.clock.nowDate(),
        createdBy: 'system:bootstrap-env',
      });

      const session = sessionOf(await login('alice'));
      const [row] = await deps.db.select().from(users).where(eq(users.id, adminId));

      expect(session.userId).toBe(adminId);
      expect(row).toMatchObject({ role: 'admin', githubId: 1001, githubLogin: 'alice' });
    });
  });

  test.concurrent('a returning user keeps the role an admin gave them', async () => {
    await withLogin(ORG_ONLY, async ({ deps, login }) => {
      const first = sessionOf(await login('bob'));
      await deps.db.update(users).set({ role: 'admin' }).where(eq(users.id, first.userId));

      const second = sessionOf(await login('bob'));
      const principal = await resolveSession(deps, second.cookieValue);

      expect(second.userId).toBe(first.userId);
      expect(principal?.role).toBe('admin');
    });
  });

  test.concurrent.each([
    ['disabled', { disabled: true }],
    ['deleted', { deletedBy: 'test' }],
  ])('refuses a %s user and creates no session', async (_label, patch) => {
    await withLogin(ORG_ONLY, async ({ deps, login }) => {
      const first = sessionOf(await login('bob'));
      const deletedAt = 'deletedBy' in patch ? deps.clock.nowDate() : null;
      await deps.db
        .update(users)
        .set({ ...patch, deletedAt })
        .where(eq(users.id, first.userId));

      const again = await login('bob');
      const stale = await resolveSession(deps, first.cookieValue);
      const userSessions = await deps.db.select().from(sessions).where(eq(sessions.userId, first.userId));

      expect(again).toMatchObject({ status: 'refused', reason: 'not_allowed' });
      expect(stale).toBeNull();
      expect(userSessions).toHaveLength(1);
    });
  });

  test.concurrent.each([
    ['a stale row holding the login under another GitHub id', 'bob', { githubLogin: 'bob', githubId: 9999 }],
    ['a collector whose handle equals the login', 'dave', { githubLogin: null, role: 'collector' as const }],
  ])('refuses %s as account_conflict', async (_label, login, existing) => {
    await withLogin(ORG_ONLY, async ({ deps, login: signIn }) => {
      await deps.db.insert(users).values({
        id: deps.ids.generate(),
        handle: login,
        role: 'member',
        createdAt: deps.clock.nowDate(),
        createdBy: 'test',
        ...existing,
      });

      expect(await signIn(login)).toMatchObject({ status: 'refused', reason: 'account_conflict' });
    });
  });

  test.concurrent('the GitHub access token and the code are stored in no column of any table', async () => {
    await withLogin(ORG_ONLY, async ({ deps, login }) => {
      sessionOf(await login('alice'));
      const tables = await deps.db.execute<{ table_name: string }>(
        sql`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`,
      );
      const dumps: string[] = [];
      for (const { table_name } of tables) {
        const rows = await deps.db.execute<{ row: string }>(
          sql`select row_to_json(t)::text as row from ${sql.identifier(table_name)} t`,
        );
        dumps.push(...rows.map((entry) => entry.row));
      }

      expect(tables.map((entry) => entry.table_name)).toEqual(expect.arrayContaining(['users', 'sessions']));
      expect(dumps.join('\n')).not.toMatch(/ghu_|ghr_|code-alice/);
    });
  });
});

describe('sessions', () => {
  test.concurrent('the cookie value is stored only as a hash', async () => {
    await withLogin(ORG_ONLY, async ({ deps, login }) => {
      const session = sessionOf(await login('bob'));
      const [row] = await deps.db.select().from(sessions).where(eq(sessions.id, session.sessionId));

      expect(SessionHashRow.parse(row).secretHash).not.toContain(session.cookieValue);
      expect(session.cookieValue).toMatch(/^[A-Za-z0-9_-]{43}$/);
    });
  });

  test.concurrent('a session expires after seven idle days', async () => {
    await withLogin(ORG_ONLY, async ({ deps, at, login }) => {
      const session = sessionOf(await login('bob'));
      const start = deps.clock.now();

      const afterSixDays = await resolveSession(at(start.add({ hours: 24 * 6 })), session.cookieValue);
      const idleAgain = await resolveSession(at(start.add({ hours: 24 * 13 + 1 })), session.cookieValue);

      expect(afterSixDays?.handle).toBe('bob');
      expect(idleAgain).toBeNull();
    });
  });

  test.concurrent('activity keeps a session alive until thirty days after login, never longer', async () => {
    await withLogin(ORG_ONLY, async ({ deps, at, login }) => {
      const session = sessionOf(await login('bob'));
      const start = deps.clock.now();
      const seen: (string | null)[] = [];
      for (const day of [6, 12, 18, 24, 29]) {
        const principal = await resolveSession(at(start.add({ hours: 24 * day })), session.cookieValue);
        seen.push(principal?.handle ?? null);
      }
      const last = await resolveSession(at(start.add({ hours: 24 * 29 })), session.cookieValue);
      const past = await resolveSession(at(start.add({ hours: 24 * 30, minutes: 1 })), session.cookieValue);

      expect(seen).toEqual(['bob', 'bob', 'bob', 'bob', 'bob']);
      expect(last?.expiresAt.epochMilliseconds).toBe(session.absoluteExpiresAt.epochMilliseconds);
      expect(past).toBeNull();
    });
  });

  test.concurrent('a revoked session resolves to nothing and drops out of the list', async () => {
    await withLogin(ORG_ONLY, async ({ deps, login }) => {
      const kept = sessionOf(await login('bob'));
      const revoked = sessionOf(await login('bob'));

      const outcome = await revokeSession(deps, { sessionId: revoked.sessionId, actor: 'test' });
      const again = await revokeSession(deps, { sessionId: 'missing', actor: 'test' });
      const listed = await listSessions(deps, { userId: kept.userId });

      expect(outcome).toBe('revoked');
      expect(again).toBe('not_found');
      expect(await resolveSession(deps, revoked.cookieValue)).toBeNull();
      expect(await resolveSession(deps, kept.cookieValue)).not.toBeNull();
      expect(listed.map((entry) => entry.id)).toEqual([kept.sessionId]);
      expect(listed[0]).toMatchObject({ userId: kept.userId, handle: 'bob', userAgent: 'vitest' });
    });
  });

  test.concurrent('a malformed or unknown cookie resolves to nothing', async () => {
    await withLogin(ORG_ONLY, async ({ deps }) => {
      expect(await resolveSession(deps, 'short')).toBeNull();
      expect(await resolveSession(deps, 'A'.repeat(43))).toBeNull();
    });
  });
});
