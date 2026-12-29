import type { DeskDb } from '@desk/database/schema.ts';
import { agentRefusal } from '@desk/domain/agent-analysis.ts';
import { HUMAN_ROLES } from '@desk/domain/auth.ts';
import type { TriageQueue } from '@desk/domain/triage-queue.ts';
import { findTriageTicket, listTriageRuns } from '@desk/domain/triage-runs.ts';
import { type PrincipalEnv, requireRole, scoped } from '@desk/http/auth-middleware.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { Hono } from 'hono';

export type TriageRouteDeps = { db: DeskDb; clock: DateUtility; triage: TriageQueue };

export function triageRoutes(ports: TriageRouteDeps) {
  const routes = new Hono<PrincipalEnv>();

  routes.post('/:key/retriage', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    if (!deps.triage.enabled) return c.json({ error: 'agent_disabled' }, 409);
    const ticket = await findTriageTicket(deps.db, deps.access, c.req.param('key'));
    if (ticket === null) return c.json({ error: 'not_found' }, 404);
    const refusal = await agentRefusal(deps.db, deps.access, ticket);
    if (refusal !== null) return c.json({ error: refusal }, 409);
    const queued = deps.triage.enqueue([
      { ticketKey: ticket.key, fingerprintId: ticket.fingerprintId, trigger: 'manual' },
    ]);
    return c.json({ ticketKey: ticket.key, queued: queued > 0 }, 202);
  });

  routes.get('/:key/triage-runs', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    const runs = await listTriageRuns(deps, c.req.param('key'));
    if (runs === null) return c.json({ error: 'not_found' }, 404);
    return c.json({ runs });
  });

  return routes;
}
