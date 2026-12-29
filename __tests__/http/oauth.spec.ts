import { createHash } from 'node:crypto';
import { oauthAuthorizations } from '@desk/database/schemas/oauth-authorizations.ts';
import { oauthClients } from '@desk/database/schemas/oauth-clients.ts';
import { users } from '@desk/database/schemas/users.ts';
import { type AuthDeps, applyBootstrapAdminFromEnv, verifyToken } from '@desk/domain/auth.ts';
import { type AccessPolicy, resolveSession } from '@desk/domain/login.ts';
import { OAUTH_MAX_UNVERIFIED_CLIENTS_PER_SOURCE } from '@desk/domain/oauth-clients.ts';
import { oauthEndpoints } from '@desk/domain/oauth-endpoints.ts';
import { exchangeCode } from '@desk/domain/oauth-tokens.ts';
import { everyProject } from '@desk/domain/project-access.ts';
import { createApp } from '@desk/http/app.ts';
import type { RateLimitPolicy } from '@desk/http/rate-limit.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import {
  createGithubOAuthTransport,
  FAKE_GITHUB_CLIENT_ID,
  FAKE_GITHUB_CLIENT_SECRET,
  githubOAuthTransport,
} from '@desk/resources/github-oauth-transport.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { randomUtility } from '@desk/utilities/random.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createFakeGithubOAuth } from '@scripts/fake-github-oauth.ts';
import { recordingLog } from '@tests/fixtures/log.ts';
import {
  approveAuthorization,
  type MovableClock,
  movableClock,
  registerTestClient,
} from '@tests/fixtures/oauth-harness.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { createTestDatabase, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'https://localhost:3600';
const PUBLIC_HOST = 'localhost';
const FAKE_URL = 'http://localhost:3599';
const SESSION_SECRET = 'session-secret-for-oauth-spec';
const ORG_OR_LIST: AccessPolicy = { mode: 'org-or-list', org: 'acme', allowedLogins: [] };
const LOOPBACK = 'http://127.0.0.1:53682/callback';
const MODERN_VERSION = '2026-07-28';

type CallInit = Omit<RequestInit, 'headers'> & {
  cookie?: string;
  origin?: string;
  bearer?: string;
  headers?: Record<string, string>;
};

type Pkce = { verifier: string; challenge: string };

type Authorization = {
  response: Response;
  requestToken: string | null;
  bindingName: string | null;
  bindingValue: string | null;
};

type Harness = {
  deps: AuthDeps;
  time: MovableClock;
  logs: ReturnType<typeof recordingLog>['lines'];
  call(path: string, init?: CallInit): Promise<Response>;
  json(path: string, body: unknown, init?: CallInit): Promise<Response>;
  token(params: Record<string, string>): Promise<Response>;
  register(body?: Record<string, unknown>): Promise<string>;
  authorize(
    clientId: string,
    pkce: Pkce,
    extra?: Record<string, string>,
    init?: { cookie?: string },
  ): Promise<Authorization>;
  authorizeRaw(query: string): Promise<Authorization>;
  signIn(login: string, returnTo?: string): Promise<{ callback: Response; session: string }>;
  show(authorization: Authorization, session: string): Promise<Response>;
  decide(authorization: Authorization, session: string, decision: 'approve' | 'deny'): Promise<Response>;
  post(authorization: Authorization, session: string, decision: 'approve' | 'deny'): Promise<Response>;
  mcp(bearer: string | null, method: string, params?: Record<string, unknown>, name?: string): Promise<Response>;
};

type HarnessOptions = { oauthRateLimit?: RateLimitPolicy; publicUrl?: string };

