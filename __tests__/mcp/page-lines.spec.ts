import { execFileSync } from 'node:child_process';
import { applyBootstrapAdminFromEnv } from '@desk/domain/auth.ts';
import { resolveSession } from '@desk/domain/login.ts';
import { oauthEndpoints } from '@desk/domain/oauth-endpoints.ts';
import { everyProject } from '@desk/domain/project-access.ts';
import { createApp } from '@desk/http/app.ts';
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
import {
  Client,
  type OAuthClientProvider,
  StreamableHTTPClientTransport,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { createScope, preset } from '@pumped-fn/lite';
import { createFakeGithubOAuth } from '@scripts/fake-github-oauth.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { createTestDatabase, resolveAuthDeps } from '@tests/foundation.ts';
import {
  type ClientId,
  type Limits,
  repositoryFile,
  type Script,
  signInScript,
  tokenScript,
} from '@web/client-lines.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'https://localhost:3600';
const FAKE_URL = 'http://localhost:3599';
const SESSION_SECRET = 'session-secret-for-page-lines';
const LOOPBACK = 'http://127.0.0.1:53682/callback';

const EVERYTHING: Limits = { project: null, access: 'work', everywhere: false };
const LIMITED: Limits = { project: 'SHOP', access: 'read', everywhere: true };

type Desk = {
  call(path: string, init?: RequestInit): Promise<Response>;
  session: string;
  token(name: string): Promise<string>;
};

function cookie(response: Response, name: string): string {
  const header = response.headers.getSetCookie().find((entry) => entry.startsWith(`${name}=`)) ?? '';
  return header.slice(name.length + 1, header.indexOf(';'));
}

async function withDesk(run: (desk: Desk) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const bootScope = createScope();
  const github = createFakeGithubOAuth({ random: await bootScope.resolve(randomUtility), org: 'acme' });
  const transport = createGithubOAuthTransport(
    {
      oauthBaseUrl: FAKE_URL,
      apiBaseUrl: FAKE_URL,
      clientId: FAKE_GITHUB_CLIENT_ID,
      clientSecret: FAKE_GITHUB_CLIENT_SECRET,
    },
    async (url, init) => github.request(url, init),
  );
  const scope = createScope({
    presets: [preset(deskDatabaseUrl, database.url), preset(githubOAuthTransport, transport)],
  });
  try {
    const deps = await resolveAuthDeps(scope);
    await applyBootstrapAdminFromEnv(deps, 'alice');
    await insertProjects(deps, [{ key: 'SHOP', name: 'Online shop', isDefault: false, repos: [] }]);
    const redact = await scope.resolve(redactUtility);
    const app = createApp({
      ...deps,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: null,
      resolveSession: (value) => resolveSession({ ...deps, sessionSecret: SESSION_SECRET }, value),
      login: {
        oauth: await scope.resolve(githubOAuthTransport),
        access: { mode: 'org-or-list', org: 'acme', allowedLogins: [] },
        sessionSecret: SESSION_SECRET,
      },
      mcp: (tickets) =>
        createDeskMcpEndpoint({
          auth: deps,
          tickets,
          version: 'test',
          sourceKinds: SOURCE_KINDS,
          redact,
          resourceMetadataUrl: oauthEndpoints(PUBLIC_URL).resourceMetadataUrl,
          log: silentLog,
          projectAccess: everyProject,
        }),
      projectAccess: everyProject,
    });
    const call = async (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set('host', new URL(PUBLIC_URL).hostname);
      return app.request(new URL(path, PUBLIC_URL).toString(), { ...init, headers });
    };
    const start = await call('/api/auth/github/start?returnTo=%2Fconnect');
    const asked = new URL(start.headers.get('location') ?? '');
    const picked = await github.request(`/login/oauth/authorize/select?${asked.searchParams}&login=alice`);
    const back = new URL(picked.headers.get('location') ?? '');
    const signedIn = await call(`${back.pathname}${back.search}`, {
      headers: { cookie: `desk_oauth_state=${cookie(start, 'desk_oauth_state')}` },
    });
    const session = cookie(signedIn, 'desk_session');
    const token = async (name: string) => {
      const made = await call('/api/tokens', {
        method: 'POST',
        headers: { cookie: `desk_session=${session}`, origin: PUBLIC_URL, 'content-type': 'application/json' },
        body: JSON.stringify({ name, ttlDays: 90 }),
      });
      return z.object({ plaintext: z.string() }).parse(await made.json()).plaintext;
    };
    await run({ call, session, token });
  } finally {
    await scope.dispose();
    await bootScope.dispose();
    await database.dispose();
  }
}

type Reached = { url: string; authorization: string | null };

function shell(script: string): { words: string[]; variable: string } {
  const stub = 'claude() { printf "%s\\0" claude "$@"; }; codex() { printf "%s\\0" codex "$@"; };';
  const printed = execFileSync('sh', ['-c', `${stub}\n${script}\nprintf "\\1%s" "$DESK_MCP_TOKEN"`], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '' },
  });
  const [words = '', variable = ''] = printed.split('\x01');
  return { words: words.split('\0').slice(0, -1), variable };
}

