import { ticketLinkKindEnum } from '@desk/database/schemas/ticket-links.ts';
import { ticketPriorityEnum, ticketSeverityEnum } from '@desk/database/schemas/tickets.ts';
import { boardVisibilityEnum } from '@desk/database/schemas/workflow-statuses.ts';
import { analysisControl, analysisGap } from '@desk/domain/agent-analysis.ts';
import { HUMAN_ROLES } from '@desk/domain/auth.ts';
import { listGroupedUnder } from '@desk/domain/canonical-tickets.ts';
import { createDeskTicket, type DeskGateRedact, type DeskTicketPorts } from '@desk/domain/desk-tickets.ts';
import {
  addDeskComment,
  addDeskLink,
  changeDeskLabels,
  moveDeskTicket,
  setDeskFixRequired,
  updateDeskTicket,
} from '@desk/domain/desk-writes.ts';
import {
  githubDetailsVisible,
  presentDetail,
  presentFixAnswer,
  presentHistory,
  presentLifecycle,
  presentLinkAnswer,
  presentTicket,
} from '@desk/domain/github-visibility.ts';
import { personChanges } from '@desk/domain/person-changes.ts';
import { PROJECT_KEY_PATTERN } from '@desk/domain/projects.ts';
import { loadQuestionFacts } from '@desk/domain/questions.ts';
import { previewProjectMove } from '@desk/domain/release-follow.ts';
import { ARCHIVE_LIMIT, archiveTickets } from '@desk/domain/ticket-archive.ts';
import { ticketChoices } from '@desk/domain/ticket-choices.ts';
import type { DbExecutor, TicketPorts } from '@desk/domain/ticket-context.ts';
import {
  assigneeFilter,
  assigneeListInput,
  commentBodyInput,
  commentIdInput,
  commentKindInput,
  DeskTicketCreateInput,
  fixRequiredReasonInput,
  labelList,
  linkStateInput,
  linkUrlInput,
  projectKeyInput,
  pullNumberInput,
  repoFilterInput,
  statusKeyInput,
  TicketPatchInput,
  ticketSourceInput,
  ticketStateInput,
  ticketTypeInput,
  toTicketPatch,
  userIdInput,
} from '@desk/domain/ticket-input.ts';
import { lifecycleSummaries, ticketLifecycleByKey } from '@desk/domain/ticket-lifecycle.ts';
import { type ListFacts, loadListFacts } from '@desk/domain/ticket-list-facts.ts';
import { loadTicketPageFacts } from '@desk/domain/ticket-page-facts.ts';
import { loadRowFacts, loadTitleFacts } from '@desk/domain/ticket-rows.ts';
import {
  actorForPrincipal,
  carriesListFacts,
  getTicket,
  getTicketHistory,
  MAX_TICKET_PAGE,
  searchTickets,
  setTicketAssignees,
  TICKET_SORT_FIELDS,
  type TicketListQuery,
} from '@desk/domain/tickets.ts';
import { type PrincipalEnv, requireRole, scoped } from '@desk/http/auth-middleware.ts';
import { refusedText } from '@desk/http/refusal.ts';
import { parseJsonBody } from '@desk/http/request.ts';
import { answeredTicket, historyAsShown } from '@desk/http/ticket-answers.ts';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { z } from 'zod';

const DEFAULT_PAGE = 50;
const DEFAULT_HISTORY_PAGE = 200;
const MAX_HISTORY_PAGE = 500;

const ANALYSIS_TEXTS = [
  'summary',
  'suspectedRootCause',
  'component',
  'reproduction',
  'expectedResult',
  'suggestedFix',
  'confidence',
] as const;

async function writtenByPeople(db: DbExecutor, ticketId: string) {
  const people = await personChanges(db, ticketId, ANALYSIS_TEXTS);
  return people.size === 0 ? {} : { personFields: [...people].map(([field, change]) => ({ field, ...change })) };
}

const MoveRequest = z
  .object({
    status: statusKeyInput,
    force: z.boolean().nullish(),
    takeBack: z.boolean().nullish(),
    comment: commentBodyInput.nullish(),
  })
  .strict();

const CommentRequest = z
  .object({
    body: commentBodyInput,
    kind: commentKindInput.nullish(),
    answers: commentIdInput.nullish(),
  })
  .strict();

