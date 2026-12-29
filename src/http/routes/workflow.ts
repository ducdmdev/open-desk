import { HUMAN_ROLES } from '@desk/domain/auth.ts';
import { projectsByEnvironmentStatus } from '@desk/domain/release-environments.ts';
import type { TicketPorts } from '@desk/domain/ticket-context.ts';
import { actorForPrincipal } from '@desk/domain/tickets.ts';
import {
  deleteStatus,
  type loadWorkflow,
  loadWorkflowWithDeleted,
  type ReplaceStatusesResult,
  type ReplaceTransitionsResult,
  replaceStatuses,
  replaceTransitions,
  replaceWorkflow,
  type WorkflowStale,
} from '@desk/domain/workflow.ts';
import {
  toStatusInput,
  toTransitionInput,
  WorkflowReplaceBody,
  WorkflowStatusesBody,
  WorkflowTransitionsBody,
  workflowStatusKey,
} from '@desk/domain/workflow-input.ts';
import { type PrincipalEnv, requireRole, scoped } from '@desk/http/auth-middleware.ts';
import { parseJsonBody } from '@desk/http/request.ts';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { z } from 'zod';

const DeleteQuery = z.object({
  moveTo: workflowStatusKey.nullish(),
  revision: z.string().nonempty().max(128).nullish(),
});

type Refusal = Exclude<ReplaceStatusesResult | ReplaceTransitionsResult, { status: 'ok' }>;

function publicWorkflow(workflow: Awaited<ReturnType<typeof loadWorkflow>>) {
  return {
    statuses: workflow.statuses,
    transitions: workflow.transitions.map(({ id, from, to, name }) => ({ id, from, to, name })),
    revision: workflow.revision,
  };
}

function changedWorkflow(c: Context, { workflow, changedBy, changedAt }: WorkflowStale): Response {
  return c.json({ error: 'workflow_changed', workflow: publicWorkflow(workflow), changedBy, changedAt }, 409);
}

function refused(c: Context, result: Refusal): Response {
  switch (result.status) {
    case 'forbidden':
      return c.json({ error: 'forbidden' }, 403);
    case 'invalid':
      return c.json({ error: 'invalid_workflow', reason: result.reason }, 400);
    case 'status_in_use':
      return c.json({ error: 'status_in_use', uses: result.uses }, 409);
    case 'unknown_status':
      return c.json({ error: 'unknown_status', keys: result.keys }, 400);
    case 'status_removed':
      return c.json({ error: 'status_removed', keys: result.keys }, 409);
    case 'role_on_occupied_status':
      return c.json({ error: 'role_on_occupied_status', keys: result.keys }, 409);
    case 'role_on_untracked_tickets':
      return c.json({ error: 'role_on_untracked_tickets', keys: result.keys }, 409);
    case 'closes_tickets':
      return c.json({ error: 'closes_tickets', count: result.count, tickets: result.tickets }, 409);
    default:
      return result satisfies never;
  }
}

export function workflowRoutes(ports: TicketPorts): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();

  routes.get('/', requireRole(...HUMAN_ROLES), async (c) => {
    const [{ workflow, deleted }, projects] = await Promise.all([
      loadWorkflowWithDeleted(ports.db),
      projectsByEnvironmentStatus(scoped(c, ports)),
    ]);
    return c.json({
      ...publicWorkflow(workflow),
      deleted,
      statusProjects: Object.fromEntries(
        workflow.statuses
          .filter((status) => status.lifecycleRole === 'deployed')
          .map((status) => [status.key, projects.get(status.id) ?? []]),
      ),
    });
  });

  routes.put('/', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, WorkflowReplaceBody);
    if (!body.ok) return body.response;
    const result = await replaceWorkflow(deps, {
      revision: body.data.revision,
      statuses: body.data.statuses.map(toStatusInput),
      transitions: body.data.transitions.map(toTransitionInput),
      actor: actorForPrincipal(c.var.principal),
      closeTickets: body.data.closeTickets === true,
    });
    switch (result.status) {
      case 'ok':
        return c.json(publicWorkflow(result.workflow));
      case 'workflow_changed':
        return changedWorkflow(c, result);
      default:
        return refused(c, result);
    }
  });

  routes.put('/statuses', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, WorkflowStatusesBody);
    if (!body.ok) return body.response;
    const result = await replaceStatuses(deps, {
      statuses: body.data.statuses.map(toStatusInput),
      actor: actorForPrincipal(c.var.principal),
      closeTickets: body.data.closeTickets === true,
    });
    return result.status === 'ok' ? c.json(publicWorkflow(result.workflow)) : refused(c, result);
  });

  routes.put('/transitions', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, WorkflowTransitionsBody);
    if (!body.ok) return body.response;
    const result = await replaceTransitions(deps, {
      transitions: body.data.transitions.map(toTransitionInput),
      actor: c.var.principal.userId,
    });
    return result.status === 'ok' ? c.json(publicWorkflow(result.workflow)) : refused(c, result);
  });

  routes.delete('/statuses/:key', requireRole('admin'), async (c) => {
    const deps = scoped(c, ports);
    const query = DeleteQuery.safeParse({ moveTo: c.req.query('moveTo'), revision: c.req.query('revision') });
    if (!query.success) return c.json({ error: 'invalid_request' }, 400);
    const key = c.req.param('key');
    const result = await deleteStatus(deps, {
      key,
      moveTo: query.data.moveTo ?? null,
      revision: query.data.revision ?? undefined,
      actor: actorForPrincipal(c.var.principal),
    });
    switch (result.status) {
      case 'deleted':
        return c.json({ deleted: key, moved: result.moved, workflow: publicWorkflow(result.workflow) });
      case 'forbidden':
        return c.json({ error: 'forbidden' }, 403);
      case 'not_found':
        return c.json({ error: 'status_not_found' }, 404);
      case 'initial_status':
        return c.json({ error: 'initial_status' }, 409);
      case 'move_target_required':
        return c.json({ error: 'move_target_required', ticketCount: result.ticketCount }, 409);
      case 'move_target_invalid':
        return c.json({ error: 'move_target_invalid' }, 400);
      case 'move_target_has_role':
        return c.json({ error: 'move_target_has_role' }, 409);
      case 'close_target_required':
        return c.json({ error: 'close_target_required' }, 409);
      case 'status_in_use':
        return c.json({ error: 'status_in_use', uses: result.uses }, 409);
      case 'workflow_changed':
        return changedWorkflow(c, result);
      default:
        return result satisfies never;
    }
  });

  return routes;
}