function pkce(label: string): Pkce {
  const verifier = `${label}-`.padEnd(64, 'v');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

function setCookies(response: Response): Map<string, string> {
  const cookies = new Map<string, string>();
  for (const header of response.headers.getSetCookie()) {
    const [pair = ''] = header.split(';');
    cookies.set(pair.slice(0, pair.indexOf('=')), header);
  }
  return cookies;
}

function cookieValue(header: string | undefined): string | null {
  if (header === undefined) return null;
  const [pair = ''] = header.split(';');
  const value = pair.slice(pair.indexOf('=') + 1);
  return value === '' ? null : value;
}

function bindingOf(response: Response): { name: string; header: string } | null {
  for (const [name, header] of setCookies(response)) {
    if (/^desk_oauth_[0-9a-f]{16}$/.test(name)) return { name, header };
  }
  return null;
}

const MetaFor = {
  'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
  'io.modelcontextprotocol/clientInfo': { name: 'oauth-spec', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

async function withDesk(options: HarnessOptions, run: (harness: Harness) => Promise<void>): Promise<void> {
  const publicUrl = options.publicUrl ?? PUBLIC_URL;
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
    const redact = await scope.resolve(redactUtility);
    const recorded = recordingLog();
    const app = createApp({
      ...deps,
      version: 'test',
      publicUrl,
      bootstrapToken: null,
      resolveSession: (cookie) => resolveSession({ ...deps, sessionSecret: SESSION_SECRET }, cookie),
      login: { oauth: await scope.resolve(githubOAuthTransport), access: ORG_OR_LIST, sessionSecret: SESSION_SECRET },
      authRateLimit: { limit: 1000, windowSeconds: 60 },
      oauthRateLimit: options.oauthRateLimit ?? { limit: 1000, windowSeconds: 60 },
      peerAddress: () => '198.51.100.1',
      log: recorded.log,
      mcp: (ticketDeps) =>
        createDeskMcpEndpoint({
          auth: deps,
          tickets: ticketDeps,
          version: 'test',
          sourceKinds: SOURCE_KINDS,
          redact,
          resourceMetadataUrl: oauthEndpoints(publicUrl).resourceMetadataUrl,
          log: recorded.log,
          projectAccess: everyProject,
        }),
      projectAccess: everyProject,
    });

    const call = async (path: string, init: CallInit = {}): Promise<Response> => {
      const { cookie, origin, bearer, headers, ...rest } = init;
      const merged = new Headers({ host: new URL(publicUrl).hostname, ...headers });
      if (cookie !== undefined) merged.set('cookie', cookie);
      if (origin !== undefined) merged.set('origin', origin);
      if (bearer !== undefined) merged.set('authorization', `Bearer ${bearer}`);
      return app.request(`${publicUrl}${path}`, { ...rest, headers: merged });
    };
    const json = (path: string, body: unknown, init: CallInit = {}): Promise<Response> =>
      call(path, {
        method: 'POST',
        ...init,
        headers: { 'content-type': 'application/json', ...init.headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
    const token = (params: Record<string, string>): Promise<Response> =>
      call('/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
      });
    const register = async (body: Record<string, unknown> = {}): Promise<string> => {
      const response = await json('/oauth/register', {
        client_name: 'Claude Code',
        redirect_uris: [LOOPBACK],
        ...body,
      });
      return z.object({ client_id: z.string().nonempty() }).parse(await response.json()).client_id;
    };
    const authorizeRaw = async (query: string, init: { cookie?: string } = {}): Promise<Authorization> => {
      const response = await call(`/oauth/authorize?${query}`, init);
      const location = response.headers.get('location') ?? '';
      const binding = bindingOf(response);
      return {
        response,
        requestToken: new URL(location, publicUrl).searchParams.get('request'),
        bindingName: binding?.name ?? null,
        bindingValue: cookieValue(binding?.header),
      };
    };
    const authorize = (
      clientId: string,
      pair: Pkce,
      extra: Record<string, string> = {},
      init: { cookie?: string } = {},
    ): Promise<Authorization> =>
      authorizeRaw(
        new URLSearchParams({
          response_type: 'code',
          client_id: clientId,
          redirect_uri: LOOPBACK,
          code_challenge: pair.challenge,
          code_challenge_method: 'S256',
          state: 'client-state',
          resource: `${publicUrl}/mcp`,
          ...extra,
        }).toString(),
        init,
      );
    const signIn = async (login: string, returnTo = '/board') => {
      const start = await call(`/api/auth/github/start?returnTo=${encodeURIComponent(returnTo)}`);
      const authorizeUrl = new URL(start.headers.get('location') ?? '');
      const picked = await fake.request(`/login/oauth/authorize/select?${authorizeUrl.searchParams}&login=${login}`);
      const callbackUrl = new URL(picked.headers.get('location') ?? '');
      const callback = await call(`${callbackUrl.pathname}${callbackUrl.search}`, {
        cookie: `desk_oauth_state=${cookieValue(setCookies(start).get('desk_oauth_state'))}`,
      });
      const session = cookieValue(setCookies(callback).get('desk_session'));
      if (session === null) throw new Error('sign-in did not set a session');
      return { callback, session };
    };
    const consentCookie = (authorization: Authorization, session: string): string =>
      `desk_session=${session}; ${authorization.bindingName}=${authorization.bindingValue}`;
    const show = (authorization: Authorization, session: string): Promise<Response> =>
      call(`/api/oauth/authorizations/${authorization.requestToken}`, {
        cookie: consentCookie(authorization, session),
      });
    const post = (authorization: Authorization, session: string, decision: 'approve' | 'deny'): Promise<Response> =>
      json(
        `/api/oauth/authorizations/${authorization.requestToken}/decision`,
        { decision },
        { origin: publicUrl, cookie: consentCookie(authorization, session) },
      );
    const decide = async (
      authorization: Authorization,
      session: string,
      decision: 'approve' | 'deny',
    ): Promise<Response> => {
      await show(authorization, session);
      return post(authorization, session, decision);
    };
    const mcp = (bearer: string | null, method: string, params: Record<string, unknown> = {}, name?: string) =>
      json(
        '/mcp',
        { jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: MetaFor } },
        {
          ...(bearer === null ? {} : { bearer }),
          headers: {
            host: PUBLIC_HOST,
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': MODERN_VERSION,
            'mcp-method': method,
            ...(name === undefined ? {} : { 'mcp-name': name }),
          },
        },
      );
    await run({
      deps,
      time,
      logs: recorded.lines,
      call,
      json,
      token,
      register,
      authorize,
      authorizeRaw,
      signIn,
      show,
      decide,
      post,
      mcp,
    });
  } finally {
    await scope.dispose();
    await bootScope.dispose();
    await database.dispose();
  }
}

const Tokens = z.object({
  access_token: z.string().regex(/^dsk_[A-Za-z0-9_-]{43}$/),
  token_type: z.literal('Bearer'),
  expires_in: z.number(),
  refresh_token: z.string().regex(/^dsr_[A-Za-z0-9_-]{43}$/),
  scope: z.enum(['admin', 'member']),
});
const OAuthError = z.object({ error: z.string(), error_description: z.string().nullish() });
const ToolNames = z.object({ result: z.object({ tools: z.array(z.object({ name: z.string() })) }) });
const ToolText = z.object({
  result: z.object({ content: z.array(z.object({ text: z.string() })), isError: z.boolean().nullish() }),
});
const TokenList = z.object({
  tokens: z.array(
    z.object({
      id: z.string().nonempty(),
      name: z.string(),
      revokedAt: z.string().nullable(),
      oauthClient: z.object({ id: z.string().nonempty(), name: z.string() }).nullable(),
    }),
  ),
});

async function signInAndApprove(harness: Harness, login = 'alice') {
  const clientId = await harness.register();
  const pair = pkce('flow');
  const authorization = await harness.authorize(clientId, pair);
  const { session } = await harness.signIn(login, `/connect/authorize?request=${authorization.requestToken}`);
  const approved = await harness.decide(authorization, session, 'approve');
  const redirectTo = z.object({ redirectTo: z.string() }).parse(await approved.json()).redirectTo;
  const code = new URL(redirectTo).searchParams.get('code') ?? '';
  return { clientId, pair, authorization, session, code, redirectTo };
}

describe('discovery', () => {
  test.concurrent('publishes the authorization server and the protected resource, readable cross-origin', async () => {
    await withDesk({}, async ({ call }) => {
      const server = await call('/.well-known/oauth-authorization-server', {
        headers: { origin: 'https://inspector.example.test' },
      });
      const rooted = await call('/.well-known/oauth-protected-resource');
      const pathAware = await call('/.well-known/oauth-protected-resource/mcp');
      const preflight = await call('/oauth/token', {
        method: 'OPTIONS',
        headers: { origin: 'https://inspector.example.test', 'access-control-request-method': 'POST' },
      });

      expect(server.status).toBe(200);
      expect(server.headers.get('access-control-allow-origin')).toBe('*');
      expect(await server.json()).toEqual({
        issuer: PUBLIC_URL,
        authorization_endpoint: `${PUBLIC_URL}/oauth/authorize`,
        token_endpoint: `${PUBLIC_URL}/oauth/token`,
        registration_endpoint: `${PUBLIC_URL}/oauth/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        authorization_response_iss_parameter_supported: true,
      });
      const resource = {
        resource: `${PUBLIC_URL}/mcp`,
        authorization_servers: [PUBLIC_URL],
        bearer_methods_supported: ['header'],
        resource_name: 'open-desk MCP',
      };
      expect(await rooted.json()).toEqual(resource);
      expect(await pathAware.json()).toEqual(resource);
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
    });
  });

  test.concurrent(
    '/mcp answers 401 with the metadata URL for no bearer, a malformed header and an unknown token',
    async () => {
      await withDesk({}, async ({ mcp, call }) => {
        const expected = `resource_metadata="${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp"`;

        const missing = await mcp(null, 'tools/list');
        const malformed = await call('/mcp', {
          method: 'POST',
          headers: { host: PUBLIC_HOST, authorization: 'Bearer a b' },
        });
        const unknown = await mcp('dsk_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'tools/list');

        expect(missing.status).toBe(401);
        expect(missing.headers.get('www-authenticate')).toContain(expected);
        expect(malformed.status).toBe(401);
        expect(malformed.headers.get('www-authenticate')).toContain(expected);
        expect(unknown.status).toBe(401);
        expect(unknown.headers.get('www-authenticate')).toContain(expected);
      });
    },
  );
});

describe('POST /oauth/register', () => {
  test.concurrent('registers a public client and answers its metadata without a secret', async () => {
    await withDesk({}, async ({ json }) => {
      const response = await json('/oauth/register', {
        client_name: 'Codex',
        redirect_uris: [LOOPBACK],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
        scope: 'whatever',
        logo_uri: 'https://example.test/logo.png',
      });

      const body = z
        .object({
          client_id: z.string().nonempty(),
          client_id_issued_at: z.number(),
          client_name: z.string(),
          redirect_uris: z.array(z.string()),
          grant_types: z.array(z.string()),
          response_types: z.array(z.string()),
          token_endpoint_auth_method: z.string(),
        })
        .strict()
        .parse(await response.json());
      expect(response.status).toBe(201);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(body).toMatchObject({
        client_name: 'Codex',
        redirect_uris: [LOOPBACK],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      });
    });
  });

  test.concurrent.each([
    ['a body that is not JSON', '{nope', 'invalid_client_metadata'],
    ['no redirect_uris', { client_name: 'x' }, 'invalid_client_metadata'],
    ['an empty redirect_uris', { redirect_uris: [] }, 'invalid_client_metadata'],
    [
      'a plain-http redirect URI outside loopback',
      { redirect_uris: ['http://client.example.test/cb'] },
      'invalid_redirect_uri',
    ],
    [
      'a client secret method',
      { redirect_uris: [LOOPBACK], token_endpoint_auth_method: 'client_secret_basic' },
      'invalid_client_metadata',
    ],
    [
      'grant types it does not serve',
      { redirect_uris: [LOOPBACK], grant_types: ['client_credentials'] },
      'invalid_client_metadata',
    ],
    [
      'grant types without authorization_code',
      { redirect_uris: [LOOPBACK], grant_types: ['refresh_token'] },
      'invalid_client_metadata',
    ],
    [
      'response types it does not serve',
      { redirect_uris: [LOOPBACK], response_types: ['token'] },
      'invalid_client_metadata',
    ],
  ])('refuses %s with %s', async (_label, body, error) => {
    await withDesk({}, async ({ json }) => {
      const response = await json('/oauth/register', body);

      expect(response.status).toBe(400);
      expect(OAuthError.parse(await response.json()).error).toBe(error);
    });
  });

  test.concurrent('refuses a body over 8 KiB', async () => {
    await withDesk({}, async ({ json }) => {
      const response = await json('/oauth/register', { redirect_uris: [LOOPBACK], client_name: 'x'.repeat(9000) });

      expect(response.status).toBe(413);
    });
  });

  test.concurrent('is rate limited per client', async () => {
    await withDesk({ oauthRateLimit: { limit: 3, windowSeconds: 60 } }, async ({ json }) => {
      const statuses: number[] = [];
      for (let attempt = 0; attempt < 4; attempt += 1) {
        statuses.push((await json('/oauth/register', { redirect_uris: [LOOPBACK] })).status);
      }

      expect(statuses).toEqual([201, 201, 201, 429]);
    });
  });
});

describe('GET /oauth/authorize', () => {
  test.concurrent(
    'starts a request: redirect to the consent page and a binding cookie only the consent API reads',
    async () => {
      await withDesk({}, async ({ register, authorize }) => {
        const clientId = await register();

        const started = await authorize(clientId, pkce('a'));

        const binding = bindingOf(started.response)?.header ?? '';
        expect(started.response.status).toBe(302);
        expect(started.response.headers.get('location')).toBe(`/connect/authorize?request=${started.requestToken}`);
        expect(started.response.headers.get('cache-control')).toBe('no-store');
        expect(started.requestToken).toMatch(/^oar_[A-Za-z0-9_-]{43}$/);
        expect(binding).toMatch(/HttpOnly/);
        expect(binding).toMatch(/SameSite=Lax/);
        expect(binding).toMatch(/Path=\/api\/oauth/);
        expect(binding).toMatch(/Max-Age=600/);
        expect(binding).toMatch(/Secure/);
      });
    },
  );

  test.concurrent('the binding cookie is not Secure on an http desk', async () => {
    await withDesk({ publicUrl: 'http://localhost:3600' }, async ({ register, authorize }) => {
      const started = await authorize(await register(), pkce('a'), { resource: 'http://localhost:3600/mcp' });

      expect(bindingOf(started.response)?.header).not.toMatch(/Secure/);
    });
  });

  test.concurrent(
    'an unknown client or an unregistered redirect URI gets a fixed error page and no redirect',
    async () => {
      await withDesk({}, async ({ register, authorize }) => {
        const clientId = await register();

        const unknown = await authorize('<script>alert(1)</script>', pkce('a'));
        const foreign = await authorize(clientId, pkce('a'), { redirect_uri: 'https://evil.example.test/cb' });

        for (const refused of [unknown, foreign]) {
          const html = await refused.response.text();
          expect(refused.response.status).toBe(400);
          expect(refused.response.headers.get('location')).toBeNull();
          expect(refused.response.headers.get('content-type')).toMatch(/text\/html/);
          expect(refused.response.headers.get('content-security-policy')).toContain("default-src 'none'");
          expect(html).toContain('<h1>This sign-in link cannot be used.</h1>');
          expect(html).toContain('Nothing was allowed and nothing was sent.');
          expect(html).toContain('Start the sign-in again from your AI client.');
          expect(html).toMatch(/<p class="brand"><svg[\s\S]*<b>open-desk<\/b><\/p>/);
          expect(html).not.toContain('<script');
          expect(html).not.toContain('evil.example.test');
          expect(html).not.toContain('alert(1)');
          expect(refused.bindingName).toBeNull();
        }
      });
    },
  );

  test.concurrent.each([
    ['no code_challenge', { code_challenge: '' }, 'invalid_request'],
    ['the plain method', { code_challenge_method: 'plain' }, 'invalid_request'],
    ['response_type=token', { response_type: 'token' }, 'unsupported_response_type'],
    ['a resource that is not this server', { resource: 'https://other.example.test/mcp' }, 'invalid_target'],
    ['a resource with another parameter', { resource: `${PUBLIC_URL}/mcp?scope=all` }, 'invalid_target'],
    ['a resource with two projects', { resource: `${PUBLIC_URL}/mcp?project=DESK&project=KIOSK` }, 'invalid_target'],
    [
      'a resource with an unknown tool set',
      { resource: `${PUBLIC_URL}/mcp?project=DESK&toolsets=x` },
      'invalid_target',
    ],
    ['a resource with all and a set', { resource: `${PUBLIC_URL}/mcp?toolsets=all,core` }, 'invalid_target'],
    ['a resource with a set twice', { resource: `${PUBLIC_URL}/mcp?toolsets=core,core` }, 'invalid_target'],
    ['a resource with toolsets twice', { resource: `${PUBLIC_URL}/mcp?toolsets=all&toolsets=all` }, 'invalid_target'],
    ['a resource with a strange read_only', { resource: `${PUBLIC_URL}/mcp?read_only=yes` }, 'invalid_target'],
  ])('redirects %s back to the client with %s, its state and the issuer', async (_label, extra, error) => {
    await withDesk({}, async ({ register, authorize }) => {
      const started = await authorize(await register(), pkce('a'), extra);

      const location = new URL(started.response.headers.get('location') ?? '');
      expect(started.response.status).toBe(302);
      expect(`${location.origin}${location.pathname}`).toBe(LOOPBACK);
      expect(location.searchParams.get('error')).toBe(error);
      expect(location.searchParams.get('state')).toBe('client-state');
      expect(location.searchParams.get('iss')).toBe(PUBLIC_URL);
      expect(started.bindingName).toBeNull();
    });
  });
});

describe('the consent API', () => {
  test.concurrent('says which project the client asked for', async () => {
    await withDesk({}, async ({ register, authorize, signIn, show }) => {
      const resource = `${PUBLIC_URL}/mcp?project=DESK`;
      const started = await authorize(await register(), pkce('a'), { resource });
      const { session } = await signIn('alice');

      const view = await show(started, session);

      expect(await view.json()).toMatchObject({
        project: 'DESK',
        redirectUri: LOOPBACK,
        resource: `${PUBLIC_URL}/mcp`,
      });
    });
  });

  test.concurrent('needs a browser session: no cookie is 401, a personal token is 403', async () => {
    await withDesk({}, async ({ call, deps, register, authorize }) => {
      const started = await authorize(await register(), pkce('a'));
      const [alice] = await deps.db.select({ id: users.id }).from(users).where(eq(users.handle, 'alice'));
      const adminToken = await mintTokenFor(deps, alice?.id ?? '');
      const path = `/api/oauth/authorizations/${started.requestToken}`;

      const anonymous = await call(path);
      const withToken = await call(path, { bearer: adminToken });

      expect(anonymous.status).toBe(401);
      expect(withToken.status).toBe(403);
      expect(await withToken.json()).toEqual({ error: 'session_required' });
    });
  });

  test.concurrent(
    'shows the request only to the browser that started it, with who asks and where the result goes',
    async () => {
      await withDesk({}, async ({ call, register, authorize, signIn }) => {
        const started = await authorize(await register({ client_name: 'Codex' }), pkce('a'));
        const { session } = await signIn('alice');
        const path = `/api/oauth/authorizations/${started.requestToken}`;

        const forwarded = await call(path, { cookie: `desk_session=${session}` });
        const wrongBinding = await call(path, {
          cookie: `desk_session=${session}; ${started.bindingName}=oab_${'A'.repeat(43)}`,
        });
        const malformed = await call('/api/oauth/authorizations/not-a-request', {
          cookie: `desk_session=${session}; ${started.bindingName}=${started.bindingValue}`,
        });
        const owner = await call(path, {
          cookie: `desk_session=${session}; ${started.bindingName}=${started.bindingValue}`,
        });

        expect(forwarded.status).toBe(404);
        expect(await forwarded.json()).toEqual({ error: 'authorization_not_found' });
        expect(wrongBinding.status).toBe(404);
        expect(malformed.status).toBe(404);
        expect(owner.status).toBe(200);
        expect(owner.headers.get('cache-control')).toBe('no-store');
        expect(await owner.json()).toMatchObject({
          client: { name: 'Codex' },
          redirectUri: LOOPBACK,
          redirect: { kind: 'loopback', host: '127.0.0.1' },
          resource: `${PUBLIC_URL}/mcp`,
          user: { handle: 'alice', role: 'admin' },
        });
      });
    },
  );

  test.concurrent('a decision from a page that is not the desk is refused and leaves the request open', async () => {
    await withDesk({}, async ({ json, call, register, authorize, signIn }) => {
      const started = await authorize(await register(), pkce('a'));
      const { session } = await signIn('alice');
      const cookie = `desk_session=${session}; ${started.bindingName}=${started.bindingValue}`;
      const path = `/api/oauth/authorizations/${started.requestToken}`;

      const foreign = await json(
        `${path}/decision`,
        { decision: 'approve' },
        { origin: 'https://evil.example.test', cookie },
      );
      const none = await json(`${path}/decision`, { decision: 'approve' }, { cookie });
      const still = await call(path, { cookie });

      expect(foreign.status).toBe(403);
      expect(none.status).toBe(403);
      expect(await foreign.json()).toEqual({ error: 'origin_mismatch' });
      expect(still.status).toBe(200);
    });
  });

  test.concurrent(
    'approving answers the redirect with code, state and issuer, drops the cookie and works once',
    async () => {
      await withDesk({}, async (harness) => {
        const { authorization, session, redirectTo } = await signInAndApprove(harness);

        const location = new URL(redirectTo);
        const again = await harness.decide(authorization, session, 'approve');
        const denyAfter = await harness.decide(authorization, session, 'deny');
        const reread = await harness.call(`/api/oauth/authorizations/${authorization.requestToken}`, {
          cookie: `desk_session=${session}; ${authorization.bindingName}=${authorization.bindingValue}`,
        });

        expect(`${location.origin}${location.pathname}`).toBe(LOOPBACK);
        expect(location.searchParams.get('code')).toMatch(/^oac_[A-Za-z0-9_-]{43}$/);
        expect(location.searchParams.get('state')).toBe('client-state');
        expect(location.searchParams.get('iss')).toBe(PUBLIC_URL);
        expect(again.status).toBe(409);
        expect(await again.json()).toEqual({ error: 'authorization_decided' });
        expect(denyAfter.status).toBe(409);
        expect(reread.status).toBe(409);
        const forgotten = await harness.call(`/api/oauth/authorizations/${authorization.requestToken}`, {
          cookie: `desk_session=${session}`,
        });
        expect(forgotten.status).toBe(409);
        expect(await forgotten.json()).toEqual({ error: 'authorization_decided' });
      });
    },
  );

  test.concurrent('the decision response clears the binding cookie', async () => {
    await withDesk({}, async ({ register, authorize, signIn, decide }) => {
      const started = await authorize(await register(), pkce('a'));
      const { session } = await signIn('alice');

      const response = await decide(started, session, 'approve');

      expect(setCookies(response).get(started.bindingName ?? '')).toMatch(/Max-Age=0/);
    });
  });

  test.concurrent('denying answers access_denied with the state and no code', async () => {
    await withDesk({}, async ({ register, authorize, signIn, decide }) => {
      const started = await authorize(await register(), pkce('a'));
      const { session } = await signIn('alice');

      const response = await decide(started, session, 'deny');

      const location = new URL(z.object({ redirectTo: z.string() }).parse(await response.json()).redirectTo);
      expect(response.status).toBe(200);
      expect(location.searchParams.get('error')).toBe('access_denied');
      expect(location.searchParams.get('state')).toBe('client-state');
      expect(location.searchParams.has('code')).toBe(false);
    });
  });

  test.concurrent('refuses a decision that is neither approve nor deny, and extra fields', async () => {
    await withDesk({}, async ({ json, register, authorize, signIn }) => {
      const started = await authorize(await register(), pkce('a'));
      const { session } = await signIn('alice');
      const init = {
        origin: PUBLIC_URL,
        cookie: `desk_session=${session}; ${started.bindingName}=${started.bindingValue}`,
      };
      const path = `/api/oauth/authorizations/${started.requestToken}/decision`;

      const unknown = await json(path, { decision: 'maybe' }, init);
      const extra = await json(path, { decision: 'approve', role: 'admin' }, init);
      const notJson = await json(path, '{nope', init);

      expect([unknown.status, extra.status, notJson.status]).toEqual([400, 400, 400]);
    });
  });

  test.concurrent('a request left for more than ten minutes is gone (410)', async () => {
    await withDesk({}, async ({ call, time, register, authorize, signIn, decide }) => {
      const started = await authorize(await register(), pkce('a'));
      const { session } = await signIn('alice');
      time.advance({ minutes: 11 });

      const shown = await call(`/api/oauth/authorizations/${started.requestToken}`, {
        cookie: `desk_session=${session}; ${started.bindingName}=${started.bindingValue}`,
      });
      const decided = await decide(started, session, 'approve');

      expect(shown.status).toBe(410);
      expect(decided.status).toBe(410);
    });
  });
});

describe('POST /oauth/token', () => {
  test.concurrent('exchanges the code for tokens, with the JSON shape and headers clients expect', async () => {
    await withDesk({}, async (harness) => {
      const { clientId, pair, code } = await signInAndApprove(harness);

      const response = await harness.token({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        code_verifier: pair.verifier,
        redirect_uri: LOOPBACK,
        resource: `${PUBLIC_URL}/mcp`,
      });

      const tokens = Tokens.parse(await response.json());
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(tokens.expires_in).toBe(3600);
    });
  });

  test.concurrent.each([
    ['JSON instead of a form', { json: true }, 400, 'invalid_request'],
    ['an unknown grant type', { params: { grant_type: 'password' } }, 400, 'unsupported_grant_type'],
    ['a missing client_id', { params: { grant_type: 'refresh_token', refresh_token: 'x' } }, 400, 'invalid_request'],
    [
      'a client that is not registered',
      { params: { grant_type: 'refresh_token', client_id: 'nobody', refresh_token: 'x' } },
      401,
      'invalid_client',
    ],
    [
      'a code without a verifier',
      { registered: true, params: { grant_type: 'authorization_code', code: 'x' } },
      400,
      'invalid_request',
    ],
    [
      'a refresh grant without a refresh token',
      { registered: true, params: { grant_type: 'refresh_token' } },
      400,
      'invalid_request',
    ],
  ])('refuses %s', async (_label, request, status, error) => {
    await withDesk({}, async ({ call, token, register }) => {
      const clientId = 'registered' in request ? await register() : null;

      const response =
        'json' in request
          ? await call('/oauth/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
          : await token({ ...(clientId === null ? {} : { client_id: clientId }), ...request.params });

      expect(response.status).toBe(status);
      expect(OAuthError.parse(await response.json()).error).toBe(error);
    });
  });

  test.concurrent('a parameter sent twice is refused', async () => {
    await withDesk({}, async ({ call, register }) => {
      const clientId = await register();

      const response = await call('/oauth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: `grant_type=refresh_token&grant_type=authorization_code&client_id=${clientId}`,
      });

      expect(response.status).toBe(400);
      expect(OAuthError.parse(await response.json()).error).toBe('invalid_request');
    });
  });

  test.concurrent(
    'a wrong verifier is invalid_grant; a code spent twice revokes the grant and is logged without values',
    async () => {
      await withDesk({}, async (harness) => {
        const { clientId, pair, code } = await signInAndApprove(harness);
        const exchange = { grant_type: 'authorization_code', client_id: clientId, code, code_verifier: pair.verifier };

        const first = Tokens.parse(await (await harness.token(exchange)).json());
        const replay = await harness.token(exchange);

        expect(replay.status).toBe(400);
        expect(OAuthError.parse(await replay.json()).error).toBe('invalid_grant');
        expect(await verifyToken(harness.deps, first.access_token, { oauthSignIn: true })).toBeNull();
        expect(harness.logs.some((line) => line.level === 'warn' && line.attributes?.event === 'code_replay')).toBe(
          true,
        );
        expect(JSON.stringify(harness.logs)).not.toContain(code);
        expect(JSON.stringify(harness.logs)).not.toContain(first.refresh_token);
      });
    },
  );
});

describe('a client signing in end to end', () => {
  test.concurrent(
    'discovers, registers, signs in through the desk login, uses /mcp, refreshes, is revoked, and is refused',
    async () => {
      await withDesk({}, async (harness) => {
        const { call, token, register, authorize, signIn, decide, mcp, deps, logs } = harness;
        const clientId = await register({ client_name: 'Claude Code' });
        const pair = pkce('journey');
        const started = await authorize(clientId, pair);
        const consent = `/connect/authorize?request=${started.requestToken}`;

        const { callback, session } = await signIn('alice', consent);
        const approved = await decide(started, session, 'approve');
        const code =
          new URL(z.object({ redirectTo: z.string() }).parse(await approved.json()).redirectTo).searchParams.get(
            'code',
          ) ?? '';
        const tokens = Tokens.parse(
          await (
            await token({
              grant_type: 'authorization_code',
              client_id: clientId,
              code,
              code_verifier: pair.verifier,
              redirect_uri: LOOPBACK,
              resource: `${PUBLIC_URL}/mcp`,
            })
          ).json(),
        );
        const listed = ToolNames.parse(await (await mcp(tokens.access_token, 'tools/list')).json());
        const whoami = ToolText.parse(
          await (await mcp(tokens.access_token, 'tools/call', { name: 'whoami', arguments: {} }, 'whoami')).json(),
        );
        const refreshed = Tokens.parse(
          await (
            await token({ grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token })
          ).json(),
        );
        const refreshedList = await mcp(refreshed.access_token, 'tools/list');
        const tokenRows = TokenList.parse(
          await (await call('/api/tokens', { cookie: `desk_session=${session}` })).json(),
        );
        const signInRow = tokenRows.tokens.find((row) => row.oauthClient !== null);
        const revoke = await call(`/api/tokens/${signInRow?.id}`, {
          method: 'DELETE',
          origin: PUBLIC_URL,
          cookie: `desk_session=${session}`,
        });
        const afterRevoke = await mcp(refreshed.access_token, 'tools/list');
        const refreshAfterRevoke = await token({
          grant_type: 'refresh_token',
          client_id: clientId,
          refresh_token: refreshed.refresh_token,
        });

        expect(callback.headers.get('location')).toBe(consent);
        expect(listed.result.tools.map((tool) => tool.name)).toContain('whoami');
        expect(whoami.result.content[0]?.text).toContain('alice');
        expect(refreshedList.status).toBe(200);
        expect(signInRow).toMatchObject({
          name: 'Claude Code',
          oauthClient: { id: clientId, name: 'Claude Code' },
          revokedAt: null,
        });
        expect(revoke.status).toBe(200);
        expect(afterRevoke.status).toBe(401);
        expect(refreshAfterRevoke.status).toBe(400);
        expect(OAuthError.parse(await refreshAfterRevoke.json()).error).toBe('invalid_grant');
        const logged = JSON.stringify(logs);
        expect(
          [code, tokens.access_token, tokens.refresh_token, refreshed.access_token, refreshed.refresh_token].some(
            (secret) => logged.includes(secret),
          ),
        ).toBe(false);
        expect(await verifyToken(deps, tokens.access_token, { oauthSignIn: true })).toBeNull();
      });
    },
  );

  test.concurrent('signs in from an address with a project, and the token works and refreshes there', async () => {
    await withDesk({}, async ({ call, json, token, register, authorize, signIn, decide }) => {
      const address = '/mcp?project=desk';
      const resource = `${PUBLIC_URL}${address}`;
      const challenged = await call(address, { method: 'POST', headers: { host: PUBLIC_HOST } });
      const metadataPath = '/.well-known/oauth-protected-resource/mcp?project=desk';
      const metadata = await call(metadataPath);
      const other = await call('/.well-known/oauth-protected-resource/mcp?project=desk&x=%22');
      const whoami = (bearer: string) =>
        json(
          address,
          { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'whoami', arguments: {}, _meta: MetaFor } },
          {
            bearer,
            headers: {
              host: PUBLIC_HOST,
              accept: 'application/json, text/event-stream',
              'mcp-protocol-version': MODERN_VERSION,
              'mcp-method': 'tools/call',
              'mcp-name': 'whoami',
            },
          },
        );

      const clientId = await register();
      const pair = pkce('project');
      const started = await authorize(clientId, pair, { resource });
      const { session } = await signIn('alice', `/connect/authorize?request=${started.requestToken}`);
      const approved = await decide(started, session, 'approve');
      const redirectTo = z.object({ redirectTo: z.string() }).parse(await approved.json()).redirectTo;
      const tokens = Tokens.parse(
        await (
          await token({
            grant_type: 'authorization_code',
            client_id: clientId,
            code: new URL(redirectTo).searchParams.get('code') ?? '',
            code_verifier: pair.verifier,
            redirect_uri: LOOPBACK,
            resource,
          })
        ).json(),
      );
      const refreshed = Tokens.parse(
        await (
          await token({
            grant_type: 'refresh_token',
            client_id: clientId,
            refresh_token: tokens.refresh_token,
            resource,
          })
        ).json(),
      );
      const used = ToolText.parse(await (await whoami(refreshed.access_token)).json());

      expect(challenged.headers.get('www-authenticate')).toContain(`resource_metadata="${PUBLIC_URL}${metadataPath}"`);
      expect(await metadata.json()).toMatchObject({ resource });
      expect(await other.json()).toMatchObject({ resource: `${PUBLIC_URL}/mcp` });
      expect(JSON.parse(used.result.content[0]?.text ?? 'null')).toMatchObject({ limitedToProject: 'DESK' });
    });
  });

  test.concurrent('a refresh token used twice ends the sign-in, so the newest bearer stops too', async () => {
    await withDesk({}, async (harness) => {
      const { clientId, pair, code } = await signInAndApprove(harness);
      const tokens = Tokens.parse(
        await (
          await harness.token({
            grant_type: 'authorization_code',
            client_id: clientId,
            code,
            code_verifier: pair.verifier,
          })
        ).json(),
      );
      const refresh = (refreshToken: string) =>
        harness.token({ grant_type: 'refresh_token', client_id: clientId, refresh_token: refreshToken });
      const next = Tokens.parse(await (await refresh(tokens.refresh_token)).json());

      const reuse = await refresh(tokens.refresh_token);
      const afterReuse = await harness.mcp(next.access_token, 'tools/list');

      expect(reuse.status).toBe(400);
      expect(afterReuse.status).toBe(401);
      expect(harness.logs.some((line) => line.level === 'warn' && line.attributes?.event === 'refresh_reuse')).toBe(
        true,
      );
    });
  });

  test.concurrent('personal dsk_ tokens still open /mcp exactly as before', async () => {
    await withDesk({}, async ({ deps, mcp }) => {
      const [alice] = await deps.db.select({ id: users.id }).from(users).where(eq(users.handle, 'alice'));
      const personal = await mintTokenFor(deps, alice?.id ?? '');

      const response = await mcp(personal, 'tools/list');

      expect(response.status).toBe(200);
      expect(ToolNames.parse(await response.json()).result.tools.length).toBeGreaterThan(0);
    });
  });
});

async function exchangeApproved(harness: Harness, login = 'alice'): Promise<z.infer<typeof Tokens>> {
  const { clientId, pair, code } = await signInAndApprove(harness, login);
  const response = await harness.token({
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    code_verifier: pair.verifier,
    redirect_uri: LOOPBACK,
    resource: `${PUBLIC_URL}/mcp`,
  });
  return Tokens.parse(await response.json());
}

async function issueOAuthAccessDirectly(harness: Harness): Promise<string> {
  const [alice] = await harness.deps.db.select({ id: users.id }).from(users).where(eq(users.handle, 'alice'));
  const deps = { ...harness.deps, endpoints: oauthEndpoints(PUBLIC_URL) };
  const clientId = await registerTestClient(deps);
  const approved = await approveAuthorization(deps, {
    clientId,
    person: { id: alice?.id ?? '', handle: 'alice', role: 'admin' },
  });
  const issued = await exchangeCode(deps, {
    clientId,
    code: approved.code,
    codeVerifier: approved.verifier,
    redirectUri: approved.redirectUri,
    resource: null,
  });
  if (issued.status !== 'issued') throw new Error('no OAuth access token was issued');
  return issued.accessToken;
}

describe('an OAuth access token is an MCP credential, nothing else', () => {
  test.concurrent(
    'an admin sign-in opens /mcp but cannot invite a user or read /api/me, while a personal token still can',
    async () => {
      await withDesk({}, async (harness) => {
        const { call, json, mcp, deps } = harness;
        const tokens = await exchangeApproved(harness);
        const [alice] = await deps.db.select({ id: users.id }).from(users).where(eq(users.handle, 'alice'));
        const personal = await mintTokenFor(deps, alice?.id ?? '');
        const invite = (bearer: string) =>
          json('/api/users', { githubLogin: 'friend-of-alice', role: 'member' }, { bearer });

        const refusedInvite = await invite(tokens.access_token);
        const invitedByOAuth = await deps.db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.githubLogin, 'friend-of-alice'));
        const refusedMe = await call('/api/me', { bearer: tokens.access_token });
        const onMcp = await mcp(tokens.access_token, 'tools/list');
        const acceptedInvite = await invite(personal);

        expect(refusedInvite.status).toBe(401);
        expect(await refusedInvite.json()).toEqual({ error: 'invalid_token' });
        expect(refusedInvite.headers.get('www-authenticate')).toBe('Bearer error="invalid_token"');
        expect(invitedByOAuth).toHaveLength(0);
        expect(refusedMe.status).toBe(401);
        expect(onMcp.status).toBe(200);
        expect(acceptedInvite.status).toBe(201);
      });
    },
  );

  test.concurrent('a directly issued access token works on /mcp', async () => {
    await withDesk({}, async (harness) => {
      const access = await issueOAuthAccessDirectly(harness);

      const response = await harness.mcp(access, 'tools/list');

      expect(response.status).toBe(200);
    });
  });
});

describe('consent is answered by the session it was shown to', () => {
  test.concurrent(
    'a signed-out start binds to the session that first sees consent, and another session cannot approve',
    async () => {
      await withDesk({}, async ({ deps, register, authorize, signIn, show, post }) => {
        const started = await authorize(await register(), pkce('swap'));
        const { session: member } = await signIn('bob');
        const { session: admin } = await signIn('alice');

        const shown = await show(started, member);
        const hijack = await post(started, admin, 'approve');
        const shownToAdmin = await show(started, admin);
        const [row] = await deps.db.select().from(oauthAuthorizations);
        const own = await post(started, member, 'approve');

        expect(shown.status).toBe(200);
        expect(await shown.json()).toMatchObject({ user: { handle: 'bob', role: 'member' } });
        expect(hijack.status).toBe(403);
        expect(await hijack.json()).toEqual({ error: 'authorization_session_mismatch' });
        expect(shownToAdmin.status).toBe(403);
        expect(row?.decision).toBeNull();
        expect(row?.sessionId).not.toBeNull();
        expect(own.status).toBe(200);
      });
    },
  );

  test.concurrent('a start from a signed-in browser is bound at the start', async () => {
    await withDesk({}, async ({ deps, register, authorize, signIn, show }) => {
      const { session: member } = await signIn('bob');
      const { session: admin } = await signIn('alice');
      const started = await authorize(await register(), pkce('bound'), {}, { cookie: `desk_session=${member}` });

      const [row] = await deps.db.select().from(oauthAuthorizations);
      const byAdmin = await show(started, admin);
      const byMember = await show(started, member);

      expect(row?.sessionId).not.toBeNull();
      expect(byAdmin.status).toBe(403);
      expect(byMember.status).toBe(200);
    });
  });

  test.concurrent('a decision on a request nobody was shown is refused', async () => {
    await withDesk({}, async ({ deps, register, authorize, signIn, post }) => {
      const started = await authorize(await register(), pkce('blind'));
      const { session } = await signIn('alice');

      const blind = await post(started, session, 'approve');

      const [row] = await deps.db.select().from(oauthAuthorizations);
      expect(blind.status).toBe(403);
      expect(row?.decision).toBeNull();
    });
  });
});

describe('errors never carry the browser to a site the person has not seen', () => {
  test.concurrent.each([
    ['an https site', 'https://client.example.test/cb'],
    ['an app scheme', 'com.example.app:/cb'],
  ])('an invalid request from %s is explained on the desk, with no redirect', async (_label, redirectUri) => {
    await withDesk({}, async ({ register, authorize }) => {
      const clientId = await register({ redirect_uris: [redirectUri] });

      const started = await authorize(clientId, pkce('a'), { redirect_uri: redirectUri, response_type: 'token' });

      const html = await started.response.text();
      expect(started.response.status).toBe(400);
      expect(started.response.headers.get('location')).toBeNull();
      expect(started.response.headers.get('content-security-policy')).toContain("default-src 'none'");
      expect(html).toContain('<h1>This sign-in request cannot be used.</h1>');
      expect(html).toContain('Nothing was sent to the program that asked.');
      expect(html).toContain('Only response_type=code is supported.');
      expect(html).not.toContain('<script');
      expect(html).not.toContain('client.example.test');
      expect(html).not.toContain('com.example.app');
      expect(started.bindingName).toBeNull();
    });
  });
});

describe('a request names each parameter once', () => {
  const query = (clientId: string, pairs: [string, string][]) =>
    new URLSearchParams([
      ['response_type', 'code'],
      ['client_id', clientId],
      ['code_challenge', pkce('a').challenge],
      ['code_challenge_method', 'S256'],
      ...pairs,
    ]).toString();

  test.concurrent('a repeated redirect_uri or client_id is a local error, never a default', async () => {
    await withDesk({}, async ({ register, authorizeRaw }) => {
      const clientId = await register();

      const twiceRedirect = await authorizeRaw(
        query(clientId, [
          ['redirect_uri', LOOPBACK],
          ['redirect_uri', LOOPBACK],
        ]),
      );
      const twiceClient = await authorizeRaw(
        `${query(clientId, [['redirect_uri', LOOPBACK]])}&client_id=${encodeURIComponent(clientId)}`,
      );

      for (const refused of [twiceRedirect, twiceClient]) {
        expect(refused.response.status).toBe(400);
        expect(refused.response.headers.get('location')).toBeNull();
        expect(refused.bindingName).toBeNull();
      }
    });
  });

  test.concurrent.each([
    [
      'state',
      [
        ['state', 'one'],
        ['state', 'two'],
      ],
    ],
    [
      'resource',
      [
        ['resource', `${PUBLIC_URL}/mcp`],
        ['resource', `${PUBLIC_URL}/mcp`],
      ],
    ],
    [
      'resource, one of them another server',
      [
        ['resource', `${PUBLIC_URL}/mcp`],
        ['resource', 'https://other.example.test/mcp'],
      ],
    ],
    ['response_type', [['response_type', 'code']]],
    ['code_challenge', [['code_challenge', pkce('b').challenge]]],
    ['code_challenge_method', [['code_challenge_method', 'S256']]],
  ] satisfies [string, [string, string][]][])(
    'a repeated %s is invalid_request, redirected to the loopback client',
    async (_label, extra) => {
      await withDesk({}, async ({ register, authorizeRaw }) => {
        const clientId = await register();

        const started = await authorizeRaw(query(clientId, [['redirect_uri', LOOPBACK], ...extra]));

        const location = new URL(started.response.headers.get('location') ?? 'http://missing.invalid');
        expect(started.response.status).toBe(302);
        expect(`${location.origin}${location.pathname}`).toBe(LOOPBACK);
        expect(location.searchParams.get('error')).toBe('invalid_request');
        expect(location.searchParams.has('state')).toBe(false);
        expect(started.bindingName).toBeNull();
      });
    },
  );
});

describe('what the token response states', () => {
  test.concurrent('says the role the sign-in acts with, and ignores a requested scope', async () => {
    await withDesk({}, async (harness) => {
      const clientId = await harness.register();
      const pair = pkce('scope');
      const authorization = await harness.authorize(clientId, pair, { scope: 'openid offline_access' });
      const { session } = await harness.signIn('bob', `/connect/authorize?request=${authorization.requestToken}`);
      const approved = await harness.decide(authorization, session, 'approve');
      const redirectTo = z.object({ redirectTo: z.string() }).parse(await approved.json()).redirectTo;

      const response = await harness.token({
        grant_type: 'authorization_code',
        client_id: clientId,
        code: new URL(redirectTo).searchParams.get('code') ?? '',
        code_verifier: pair.verifier,
        scope: 'admin',
      });

      expect(authorization.response.status).toBe(302);
      expect(Tokens.parse(await response.json())).toMatchObject({ scope: 'member', expires_in: 3600 });
    });
  });
});

describe('anonymous registration is bounded per source', () => {
  test.concurrent(
    'one address cannot hold more than the per-source cap of clients that never signed anyone in',
    async () => {
      await withDesk({}, async ({ json, deps }) => {
        const statuses: number[] = [];
        for (let attempt = 0; attempt <= OAUTH_MAX_UNVERIFIED_CLIENTS_PER_SOURCE; attempt += 1) {
          statuses.push((await json('/oauth/register', { redirect_uris: [LOOPBACK] })).status);
        }

        const stored = await deps.db.select({ source: oauthClients.registeredFrom }).from(oauthClients);
        expect(statuses.slice(0, -1).every((status) => status === 201)).toBe(true);
        expect(statuses.at(-1)).toBe(429);
        expect(stored).toHaveLength(OAUTH_MAX_UNVERIFIED_CLIENTS_PER_SOURCE);
        expect(stored.every((row) => /^[0-9a-f]{64}$/.test(row.source ?? ''))).toBe(true);
        expect(JSON.stringify(stored)).not.toContain('198.51.100.1');
      });
    },
  );
});

describe('signing in from an address with tool sets and read-only', () => {
  test.concurrent.each([
    { search: '?toolsets=all&project=kiosk', limitedTo: 'KIOSK', readOnly: false, listsCreate: true },
    {
      search: '?read_only=true&toolsets=core,workflow&project=KIOSK',
      limitedTo: 'KIOSK',
      readOnly: true,
      listsCreate: false,
    },
    {
      search: '?project=kiosk&toolsets=errors,core&read_only=false',
      limitedTo: 'KIOSK',
      readOnly: false,
      listsCreate: false,
    },
    { search: '?toolsets=workflow&read_only=true', limitedTo: null, readOnly: true, listsCreate: false },
    { search: '?read_only=true', limitedTo: null, readOnly: true, listsCreate: false },
  ])('$search: challenge, metadata, consent, tokens and calls keep the address', async (wanted) => {
    await withDesk({}, async ({ deps, call, json, token, register, authorize, signIn, show, decide }) => {
      await insertProjects(deps, [{ key: 'KIOSK', name: 'kiosk', isDefault: false, repos: [] }]);
      const address = `/mcp${wanted.search}`;
      const resource = `${PUBLIC_URL}${address}`;
      const metadataPath = `/.well-known/oauth-protected-resource/mcp${wanted.search}`;
      const rpc = (bearer: string | null, method: string, params: Record<string, unknown> = {}) =>
        json(
          address,
          { jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: MetaFor } },
          {
            ...(bearer === null ? {} : { bearer }),
            headers: {
              host: PUBLIC_HOST,
              accept: 'application/json, text/event-stream',
              'mcp-protocol-version': MODERN_VERSION,
              'mcp-method': method,
              ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
            },
          },
        );
      const Answer = z.object({
        result: z.object({ structuredContent: z.record(z.string(), z.unknown()) }).nullish(),
        error: z.object({ code: z.number() }).nullish(),
      });
      const tool = async (bearer: string, name: string, args: Record<string, unknown> = {}) =>
        Answer.parse(await (await rpc(bearer, 'tools/call', { name, arguments: args })).json());

      const challenged = await rpc(null, 'tools/list');
      const metadata = await call(metadataPath);
      const clientId = await register();
      const pair = pkce('sets');
      const started = await authorize(clientId, pair, { resource });
      const { session } = await signIn('alice', `/connect/authorize?request=${started.requestToken}`);
      const consent = await (await show(started, session)).json();
      const approved = await decide(started, session, 'approve');
      const redirectTo = z.object({ redirectTo: z.string() }).parse(await approved.json()).redirectTo;
      const issued = Tokens.parse(
        await (
          await token({
            grant_type: 'authorization_code',
            client_id: clientId,
            code: new URL(redirectTo).searchParams.get('code') ?? '',
            code_verifier: pair.verifier,
            redirect_uri: LOOPBACK,
            resource,
          })
        ).json(),
      );
      const refreshed = Tokens.parse(
        await (
          await token({
            grant_type: 'refresh_token',
            client_id: clientId,
            refresh_token: issued.refresh_token,
            resource,
          })
        ).json(),
      );
      const bearer = refreshed.access_token;
      const listed = ToolNames.parse(await (await rpc(bearer, 'tools/list')).json()).result.tools.map(
        (entry) => entry.name,
      );
      const whoami = (await tool(bearer, 'whoami')).result?.structuredContent ?? {};
      const filed = await tool(bearer, 'create_ticket', {
        type: 'task',
        title: 'filed over a sign-in',
        summary: 'why',
        acceptanceCriteria: 'done',
        ...(wanted.limitedTo === null ? { project: 'DESK' } : {}),
      });

      expect(challenged.headers.get('www-authenticate')).toContain(`resource_metadata="${PUBLIC_URL}${metadataPath}"`);
      expect(await metadata.json()).toMatchObject({ resource });
      expect(consent).toMatchObject({ project: wanted.limitedTo, resource: `${PUBLIC_URL}/mcp` });
      expect(whoami).toMatchObject(wanted.limitedTo === null ? {} : { limitedToProject: wanted.limitedTo });
      expect('limitedToProject' in whoami).toBe(wanted.limitedTo !== null);
      expect(listed.includes('create_ticket')).toBe(wanted.listsCreate);
      expect(filed.error?.code ?? null).toBe(wanted.readOnly ? -32602 : null);
    });
  });

  test.concurrent('a wrong combination never reaches the metadata, the code exchange or a tool', async () => {
    await withDesk({}, async (harness) => {
      const { clientId, pair, code } = await signInAndApprove(harness);
      const wrong = '?project=DESK&toolsets=all&read_only=maybe';

      const metadata = await harness.call(`/.well-known/oauth-protected-resource/mcp${wrong}`);
      const exchanged = await harness.token({
        grant_type: 'authorization_code',
        client_id: clientId,
        code,
        code_verifier: pair.verifier,
        resource: `${PUBLIC_URL}/mcp${wrong}`,
      });
      const tokens = Tokens.parse(
        await (
          await harness.token({
            grant_type: 'authorization_code',
            client_id: clientId,
            code,
            code_verifier: pair.verifier,
          })
        ).json(),
      );
      const called = await harness.json(
        `/mcp${wrong}`,
        { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
        { bearer: tokens.access_token },
      );

      expect(await metadata.json()).toMatchObject({ resource: `${PUBLIC_URL}/mcp` });
      expect(OAuthError.parse(await exchanged.json()).error).toBe('invalid_target');
      expect(called.status).toBe(400);
    });
  });
});