const LinkRequest = z
  .object({
    kind: z.enum(ticketLinkKindEnum.enumValues),
    url: linkUrlInput,
    number: pullNumberInput.nullish(),
    state: linkStateInput.nullish(),
  })
  .strict();

const ArchiveRequest = z
  .object({ keys: z.array(z.string().nonempty().max(32)).nonempty().max(ARCHIVE_LIMIT) })
  .strict();

const FixRequiredRequest = z
  .object({
    url: linkUrlInput,
    required: z.boolean(),
    reason: fixRequiredReasonInput.nullish(),
  })
  .strict();

const AssigneesRequest = z.object({ assignees: assigneeListInput }).strict();

const AssigneeChangeRequest = z.object({ add: assigneeListInput, remove: z.array(userIdInput).max(50) }).strict();

const LabelChangeRequest = z.object({ add: labelList, remove: labelList }).strict();

async function changesPeople(c: Context): Promise<boolean> {
  const body: unknown = await c.req.json().catch(() => null);
  return typeof body === 'object' && body !== null && ('add' in body || 'remove' in body);
}

const csv = z
  .string()
  .max(1_000)
  .transform((value) =>
    value
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item !== ''),
  );

const placeInput = z
  .string()
  .max(140)
  .transform((value) => {
    const at = value.indexOf(':');
    return { project: at < 1 ? '' : value.slice(0, at), value: value.slice(at + 1) };
  })
  .pipe(z.object({ project: z.string().regex(PROJECT_KEY_PATTERN), value: z.string().nonempty().max(120) }));

const ListQuery = z
  .object({
    status: z.array(csv).nullish(),
    severity: z.array(csv.pipe(z.array(z.enum(ticketSeverityEnum.enumValues)))).nullish(),
    priority: z.array(csv.pipe(z.array(z.enum(ticketPriorityEnum.enumValues)))).nullish(),
    assignee: z.string().nonempty().max(64).nullish(),
    environment: z.string().nonempty().max(120).nullish(),
    place: z.array(placeInput).max(100).nullish(),
    label: z.string().nonempty().max(100).nullish(),
    state: ticketStateInput.nullish(),
    text: z.string().max(200).nullish(),
    updatedSince: z.iso.datetime({ offset: true }).nullish(),
    fingerprintId: z.string().nonempty().max(64).nullish(),
    source: ticketSourceInput.nullish(),
    type: ticketTypeInput.nullish(),
    repo: repoFilterInput.nullish(),
    project: projectKeyInput.nullish(),
    releaseTracked: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .nullish(),
    muted: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .nullish(),
    boardVisibility: z.enum(boardVisibilityEnum.enumValues).nullish(),
    closedOnBoard: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .nullish(),
    bodies: z
      .enum(['true', 'false'])
      .transform((value) => value === 'true')
      .nullish(),
    view: z.literal('board').nullish(),
    createdBy: z.union([z.literal('me'), z.uuidv7()]).nullish(),
    sort: z.enum(TICKET_SORT_FIELDS).nullish(),
    direction: z.enum(['asc', 'desc']).nullish(),
    limit: z.coerce.number().int().min(1).max(MAX_TICKET_PAGE).nullish(),
    offset: z.coerce.number().int().min(0).max(1_000_000).nullish(),
  })
  .strict()
  .refine((query) => query.createdBy == null || query.view === 'board', { path: ['createdBy'] });

const HistoryQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(MAX_HISTORY_PAGE).nullish(),
    offset: z.coerce.number().int().min(0).max(1_000_000).nullish(),
  })
  .strict();

const LIST_ARRAY_KEYS = new Set(['status', 'severity', 'priority', 'place']);

const NOBODY = 'nobody';

function queryObject(c: Context): Record<string, string | string[]> {
  const all = c.req.queries();
  const out: Record<string, string | string[]> = {};
  for (const [key, values] of Object.entries(all)) {
    out[key] = LIST_ARRAY_KEYS.has(key) ? values : (values.at(-1) ?? '');
  }
  return out;
}

function invalidQuery(c: Context, error: z.ZodError): Response {
  const issues = error.issues.map((issue) => ({ path: issue.path.map(String), code: issue.code }));
  return c.json({ error: 'invalid_request', issues }, 400);
}

