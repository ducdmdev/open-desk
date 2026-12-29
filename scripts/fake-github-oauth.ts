import { createHash, timingSafeEqual } from 'node:crypto';
import { FAKE_GITHUB_CLIENT_ID, FAKE_GITHUB_CLIENT_SECRET } from '@desk/resources/github-oauth-transport.ts';
import type { RandomUtility } from '@desk/utilities/random.ts';
import { type Context, Hono } from 'hono';
import { html, raw } from 'hono/html';
import { z } from 'zod';

export type FakeGithubPersona = {
  id: number;
  login: string;
  name: string;
  membership: { state: 'active' | 'pending'; role: 'admin' | 'member' } | null;
  note: string;
};

export const FAKE_GITHUB_PERSONAS: readonly FakeGithubPersona[] = [
  {
    id: 1001,
    login: 'alice',
    name: 'Alice Admin',
    membership: { state: 'active', role: 'admin' },
    note: 'active org member; the local bootstrap admin',
  },
  {
    id: 1002,
    login: 'bob',
    name: 'Bob Member',
    membership: { state: 'active', role: 'member' },
    note: 'active org member',
  },
  { id: 1003, login: 'mallory', name: 'Mallory Outsider', membership: null, note: 'not an org member' },
  {
    id: 1004,
    login: 'carol',
    name: 'Carol Pending',
    membership: { state: 'pending', role: 'member' },
    note: 'invited, membership pending',
  },
];

export type FakeGithubOAuthOptions = {
  random: RandomUtility;
  org: string;
};

const ACCESS_TOKEN_PREFIX = 'ghu_fake_';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const AuthorizeQuery = z.object({
  client_id: z.literal(FAKE_GITHUB_CLIENT_ID),
  redirect_uri: z.url().refine((value) => {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK_HOSTS.has(url.hostname);
  }),
  state: z.string().nonempty(),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code_challenge_method: z.literal('S256'),
});

const ExchangeBody = z.object({
  client_id: z.string(),
  client_secret: z.string(),
  code: z.string(),
  redirect_uri: z.string().nullish(),
  code_verifier: z.string().nullish(),
});

type IssuedCode = { login: string; codeChallenge: string; redirectUri: string };

function personaByLogin(login: string | undefined): FakeGithubPersona | undefined {
  return FAKE_GITHUB_PERSONAS.find((persona) => persona.login === login);
}

function bearerOf(header: string | undefined): string | undefined {
  return /^(?:Bearer|token)\s+(\S+)$/i.exec(header ?? '')?.[1];
}

function personaFromAuthorization(header: string | undefined): FakeGithubPersona | undefined {
  const token = bearerOf(header);
  if (token === undefined || !token.startsWith(ACCESS_TOKEN_PREFIX)) return undefined;
  return personaByLogin(token.slice(ACCESS_TOKEN_PREFIX.length));
}

