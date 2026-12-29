import type { SyncNowResult } from '@desk/domain/issues.ts';
import type { ProjectAccess } from '@desk/domain/project-access.ts';
import { type PrincipalEnv, requireRole } from '@desk/http/auth-middleware.ts';
import { Hono } from 'hono';

export type IssueControl = { syncNow(access: ProjectAccess, key: string): Promise<SyncNowResult> };

type IssueRouteDeps = { control: IssueControl | null };

export function issuesRoutes(deps: IssueRouteDeps) {
  const routes = new Hono<PrincipalEnv>();

  routes.post('/:key/sync-now', requireRole('admin'), async (c) => {
    if (deps.control === null) return c.json({ error: 'github_disabled' }, 409);
    const result = await deps.control.syncNow(c.var.access, c.req.param('key'));
    switch (result.status) {
      case 'synced':
      case 'not_modified':
        return c.json(result);
      case 'not_found':
        return c.json({ error: 'not_found' }, 404);
      case 'rate_limited':
        return c.json({ error: 'rate_limited', retryAfterMs: result.retryAfterMs }, 503);
      case 'http_error':
        return c.json({ error: 'github_error', code: result.code }, 502);
      default:
        return result satisfies never;
    }
  });

  return routes;
}
