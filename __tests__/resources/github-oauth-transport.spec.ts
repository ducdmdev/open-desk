import { createGithubOAuthTransport, type HttpFetch } from '@desk/resources/github-oauth-transport.ts';
import { describe, expect, test } from 'vitest';

const CONFIG = {
  oauthBaseUrl: 'https://github.example',
  apiBaseUrl: 'https://api.github.example',
  clientId: 'Iv1.client',
  clientSecret: 'client-secret-value',
};

type Recorded = { url: string; init: RequestInit };

function scripted(respond: (url: string) => Response | Promise<Response>): { fetch: HttpFetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return respond(url);
    },
  };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('githubOAuthTransport', () => {
  test.concurrent('builds the authorize URL with client id, redirect, state and an S256 PKCE challenge', () => {
    const transport = createGithubOAuthTransport(CONFIG, scripted(() => json({})).fetch);

    const url = new URL(
      transport.authorizeUrl({ state: 'st', codeChallenge: 'ch', redirectUri: 'https://desk.example.com/cb' }),
    );

    expect(`${url.origin}${url.pathname}`).toBe('https://github.example/login/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'Iv1.client',
      redirect_uri: 'https://desk.example.com/cb',
      state: 'st',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
      allow_signup: 'false',
    });
  });

  test.concurrent('exchanges the code in a form body, never in the URL, and keeps only the access token', async () => {
    const http = scripted(() =>
      json({ access_token: 'ghu_abc', expires_in: 28800, refresh_token: 'ghr_abc', token_type: 'bearer' }),
    );
    const transport = createGithubOAuthTransport(CONFIG, http.fetch);

    const result = await transport.exchangeCode({
      code: 'c0de',
      codeVerifier: 'verifier',
      redirectUri: 'https://t/cb',
    });
    const [call] = http.calls;
    const body = new URLSearchParams(String(call?.init.body));
    const headers = new Headers(call?.init.headers);

    expect(result).toEqual({ status: 'ok', data: { accessToken: 'ghu_abc', expiresIn: 28800 } });
    expect(call?.url).toBe('https://github.example/login/oauth/access_token');
    expect(call?.init.method).toBe('POST');
    expect(headers.get('accept')).toBe('application/json');
    expect(Object.fromEntries(body)).toEqual({
      client_id: 'Iv1.client',
      client_secret: 'client-secret-value',
      code: 'c0de',
      redirect_uri: 'https://t/cb',
      code_verifier: 'verifier',
    });
  });

  test.concurrent.each([
    ['a 200 carrying an OAuth error', () => json({ error: 'bad_verification_code' }), 'oauth_refused', 200],
    ['a server error', () => json({ message: 'boom' }, 502), 'http_error', 502],
    ['a body that is not JSON', () => new Response('<html>', { status: 200 }), 'invalid_response', 200],
    ['a JSON body without a token', () => json({ token_type: 'bearer' }), 'invalid_response', 200],
  ])('maps %s to an error result', async (_label, respond, code, httpStatus) => {
    const transport = createGithubOAuthTransport(CONFIG, scripted(respond).fetch);

    const result = await transport.exchangeCode({ code: 'c', codeVerifier: 'v', redirectUri: 'https://t/cb' });

    expect(result).toEqual({ status: 'error', code, httpStatus });
  });

  test.concurrent('maps a network failure to network_error', async () => {
    const transport = createGithubOAuthTransport(CONFIG, async () => {
      throw new TypeError('fetch failed');
    });

    const result = await transport.getUser('ghu_secret');

    expect(result).toEqual({ status: 'error', code: 'network_error', httpStatus: null });
  });

  test.concurrent('reads the user with a bearer token and maps the profile fields', async () => {
    const http = scripted(() =>
      json({ id: 42, login: 'octo', name: null, avatar_url: 'https://a/42.png', email: null, extra: true }),
    );
    const transport = createGithubOAuthTransport(CONFIG, http.fetch);

    const result = await transport.getUser('ghu_secret');
    const headers = new Headers(http.calls[0]?.init.headers);

    expect(result).toEqual({
      status: 'ok',
      data: { id: 42, login: 'octo', name: null, avatarUrl: 'https://a/42.png', email: null },
    });
    expect(http.calls[0]?.url).toBe('https://api.github.example/user');
    expect(headers.get('authorization')).toBe('Bearer ghu_secret');
    expect(headers.get('user-agent')).toBe('open-desk');
  });

  test.concurrent('a 401 from /user is an error result that does not echo the token', async () => {
    const transport = createGithubOAuthTransport(
      CONFIG,
      scripted(() => json({ message: 'Bad credentials' }, 401)).fetch,
    );

    const result = await transport.getUser('ghu_secret');

    expect(result).toEqual({ status: 'error', code: 'http_error', httpStatus: 401 });
    expect(JSON.stringify(result)).not.toContain('ghu_secret');
  });

  test.concurrent.each([
    ['an active member', () => json({ state: 'active', role: 'member' }), { status: 'ok', data: { state: 'active' } }],
    ['a pending member', () => json({ state: 'pending' }), { status: 'ok', data: { state: 'pending' } }],
    ['no affiliation (404)', () => json({ message: 'Not Found' }, 404), { status: 'ok', data: null }],
    [
      'a blocked app (403)',
      () => json({ message: 'Forbidden' }, 403),
      { status: 'error', code: 'http_error', httpStatus: 403 },
    ],
  ])('reads the org membership of %s', async (_label, respond, expected) => {
    const http = scripted(respond);
    const transport = createGithubOAuthTransport(CONFIG, http.fetch);

    const result = await transport.getOrgMembership('ghu_secret', 'acme');

    expect(result).toEqual(expected);
    expect(http.calls[0]?.url).toBe('https://api.github.example/user/memberships/orgs/acme');
  });
});
