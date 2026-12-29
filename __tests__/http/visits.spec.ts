import { users } from '@desk/database/schemas/users.ts';
import { applyBootstrapAdminFromEnv } from '@desk/domain/auth.ts';
import { type AccessPolicy, resolveSession } from '@desk/domain/login.ts';
import { everyProject } from '@desk/domain/project-access.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { createApp } from '@desk/http/app.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import {
  createGithubOAuthTransport,
  FAKE_GITHUB_CLIENT_ID,
  FAKE_GITHUB_CLIENT_SECRET,
  githubOAuthTransport,
} from '@desk/resources/github-oauth-transport.ts';
import { randomUtility } from '@desk/utilities/random.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createFakeGithubOAuth } from '@scripts/fake-github-oauth.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { createTestDatabase, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, test } from 'vitest';
import { z } from 'zod';

const FAKE_URL = 'http://localhost:3599';
const PUBLIC_URL = 'http://localhost:3600';
const SESSION_SECRET = 'session-secret-for-the-visits-spec';
const ORG: AccessPolicy = { mode: 'org-or-list', org: 'acme', allowedLogins: [] };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type Me = { lastVisitAt: string | null };

type Harness = {
  clock: MutableClock;
  at(ms: number): string;
  signIn(login: string): Promise<string>;
  me(session: string): Promise<Me>;
  askedByThePage(session: string): Promise<Me>;
  usesClient(headers: Record<string, string>): Promise<boolean>;
  expiry(session: string): Promise<string>;
  meByToken(token: string): Promise<Me>;
  token(): Promise<string>;
  askAsClient(token: string): Promise<number>;
  visit(login: string): Promise<{ last: string | null; previous: string | null }>;
};

const MeBody = z.object({ lastVisitAt: z.string().nullable() });
const ClientBody = z.object({ aiClientUsed: z.boolean() });
const ExpiryBody = z.object({ expiresAt: z.string() });

async function withDesk(run: (harness: Harness) => Promise<void>): Promise<void> {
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
    const start = base.clock.now().round({ smallestUnit: 'second' });
    const clock = mutableClock(base.clock, start);
    const deps = { ...base, clock };
    await applyBootstrapAdminFromEnv(deps, 'alice');
    const app = createApp({
      ...deps,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: null,
      resolveSession: (cookie, asked) => resolveSession({ ...deps, sessionSecret: SESSION_SECRET }, cookie, asked),
      login: { oauth: await scope.resolve(githubOAuthTransport), access: ORG, sessionSecret: SESSION_SECRET },
      projectAccess: everyProject,
    });
    const mcp = createDeskMcpEndpoint({
      auth: deps,
      tickets: { db: base.db, clock, ids: base.ids, events: createTicketEvents({ onListenerError: () => undefined }) },
      version: 'test',
      redact: await scope.resolve(redactUtility),
      sourceKinds: base.sourceKinds,
      log: silentLog,
      projectAccess: everyProject,
    });
    const call = async (path: string, headers: Record<string, string> = {}): Promise<Response> =>
      app.request(path, { headers });
    const setCookie = (response: Response, name: string): string => {
      const header = response.headers.getSetCookie().find((entry) => entry.startsWith(`${name}=`)) ?? '';
      return header.slice(name.length + 1).split(';')[0] ?? '';
    };
    const me = async (headers: Record<string, string>): Promise<Me> => {
      const response = await call('/api/me', headers);
      if (response.status !== 200) throw new Error(`/api/me answered ${response.status}`);
      return MeBody.parse(await response.json());
    };
    const row = async (login: string) => {
      const [found] = await base.db
        .select({ id: users.id, last: users.visitLastAt, previous: users.previousVisitAt })
        .from(users)
        .where(eq(users.githubLogin, login));
      if (found === undefined) throw new Error(`no user ${login}`);
      return found;
    };
    await run({
      clock,
      at: (ms) => start.add({ milliseconds: ms }).toString(),
      signIn: async (login) => {
        const start = await call('/api/auth/github/start');
        const authorize = new URL(start.headers.get('location') ?? '');
        const picked = await fake.request(`/login/oauth/authorize/select?${authorize.searchParams}&login=${login}`);
        const callback = new URL(picked.headers.get('location') ?? '');
        const answer = await call(`${callback.pathname}${callback.search}`, {
          cookie: `desk_oauth_state=${setCookie(start, 'desk_oauth_state')}`,
        });
        return setCookie(answer, 'desk_session');
      },
      me: (session) => me({ cookie: `desk_session=${session}` }),
      askedByThePage: (session) => me({ cookie: `desk_session=${session}`, 'x-desk-away': '1' }),
      usesClient: async (headers) => ClientBody.parse(await (await call('/api/me', headers)).json()).aiClientUsed,
      expiry: async (session) => {
        const answer = await call('/api/me', { cookie: `desk_session=${session}`, 'x-desk-away': '1' });
        return ExpiryBody.parse(await answer.json()).expiresAt;
      },
      meByToken: (token) => me({ authorization: `Bearer ${token}` }),
      token: async () => mintTokenFor(deps, (await row('alice')).id),
      askAsClient: async (token) => {
        const response = await mcp.fetch(
          new Request(`${PUBLIC_URL}/mcp`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              accept: 'application/json, text/event-stream',
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name: 'list_activity', arguments: {} },
            }),
          }),
        );
        return response.status;
      },
      visit: async (login) => {
        const found = await row(login);
        const iso = (value: Date | null) => (value === null ? null : clock.fromDate(value).toString());
        return { last: iso(found.last), previous: iso(found.previous) };
      },
    });
  } finally {
    await scope.dispose();
    await bootScope.dispose();
    await database.dispose();
  }
}

