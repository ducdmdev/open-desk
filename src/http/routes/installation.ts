import { InstallationInput, loadInstallation, saveInstallation } from '@desk/domain/installation.ts';
import type { SignInRule } from '@desk/domain/login.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { type PrincipalEnv, requireSessionRole } from '@desk/http/auth-middleware.ts';
import { parseJsonBody } from '@desk/http/request.ts';
import { Hono } from 'hono';

export function installationRoutes(deps: Pick<TicketDeps, 'db' | 'clock'>, signIn: SignInRule): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();

  routes.get('/', async (c) => c.json({ ...(await loadInstallation(deps.db)), signIn }));

  routes.put('/', requireSessionRole('admin'), async (c) => {
    const body = await parseJsonBody(c, InstallationInput);
    if (!body.ok) return body.response;
    return c.json({ ...(await saveInstallation(deps, body.data, c.var.principal.userId)), signIn });
  });

  return routes;
}