const after = (words: readonly string[], flag: string): string | null => {
  const at = words.indexOf(flag);
  return at === -1 ? null : (words[at + 1] ?? null);
};

const Desktop = z.object({
  mcpServers: z.object({
    desk: z.object({ args: z.array(z.string()), env: z.object({ AUTH_HEADER: z.string() }) }),
  }),
});
const Repository = z.object({
  mcpServers: z.object({ desk: z.object({ url: z.string(), headers: z.object({ Authorization: z.string() }) }) }),
});

function read(client: ClientId, { text }: Script): Reached {
  if (client === 'claude-desktop') {
    const { desk } = Desktop.parse(JSON.parse(text)).mcpServers;
    return { url: desk.args[2] ?? '', authorization: desk.env.AUTH_HEADER };
  }
  if (client === 'other') {
    const [url = '', header] = text.split('\n');
    return { url, authorization: header?.replace('Authorization: ', '') ?? null };
  }
  const { words, variable } = shell(text);
  if (client === 'codex') {
    const named = after(words, '--bearer-token-env-var');
    return { url: after(words, '--url') ?? '', authorization: named === null ? null : `Bearer ${variable}` };
  }
  const header = after(words, '--header');
  return { url: words[words.indexOf('desk') + 1] ?? '', authorization: header?.replace('Authorization: ', '') ?? null };
}

const fetchOf = (desk: Desk) => (url: string | URL, init?: RequestInit) => desk.call(String(url), init);

async function probe(client: Client): Promise<{ who: string; tools: string[] }> {
  const who = await client.callTool({ name: 'whoami', arguments: {} });
  const { tools } = await client.listTools();
  return { who: JSON.stringify(who.structuredContent), tools: tools.map((tool) => tool.name) };
}

async function connectWith(desk: Desk, { url, authorization }: Reached) {
  const client = new Client({ name: 'page-lines-spec', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: authorization === null ? {} : { headers: { authorization } },
      fetch: fetchOf(desk),
    }),
  );
  try {
    return await probe(client);
  } finally {
    await client.close();
  }
}

async function allow(desk: Desk, authorizationUrl: URL): Promise<URLSearchParams> {
  const started = await desk.call(`${authorizationUrl.pathname}${authorizationUrl.search}`, {
    headers: { cookie: `desk_session=${desk.session}` },
  });
  const consent = new URL(started.headers.get('location') ?? '', PUBLIC_URL);
  const request = consent.searchParams.get('request') ?? '';
  const binding = started.headers.getSetCookie().find((entry) => entry.startsWith('desk_oauth_')) ?? '';
  const cookies = `desk_session=${desk.session}; ${binding.slice(0, binding.indexOf(';'))}`;
  await desk.call(`/api/oauth/authorizations/${request}`, { headers: { cookie: cookies } });
  const decided = await desk.call(`/api/oauth/authorizations/${request}/decision`, {
    method: 'POST',
    headers: { cookie: cookies, origin: PUBLIC_URL, 'content-type': 'application/json' },
    body: JSON.stringify({ decision: 'approve' }),
  });
  return new URL(z.object({ redirectTo: z.string() }).parse(await decided.json()).redirectTo).searchParams;
}

