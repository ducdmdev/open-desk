import { HUMAN_ROLES } from '@desk/domain/auth.ts';
import { describeTemplates } from '@desk/domain/desk-tickets.ts';
import type { AttachmentSurface } from '@desk/domain/ticket-attachments.ts';
import { type PrincipalEnv, requireRole } from '@desk/http/auth-middleware.ts';
import { Hono } from 'hono';

export function ticketTemplatesRoutes(files: AttachmentSurface | null): Hono<PrincipalEnv> {
  const attachments = files === null || files.deps.store === null ? null : files.deps.limits;
  const routes = new Hono<PrincipalEnv>();
  routes.get('/', requireRole(...HUMAN_ROLES), (c) => c.json({ ...describeTemplates(), attachments }));
  return routes;
}
