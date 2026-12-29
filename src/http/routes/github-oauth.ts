import {
  CALLBACK_PATH,
  completeLogin,
  type LoginDeps,
  type LoginRefusalReason,
  listSessions,
  OAUTH_STATE_TTL_MINUTES,
  revokeSession,
  SESSION_ABSOLUTE_DAYS,
  startLogin,
} from '@desk/domain/login.ts';
import { type PrincipalEnv, requireRole, SESSION_COOKIE } from '@desk/http/auth-middleware.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import { type Context, Hono } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';

export const OAUTH_STATE_COOKIE = 'desk_oauth_state';

const STATE_COOKIE_PATH = CALLBACK_PATH.slice(0, CALLBACK_PATH.lastIndexOf('/'));

const REFUSAL_PARAM: Record<LoginRefusalReason, string> = {
  state: 'state',
  provider: 'provider',
  not_allowed: 'not-allowed',
  account_conflict: 'account-conflict',
};

function isSecure(publicUrl: string): boolean {
  return new URL(publicUrl).protocol === 'https:';
}

function refuse(c: Context, reason: LoginRefusalReason, secure: boolean): Response {
  deleteCookie(c, OAUTH_STATE_COOKIE, { path: STATE_COOKIE_PATH, secure, httpOnly: true, sameSite: 'Lax' });
  c.header('Cache-Control', 'no-store');
  return c.redirect(`/login?error=${REFUSAL_PARAM[reason]}`, 302);
}

export function githubLoginRoutes(deps: LoginDeps & { log?: LogUtility }): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();
  const secure = isSecure(deps.publicUrl);

  routes.get('/github/start', async (c) => {
    const started = await startLogin(deps, { returnTo: c.req.query('returnTo') });
    setCookie(c, OAUTH_STATE_COOKIE, started.state, {
      path: STATE_COOKIE_PATH,
      httpOnly: true,
      secure,
      sameSite: 'Lax',
      maxAge: OAUTH_STATE_TTL_MINUTES * 60,
    });
    c.header('Cache-Control', 'no-store');
    return c.redirect(started.redirect, 302);
  });

  routes.get('/github/callback', async (c) => {
    if (c.req.query('error') !== undefined) {
      deps.log?.warn('desk login refused', { reason: 'provider', detail: 'authorization denied at the provider' });
      return refuse(c, 'provider', secure);
    }
    const result = await completeLogin(deps, {
      state: c.req.query('state') ?? null,
      expectedState: getCookie(c, OAUTH_STATE_COOKIE) ?? null,
      code: c.req.query('code') ?? null,
      userAgent: c.req.header('user-agent') ?? null,
    });
    if (result.status === 'refused') {
      const refusal = { reason: result.reason, detail: result.detail };
      if (result.reason === 'provider')
        deps.log?.error('desk login failed at the provider', {
          ...refusal,
          'error.source': 'http.login',
          code: 'login_provider_failed',
        });
      else deps.log?.warn('desk login refused', refusal);
      return refuse(c, result.reason, secure);
    }
    deleteCookie(c, OAUTH_STATE_COOKIE, { path: STATE_COOKIE_PATH, secure, httpOnly: true, sameSite: 'Lax' });
    setCookie(c, SESSION_COOKIE, result.session.cookieValue, {
      path: '/',
      httpOnly: true,
      secure,
      sameSite: 'Lax',
      maxAge: SESSION_ABSOLUTE_DAYS * 24 * 60 * 60,
    });
    deps.log?.info('desk login signed in', { login: result.login });
    c.header('Cache-Control', 'no-store');
    return c.redirect(result.returnTo, 302);
  });

  routes.post('/logout', async (c) => {
    const principal = c.var.optionalPrincipal;
    if (principal?.via === 'session') {
      await revokeSession(deps, { sessionId: principal.sessionId, actor: principal.userId });
    }
    deleteCookie(c, SESSION_COOKIE, { path: '/', secure, httpOnly: true, sameSite: 'Lax' });
    return c.body(null, 204);
  });

  return routes;
}

export function sessionsRoutes(deps: LoginDeps): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();

  routes.get('/', requireRole('admin'), async (c) => {
    const userId = c.req.query('userId') ?? null;
    return c.json({ sessions: await listSessions(deps, { userId }) });
  });

  routes.delete('/:id', requireRole('admin'), async (c) => {
    const outcome = await revokeSession(deps, { sessionId: c.req.param('id'), actor: c.var.principal.userId });
    if (outcome === 'not_found') return c.json({ error: 'session_not_found' }, 404);
    return c.json({ id: c.req.param('id'), status: 'revoked' });
  });

  return routes;
}