function listQuery(
  deps: Pick<TicketPorts, 'clock'>,
  query: z.infer<typeof ListQuery>,
  selfId: string,
  visible: boolean,
): TicketListQuery {
  const boardView = query.view === 'board';
  const nobody = query.assignee?.toLowerCase() === NOBODY;
  return {
    githubVisible: visible,
    statuses: query.status?.flat(),
    severities: query.severity?.flat(),
    priorities: query.priority?.flat(),
    assigneeUserId: nobody ? undefined : assigneeFilter(query.assignee, selfId),
    unassignedOpen: nobody ? true : undefined,
    authorUserId: query.createdBy === 'me' ? selfId : (query.createdBy ?? undefined),
    environment: query.environment ?? undefined,
    places: query.place ?? undefined,
    label: query.label ?? undefined,
    state: query.state ?? undefined,
    text: query.text ?? undefined,
    updatedSince: query.updatedSince == null ? undefined : deps.clock.parseIso(query.updatedSince),
    fingerprintId: query.fingerprintId ?? undefined,
    source: query.source ?? undefined,
    type: query.type ?? undefined,
    repo: query.repo ?? undefined,
    project: query.project ?? undefined,
    releaseTracked: query.releaseTracked ?? undefined,
    muted: query.muted ?? undefined,
    boardVisibility: boardView ? 'column' : (query.boardVisibility ?? undefined),
    boardView,
    closedOnBoard: query.closedOnBoard ?? undefined,
    githubBodies: query.bodies ?? undefined,
    sort: query.sort ?? (query.text == null ? 'updated' : 'relevance'),
    direction: query.direction ?? 'desc',
    limit: query.limit ?? DEFAULT_PAGE,
    offset: query.offset ?? 0,
  };
}

const ticketNotFound = (c: Context): Response => c.json({ error: 'ticket_not_found' }, 404);

