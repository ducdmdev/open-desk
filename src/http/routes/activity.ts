import { ACTIVITY_MAX_DAYS, ACTIVITY_MAX_PAGE, ACTIVITY_PAGE, loadActivity } from '@desk/domain/activity-feed.ts';
import { ActivityCursorInput, activityByInput } from '@desk/domain/activity-input.ts';
import { HUMAN_ROLES } from '@desk/domain/auth.ts';
import { githubDetailsVisible } from '@desk/domain/github-visibility.ts';
import type { TicketPorts } from '@desk/domain/ticket-context.ts';
import { isoInstantInput, projectKeyInput } from '@desk/domain/ticket-input.ts';
import { type PrincipalEnv, requireRole, scoped } from '@desk/http/auth-middleware.ts';
import { Hono } from 'hono';
import { z } from 'zod';

const ActivityQuery = z
  .object({
    since: isoInstantInput.nullish(),
    project: projectKeyInput.nullish(),
    by: activityByInput.nullish(),
    limit: z.coerce.number().int().min(1).max(ACTIVITY_MAX_PAGE).nullish(),
    cursor: ActivityCursorInput.nullish(),
  })
  .strict();

export function activityRoutes(ports: Pick<TicketPorts, 'db' | 'clock'>): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();
  routes.get('/', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    c.header('cache-control', 'private, no-store');
    const parsed = ActivityQuery.safeParse(c.req.query());
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => ({ path: issue.path.map(String), code: issue.code }));
      return c.json({ error: 'invalid_request', issues }, 400);
    }
    const { since, project, by, limit, cursor } = parsed.data;
    const result = await loadActivity(deps, {
      userId: c.var.principal.userId,
      since: since == null ? null : deps.clock.parseIso(since),
      project: project ?? null,
      by: by ?? null,
      limit: limit ?? ACTIVITY_PAGE,
      cursor: cursor ?? null,
      githubVisible: await githubDetailsVisible(deps, c.var.principal),
    });
    switch (result.status) {
      case 'ok':
        return c.json(result.page);
      case 'since_too_old':
        return c.json({ error: 'since_too_old', maxDays: ACTIVITY_MAX_DAYS }, 400);
      case 'unknown_project':
        return c.json({ error: 'unknown_project' }, 400);
      default:
        return result satisfies never;
    }
  });
  return routes;
}
