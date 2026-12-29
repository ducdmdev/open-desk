import {
  createIgnoreRule,
  deleteIgnoreRule,
  IgnoreMatchSchema,
  type IgnoreRuleDeps,
  IgnoreRuleInputSchema,
  ignoreSuggestion,
  listDeskIgnoreRules,
  listIgnoreRules,
  previewIgnoreRule,
  setIgnoreRuleEnabled,
} from '@desk/domain/ignore-rules.ts';
import type { TicketPorts } from '@desk/domain/ticket-context.ts';
import { actorForPrincipal } from '@desk/domain/tickets.ts';
import { type PrincipalEnv, requireRole, scoped } from '@desk/http/auth-middleware.ts';
import { refusedText } from '@desk/http/refusal.ts';
import { parseJsonBody } from '@desk/http/request.ts';
import type { RedactUtility } from '@desk/utilities/redact.ts';
import { Hono } from 'hono';
import { z } from 'zod';

const EnabledBody = z.strictObject({ enabled: z.boolean() });

export type IgnoreRulePorts = TicketPorts &
  Pick<IgnoreRuleDeps, 'ignoreTally'> & { redact: Pick<RedactUtility, 'forProfile' | 'secretGate'> };

export function ignoreRuleRoutes(ports: IgnoreRulePorts): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();
  const admins = requireRole('admin');

  routes.get('/:key/ignore-rules', admins, async (c) => {
    const deps = scoped(c, ports);
    const result = await listIgnoreRules(deps, c.req.param('key'));
    if (result.status !== 'ok') return c.json({ error: result.status }, 404);
    return c.json({ rules: result.rules, deskRules: await listDeskIgnoreRules(deps) });
  });

  routes.post('/:key/ignore-rules', admins, async (c) => {
    const body = await parseJsonBody(c, IgnoreRuleInputSchema);
    if (!body.ok) return body.response;
    const result = await createIgnoreRule(
      scoped(c, ports),
      c.req.param('key'),
      body.data,
      actorForPrincipal(c.var.principal),
    );
    switch (result.status) {
      case 'created':
        return c.json({ rule: result.rule }, 201);
      case 'text_refused':
        return refusedText(c, result.failures);
      case 'project_not_found':
        return c.json({ error: result.status }, 404);
      case 'too_many_ignore_rules':
        return c.json({ error: result.status }, 409);
      default:
        return result satisfies never;
    }
  });

  routes.post('/:key/ignore-rules/preview', admins, async (c) => {
    const body = await parseJsonBody(c, IgnoreMatchSchema);
    if (!body.ok) return body.response;
    const result = await previewIgnoreRule(scoped(c, ports), c.req.param('key'), body.data);
    if (result.status === 'text_refused') return refusedText(c, result.failures);
    if (result.status !== 'ok') return c.json({ error: result.status }, 404);
    const { status: _status, ...preview } = result;
    return c.json(preview);
  });

  routes.patch('/:key/ignore-rules/:id', admins, async (c) => {
    const body = await parseJsonBody(c, EnabledBody);
    if (!body.ok) return body.response;
    const result = await setIgnoreRuleEnabled(
      scoped(c, ports),
      { projectKey: c.req.param('key'), id: c.req.param('id'), enabled: body.data.enabled },
      actorForPrincipal(c.var.principal),
    );
    return result.status === 'updated' ? c.json({ rule: result.rule }) : c.json({ error: result.status }, 404);
  });

  routes.delete('/:key/ignore-rules/:id', admins, async (c) => {
    const result = await deleteIgnoreRule(
      scoped(c, ports),
      { projectKey: c.req.param('key'), id: c.req.param('id') },
      actorForPrincipal(c.var.principal),
    );
    return result.status === 'deleted' ? c.json({ deleted: result.id }) : c.json({ error: result.status }, 404);
  });

  return routes;
}

export function ignoreSuggestionRoutes(ports: TicketPorts): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();

  routes.get('/:key/ignore-suggestion', requireRole('admin'), async (c) => {
    const result = await ignoreSuggestion(scoped(c, ports), c.req.param('key'));
    if (result.status !== 'ok') return c.json({ error: result.status }, 404);
    return c.json({ project: result.project, values: result.values });
  });

  return routes;
}
