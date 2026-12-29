import { HUMAN_ROLES } from '@desk/domain/auth.ts';
import type { DeskTicketPorts } from '@desk/domain/desk-tickets.ts';
import { SavedBoardViewBody } from '@desk/domain/saved-board-view-input.ts';
import {
  createSavedBoardView,
  deleteSavedBoardView,
  listSavedBoardViews,
  SAVED_BOARD_VIEW_LIMIT,
} from '@desk/domain/saved-board-views.ts';
import type { TicketPorts } from '@desk/domain/ticket-context.ts';
import { type PrincipalEnv, requireSessionRole, scoped } from '@desk/http/auth-middleware.ts';
import { refusedText } from '@desk/http/refusal.ts';
import { parseJsonBody } from '@desk/http/request.ts';
import { Hono } from 'hono';

export function savedBoardViewRoutes(
  ports: Pick<TicketPorts, 'db' | 'clock' | 'ids'>,
  desk: DeskTicketPorts | null,
): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();
  const humans = requireSessionRole(...HUMAN_ROLES);

  routes.use('*', async (c, next) => {
    c.header('Cache-Control', 'private, no-store');
    await next();
  });

  routes.get('/', humans, async (c) => {
    const deps = scoped(c, ports);
    return c.json({ views: await listSavedBoardViews(deps, c.var.principal.userId) });
  });

  routes.post('/', humans, async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, SavedBoardViewBody);
    if (!body.ok) return body.response;
    if (desk === null) return c.json({ error: 'desk_tickets_unavailable' }, 503);
    const result = await createSavedBoardView(
      { ...deps, redact: desk.redact },
      { userId: c.var.principal.userId, name: body.data.name, filters: body.data.filters },
    );
    switch (result.status) {
      case 'created':
        return c.json({ view: result.view }, 201);
      case 'no_filters':
        return c.json({ error: 'no_filters' }, 400);
      case 'unknown_project':
        return c.json({ error: 'unknown_project' }, 400);
      case 'view_limit_reached':
        return c.json({ error: 'view_limit_reached', limit: SAVED_BOARD_VIEW_LIMIT }, 409);
      case 'text_refused':
        return refusedText(c, result.failures);
      default:
        return result satisfies never;
    }
  });

  routes.delete('/:id', humans, async (c) => {
    const deps = scoped(c, ports);
    const id = c.req.param('id');
    const result = await deleteSavedBoardView(deps, { userId: c.var.principal.userId, id });
    switch (result.status) {
      case 'deleted':
        return c.json({ deleted: id });
      case 'not_found':
        return c.json({ error: 'view_not_found' }, 404);
      default:
        return result satisfies never;
    }
  });

  return routes;
}
