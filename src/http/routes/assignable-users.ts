import { HUMAN_ROLES } from '@desk/domain/auth.ts';
import { listAssignable } from '@desk/domain/desk-tickets.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { type PrincipalEnv, requireRole } from '@desk/http/auth-middleware.ts';
import { Hono } from 'hono';

export function assignableUsersRoutes(deps: Pick<TicketDeps, 'db'>): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();
  routes.get('/assignable', requireRole(...HUMAN_ROLES), async (c) => c.json(await listAssignable(deps.db)));
  return routes;
}
