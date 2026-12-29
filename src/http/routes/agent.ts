import type { DeskDb } from '@desk/database/schema.ts';
import { agentOverview } from '@desk/domain/agent-overview.ts';
import { AgentSettingsInput, saveAgentSettings } from '@desk/domain/agent-settings.ts';
import type { TriageQueue } from '@desk/domain/triage-queue.ts';
import { type PrincipalEnv, requireSessionRole, scoped } from '@desk/http/auth-middleware.ts';
import { parseJsonBody } from '@desk/http/request.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { Hono } from 'hono';

export type AgentRouteDeps = { db: DeskDb; clock: DateUtility; triage: TriageQueue };

export function agentRoutes(ports: AgentRouteDeps) {
  const routes = new Hono<PrincipalEnv>();

  routes.get('/', requireSessionRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    return c.json(await agentOverview({ ...deps, hasApiKey: deps.triage.enabled }));
  });

  routes.put('/', requireSessionRole('admin'), async (c) => {
    const body = await parseJsonBody(c, AgentSettingsInput);
    if (!body.ok) return body.response;
    const saved = await saveAgentSettings(ports, body.data, c.var.principal.userId);
    if (saved.status !== 'saved') return c.json({ error: saved.status }, 400);
    const deps = scoped(c, ports);
    return c.json(await agentOverview({ ...deps, hasApiKey: deps.triage.enabled }));
  });

  return routes;
}
