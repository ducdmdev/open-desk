import { HUMAN_ROLES, type Principal } from '@desk/domain/auth.ts';
import { githubDetailsVisible, presentNotifications } from '@desk/domain/github-visibility.ts';
import {
  loadNotificationPage,
  type NotificationCursor,
  readAllNotifications,
  readNotification,
} from '@desk/domain/notifications.ts';
import type { TicketDeps, TicketPorts } from '@desk/domain/ticket-context.ts';
import { type PrincipalEnv, requireSessionRole, scoped } from '@desk/http/auth-middleware.ts';
import { Hono } from 'hono';
import { z } from 'zod';

const Cursor = z
  .string()
  .transform((value) => value.split('_'))
  .pipe(z.tuple([z.iso.datetime(), z.uuid()]))
  .transform(([createdAt, id]) => ({ createdAt, id }));

const PageQuery = z.object({ cursor: Cursor.nullish(), read: z.enum(['true', 'false']).nullish() }).strict();

const NotificationId = z.uuid();

export function notificationRoutes(ports: Pick<TicketPorts, 'db' | 'clock'>): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();
  const humans = requireSessionRole(...HUMAN_ROLES);

  const pageFor = async (
    deps: Pick<TicketDeps, 'db' | 'clock' | 'access'>,
    principal: Principal,
    after: NotificationCursor | null,
    read = false,
  ) => {
    const page = await loadNotificationPage(deps, { userId: principal.userId, after, read });
    return presentNotifications(page, await githubDetailsVisible(deps, principal));
  };

  routes.use('*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    await next();
  });

  routes.get('/', humans, async (c) => {
    const parsed = PageQuery.safeParse(c.req.query());
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => ({ path: issue.path.map(String), code: issue.code }));
      return c.json({ error: 'invalid_request', issues }, 400);
    }
    const { cursor, read } = parsed.data;
    return c.json(await pageFor(scoped(c, ports), c.var.principal, cursor ?? null, read === 'true'));
  });

  routes.post('/read-all', humans, async (c) => {
    const deps = scoped(c, ports);
    await readAllNotifications(deps, { userId: c.var.principal.userId });
    return c.json(await pageFor(deps, c.var.principal, null));
  });

  routes.post('/:id/read', humans, async (c) => {
    const deps = scoped(c, ports);
    const id = NotificationId.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ error: 'not_found' }, 404);
    const result = await readNotification(deps, { userId: c.var.principal.userId, id: id.data });
    switch (result.status) {
      case 'read':
        return c.json(await pageFor(deps, c.var.principal, null));
      case 'not_found':
        return c.json({ error: 'not_found' }, 404);
      default:
        return result satisfies never;
    }
  });

  return routes;
}
