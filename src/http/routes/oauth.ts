import { HUMAN_ROLES, hashToken } from '@desk/domain/auth.ts';
import { loadInstallation } from '@desk/domain/installation.ts';
import {
  bindingCookieName,
  decideAuthorization,
  describeAuthorization,
  type OAuthDeps,
  startAuthorization,
} from '@desk/domain/oauth-authorizations.ts';
import { findClient, registerClient } from '@desk/domain/oauth-clients.ts';
import {
  authorizationServerMetadata,
  consentLocation,
  MCP_RESOURCE_PATH,
  protectedResourceMetadata,
} from '@desk/domain/oauth-endpoints.ts';
import { exchangeCode, refreshGrant, type TokenFailure, type TokenResult } from '@desk/domain/oauth-tokens.ts';
import {
  type PrincipalEnv,
  requireSessionRole,
  SESSION_COOKIE,
  type SessionResolver,
} from '@desk/http/auth-middleware.ts';
import { clientKey, type PeerAddress } from '@desk/http/rate-limit.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { cors } from 'hono/cors';
import { z } from 'zod';

export const OAUTH_COOKIE_PATH = '/api/oauth';
export const OAUTH_REGISTER_BODY_BYTES = 8 * 1024;
export const OAUTH_TOKEN_BODY_BYTES = 8 * 1024;
export const OAUTH_DECISION_BODY_BYTES = 1024;

const GRANT_TYPES = ['authorization_code', 'refresh_token'];
const AUTHORIZE_PARAMETERS = [
  'client_id',
  'redirect_uri',
  'response_type',
  'code_challenge',
  'code_challenge_method',
  'state',
  'resource',
] as const;
const ERROR_PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'";
const PAGE_STYLE = [
  ':root{color-scheme:light dark}',
  'body{margin:0;min-height:100vh;box-sizing:border-box;display:flex;flex-direction:column;',
  'padding:clamp(24px,5vh,52px) clamp(20px,6vw,96px);font:16px/1.45 system-ui,sans-serif;',
  'background:light-dark(#003e4a,#002d37);color:light-dark(#e5f7fc,#d2edf5)}',
  '.brand{display:flex;align-items:center;gap:10px;margin:0;font-size:22px;font-weight:700;overflow-wrap:anywhere}',
  '.brand svg{width:32px;height:32px;flex:none}',
  '.ground{fill:light-dark(#e5f7fc,#d2edf5)}',
  '.stripes{fill:none;stroke:light-dark(#00323b,#00272f);stroke-width:2.6;stroke-linecap:round}',
  'main{margin:auto 0;padding:32px 0}',
  'h1{max-width:17.5em;margin:0;font-size:clamp(31px,5.7vw,72px);line-height:1.2;letter-spacing:-.03em}',
  'main p{max-width:44ch;margin:.9em 0 0;font-size:clamp(18px,1.6vw,23px);color:light-dark(#bcd6dd,#b5d0d7)}',
  'main p.small{margin-top:1.6em;font-size:16px}',
  'h1,p{overflow-wrap:anywhere}',
].join('');
const MARK = [
  '<svg viewBox="0 0 26 26" aria-hidden="true">',
  '<path class="ground" d="M7 2h12a5 5 0 0 1 5 5v9a5 5 0 0 1-5 5h-6.2L7.6 24.6c-.7.5-1.6 0-1.6-.8V21a4.6 4.6 0 0 1-4-4.8V7a5 5 0 0 1 5-5Z"/>',
  '<path class="stripes" d="M7.5 9h11M7.5 14h6.5"/>',
  '</svg>',
].join('');
const FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded';

const RegistrationRequest = z.object({
  client_name: z.string().nullish(),
  redirect_uris: z.array(z.string()).nonempty(),
  grant_types: z.array(z.string()).nullish(),
  response_types: z.array(z.string()).nullish(),
  token_endpoint_auth_method: z.string().nullish(),
});

const DecisionRequest = z.object({ decision: z.enum(['approve', 'deny']) }).strict();

export type OAuthRouteDeps = OAuthDeps & {
  publicUrl: string;
  log?: LogUtility;
  resolveSession?: SessionResolver;
  peerAddress?: PeerAddress;
  trustForwardedFor?: boolean;
};

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

type SignInPage = { heading: string; lines: readonly string[]; small: string };

