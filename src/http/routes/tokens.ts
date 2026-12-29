import { userRoleEnum } from '@desk/database/schemas/users.ts';
import {
  type AuthDeps,
  effectiveRole,
  HUMAN_ROLES,
  issueToken,
  listTokens,
  MAX_TOKEN_TTL_DAYS,
  revokeToken,
} from '@desk/domain/auth.ts';
import { issueCollectorTokenOfKey } from '@desk/domain/collector-tokens.ts';
import { type PrincipalEnv, requireRole, requireSessionRole, scoped } from '@desk/http/auth-middleware.ts';
import { parseJsonBody } from '@desk/http/request.ts';
import { Hono } from 'hono';
import { z } from 'zod';

const CreateTokenRequest = z
  .object({
    name: z.string().trim().nonempty().max(100),
    ttlDays: z.number().int().min(1).max(MAX_TOKEN_TTL_DAYS),
    scopes: z.array(z.enum(userRoleEnum.enumValues)).length(1).nullish(),
    errorSourceKey: z.string().nonempty().max(64).nullish(),
  })
  .strict();

export function tokensRoutes(ports: AuthDeps): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();

  routes.get('/', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    return c.json({ tokens: await listTokens(deps, c.var.principal) });
  });

  routes.post('/', requireSessionRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    const principal = c.var.principal;
    const body = await parseJsonBody(c, CreateTokenRequest);
    if (!body.ok) return body.response;
    const { name, ttlDays, errorSourceKey } = body.data;
    const scope = body.data.scopes?.[0] ?? principal.role;
    c.header('Cache-Control', 'no-store');

    if (scope === 'collector') {
      if (principal.role !== 'admin') return c.json({ error: 'forbidden' }, 403);
      if (errorSourceKey == null) return c.json({ error: 'error_source_key_required' }, 400);
      const issued = await issueCollectorTokenOfKey(deps, { errorSourceKey, name, ttlDays, actor: principal.userId });
      switch (issued.status) {
        case 'issued':
          return c.json({ plaintext: issued.plaintext, token: issued.row }, 201);
        case 'error_source_not_found':
          return c.json({ error: 'error_source_not_found' }, 404);
        case 'collector_unavailable':
          return c.json({ error: 'collector_unavailable' }, 409);
        case 'too_many':
          return c.json({ error: 'too_many_source_tokens' }, 409);
        default:
          return issued satisfies never;
      }
    }

    if (errorSourceKey != null) return c.json({ error: 'error_source_key_only_for_collector' }, 400);
    if (effectiveRole(principal.role, scope) !== scope) return c.json({ error: 'scope_exceeds_role' }, 403);
    const issued = await issueToken(deps, {
      userId: principal.userId,
      name,
      scope,
      ttlDays,
      errorSourceId: null,
      actor: principal.userId,
    });
    return c.json({ plaintext: issued.plaintext, token: issued.row }, 201);
  });

  routes.delete('/:id', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    const result = await revokeToken(deps, { tokenId: c.req.param('id'), principal: c.var.principal });
    if (result.status === 'not_found') return c.json({ error: 'token_not_found' }, 404);
    return c.json({ token: result.token });
  });

  return routes;
}
