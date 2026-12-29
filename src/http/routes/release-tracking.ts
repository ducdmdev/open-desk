import { HUMAN_ROLES } from '@desk/domain/auth.ts';
import { TrackingRulesBody, toTrackingRuleInput } from '@desk/domain/release-tracking-input.ts';
import { readTrackingRules, replaceTrackingRules } from '@desk/domain/release-tracking-rules.ts';
import type { TicketPorts } from '@desk/domain/ticket-context.ts';
import { actorForPrincipal } from '@desk/domain/tickets.ts';
import { type PrincipalEnv, requireRole, scoped } from '@desk/http/auth-middleware.ts';
import { refusedText } from '@desk/http/refusal.ts';
import { parseJsonBody } from '@desk/http/request.ts';
import { Hono } from 'hono';

export function releaseTrackingRoutes(ports: TicketPorts): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();

  routes.get('/rules', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    return c.json(await readTrackingRules(deps));
  });

  routes.put('/rules', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, TrackingRulesBody);
    if (!body.ok) return body.response;
    const result = await replaceTrackingRules(deps, {
      revision: body.data.revision,
      rules: body.data.rules.map(toTrackingRuleInput),
      actor: actorForPrincipal(c.var.principal),
      closeTickets: body.data.closeTickets === true,
      preview: body.data.preview === true,
    });
    switch (result.status) {
      case 'preview':
        return c.json({ count: result.count, tickets: result.tickets });
      case 'ok':
        return c.json({ rules: result.rules, revision: result.revision, closed: result.closed, failed: result.failed });
      case 'forbidden':
        return c.json({ error: 'forbidden' }, 403);
      case 'invalid':
        return c.json({ error: 'invalid_release_tracking_rules', reason: result.reason }, 400);
      case 'text_refused':
        return refusedText(c, result.failures);
      case 'rules_changed': {
        const { status, ...details } = result;
        return c.json({ error: status, ...details }, 409);
      }
      case 'closes_tickets':
        return c.json({ error: 'closes_tickets', count: result.count, tickets: result.tickets }, 409);
      default:
        return result satisfies never;
    }
  });

  return routes;
}
