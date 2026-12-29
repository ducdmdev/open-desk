import type { AccessPolicy } from '@desk/domain/login.ts';
import { everyProject } from '@desk/domain/project-access.ts';
import { createApp } from '@desk/http/app.ts';
import type { SessionResolver } from '@desk/http/auth-middleware.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createGithubOAuthTransport } from '@desk/resources/github-oauth-transport.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { recordingLog } from '@tests/fixtures/log.ts';
import { createTestDatabase, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { DEFAULT_ACCENT } from '@web/theme/accent.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'https://desk.example.test';
const DEFAULTS = { name: 'open-desk', accent: DEFAULT_ACCENT };
const ACME = { name: 'Acme Desk', accent: '#AA3300' };
const shown = (installation: { name: string; accent: string }) => ({
  ...installation,
  signIn: 'organization-or-invitation',
});

const Instructions = z.object({ result: z.object({ instructions: z.string() }) });
const Metadata = z.object({ resource_name: z.string() });

type Caller = { session?: string; bearer?: string; origin?: string | null };

type Harness = {
  get(): Promise<{ status: number; body: unknown }>;
  put(body: unknown, caller: Caller): Promise<{ status: number; body: unknown }>;
  instructions(): Promise<string>;
  refusedSignInPage(): Promise<{ status: number; html: string }>;
  resourceName(): Promise<string>;
  me(session: string): Promise<unknown>;
  memberToken: string;
  adminToken: string;
};

async function withDesk(
  run: (harness: Harness) => Promise<void>,
  access: AccessPolicy = { mode: 'org-or-list', org: 'acme', allowedLogins: [] },
): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const deps = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const { log } = recordingLog();
    const adminId = await insertUser(deps, { login: 'alice', role: 'admin' });
    const memberId = await insertUser(deps, { login: 'bob', role: 'member' });
    const sessions = new Map([
      ['alice-session', { userId: adminId, handle: 'alice', role: 'admin' as const }],
      ['bob-session', { userId: memberId, handle: 'bob', role: 'member' as const }],
    ]);
    const resolveSession: SessionResolver = async (cookie) => {
      const person = sessions.get(cookie);
      if (person === undefined) return null;
      return { via: 'session', sessionId: cookie, ...person, expiresAt: deps.clock.now().add({ hours: 1 }) };
    };
    const app = createApp({
      ...deps,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: null,
      resolveSession,
      log,
      login: {
        oauth: createGithubOAuthTransport(
          {
            oauthBaseUrl: 'https://github.example.test',
            apiBaseUrl: 'https://github.example.test',
            clientId: 'client',
            clientSecret: 'secret',
          },
          async () => new Response(null, { status: 500 }),
        ),
        access,
        sessionSecret: 'session-secret-for-installation-spec',
      },
      mcp: (ticketDeps) =>
        createDeskMcpEndpoint({
          auth: deps,
          tickets: ticketDeps,
          version: 'test',
          sourceKinds: SOURCE_KINDS,
          redact,
          log,
          projectAccess: everyProject,
        }),
      projectAccess: everyProject,
    });
    const memberToken = await mintTokenFor(deps, memberId);
    const adminToken = await mintTokenFor(deps, adminId);

    const answer = async (response: Response) => ({ status: response.status, body: await response.json() });

    await run({
      memberToken,
      adminToken,
      get: async () => answer(await app.request(`${PUBLIC_URL}/api/installation`)),
      put: async (body, caller) => {
        const headers = new Headers({ 'content-type': 'application/json' });
        if (caller.session !== undefined) headers.set('cookie', `desk_session=${caller.session}`);
        if (caller.bearer !== undefined) headers.set('authorization', `Bearer ${caller.bearer}`);
        if (caller.origin !== null) headers.set('origin', caller.origin ?? PUBLIC_URL);
        return answer(
          await app.request(`${PUBLIC_URL}/api/installation`, { method: 'PUT', headers, body: JSON.stringify(body) }),
        );
      },
      instructions: async () => {
        const response = await app.request(`${PUBLIC_URL}/mcp`, {
          method: 'POST',
          headers: {
            host: new URL(PUBLIC_URL).host,
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'spec', version: '1' } },
          }),
        });
        const text = await response.text();
        const json = response.headers.get('content-type')?.startsWith('text/event-stream')
          ? text
              .split('\n')
              .filter((line) => line.startsWith('data:'))
              .map((line) => line.slice('data:'.length))
              .join('')
          : text;
        return Instructions.parse(JSON.parse(json)).result.instructions;
      },
      refusedSignInPage: async () => {
        const response = await app.request(`${PUBLIC_URL}/oauth/authorize?client_id=unknown`);
        return { status: response.status, html: await response.text() };
      },
      me: async (session) => {
        const headers = { cookie: `desk_session=${session}` };
        const response = await app.request(`${PUBLIC_URL}/api/me`, { headers });
        return response.json();
      },
      resourceName: async () => {
        const response = await app.request(`${PUBLIC_URL}/.well-known/oauth-protected-resource`);
        return Metadata.parse(await response.json()).resource_name;
      },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

