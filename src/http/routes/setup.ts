import { HUMAN_ROLES } from '@desk/domain/auth.ts';
import { closeSetup, loadSetup } from '@desk/domain/setup.ts';
import type { TicketPorts } from '@desk/domain/ticket-context.ts';
import { type PrincipalEnv, requireRole, scoped } from '@desk/http/auth-middleware.ts';
import { Hono } from 'hono';

export function setupRoutes(ports: TicketPorts): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();

  routes.get('/', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    return c.json({ setup: await loadSetup(deps, c.var.principal.userId) });
  });

  routes.put('/closed', requireRole('admin'), async (c) => {
    await closeSetup(scoped(c, ports), c.var.principal.userId);
    return c.json({ closed: true });
  });

  return routes;
}