async function signInFrom(desk: Desk, url: string, name: string) {
  type Stored = NonNullable<Awaited<ReturnType<OAuthClientProvider['clientInformation']>>>;
  type Issued = NonNullable<Awaited<ReturnType<OAuthClientProvider['tokens']>>>;
  const held: { client?: Stored; tokens?: Issued; verifier?: string; asked?: URL } = {};
  const provider: OAuthClientProvider = {
    get redirectUrl() {
      return LOOPBACK;
    },
    get clientMetadata() {
      return { client_name: name, redirect_uris: [LOOPBACK], token_endpoint_auth_method: 'none' };
    },
    clientInformation: () => held.client,
    saveClientInformation: (client) => {
      held.client = client;
    },
    tokens: () => held.tokens,
    saveTokens: (tokens) => {
      held.tokens = tokens;
    },
    redirectToAuthorization: (asked) => {
      held.asked = asked;
    },
    saveCodeVerifier: (verifier) => {
      held.verifier = verifier;
    },
    codeVerifier: () => held.verifier ?? '',
  };
  const transport = () =>
    new StreamableHTTPClientTransport(new URL(url), { authProvider: provider, fetch: fetchOf(desk) });
  const first = transport();
  await expect(new Client({ name, version: '1' }).connect(first)).rejects.toBeInstanceOf(UnauthorizedError);
  if (held.asked === undefined) throw new Error('the client did not ask to be allowed');
  await first.finishAuth(await allow(desk, held.asked));
  const client = new Client({ name, version: '1' });
  await client.connect(transport());
  try {
    return await probe(client);
  } finally {
    await client.close();
  }
}

const Listed = z.object({
  tokens: z.array(
    z.object({
      name: z.string(),
      oauthClient: z.object({ name: z.string() }).nullable(),
      signIn: z.object({ project: z.string().nullable(), readOnly: z.boolean() }).nullable(),
    }),
  ),
});

describe('the lines of the page Connect an AI client', () => {
  test.concurrent('connect the MCP client with a token, for every client', async () => {
    await withDesk(async (desk) => {
      const token = await desk.token('page lines');
      const clients = ['claude-code', 'codex', 'claude-desktop', 'other'] as const;

      for (const limits of [EVERYTHING, LIMITED]) {
        for (const client of clients) {
          const reached = read(client, tokenScript(client, PUBLIC_URL, limits, token));
          const found = await connectWith(desk, reached);

          expect(found.who).toContain('"handle":"alice"');
          expect(found.who.includes('"DESK"')).toBe(limits.project === null);
          expect(found.tools.includes('update_ticket_status')).toBe(limits.access !== 'read');
        }
      }
      const file = Repository.parse(JSON.parse(repositoryFile(PUBLIC_URL, LIMITED))).mcpServers.desk;
      const authorization = file.headers.Authorization.replace(`\${DESK_MCP_TOKEN}`, token);
      const found = await connectWith(desk, { url: file.url, authorization });
      expect(found.who).toContain('"handle":"alice"');
      expect(found.tools).not.toContain('update_ticket_status');
    });
  });

  test.concurrent('connect the MCP client by signing in, and list it with what its address asked', async () => {
    await withDesk(async (desk) => {
      const claude = read('claude-code', signInScript('claude-code', PUBLIC_URL, EVERYTHING));
      const codex = read('codex', signInScript('codex', PUBLIC_URL, LIMITED));
      const other = signInScript('other', PUBLIC_URL, EVERYTHING).text;

      const byClaude = await signInFrom(desk, claude.url, 'Claude Code');
      const byCodex = await signInFrom(desk, codex.url, 'Codex');
      const byOther = await signInFrom(desk, other, 'Acme agents');

      expect([byClaude, byCodex, byOther].map((found) => found.who)).toEqual(
        [byClaude, byCodex, byOther].map(() => expect.stringContaining('"handle":"alice"')),
      );
      expect(byClaude.tools).toContain('update_ticket_status');
      expect(byCodex.tools).not.toContain('update_ticket_status');
      const listed = Listed.parse(
        await (await desk.call('/api/tokens', { headers: { cookie: `desk_session=${desk.session}` } })).json(),
      );
      expect(
        listed.tokens
          .filter((token) => token.oauthClient !== null)
          .map((token) => [token.name, token.signIn])
          .sort(),
      ).toEqual([
        ['Acme agents', { project: null, readOnly: false }],
        ['Claude Code', { project: null, readOnly: false }],
        ['Codex', { project: 'SHOP', readOnly: true }],
      ]);
    });
  });
});