describe('installation settings', () => {
  test.concurrent('an admin changes the name and every reader of it follows without a restart', async () => {
    await withDesk(async (desk) => {
      expect(await desk.get()).toEqual({ status: 200, body: shown(DEFAULTS) });
      expect(await desk.instructions()).toContain('open-desk');
      expect((await desk.refusedSignInPage()).html).toContain('<title>open-desk sign-in</title>');
      expect(await desk.resourceName()).toBe('open-desk MCP');

      expect(await desk.put(ACME, { session: 'alice-session' })).toEqual({ status: 200, body: shown(ACME) });

      expect(await desk.get()).toEqual({ status: 200, body: shown(ACME) });
      const instructions = await desk.instructions();
      expect(instructions).toContain('Acme Desk');
      expect(instructions).not.toContain('open-desk');
      const page = await desk.refusedSignInPage();
      expect(page.status).toBe(400);
      expect(page.html).toContain('<title>Acme Desk sign-in</title>');
      expect(await desk.resourceName()).toBe('Acme Desk MCP');
    });
  });

  test.concurrent('a desk that lets only invited people in says so before anyone signs in', async () => {
    await withDesk(
      async (desk) => {
        expect(await desk.get()).toEqual({ status: 200, body: { ...DEFAULTS, signIn: 'invitation' } });
      },
      { mode: 'list', org: null, allowedLogins: ['alice'] },
    );
  });

  test.concurrent('a signed-in person learns which version of the desk they use', async () => {
    await withDesk(async (desk) => {
      expect(await desk.me('bob-session')).toMatchObject({ deskVersion: 'test' });
    });
  });

  test.concurrent('the server page shows a name with markup as text', async () => {
    await withDesk(async (desk) => {
      await desk.put({ name: '<b>&"Acme"', accent: ACME.accent }, { session: 'alice-session' });

      expect((await desk.refusedSignInPage()).html).toContain('<title>&lt;b&gt;&amp;&quot;Acme&quot; sign-in</title>');
    });
  });

  test.concurrent('a member, a token, a foreign origin and nobody are refused on PUT', async () => {
    await withDesk(async (desk) => {
      const member = await desk.put(ACME, { session: 'bob-session' });
      const memberToken = await desk.put(ACME, { bearer: desk.memberToken });
      const adminToken = await desk.put(ACME, { bearer: desk.adminToken });
      const foreign = await desk.put(ACME, { session: 'alice-session', origin: 'https://other.example.test' });
      const anonymous = await desk.put(ACME, {});

      expect([member.status, memberToken.status, adminToken.status, foreign.status, anonymous.status]).toEqual([
        403, 403, 403, 403, 401,
      ]);
      expect(await desk.get()).toEqual({ status: 200, body: shown(DEFAULTS) });
    });
  });

  test.concurrent('both values are checked, and a refused change stores nothing', async () => {
    await withDesk(async (desk) => {
      const refused = [
        { name: '', accent: ACME.accent },
        { name: '   ', accent: ACME.accent },
        { name: 'a'.repeat(41), accent: ACME.accent },
        { name: 'two\nlines', accent: ACME.accent },
        { name: ACME.name, accent: 'blue' },
        { name: ACME.name, accent: '#abc' },
        { name: ACME.name, accent: '#3b6fd4ff' },
        { name: ACME.name },
        { accent: ACME.accent },
        { ...ACME, logo: 'x' },
      ];

      const statuses = await Promise.all(
        refused.map(async (body) => (await desk.put(body, { session: 'alice-session' })).status),
      );

      expect(statuses).toEqual(refused.map(() => 400));
      expect(await desk.get()).toEqual({ status: 200, body: shown(DEFAULTS) });
      const longest = { name: 'a'.repeat(40), accent: ACME.accent };
      expect(await desk.put(longest, { session: 'alice-session' })).toEqual({ status: 200, body: shown(longest) });
    });
  });
});