function sameText(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function oauthError(c: Context, error: string, description: string): Response {
  return c.json({ error, error_description: description });
}

function userBody(persona: FakeGithubPersona) {
  return {
    id: persona.id,
    login: persona.login,
    name: persona.name,
    avatar_url: `https://avatars.example.test/${persona.login}.png`,
    email: `${persona.login}@example.test`,
  };
}

async function readExchangeBody(c: Context): Promise<unknown> {
  const type = c.req.header('content-type') ?? '';
  if (type.includes('application/json')) return c.req.json();
  return Object.fromEntries(new URLSearchParams(await c.req.text()));
}

export function createFakeGithubOAuth(options: FakeGithubOAuthOptions): Hono {
  const codes = new Map<string, IssuedCode>();
  const app = new Hono();

  app.get('/login/oauth/authorize', (c) => {
    const query = AuthorizeQuery.safeParse(c.req.query());
    if (!query.success) return c.text('fake GitHub: invalid authorize request', 400);
    const forward = new URLSearchParams(query.data).toString();
    const items = FAKE_GITHUB_PERSONAS.map(
      (persona) =>
        html`<li><a href="/login/oauth/authorize/select?${raw(forward.replaceAll('&', '&amp;'))}&amp;login=${persona.login}">${persona.login}</a> — ${persona.name} (${persona.note})</li>`,
    );
    return c.html(
      html`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Fake GitHub sign-in</title></head><body><h1>Fake GitHub sign-in</h1><p>Local test identity provider. Pick who you are:</p><ul>${items}</ul></body></html>`,
    );
  });

  app.get('/login/oauth/authorize/select', (c) => {
    const query = AuthorizeQuery.safeParse(c.req.query());
    const persona = personaByLogin(c.req.query('login'));
    if (!query.success || persona === undefined) return c.text('fake GitHub: invalid selection', 400);
    const code = Buffer.from(options.random.bytes(20)).toString('hex');
    codes.set(code, {
      login: persona.login,
      codeChallenge: query.data.code_challenge,
      redirectUri: query.data.redirect_uri,
    });
    const target = new URL(query.data.redirect_uri);
    target.searchParams.set('code', code);
    target.searchParams.set('state', query.data.state);
    return c.redirect(target.toString(), 302);
  });

  app.post('/login/oauth/access_token', async (c) => {
    const body = ExchangeBody.safeParse(await readExchangeBody(c));
    if (!body.success) return oauthError(c, 'bad_verification_code', 'missing parameters');
    const { client_id, client_secret, code, redirect_uri, code_verifier } = body.data;
    if (!sameText(client_id, FAKE_GITHUB_CLIENT_ID) || !sameText(client_secret, FAKE_GITHUB_CLIENT_SECRET)) {
      return oauthError(c, 'incorrect_client_credentials', 'The client_id and/or client_secret passed are incorrect.');
    }
    const issued = codes.get(code);
    if (issued === undefined) return oauthError(c, 'bad_verification_code', 'The code passed is incorrect or expired.');
    codes.delete(code);
    if (redirect_uri !== issued.redirectUri) {
      return oauthError(c, 'redirect_uri_mismatch', 'The redirect_uri does not match the authorize request.');
    }
    const challenge = createHash('sha256')
      .update(code_verifier ?? '')
      .digest('base64url');
    if (!sameText(challenge, issued.codeChallenge)) {
      return oauthError(c, 'bad_verification_code', 'The code_verifier does not match the code_challenge.');
    }
    return c.json({
      access_token: `${ACCESS_TOKEN_PREFIX}${issued.login}`,
      token_type: 'bearer',
      expires_in: 28800,
      refresh_token: `ghr_fake_${issued.login}`,
      refresh_token_expires_in: 15897600,
      scope: '',
    });
  });

  app.get('/user', (c) => {
    const persona = personaFromAuthorization(c.req.header('authorization'));
    if (persona === undefined) return c.json({ message: 'Bad credentials' }, 401);
    return c.json(userBody(persona));
  });

  app.get('/user/memberships/orgs/:org', (c) => {
    const persona = personaFromAuthorization(c.req.header('authorization'));
    if (persona === undefined) return c.json({ message: 'Bad credentials' }, 401);
    if (c.req.param('org') !== options.org || persona.membership === null) {
      return c.json({ message: 'Not Found' }, 404);
    }
    return c.json({
      state: persona.membership.state,
      role: persona.membership.role,
      organization: { login: options.org },
      user: { login: persona.login, id: persona.id },
    });
  });

  return app;
}

const FakeEnv = z.object({
  NODE_ENV: z.string().nullish(),
  DESK_AUTH_PROVIDER: z.string().nullish(),
  GITHUB_OAUTH_BASE_URL: z.url(),
  DESK_GITHUB_ORG: z.string().nonempty().nullish(),
});

async function serve(): Promise<void> {
  const env = FakeEnv.parse(process.env);
  if (env.NODE_ENV === 'production') {
    console.error('fake GitHub OAuth refuses to start under NODE_ENV=production');
    process.exit(1);
  }
  if (env.DESK_AUTH_PROVIDER !== 'fake') {
    console.log('DESK_AUTH_PROVIDER is not fake; the fake GitHub OAuth provider is not started');
    return;
  }
  const base = new URL(env.GITHUB_OAUTH_BASE_URL);
  if (!LOOPBACK_HOSTS.has(base.hostname)) {
    console.error('fake GitHub OAuth only listens on loopback; GITHUB_OAUTH_BASE_URL must be localhost');
    process.exit(1);
  }
  const app = createFakeGithubOAuth({
    random: { bytes: (length) => crypto.getRandomValues(new Uint8Array(length)) },
    org: env.DESK_GITHUB_ORG ?? 'acme',
  });
  const server = Bun.serve({ hostname: '127.0.0.1', port: Number(base.port), fetch: app.fetch });
  console.log(`fake GitHub OAuth listening on http://localhost:${server.port}`);
}

if (import.meta.main) await serve();
