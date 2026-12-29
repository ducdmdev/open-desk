import { HUMAN_ROLES } from '@desk/domain/auth.ts';
import type { DeskGateRedact } from '@desk/domain/desk-tickets.ts';
import { editDeskComment } from '@desk/domain/desk-writes.ts';
import { githubDetailsVisible, presentImplementationBrief, presentQueue } from '@desk/domain/github-visibility.ts';
import { getImplementationBrief } from '@desk/domain/implementation-brief.ts';
import { loadMyQueue, MY_QUEUE_DEFAULT_LIMIT, MY_QUEUE_MAX_LIMIT } from '@desk/domain/my-queue.ts';
import { listPeople, PEOPLE_DEFAULT_LIMIT, PEOPLE_MAX_LIMIT, PEOPLE_TEXT_MAX_LENGTH } from '@desk/domain/people.ts';
import type { TicketPorts } from '@desk/domain/ticket-context.ts';
import { commentBodyInput, isoInstantInput } from '@desk/domain/ticket-input.ts';
import { LINK_KINDS, LINK_TEXT_MAX_LENGTH, linkCandidates } from '@desk/domain/ticket-link-search.ts';
import {
  type AddRelationResult,
  addTicketRelation,
  type RemoveRelationResult,
  removeTicketRelation,
  TICKET_RELATION_KINDS,
} from '@desk/domain/ticket-relations.ts';
import { actorForPrincipal } from '@desk/domain/tickets.ts';
import { type PrincipalEnv, requireRole, scoped } from '@desk/http/auth-middleware.ts';
import { refusedText } from '@desk/http/refusal.ts';
import { parseJsonBody } from '@desk/http/request.ts';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { z } from 'zod';

const BriefQuery = z.object({ commentsSince: isoInstantInput.nullish() }).strict();

const RelationRequest = z.object({ replace: z.boolean().nullish() }).strict();

const CommentEditRequest = z.object({ body: commentBodyInput }).strict();

const PeopleQuery = z
  .object({
    text: z.string().max(PEOPLE_TEXT_MAX_LENGTH).nullish(),
    limit: z.coerce.number().int().min(1).max(PEOPLE_MAX_LIMIT).nullish(),
  })
  .strict();

const QueueQuery = z.object({ limit: z.coerce.number().int().min(1).max(MY_QUEUE_MAX_LIMIT).nullish() }).strict();

function invalidQuery(c: Context, error: z.ZodError): Response {
  const issues = error.issues.map((issue) => ({ path: issue.path.map(String), code: issue.code }));
  return c.json({ error: 'invalid_request', issues }, 400);
}

export function briefRoutes(ports: TicketPorts): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();
  routes.get('/:key/brief', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    const parsed = BriefQuery.safeParse(c.req.query());
    if (!parsed.success) return invalidQuery(c, parsed.error);
    const since = parsed.data.commentsSince;
    const result = await getImplementationBrief(deps, {
      key: c.req.param('key'),
      commentsSince: since == null ? null : deps.clock.parseIso(since),
    });
    if (result.status === 'not_found') return c.json({ error: 'ticket_not_found' }, 404);
    return c.json({
      brief: presentImplementationBrief(result.brief, await githubDetailsVisible(deps, c.var.principal)),
    });
  });
  return routes;
}

export function commentEditRoutes(ports: TicketPorts & { redact: DeskGateRedact }): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();
  routes.patch('/:key/comments/:id', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, CommentEditRequest);
    if (!body.ok) return body.response;
    const result = await editDeskComment(deps, {
      key: c.req.param('key'),
      commentId: c.req.param('id'),
      body: body.data.body,
      actor: actorForPrincipal(c.var.principal),
    });
    switch (result.status) {
      case 'edited':
      case 'unchanged':
        return c.json({ comment: result.comment });
      case 'not_found':
        return c.json({ error: 'ticket_not_found' }, 404);
      case 'comment_not_found':
        return c.json({ error: 'comment_not_found' }, 404);
      case 'text_refused':
        return refusedText(c, result.failures);
      case 'not_comment_author':
        return c.json({ error: 'not_comment_author' }, 403);
      case 'comment_has_reply':
        return c.json({ error: 'comment_has_reply' }, 409);
      case 'question_not_editable':
        return c.json({ error: 'question_not_editable' }, 409);
      default:
        return result satisfies never;
    }
  });
  return routes;
}