function signInPage(name: string, { heading, lines, small }: SignInPage): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(name)} sign-in</title>
<style>${PAGE_STYLE}</style>
</head>
<body>
<p class="brand">${MARK}<b>${escapeHtml(name)}</b></p>
<main>
<h1>${escapeHtml(heading)}</h1>
${lines.map((line) => `<p>${escapeHtml(line)}</p>`).join('\n')}
<p class="small">${escapeHtml(small)}</p>
</main>
</body>
</html>
`;
}

function unusableLinkPage(name: string): string {
  return signInPage(name, {
    heading: 'This sign-in link cannot be used.',
    lines: ['Nothing was allowed and nothing was sent.', 'Start the sign-in again from your AI client.'],
    small: 'Did you not start it? Close this page.',
  });
}

function requestRefusedPage(name: string, detail: string): string {
  return signInPage(name, {
    heading: 'This sign-in request cannot be used.',
    lines: ['Nothing was sent to the program that asked.', 'Start the sign-in again from your AI client.'],
    small: `${detail}.`,
  });
}

function isSecure(publicUrl: string): boolean {
  return new URL(publicUrl).protocol === 'https:';
}

function noStore(c: Context): void {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
}

function single(c: Context, name: string): string | null {
  const values = c.req.queries(name);
  if (values === undefined || values.length !== 1) return null;
  const [value] = values;
  return value === undefined || value === '' ? null : value;
}

const metadataCors = cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'MCP-Protocol-Version'],
  maxAge: 600,
});

export function oauthWellKnownRoutes(deps: OAuthDeps): Hono {
  const routes = new Hono();
  routes.use('*', metadataCors);
  routes.get('/oauth-authorization-server', (c) => {
    c.header('Cache-Control', 'public, max-age=300');
    return c.json(authorizationServerMetadata(deps.endpoints));
  });
  const resourceMetadata = async (c: Context) => {
    c.header('Cache-Control', 'public, max-age=300');
    const { name } = await loadInstallation(deps.db);
    return c.json(protectedResourceMetadata(deps.endpoints, name, new URL(c.req.url).search));
  };
  routes.get('/oauth-protected-resource', resourceMetadata);
  routes.get(`/oauth-protected-resource${MCP_RESOURCE_PATH}`, resourceMetadata);
  return routes;
}

function tokenFailureResponse(c: Context, failure: Pick<TokenFailure, 'error' | 'description'>): Response {
  noStore(c);
  const status = failure.error === 'invalid_client' ? 401 : 400;
  return c.json({ error: failure.error, error_description: failure.description }, status);
}

function formFields(body: Record<string, unknown>): Map<string, string> | null {
  const fields = new Map<string, string>();
  for (const [name, value] of Object.entries(body)) {
    if (typeof value !== 'string') return null;
    fields.set(name, value);
  }
  return fields;
}

export function oauthRoutes(deps: OAuthRouteDeps): Hono {
  const routes = new Hono();
  const secure = isSecure(deps.publicUrl);

  routes.use('/register', metadataCors);
  routes.use('/token', metadataCors);

  routes.post(
    '/register',
    bodyLimit({
      maxSize: OAUTH_REGISTER_BODY_BYTES,
      onError: (c) => c.json({ error: 'invalid_client_metadata', error_description: 'The request is too large' }, 413),
    }),
    async (c) => {
      noStore(c);
      let raw: unknown;
      try {
        raw = await c.req.json();
      } catch {
        return c.json({ error: 'invalid_client_metadata', error_description: 'The body is not JSON' }, 400);
      }
      const parsed = RegistrationRequest.safeParse(raw);
      if (!parsed.success) {
        return c.json(
          { error: 'invalid_client_metadata', error_description: 'redirect_uris must be a non-empty array' },
          400,
        );
      }
      const metadata = parsed.data;
      const authMethod = metadata.token_endpoint_auth_method;
      if (authMethod != null && authMethod !== 'none') {
        return c.json(
          { error: 'invalid_client_metadata', error_description: 'Only public clients (none) are supported' },
          400,
        );
      }
      const grantTypes = metadata.grant_types;
      if (
        grantTypes != null &&
        !(grantTypes.includes('authorization_code') && grantTypes.every((g) => GRANT_TYPES.includes(g)))
      ) {
        return c.json({ error: 'invalid_client_metadata', error_description: 'Unsupported grant_types' }, 400);
      }
      if (metadata.response_types != null && !metadata.response_types.every((type) => type === 'code')) {
        return c.json({ error: 'invalid_client_metadata', error_description: 'Unsupported response_types' }, 400);
      }
      const result = await registerClient(deps, {
        clientName: metadata.client_name,
        redirectUris: metadata.redirect_uris,
        source: hashToken(
          `oauth-source:${clientKey(c, deps.peerAddress ?? (() => null), deps.trustForwardedFor ?? false)}`,
        ),
      });
      if (result.status === 'invalid_redirect_uri') {
        return c.json(
          {
            error: 'invalid_redirect_uri',
            error_description:
              'Use an https URL, a loopback http URL (localhost, 127.0.0.1 or [::1]) or a reverse-domain app scheme',
          },
          400,
        );
      }
      if (result.status === 'source_limited') {
        deps.log?.warn('desk oauth registration refused', { code: 'source_limit' });
        c.header('Retry-After', '3600');
        return c.json({ error: 'rate_limited' }, 429);
      }
      if (result.status === 'unavailable') {
        deps.log?.warn('desk oauth registration refused', { code: 'client_limit' });
        return c.json({ error: 'temporarily_unavailable' }, 503);
      }
      const { client } = result;
      return c.json(
        {
          client_id: client.id,
          client_id_issued_at: Math.floor(result.issuedAtMs / 1000),
          client_name: client.name,
          redirect_uris: client.redirectUris,
          grant_types: GRANT_TYPES,
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
        },
        201,
      );
    },
  );

  routes.get('/authorize', async (c) => {
    noStore(c);
    const sessionCookie = getCookie(c, SESSION_COOKIE);
    const session =
      deps.resolveSession === undefined || sessionCookie === undefined || sessionCookie === ''
        ? null
        : await deps.resolveSession(sessionCookie);
    const result = await startAuthorization(deps, {
      repeated: AUTHORIZE_PARAMETERS.filter((name) => (c.req.queries(name)?.length ?? 0) > 1),
      sessionId: session?.sessionId ?? null,
      clientId: single(c, 'client_id'),
      redirectUri: single(c, 'redirect_uri'),
      responseType: single(c, 'response_type'),
      codeChallenge: single(c, 'code_challenge'),
      codeChallengeMethod: single(c, 'code_challenge_method'),
      state: single(c, 'state'),
      resource: single(c, 'resource'),
    });
    switch (result.status) {
      case 'invalid_client':
      case 'invalid_redirect_uri':
        deps.log?.warn('desk oauth authorize refused', { code: result.status });
        c.header('Content-Security-Policy', ERROR_PAGE_CSP);
        return c.html(unusableLinkPage((await loadInstallation(deps.db)).name), 400);
      case 'redirect_error':
        if (result.automatic) return c.redirect(result.location, 302);
        deps.log?.warn('desk oauth authorize refused', { code: result.error });
        c.header('Content-Security-Policy', ERROR_PAGE_CSP);
        return c.html(requestRefusedPage((await loadInstallation(deps.db)).name, result.description), 400);
      case 'started':
        setCookie(c, result.cookieName, result.bindingToken, {
          path: OAUTH_COOKIE_PATH,
          httpOnly: true,
          secure,
          sameSite: 'Lax',
          maxAge: result.maxAgeSeconds,
        });
        return c.redirect(consentLocation(result.requestToken), 302);
      default:
        result satisfies never;
        return c.html(unusableLinkPage((await loadInstallation(deps.db)).name), 400);
    }
  });

  routes.post(
    '/token',
    bodyLimit({
      maxSize: OAUTH_TOKEN_BODY_BYTES,
      onError: (c) => c.json({ error: 'invalid_request', error_description: 'The request is too large' }, 413),
    }),
    async (c) => {
      noStore(c);
      if (!(c.req.header('content-type') ?? '').toLowerCase().startsWith(FORM_CONTENT_TYPE)) {
        return tokenFailureResponse(c, {
          error: 'invalid_request',
          description: `Send the request as ${FORM_CONTENT_TYPE}`,
        });
      }
      const fields = formFields(await c.req.parseBody({ all: true }));
      if (fields === null) {
        return tokenFailureResponse(c, { error: 'invalid_request', description: 'Each parameter may be sent once' });
      }
      const field = (name: string): string | null => {
        const value = fields.get(name);
        return value === undefined || value === '' ? null : value;
      };
      const grantType = field('grant_type');
      const clientId = field('client_id');
      if (grantType !== 'authorization_code' && grantType !== 'refresh_token') {
        c.status(400);
        return c.json({
          error: 'unsupported_grant_type',
          error_description: 'Use authorization_code or refresh_token',
        });
      }
      if (clientId === null) {
        return tokenFailureResponse(c, { error: 'invalid_request', description: 'client_id is required' });
      }
      if ((await findClient(deps.db, clientId)) === null) {
        return tokenFailureResponse(c, { error: 'invalid_client', description: 'The client is not registered' });
      }
      const code = field('code');
      const verifier = field('code_verifier');
      const refreshToken = field('refresh_token');
      let result: TokenResult;
      if (grantType === 'authorization_code') {
        if (code === null || verifier === null) {
          return tokenFailureResponse(c, {
            error: 'invalid_request',
            description: 'code and code_verifier are required',
          });
        }
        result = await exchangeCode(deps, {
          clientId,
          code,
          codeVerifier: verifier,
          redirectUri: field('redirect_uri'),
          resource: field('resource'),
        });
      } else {
        if (refreshToken === null) {
          return tokenFailureResponse(c, { error: 'invalid_request', description: 'refresh_token is required' });
        }
        result = await refreshGrant(deps, { clientId, refreshToken, resource: field('resource') });
      }
      if (result.status === 'error') {
        if (result.event !== null) {
          deps.log?.warn('desk oauth grant revoked after a replayed credential', {
            event: result.event,
            grantId: result.grantId,
            clientId,
          });
        }
        return tokenFailureResponse(c, result);
      }
      deps.log?.info('desk oauth tokens issued', { grantType, grantId: result.grantId, clientId });
      return c.json({
        access_token: result.accessToken,
        token_type: 'Bearer',
        expires_in: result.expiresIn,
        refresh_token: result.refreshToken,
        scope: result.scope,
      });
    },
  );

  return routes;
}

export function oauthConsentRoutes(deps: OAuthRouteDeps): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();
  const secure = isSecure(deps.publicUrl);

  routes.get('/authorizations/:request', requireSessionRole(...HUMAN_ROLES), async (c) => {
    c.header('Cache-Control', 'no-store');
    const principal = c.var.principal;
    if (principal.via !== 'session') return c.json({ error: 'session_required' }, 403);
    const requestToken = c.req.param('request');
    const result = await describeAuthorization(deps, {
      requestToken,
      bindingToken: getCookie(c, bindingCookieName(requestToken)) ?? null,
      principal,
    });
    switch (result.status) {
      case 'pending': {
        return c.json({
          ...result.authorization,
          resource: deps.endpoints.resource,
          user: { handle: principal.handle, role: principal.role },
        });
      }
      case 'not_found':
        return c.json({ error: 'authorization_not_found' }, 404);
      case 'expired':
        return c.json({ error: 'authorization_expired' }, 410);
      case 'decided':
        return c.json({ error: 'authorization_decided' }, 409);
      case 'session_mismatch':
        return c.json({ error: 'authorization_session_mismatch' }, 403);
      default:
        result satisfies never;
        return c.json({ error: 'authorization_not_found' }, 404);
    }
  });

  routes.post(
    '/authorizations/:request/decision',
    requireSessionRole(...HUMAN_ROLES),
    bodyLimit({ maxSize: OAUTH_DECISION_BODY_BYTES, onError: (c) => c.json({ error: 'payload_too_large' }, 413) }),
    async (c) => {
      c.header('Cache-Control', 'no-store');
      let raw: unknown;
      try {
        raw = await c.req.json();
      } catch {
        return c.json({ error: 'invalid_json' }, 400);
      }
      const body = DecisionRequest.safeParse(raw);
      if (!body.success) return c.json({ error: 'invalid_request' }, 400);
      const principal = c.var.principal;
      if (principal.via !== 'session') return c.json({ error: 'session_required' }, 403);
      const requestToken = c.req.param('request');
      const result = await decideAuthorization(deps, {
        requestToken,
        bindingToken: getCookie(c, bindingCookieName(requestToken)) ?? null,
        decision: body.data.decision,
        principal,
      });
      switch (result.status) {
        case 'decided':
          deleteCookie(c, bindingCookieName(requestToken), {
            path: OAUTH_COOKIE_PATH,
            httpOnly: true,
            secure,
            sameSite: 'Lax',
          });
          deps.log?.info('desk oauth authorization decided', {
            decision: result.decision,
            clientId: result.clientId,
            userId: principal.userId,
          });
          return c.json({ redirectTo: result.redirectTo });
        case 'not_found':
          return c.json({ error: 'authorization_not_found' }, 404);
        case 'expired':
          return c.json({ error: 'authorization_expired' }, 410);
        case 'decided_already':
          return c.json({ error: 'authorization_decided' }, 409);
        case 'session_mismatch':
          return c.json({ error: 'authorization_session_mismatch' }, 403);
        default:
          result satisfies never;
          return c.json({ error: 'authorization_not_found' }, 404);
      }
    },
  );

  return routes;
}
