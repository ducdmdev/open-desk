import { type DeskAuthConfig, deskConfig } from '@desk/config.ts';
import { atom, tags } from '@pumped-fn/lite';
import { z } from 'zod';

export const FAKE_GITHUB_CLIENT_ID = 'desk-fake-client';
export const FAKE_GITHUB_CLIENT_SECRET = 'desk-fake-secret';

const REQUEST_TIMEOUT_MS = 10_000;
const USER_AGENT = 'open-desk';
const API_VERSION = '2022-11-28';

export type GithubOAuthErrorCode = 'oauth_refused' | 'http_error' | 'invalid_response' | 'network_error';

export type GithubOAuthResult<T> =
  | { status: 'ok'; data: T }
  | { status: 'error'; code: GithubOAuthErrorCode; httpStatus: number | null };

export type GithubUser = {
  id: number;
  login: string;
  name: string | null;
  avatarUrl: string | null;
  email: string | null;
};

export type GithubOrgMembership = { state: string };

export type GithubAccessGrant = { accessToken: string; expiresIn: number | null };

export type GithubOAuthTransport = {
  authorizeUrl(input: { state: string; codeChallenge: string; redirectUri: string }): string;
  exchangeCode(input: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<GithubOAuthResult<GithubAccessGrant>>;
  getUser(accessToken: string): Promise<GithubOAuthResult<GithubUser>>;
  getOrgMembership(accessToken: string, org: string): Promise<GithubOAuthResult<GithubOrgMembership | null>>;
};

export type GithubOAuthClientConfig = {
  oauthBaseUrl: string;
  apiBaseUrl: string;
  clientId: string;
  clientSecret: string;
};

export type HttpFetch = (url: string, init: RequestInit) => Promise<Response>;

const TokenResponse = z.object({
  access_token: z.string().nonempty(),
  expires_in: z.number().int().positive().nullish(),
});
const OAuthErrorResponse = z.object({ error: z.string().nonempty() });
const UserResponse = z.object({
  id: z.number().int().positive(),
  login: z.string().nonempty(),
  name: z.string().nullish(),
  avatar_url: z.string().nullish(),
  email: z.string().nullish(),
});
const MembershipResponse = z.object({ state: z.string().nonempty() });
type Fetched = { status: 'ok'; response: Response; body: unknown } | { status: 'error'; httpStatus: number | null };

function failure<T>(code: GithubOAuthErrorCode, httpStatus: number | null): GithubOAuthResult<T> {
  return { status: 'error', code, httpStatus };
}

async function send(fetchImpl: HttpFetch, url: string, init: RequestInit): Promise<Fetched> {
  let response: Response;
  try {
    response = await fetchImpl(url, init);
  } catch {
    return { status: 'error', httpStatus: null };
  }
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  return { status: 'ok', response, body };
}

function endpoint(base: string, path: string): string {
  return new URL(path, base.endsWith('/') ? base : `${base}/`).toString();
}

export function createGithubOAuthTransport(
  config: GithubOAuthClientConfig,
  fetchImpl: HttpFetch,
): GithubOAuthTransport {
  const apiHeaders = (accessToken: string): Record<string, string> => ({
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${accessToken}`,
    'user-agent': USER_AGENT,
    'x-github-api-version': API_VERSION,
  });

  return {
    authorizeUrl: ({ state, codeChallenge, redirectUri }) => {
      const url = new URL(endpoint(config.oauthBaseUrl, 'login/oauth/authorize'));
      url.search = new URLSearchParams({
        client_id: config.clientId,
        redirect_uri: redirectUri,
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        allow_signup: 'false',
      }).toString();
      return url.toString();
    },

    exchangeCode: async ({ code, codeVerifier, redirectUri }) => {
      const fetched = await send(fetchImpl, endpoint(config.oauthBaseUrl, 'login/oauth/access_token'), {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
          'user-agent': USER_AGENT,
        },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          code,
          redirect_uri: redirectUri,
          code_verifier: codeVerifier,
        }).toString(),
      });
      if (fetched.status === 'error') return failure('network_error', null);
      const httpStatus = fetched.response.status;
      if (!fetched.response.ok) return failure('http_error', httpStatus);
      if (OAuthErrorResponse.safeParse(fetched.body).success) return failure('oauth_refused', httpStatus);
      const token = TokenResponse.safeParse(fetched.body);
      if (!token.success) return failure('invalid_response', httpStatus);
      return { status: 'ok', data: { accessToken: token.data.access_token, expiresIn: token.data.expires_in ?? null } };
    },

    getUser: async (accessToken) => {
      const fetched = await send(fetchImpl, endpoint(config.apiBaseUrl, 'user'), {
        method: 'GET',
        headers: apiHeaders(accessToken),
      });
      if (fetched.status === 'error') return failure('network_error', null);
      const httpStatus = fetched.response.status;
      if (!fetched.response.ok) return failure('http_error', httpStatus);
      const user = UserResponse.safeParse(fetched.body);
      if (!user.success) return failure('invalid_response', httpStatus);
      return {
        status: 'ok',
        data: {
          id: user.data.id,
          login: user.data.login,
          name: user.data.name ?? null,
          avatarUrl: user.data.avatar_url ?? null,
          email: user.data.email ?? null,
        },
      };
    },

    getOrgMembership: async (accessToken, org) => {
      const fetched = await send(
        fetchImpl,
        endpoint(config.apiBaseUrl, `user/memberships/orgs/${encodeURIComponent(org)}`),
        { method: 'GET', headers: apiHeaders(accessToken) },
      );
      if (fetched.status === 'error') return failure('network_error', null);
      const httpStatus = fetched.response.status;
      if (httpStatus === 404) return { status: 'ok', data: null };
      if (!fetched.response.ok) return failure('http_error', httpStatus);
      const membership = MembershipResponse.safeParse(fetched.body);
      if (!membership.success) return failure('invalid_response', httpStatus);
      return { status: 'ok', data: { state: membership.data.state } };
    },
  };
}

function clientConfig(auth: DeskAuthConfig): GithubOAuthClientConfig {
  const urls = { oauthBaseUrl: auth.oauthBaseUrl, apiBaseUrl: auth.apiBaseUrl };
  if (auth.provider === 'fake') {
    return { ...urls, clientId: FAKE_GITHUB_CLIENT_ID, clientSecret: FAKE_GITHUB_CLIENT_SECRET };
  }
  return { ...urls, clientId: auth.clientId, clientSecret: auth.clientSecret };
}

export const githubOAuthTransport = atom({
  deps: { config: tags.required(deskConfig) },
  factory: (_ctx, { config }): GithubOAuthTransport => {
    return createGithubOAuthTransport(clientConfig(config.auth), (url, init) =>
      fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }),
    );
  },
});