const RelationKind = z.enum(TICKET_RELATION_KINDS);

const LinkQuery = z.object({ kind: z.enum(LINK_KINDS), text: z.string().max(LINK_TEXT_MAX_LENGTH).nullish() }).strict();

function relationAnswer(c: Context, result: AddRelationResult | RemoveRelationResult): Response {
  switch (result.status) {
    case 'added':
    case 'removed':
      return c.json({ changed: true });
    case 'unchanged':
      return c.json({ changed: false });
    case 'not_found':
      return c.json({ error: 'ticket_not_found' }, 404);
    case 'relation_self':
      return c.json({ error: 'relation_self' }, 400);
    case 'relation_cycle':
      return c.json({ error: 'relation_cycle' }, 409);
    case 'parent_exists':
      return c.json({ error: 'parent_exists' }, 409);
    case 'replace_needs_parent':
      return c.json({ error: 'replace_needs_parent' }, 400);
    default:
      return result satisfies never;
  }
}

export function relationRoutes(ports: TicketPorts): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();
  routes.get('/:key/link-candidates', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    const parsed = LinkQuery.safeParse(c.req.query());
    if (!parsed.success) return invalidQuery(c, parsed.error);
    const found = await linkCandidates(deps, {
      key: c.req.param('key'),
      kind: parsed.data.kind,
      text: parsed.data.text ?? '',
      githubVisible: await githubDetailsVisible(deps, c.var.principal),
    });
    if (found.status === 'not_found') return c.json({ error: 'ticket_not_found' }, 404);
    return c.json({ candidates: found.candidates });
  });
  routes.put('/:key/relations/:kind/:relatedKey', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    const kind = RelationKind.safeParse(c.req.param('kind'));
    if (!kind.success) return invalidQuery(c, kind.error);
    const asked = (await c.req.text()) === '' ? null : await parseJsonBody(c, RelationRequest);
    if (asked !== null && !asked.ok) return asked.response;
    return relationAnswer(
      c,
      await addTicketRelation(deps, {
        key: c.req.param('key'),
        kind: kind.data,
        relatedKey: c.req.param('relatedKey'),
        actor: actorForPrincipal(c.var.principal),
        replace: asked?.data.replace,
      }),
    );
  });
  routes.delete('/:key/relations/:kind/:relatedKey', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    const kind = RelationKind.safeParse(c.req.param('kind'));
    if (!kind.success) return invalidQuery(c, kind.error);
    return relationAnswer(
      c,
      await removeTicketRelation(deps, {
        key: c.req.param('key'),
        kind: kind.data,
        relatedKey: c.req.param('relatedKey'),
        actor: actorForPrincipal(c.var.principal),
      }),
    );
  });
  return routes;
}

export function peopleRoutes(deps: Pick<TicketPorts, 'db'>): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();
  routes.get('/', requireRole(...HUMAN_ROLES), async (c) => {
    const parsed = PeopleQuery.safeParse(c.req.query());
    if (!parsed.success) return invalidQuery(c, parsed.error);
    return c.json(
      await listPeople(deps, {
        text: parsed.data.text ?? null,
        limit: parsed.data.limit ?? PEOPLE_DEFAULT_LIMIT,
        withLockedOut: true,
      }),
    );
  });
  return routes;
}

export function queueRoutes(ports: TicketPorts): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();
  routes.get('/queue', requireRole(...HUMAN_ROLES), async (c) => {
    const deps = scoped(c, ports);
    const parsed = QueueQuery.safeParse(c.req.query());
    if (!parsed.success) return invalidQuery(c, parsed.error);
    const queue = await loadMyQueue(deps, {
      userId: c.var.principal.userId,
      limit: parsed.data.limit ?? MY_QUEUE_DEFAULT_LIMIT,
    });
    return c.json(presentQueue(queue, await githubDetailsVisible(deps, c.var.principal)));
  });
  return routes;
}