export function ticketsRoutes(
  ports: TicketPorts & { redact: DeskGateRedact },
  agent: { hasApiKey: boolean; holds(ticketKey: string): boolean },
  desk: DeskTicketPorts | null = null,
): Hono<PrincipalEnv> {
  const routes = new Hono<PrincipalEnv>();
  const humans = requireRole(...HUMAN_ROLES);

  routes.get('/', humans, async (c) => {
    const deps = scoped(c, ports);
    const parsed = ListQuery.safeParse(queryObject(c));
    if (!parsed.success) return invalidQuery(c, parsed.error);
    const query = parsed.data;
    const visible = await githubDetailsVisible(deps, c.var.principal);
    const wanted = listQuery(deps, query, c.var.principal.userId, visible);
    const { githubBodySearch, ...result } = await searchTickets(deps, wanted);
    const ids = result.tickets.map((ticket) => ticket.id);
    const [summaries, facts, titles, questions] = await Promise.all([
      lifecycleSummaries(deps, ids),
      carriesListFacts(wanted) ? loadListFacts(deps, result.tickets) : new Map<string, ListFacts>(),
      loadTitleFacts(deps, result.tickets),
      loadQuestionFacts(deps, ids, c.var.principal.userId),
    ]);
    if (githubBodySearch !== null) c.header('cache-control', 'private, no-store');
    return c.json({
      ...result,
      ...(githubBodySearch === null ? {} : { githubBodySearch }),
      tickets: result.tickets.map((ticket) =>
        presentTicket(
          {
            ...ticket,
            ...titles.get(ticket.id),
            ...facts.get(ticket.id),
            ...questions.get(ticket.id),
            lifecycle: summaries.get(ticket.id) ?? null,
          },
          visible,
        ),
      ),
    });
  });

  routes.post('/', humans, async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, DeskTicketCreateInput);
    if (!body.ok) return body.response;
    if (desk === null) return c.json({ error: 'desk_tickets_unavailable' }, 503);
    const result = await createDeskTicket(
      { ...deps, redact: desk.redact },
      body.data,
      actorForPrincipal(c.var.principal),
    );
    switch (result.status) {
      case 'created':
        return c.json(
          {
            ticket: await answeredTicket(
              deps,
              result.ticket,
              await githubDetailsVisible(deps, c.var.principal),
              c.var.principal.userId,
            ),
          },
          201,
        );
      case 'template_section_missing':
        return c.json({ error: 'template_section_missing', sections: result.sections }, 400);
      case 'template_section_unknown':
        return c.json({ error: 'template_section_unknown', fields: result.fields }, 400);
      case 'text_refused':
        return refusedText(c, result.failures);
      case 'assignee_invalid':
        return c.json(
          result.problems === undefined
            ? { error: 'assignee_invalid' }
            : { error: 'assignee_invalid', problems: result.problems },
          400,
        );
      case 'unknown_project':
        return c.json({ error: 'unknown_project' }, 400);
      case 'no_initial_status':
        return c.json({ error: 'no_initial_status' }, 409);
      default:
        return result satisfies never;
    }
  });

  routes.get('/choices', humans, async (c) => {
    const deps = scoped(c, ports);
    const parsed = ListQuery.safeParse(queryObject(c));
    if (!parsed.success) return invalidQuery(c, parsed.error);
    const visible = await githubDetailsVisible(deps, c.var.principal);
    return c.json(await ticketChoices(deps, listQuery(deps, parsed.data, c.var.principal.userId, visible)));
  });

  routes.post('/archive', humans, async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, ArchiveRequest);
    if (!body.ok) return body.response;
    const result = await archiveTickets(deps, { keys: body.data.keys, actor: actorForPrincipal(c.var.principal) });
    if (result.status === 'no_archive_status') return c.json({ error: 'no_archive_status' }, 409);
    return c.json({ to: result.to, results: result.results });
  });

  routes.get('/:key', humans, async (c) => {
    const deps = scoped(c, ports);
    const ticket = await getTicket(deps, c.req.param('key'));
    if (ticket === null) return ticketNotFound(c);
    const gap = await analysisGap({ db: deps.db, access: deps.access, hasApiKey: agent.hasApiKey }, ticket.key);
    const control = await analysisControl({ ...deps, ...agent }, ticket.key);
    const facts = await loadRowFacts(deps, [ticket], c.var.principal.userId);
    const visible = await githubDetailsVisible(deps, c.var.principal);
    const presented = presentDetail({ ...ticket, ...facts.get(ticket.id) }, visible);
    const grouped = await listGroupedUnder(deps, ticket.id);
    return c.json({
      ticket: { ...presented, history: await historyAsShown(deps, ticket.key, presented.history, visible) },
      ...(gap === null ? {} : { analysisGap: gap.message }),
      ...(control === null ? {} : { analysisControl: control }),
      ...(await writtenByPeople(deps.db, ticket.id)),
      grouped,
      ...(await loadTicketPageFacts(deps, ticket, {
        grouped: grouped.map((entry) => entry.key),
        githubVisible: visible,
      })),
    });
  });

  routes.get('/:key/lifecycle', humans, async (c) => {
    const deps = scoped(c, ports);
    const lifecycle = await ticketLifecycleByKey(deps, c.req.param('key'));
    if (lifecycle === null) return ticketNotFound(c);
    return c.json({ lifecycle: presentLifecycle(lifecycle, await githubDetailsVisible(deps, c.var.principal)) });
  });

  routes.get('/:key/project-move', humans, async (c) => {
    const project = projectKeyInput.safeParse(c.req.query('project'));
    if (!project.success) return c.json({ error: 'unknown_project' }, 400);
    const result = await previewProjectMove(scoped(c, ports), { key: c.req.param('key'), project: project.data });
    switch (result.status) {
      case 'ok':
        return c.json({ move: result.move, stricter: result.stricter, retitled: result.retitled });
      case 'not_found':
        return ticketNotFound(c);
      case 'unknown_project':
        return c.json({ error: 'unknown_project' }, 400);
      default:
        return result satisfies never;
    }
  });

  routes.patch('/:key', humans, async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, TicketPatchInput);
    if (!body.ok) return body.response;
    const result = await updateDeskTicket(deps, {
      key: c.req.param('key'),
      patch: toTicketPatch(body.data),
      actor: actorForPrincipal(c.var.principal),
    });
    const visible = await githubDetailsVisible(deps, c.var.principal);
    switch (result.status) {
      case 'updated':
        return c.json({
          ticket: await answeredTicket(deps, result.ticket, visible, c.var.principal.userId),
          changed: result.changed,
        });
      case 'unchanged':
        return c.json({
          ticket: await answeredTicket(deps, result.ticket, visible, c.var.principal.userId),
          changed: [],
        });
      case 'not_found':
        return ticketNotFound(c);
      case 'text_refused':
        return refusedText(c, result.failures);
      case 'assignee_invalid':
        return c.json({ error: 'assignee_invalid' }, 400);
      case 'assignee_conflict':
        return c.json({ error: 'assignee_conflict' }, 409);
      case 'unknown_project':
        return c.json({ error: 'unknown_project' }, 400);
      default:
        return result satisfies never;
    }
  });

  routes.put('/:key/assignees', humans, async (c) => {
    const deps = scoped(c, ports);
    const body = (await changesPeople(c))
      ? await parseJsonBody(c, AssigneeChangeRequest)
      : await parseJsonBody(c, AssigneesRequest);
    if (!body.ok) return body.response;
    const result = await setTicketAssignees(deps, {
      key: c.req.param('key'),
      ...body.data,
      actor: actorForPrincipal(c.var.principal),
    });
    switch (result.status) {
      case 'updated':
      case 'unchanged':
        return c.json({
          ticket: await answeredTicket(
            deps,
            result.ticket,
            await githubDetailsVisible(deps, c.var.principal),
            c.var.principal.userId,
          ),
          changed: result.status === 'updated',
        });
      case 'not_found':
        return ticketNotFound(c);
      case 'assignee_invalid':
        return c.json({ error: 'assignee_invalid', problems: result.problems }, 400);
      default:
        return result satisfies never;
    }
  });

  routes.put('/:key/labels', humans, async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, LabelChangeRequest);
    if (!body.ok) return body.response;
    const result = await changeDeskLabels(deps, {
      key: c.req.param('key'),
      ...body.data,
      actor: actorForPrincipal(c.var.principal),
    });
    switch (result.status) {
      case 'updated':
      case 'unchanged':
        return c.json({
          ticket: await answeredTicket(
            deps,
            result.ticket,
            await githubDetailsVisible(deps, c.var.principal),
            c.var.principal.userId,
          ),
          changed: result.status === 'updated' ? result.changed : [],
        });
      case 'not_found':
        return ticketNotFound(c);
      case 'text_refused':
        return refusedText(c, result.failures);
      case 'too_many_labels':
        return c.json({ error: 'too_many_labels' }, 400);
      default:
        return result satisfies never;
    }
  });

  routes.post('/:key/status', humans, async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, MoveRequest);
    if (!body.ok) return body.response;
    const result = await moveDeskTicket(deps, {
      key: c.req.param('key'),
      to: body.data.status,
      force: body.data.force ?? false,
      takeBack: body.data.takeBack ?? false,
      comment: body.data.comment ?? null,
      actor: actorForPrincipal(c.var.principal),
    });
    const visible = await githubDetailsVisible(deps, c.var.principal);
    switch (result.status) {
      case 'moved':
        return c.json({
          ticket: await answeredTicket(deps, result.ticket, visible, c.var.principal.userId),
          forced: result.forced,
          unchanged: false,
          comment: result.comment,
          from: result.event.from.key,
          ...(result.trackingWas === undefined ? {} : { trackingWas: result.trackingWas }),
        });
      case 'unchanged':
        return c.json({
          ticket: await answeredTicket(deps, result.ticket, visible, c.var.principal.userId),
          forced: false,
          unchanged: true,
          comment: result.comment,
          from: result.ticket.status.key,
        });
      case 'not_found':
        return ticketNotFound(c);
      case 'status_not_found':
        return c.json({ error: 'unknown_status' }, 400);
      case 'text_refused':
        return refusedText(c, result.failures);
      case 'nothing_to_take_back':
        return c.json({ error: 'nothing_to_take_back', status: result.from }, 409);
      case 'transition_not_allowed':
        return c.json(
          { error: 'transition_not_allowed', from: result.from, to: result.to, allowed: result.allowed },
          409,
        );
      case 'force_not_permitted':
        return c.json({ error: 'force_not_permitted' }, 403);
      case 'not_release_tracked':
        return c.json({ error: 'not_release_tracked' }, 409);
      case 'release_evidence_missing':
        return c.json({ error: 'release_evidence_missing' }, 409);
      default:
        return result satisfies never;
    }
  });

  routes.post('/:key/comments', humans, async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, CommentRequest);
    if (!body.ok) return body.response;
    const result = await addDeskComment(deps, {
      key: c.req.param('key'),
      body: body.data.body,
      kind: body.data.kind ?? 'comment',
      answers: body.data.answers ?? null,
      actor: actorForPrincipal(c.var.principal),
    });
    switch (result.status) {
      case 'created':
        return c.json(
          { comment: result.comment, ...(result.alreadyAnswered === true ? { alreadyAnswered: true } : {}) },
          201,
        );
      case 'not_found':
        return ticketNotFound(c);
      case 'question_not_found':
        return c.json({ error: 'question_not_found' }, 404);
      case 'text_refused':
        return refusedText(c, result.failures);
      default:
        return result satisfies never;
    }
  });

  routes.post('/:key/links', humans, async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, LinkRequest);
    if (!body.ok) return body.response;
    const result = await addDeskLink(deps, {
      key: c.req.param('key'),
      kind: body.data.kind,
      url: body.data.url,
      number: body.data.number ?? null,
      state: body.data.state ?? null,
      actor: actorForPrincipal(c.var.principal),
    });
    const visible = await githubDetailsVisible(deps, c.var.principal);
    switch (result.status) {
      case 'created':
        return c.json(presentLinkAnswer({ link: result.link, created: true }, visible), 201);
      case 'exists':
        return c.json(presentLinkAnswer({ link: result.link, created: false }, visible));
      case 'not_found':
        return ticketNotFound(c);
      case 'text_refused':
        return refusedText(c, result.failures);
      case 'invalid_pull_url':
        return c.json({ error: 'invalid_pull_url' }, 400);
      case 'pull_number_mismatch':
        return c.json({ error: 'pull_number_mismatch', urlNumber: result.urlNumber }, 400);
      default:
        return result satisfies never;
    }
  });

  routes.put('/:key/fixes/required', humans, async (c) => {
    const deps = scoped(c, ports);
    const body = await parseJsonBody(c, FixRequiredRequest);
    if (!body.ok) return body.response;
    const result = await setDeskFixRequired(deps, {
      key: c.req.param('key'),
      url: body.data.url,
      required: body.data.required,
      reason: body.data.reason ?? null,
      actor: actorForPrincipal(c.var.principal),
    });
    switch (result.status) {
      case 'updated':
      case 'unchanged':
        return c.json(
          presentFixAnswer(
            {
              changed: result.status === 'updated',
              fix: {
                repo: result.fix.repo,
                prNumber: result.fix.prNumber,
                required: result.fix.excludedAt === null,
                excludedReason: result.fix.excludedReason,
              },
              requiredFixes: result.required,
            },
            await githubDetailsVisible(deps, c.var.principal),
          ),
        );
      case 'not_found':
        return ticketNotFound(c);
      case 'text_refused':
        return refusedText(c, result.failures);
      case 'invalid_url':
        return c.json({ error: 'invalid_pull_url' }, 400);
      case 'reason_required':
        return c.json({ error: 'reason_required' }, 400);
      case 'fix_not_found':
        return c.json({ error: 'fix_not_found' }, 404);
      case 'backport_not_required':
        return c.json({ error: 'backport_not_required' }, 409);
      case 'last_required':
        return c.json({ error: 'last_required_fix' }, 409);
      default:
        return result satisfies never;
    }
  });

  routes.get('/:key/history', humans, async (c) => {
    const deps = scoped(c, ports);
    const parsed = HistoryQuery.safeParse(queryObject(c));
    if (!parsed.success) return invalidQuery(c, parsed.error);
    const history = await getTicketHistory(deps, c.req.param('key'), {
      limit: parsed.data.limit ?? DEFAULT_HISTORY_PAGE,
      offset: parsed.data.offset ?? 0,
    });
    if (history === null) return ticketNotFound(c);
    const visible = await githubDetailsVisible(deps, c.var.principal);
    return c.json({
      history: await historyAsShown(deps, c.req.param('key'), presentHistory(history, visible), visible),
    });
  });

  return routes;
}
