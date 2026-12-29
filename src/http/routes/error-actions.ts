import { HUMAN_ROLES } from '@desk/domain/auth.ts';
import {
  type AttachResult,
  attachTicket,
  detachTicket,
  ticketIdByKey,
  ticketKeyById,
} from '@desk/domain/canonical-tickets.ts';
import { setFingerprintMuted } from '@desk/domain/fingerprints.ts';
import type { TicketDeps, TicketPorts } from '@desk/domain/ticket-context.ts';
import { actorForPrincipal } from '@desk/domain/tickets.ts';
import { type PrincipalEnv, requireRole, scoped } from '@desk/http/auth-middleware.ts';
import { parseJsonBody } from '@desk/http/request.ts';
import { answeredTicketOf } from '@desk/http/ticket-answers.ts';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { z } from 'zod';

const MuteRequest = z.object({ muted: z.boolean() }).strict();

const GroupRequest = z.object({ under: z.string().nonempty().max(64) }).strict();

const ticketNotFound = (c: Context): Response => c.json({ error: 'ticket_not_found' }, 404);

type Refused = Exclude<AttachResult, { status: 'attached' | 'unchanged' }>;

async function refused(c: Context, deps: TicketDeps, result: Refused): Promise<Response> {
  switch (result.status) {
    case 'not_found':
      return ticketNotFound(c);
    case 'canonical_not_found':
      return c.json({ error: 'under_not_found' }, 404);
    case 'not_an_error_ticket':
      return c.json({ error: 'not_an_error_ticket' }, 409);
    case 'canonical_not_an_error_ticket':
      return c.json({ error: 'under_not_an_error_ticket' }, 409);
    case 'self':
      return c.json({ error: 'cannot_group_with_self' }, 409);
    case 'cycle':
      return c.json({ error: 'would_create_cycle' }, 409);
    case 'different_project':
      return c.json({ error: 'different_project' }, 409);
    case 'canonical_attached':
      return c.json(
        { error: 'under_is_grouped', under: await ticketKeyById(deps.db, result.rootTicketId, deps.access) },
        409,
      );
    case 'already_attached':
      return c.json(
        { error: 'already_grouped', under: await ticketKeyById(deps.db, result.canonicalTicketId, deps.access) },
        409,
      );
    default:
      return result satisfies never;
  }
}

export function errorActionRoutes(ports: TicketPorts): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();
  const humans = requireRole(...HUMAN_ROLES);

  routes.put('/:key/mute', humans, async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, MuteRequest);
    if (!body.ok) return body.response;
    const result = await setFingerprintMuted(deps, {
      key: c.req.param('key'),
      muted: body.data.muted,
      actor: actorForPrincipal(c.var.principal),
    });
    switch (result.status) {
      case 'updated':
      case 'unchanged':
        return c.json({
          ticketKey: result.ticketKey,
          muted: result.muted,
          changed: result.status === 'updated',
          ticket: await answeredTicketOf(deps, c.var.principal, result.ticketKey),
        });
      case 'not_found':
        return ticketNotFound(c);
      case 'no_fingerprint':
        return c.json({ error: 'ticket_has_no_fingerprint' }, 409);
      default:
        return result satisfies never;
    }
  });

  routes.put('/:key/group', humans, async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, GroupRequest);
    if (!body.ok) return body.response;
    const ticketId = await ticketIdByKey(deps.db, c.req.param('key'), deps.access);
    if (ticketId === null) return ticketNotFound(c);
    const canonicalTicketId = await ticketIdByKey(deps.db, body.data.under, deps.access);
    if (canonicalTicketId === null) return c.json({ error: 'under_not_found' }, 404);
    const result = await attachTicket(deps, {
      ticketId,
      canonicalTicketId,
      reason: 'manual',
      actor: actorForPrincipal(c.var.principal),
    });
    if (result.status !== 'attached' && result.status !== 'unchanged') return refused(c, deps, result);
    return c.json({
      key: result.ticketKey,
      under: result.canonicalKey,
      movedKeys: result.status === 'attached' ? result.movedKeys : [],
      changed: result.status === 'attached',
      ticket: await answeredTicketOf(deps, c.var.principal, result.ticketKey),
    });
  });

  routes.delete('/:key/group', humans, async (c) => {
    const deps = scoped(c, ports);
    const ticketId = await ticketIdByKey(deps.db, c.req.param('key'), deps.access);
    if (ticketId === null) return ticketNotFound(c);
    const result = await detachTicket(deps, { ticketId, reason: 'manual', actor: actorForPrincipal(c.var.principal) });
    switch (result.status) {
      case 'detached':
        return c.json({
          key: result.ticketKey,
          ungrouped: true,
          ticket: await answeredTicketOf(deps, c.var.principal, result.ticketKey),
        });
      case 'not_attached':
        return c.json({ error: 'not_grouped' }, 409);
      case 'not_found':
        return ticketNotFound(c);
      default:
        return result satisfies never;
    }
  });

  return routes;
}
