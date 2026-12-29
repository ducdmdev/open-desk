import { ALL_ROLES, type AuthDeps, bootstrapAdmin, bootstrapTokenMatches, getUser } from '@desk/domain/auth.ts';
import { githubDetailsVisible } from '@desk/domain/github-visibility.ts';
import { aiClientUsed } from '@desk/domain/setup.ts';
import { loadLastVisitEnd } from '@desk/domain/visits.ts';
import { type PrincipalEnv, requireRole } from '@desk/http/auth-middleware.ts';
import { parseJsonBody } from '@desk/http/request.ts';
import { Hono } from 'hono';
import { z } from 'zod';

const BootstrapRequest = z.object({
  bootstrapToken: z.string().nonempty(),
  githubLogin: z.string().nonempty().max(39),
});

export function authRoutes(deps: AuthDeps & { bootstrapToken: string | null }): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();
  routes.post('/bootstrap', async (c) => {
    const expected = deps.bootstrapToken;
    if (expected === null) return c.json({ error: 'bootstrap_disabled' }, 404);
    const body = await parseJsonBody(c, BootstrapRequest);
    if (!body.ok) return body.response;
    if (!bootstrapTokenMatches(expected, body.data.bootstrapToken)) {
      return c.json({ error: 'invalid_bootstrap_token' }, 403);
    }
    const result = await bootstrapAdmin(deps, { githubLogin: body.data.githubLogin, actor: 'system:bootstrap-api' });
    switch (result.status) {
      case 'invalid_login':
        return c.json({ error: 'invalid_github_login' }, 400);
      case 'already_used':
        return c.json({ error: 'bootstrap_used' }, 409);
      case 'created':
      case 'promoted':
        return c.json(
          {
            status: result.status,
            id: result.user.id,
            handle: result.user.handle,
            githubLogin: result.user.githubLogin,
            role: result.user.role,
          },
          201,
        );
      default:
        return result satisfies never;
    }
  });
  return routes;
}

export function meRoutes(deps: AuthDeps & { version: string }): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();
  routes.get('/', requireRole(...ALL_ROLES), async (c) => {
    const principal = c.var.principal;
    const user = await getUser(deps, principal.userId);
    if (user === null) return c.json({ error: 'unauthenticated' }, 401);
    return c.json({
      ...user,
      deskVersion: deps.version,
      role: principal.role,
      via: principal.via,
      expiresAt: principal.expiresAt.toString(),
      errorSourceId: principal.via === 'token' ? principal.errorSourceId : null,
      githubVisible: principal.role !== 'collector' && (await githubDetailsVisible(deps, principal)),
      lastVisitAt: (await loadLastVisitEnd(deps, principal.userId))?.toString() ?? null,
      aiClientUsed: await aiClientUsed(deps, principal.userId),
    });
  });
  return routes;
}
