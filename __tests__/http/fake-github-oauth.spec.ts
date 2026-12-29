import { createHash } from 'node:crypto';
import { FAKE_GITHUB_CLIENT_ID, FAKE_GITHUB_CLIENT_SECRET } from '@desk/resources/github-oauth-transport.ts';
import { createFakeGithubOAuth, FAKE_GITHUB_PERSONAS } from '@scripts/fake-github-oauth.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const ORG = 'acme';
const REDIRECT_URI = 'http://localhost:3600/api/auth/github/callback';
const VERIFIER = 'v'.repeat(43);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

let counter = 0;
const random = {
  bytes: (length: number): Uint8Array => {
    counter += 1;
    return new Uint8Array(length).fill(counter % 256);
  },
};

function fake() {
  return createFakeGithubOAuth({ random, org: ORG });
}

function authorizeQuery(overrides: Record<string, string | null> = {}): string {
  const params = new URLSearchParams();
  const values: Record<string, string | null> = {
    client_id: FAKE_GITHUB_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    state: 'state-1',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    ...overrides,
  };
  for (const [key, value] of Object.entries(values)) if (value !== null) params.set(key, value);
  return params.toString();
}

async function pickCode(app: ReturnType<typeof fake>, login: string): Promise<string> {
  const response = await app.request(`/login/oauth/authorize/select?${authorizeQuery()}&login=${login}`);
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get('location') ?? '');
  return location.searchParams.get('code') ?? '';
}

async function exchange(app: ReturnType<typeof fake>, fields: Record<string, string>): Promise<Response> {
  return app.request('/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
}

function exchangeFields(code: string, overrides: Record<string, string> = {}): Record<string, string> {
  return {
    client_id: FAKE_GITHUB_CLIENT_ID,
    client_secret: FAKE_GITHUB_CLIENT_SECRET,
    code,
    redirect_uri: REDIRECT_URI,
    code_verifier: VERIFIER,
    ...overrides,
  };
}

const ErrorResponse = z.object({ error: z.string(), error_description: z.string() });

describe('fake GitHub OAuth provider', () => {
  test.concurrent('the authorize page lists every persona with a link that carries the request', async () => {
    const response = await fake().request(`/login/oauth/authorize?${authorizeQuery()}`);
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(FAKE_GITHUB_PERSONAS.map((persona) => persona.login)).toEqual(['alice', 'bob', 'mallory', 'carol']);
    for (const persona of FAKE_GITHUB_PERSONAS) {
      expect(html).toContain(`login=${persona.login}`);
    }
    expect(html).toContain(`code_challenge=${CHALLENGE}`);
  });

  test.concurrent.each([
    ['a foreign client id', { client_id: 'someone-else' }],
    ['a missing PKCE challenge', { code_challenge: null }],
    ['the plain PKCE method', { code_challenge_method: 'plain' }],
    ['a missing state', { state: null }],
    ['a non-loopback redirect', { redirect_uri: 'https://evil.example/callback' }],
  ])('the authorize page refuses %s', async (_label, overrides) => {
    const response = await fake().request(`/login/oauth/authorize?${authorizeQuery(overrides)}`);

    expect(response.status).toBe(400);
  });

  test.concurrent('picking a persona redirects to the callback with a code and the same state', async () => {
    const response = await fake().request(`/login/oauth/authorize/select?${authorizeQuery()}&login=alice`);
    const location = new URL(response.headers.get('location') ?? '');

    expect(response.status).toBe(302);
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT_URI);
    expect(location.searchParams.get('state')).toBe('state-1');
    expect(location.searchParams.get('code')).toMatch(/^[0-9a-f]{40}$/);
  });

  test.concurrent('picking an unknown persona is refused', async () => {
    const response = await fake().request(`/login/oauth/authorize/select?${authorizeQuery()}&login=eve`);

    expect(response.status).toBe(400);
  });

  test.concurrent('a code exchanges once for a ghu_fake token when the PKCE verifier matches', async () => {
    const app = fake();
    const code = await pickCode(app, 'bob');

    const first = await exchange(app, exchangeFields(code));
    const replay = await exchange(app, exchangeFields(code));

    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({
      access_token: 'ghu_fake_bob',
      token_type: 'bearer',
      expires_in: 28800,
      refresh_token: 'ghr_fake_bob',
      refresh_token_expires_in: 15897600,
      scope: '',
    });
    expect(ErrorResponse.parse(await replay.json()).error).toBe('bad_verification_code');
  });

  test.concurrent.each([
    ['a wrong verifier', { code_verifier: 'w'.repeat(43) }, 'bad_verification_code'],
    ['a different redirect uri', { redirect_uri: 'http://localhost:3600/other' }, 'redirect_uri_mismatch'],
    ['a wrong client secret', { client_secret: 'nope' }, 'incorrect_client_credentials'],
  ])('the exchange answers 200 with an error for %s, like GitHub', async (_label, overrides, error) => {
    const app = fake();
    const code = await pickCode(app, 'alice');

    const response = await exchange(app, exchangeFields(code, overrides));

    expect(response.status).toBe(200);
    expect(ErrorResponse.parse(await response.json()).error).toBe(error);
  });

  test.concurrent('GET /user answers each persona for its token and 401 without one', async () => {
    const app = fake();

    const alice = await app.request('/user', { headers: { authorization: 'Bearer ghu_fake_alice' } });
    const carol = await app.request('/user', { headers: { authorization: 'token ghu_fake_carol' } });
    const anonymous = await app.request('/user');

    expect(await alice.json()).toEqual({
      id: 1001,
      login: 'alice',
      name: 'Alice Admin',
      avatar_url: 'https://avatars.example.test/alice.png',
      email: 'alice@example.test',
    });
    expect(await carol.json()).toMatchObject({ id: 1004, login: 'carol' });
    expect(anonymous.status).toBe(401);
  });

  test.concurrent.each([
    ['alice', 200, { state: 'active', organization: { login: ORG } }],
    ['bob', 200, { state: 'active', organization: { login: ORG } }],
    ['carol', 200, { state: 'pending', organization: { login: ORG } }],
    ['mallory', 404, { message: 'Not Found' }],
  ])('the %s membership in the org answers %i', async (login, status, body) => {
    const response = await fake().request(`/user/memberships/orgs/${ORG}`, {
      headers: { authorization: `Bearer ghu_fake_${login}` },
    });

    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject(body);
  });

  test.concurrent('a membership in another org is 404 even for an org member', async () => {
    const response = await fake().request('/user/memberships/orgs/other-org', {
      headers: { authorization: 'Bearer ghu_fake_alice' },
    });

    expect(response.status).toBe(404);
  });
});