describe('the last visit of a person', () => {
  test.concurrent('is none on the first visit, and its end after five hours away', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { at } = desk;
      const session = await desk.signIn('alice');
      expect(await desk.me(session)).toEqual({ lastVisitAt: null });
      expect(await desk.visit('alice')).toEqual({ last: at(0), previous: null });

      desk.clock.advance(HOUR);
      expect(await desk.me(session)).toEqual({ lastVisitAt: null });
      expect(await desk.visit('alice')).toEqual({ last: at(HOUR), previous: null });

      desk.clock.advance(5 * HOUR);
      expect(await desk.me(session)).toEqual({ lastVisitAt: at(HOUR) });
      expect(await desk.visit('alice')).toEqual({ last: at(6 * HOUR), previous: at(HOUR) });

      desk.clock.advance(10 * MINUTE);
      expect(await desk.me(session)).toEqual({ lastVisitAt: at(HOUR) });
    });
  });

  test.concurrent('a gap of exactly four hours starts a new visit, a shorter one does not', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { at } = desk;
      const session = await desk.signIn('alice');
      await desk.me(session);

      desk.clock.advance(4 * HOUR - MINUTE);
      expect(await desk.me(session)).toEqual({ lastVisitAt: null });

      desk.clock.advance(4 * HOUR);
      expect(await desk.me(session)).toEqual({ lastVisitAt: at(4 * HOUR - MINUTE) });
    });
  });

  test.concurrent('is written at most once a minute', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { at } = desk;
      const session = await desk.signIn('alice');
      await desk.me(session);

      desk.clock.advance(30_000);
      await desk.me(session);
      expect(await desk.visit('alice')).toEqual({ last: at(0), previous: null });

      desk.clock.advance(30_000);
      await desk.me(session);
      expect(await desk.visit('alice')).toEqual({ last: at(MINUTE), previous: null });
    });
  });

  test.concurrent('is one for all browsers of a person, and each person has their own', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { at } = desk;
      const laptop = await desk.signIn('alice');
      await desk.me(laptop);
      desk.clock.advance(3 * HOUR);
      const phone = await desk.signIn('alice');
      await desk.me(phone);

      desk.clock.advance(3 * HOUR);
      expect(await desk.me(laptop)).toEqual({ lastVisitAt: null });
      expect(await desk.visit('alice')).toEqual({ last: at(6 * HOUR), previous: null });

      desk.clock.advance(5 * HOUR);
      expect(await desk.me(phone)).toEqual({ lastVisitAt: at(6 * HOUR) });

      const bob = await desk.signIn('bob');
      expect(await desk.me(bob)).toEqual({ lastVisitAt: null });
    });
  });

  test.concurrent('two requests of one page load after a break read the same visit', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { at } = desk;
      const session = await desk.signIn('alice');
      await desk.me(session);
      desk.clock.advance(HOUR);
      await desk.me(session);
      desk.clock.advance(24 * HOUR);

      const both = await Promise.all([desk.me(session), desk.me(session), desk.me(session)]);

      expect(both).toEqual([{ lastVisitAt: at(HOUR) }, { lastVisitAt: at(HOUR) }, { lastVisitAt: at(HOUR) }]);
      expect(await desk.visit('alice')).toEqual({ last: at(25 * HOUR), previous: at(HOUR) });
    });
  });

  test.concurrent('what a page asks by itself keeps the session alive and no visit', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { at } = desk;
      const session = await desk.signIn('alice');
      await desk.me(session);
      const signedInUntil = await desk.expiry(session);

      desk.clock.advance(3 * HOUR);
      expect(await desk.askedByThePage(session)).toEqual({ lastVisitAt: null });
      expect(await desk.visit('alice')).toEqual({ last: at(0), previous: null });
      expect(await desk.expiry(session)).not.toBe(signedInUntil);

      desk.clock.advance(2 * HOUR);
      expect(await desk.askedByThePage(session)).toEqual({ lastVisitAt: at(0) });
      expect(await desk.visit('alice')).toEqual({ last: at(0), previous: null });

      expect(await desk.me(session)).toEqual({ lastVisitAt: at(0) });
      expect(await desk.visit('alice')).toEqual({ last: at(5 * HOUR), previous: at(0) });
    });
  });

  test.concurrent('a person has used an AI client once a token of theirs was used', async ({ expect }) => {
    await withDesk(async (desk) => {
      const session = await desk.signIn('alice');
      const bob = await desk.signIn('bob');
      const browser = { cookie: `desk_session=${session}` };
      const token = await desk.token();
      expect(await desk.usesClient(browser)).toBe(false);

      expect(await desk.askAsClient(token)).toBe(200);

      expect(await desk.usesClient(browser)).toBe(true);
      expect(await desk.usesClient({ cookie: `desk_session=${bob}` })).toBe(false);
    });
  });

  test.concurrent('requests with a token, as AI clients make them, never count', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { at } = desk;
      const session = await desk.signIn('alice');
      await desk.me(session);
      const token = await desk.token();

      desk.clock.advance(2 * HOUR);
      expect(await desk.meByToken(token)).toEqual({ lastVisitAt: null });
      expect(await desk.askAsClient(token)).toBe(200);
      desk.clock.advance(3 * HOUR);
      expect(await desk.meByToken(token)).toEqual({ lastVisitAt: at(0) });
      expect(await desk.visit('alice')).toEqual({ last: at(0), previous: null });

      expect(await desk.me(session)).toEqual({ lastVisitAt: at(0) });
      expect(await desk.visit('alice')).toEqual({ last: at(5 * HOUR), previous: at(0) });
    });
  });
});
