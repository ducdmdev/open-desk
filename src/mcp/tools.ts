import { ticketPriorityEnum, ticketSeverityEnum } from '@desk/database/schemas/tickets.ts';
import { boardVisibilityEnum } from '@desk/database/schemas/workflow-statuses.ts';
import { ACTIVITY_MAX_DAYS, ACTIVITY_MAX_PAGE, ACTIVITY_PAGE, loadActivity } from '@desk/domain/activity-feed.ts';
import { ActivityCursorInput, activityByInput } from '@desk/domain/activity-input.ts';
import { agentRefusal, analysisGap } from '@desk/domain/agent-analysis.ts';
import type { TokenPrincipal } from '@desk/domain/auth.ts';
import {
  createDeskTicket,
  type DeskTicketPorts,
  describeTemplates,
  listAssignable,
} from '@desk/domain/desk-tickets.ts';
import {
  addDeskComment,
  addDeskLink,
  askDeskPerson,
  editDeskComment,
  moveDeskTicket,
  setDeskFixRequired,
  type TextRefused,
  updateDeskTicket,
  updateDeskTicketAndLabels,
} from '@desk/domain/desk-writes.ts';
import { type RefMiss, ticketKeyForRef } from '@desk/domain/errors.ts';
import { setFingerprintMuted } from '@desk/domain/fingerprints.ts';
import {
  githubDetailsVisible,
  presentDetail,
  presentFixAnswer,
  presentHistory,
  presentImplementationBrief,
  presentLifecycle,
  presentLinkAnswer,
  presentMovePreview,
  presentQueue,
  presentTicket,
  presentWorkContext,
} from '@desk/domain/github-visibility.ts';
import {
  createIgnoreRule,
  deleteIgnoreRule,
  IgnoreRuleInputSchema,
  listDeskIgnoreRules,
  listIgnoreRules,
} from '@desk/domain/ignore-rules.ts';
import type { IgnoreTally } from '@desk/domain/ignore-tally.ts';
import { getImplementationBrief } from '@desk/domain/implementation-brief.ts';
import { loadMyQueue, MY_QUEUE_DEFAULT_LIMIT, MY_QUEUE_MAX_LIMIT, type MyQueue } from '@desk/domain/my-queue.ts';
import { listPeople, PEOPLE_DEFAULT_LIMIT, PEOPLE_MAX_LIMIT, PEOPLE_TEXT_MAX_LENGTH } from '@desk/domain/people.ts';
import type { PersonAccess } from '@desk/domain/project-access.ts';
import { MOVE_LISTED, moveMatchingTickets, previewMatchingMove } from '@desk/domain/project-move.ts';
import { createProject, listProjects, removeProject, updateProject } from '@desk/domain/projects.ts';
import {
  MoveMatchingToolArgs,
  ProjectCreateBody,
  ProjectRemoveArgs,
  ProjectUpdateArgs,
  toCreateInput,
  toUpdateInput,
  WEAKER_PRIVACY_ASK,
} from '@desk/domain/projects-input.ts';
import type { PullEvidenceView } from '@desk/domain/pull-evidence.ts';
import { OPEN_QUESTION_LIMIT, QUESTION_MAX_LENGTH } from '@desk/domain/questions.ts';
import { listReleaseEnvironments, projectEnvironments } from '@desk/domain/release-environments.ts';
import { CLOSING_ASK, TrackingRulesBody, toTrackingRuleInput } from '@desk/domain/release-tracking-input.ts';
import { readTrackingRules, replaceTrackingRules } from '@desk/domain/release-tracking-rules.ts';
import { countReadyAttachments } from '@desk/domain/ticket-attachments.ts';
import type { TicketActor, TicketDeps } from '@desk/domain/ticket-context.ts';
import {
  AgentTicketPatchInput,
  ASSIGNEES_HELP,
  assigneeFilter,
  assigneeListInput,
  assigneeSelectorInput,
  commentBodyInput,
  commentIdInput,
  commentKindInput,
  DeskTicketCreateInput,
  fixRequiredReasonInput,
  linkStateInput,
  linkTicketKindInput,
  linkUrlInput,
  projectKeyInput,
  pullNumberInput,
  repoFilterInput,
  statusKeyInput,
  ticketKeyInput,
  ticketSourceInput,
  ticketStateInput,
  toTicketPatch,
} from '@desk/domain/ticket-input.ts';
import { canonicalTicketKey, TICKET_KEY_PATTERN, upperCaseTicketKey } from '@desk/domain/ticket-key.ts';
import { ticketLifecycle } from '@desk/domain/ticket-lifecycle.ts';
import {
  type AddRelationResult,
  addTicketRelation,
  type RelationPeer,
  type RemoveRelationResult,
  removeTicketRelation,
  TICKET_RELATION_KINDS,
  type TicketRelations,
} from '@desk/domain/ticket-relations.ts';
import { renderTicketMarkdown } from '@desk/domain/ticket-render.ts';
import {
  type AddLinkResult,
  actorForPrincipal,
  type FiledAuthor,
  getTicket,
  getTicketHistoryPage,
  MAX_TICKET_PAGE,
  searchTickets,
  setTicketAssignees,
  TICKET_SORT_FIELDS,
  type TicketDetail,
  type TicketView,
} from '@desk/domain/tickets.ts';
import type { TriageQueue } from '@desk/domain/triage-queue.ts';
import { findTriageTicket } from '@desk/domain/triage-runs.ts';
import { loadWorkContext, WORK_KEY_PATTERN } from '@desk/domain/work-context.ts';
import {
  deleteStatus,
  loadWorkflow,
  replaceWorkflow,
  type WorkflowStale,
  type WorkflowView,
} from '@desk/domain/workflow.ts';
import {
  toStatusInput,
  toTransitionInput,
  WORKFLOW_CLOSING_ASK,
  WorkflowReplaceBody,
} from '@desk/domain/workflow-input.ts';
import { activityRows } from '@desk/mcp/activity-rows.ts';
import { agentActivity, agentBriefLinks, agentLifecycle, agentLink } from '@desk/mcp/agent-views.ts';
import { type Connection, chosenProject, projectKeys } from '@desk/mcp/connection.ts';
import { type Headlined, headlinedFor } from '@desk/mcp/headlines.ts';
import { errorRefField, instantInput, projectField, ticketKeyField, toolInput } from '@desk/mcp/inputs.ts';
import type { ToolRegistrar } from '@desk/mcp/toolsets.ts';
import { type GithubAppTransports, repoReports } from '@desk/resources/github-app-transport.ts';
import { FREE_TEXT_HINTS, type FreeTextRule } from '@desk/utilities/free-text-gate.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

export const DESK_MCP_TOOL_NAMES = [
  'whoami',
  'list_statuses',
  'set_workflow',
  'delete_workflow_status',
  'list_release_tracking_rules',
  'set_release_tracking_rules',
  'list_projects',
  'create_project',
  'update_project',
  'remove_project',
  'move_matching_tickets',
  'list_ignore_rules',
  'create_ignore_rule',
  'delete_ignore_rule',
  'list_release_environments',
  'list_ticket_templates',
  'search_tickets',
  'get_ticket',
  'get_ticket_history',
  'get_work_context',
  'get_implementation_brief',
  'list_people',
  'my_queue',
  'list_activity',
  'create_ticket',
  'update_ticket_status',
  'update_ticket_fields',
  'set_ticket_assignees',
  'list_assignable_users',
  'add_comment',
  'ask_person',
  'edit_comment',
  'link_pr',
  'link_ticket',
  'add_ticket_relation',
  'remove_ticket_relation',
  'set_fix_required',
  'mute_fingerprint',
  'group_ticket',
  'ungroup_ticket',
  'retriage',
  'search_errors',
  'get_error',
  'list_occurrences',
  'get_evidence',
  'triage_feedback',
  'lessons_stats',
] as const;

export type DeskMcpToolName = (typeof DESK_MCP_TOOL_NAMES)[number];

export type DeskToolsContext = {
  tickets: TicketDeps;
  accessOf: PersonAccess;
  publicUrl: string | null;
  principal: TokenPrincipal;
  triage: TriageQueue;
  desk: DeskTicketPorts;
  github: Pick<GithubAppTransports, 'statusOf'> | null;
  adminTools: boolean;
  connection: Connection;
  log: LogUtility;
  ignoreTally?: IgnoreTally | undefined;
  onToolError(tool: DeskMcpToolName, error: unknown): void;
};

const DEFAULT_SEARCH_LIMIT = 25;
const DEFAULT_HISTORY_LIMIT = 50;
const MAX_HISTORY_LIMIT = 500;
const DEFAULT_TICKET_COMMENTS = 20;
const MAX_TICKET_COMMENTS = 500;

const NoInput = z.object({}).strict();

const ListEnvironmentsInput = z.object({ project: projectKeyInput.nullish() }).strict();

const SearchInput = z
  .object({
    status: z
      .array(statusKeyInput)
      .max(20)
      .nullish()
      .describe(
        'Workflow status keys to include (see list_statuses), e.g. ["backlog","in-progress"]; an unknown key is refused with unknown_status',
      ),
    severity: z.array(z.enum(ticketSeverityEnum.enumValues)).max(4).nullish().describe('S1 (worst) to S4'),
    priority: z.array(z.enum(ticketPriorityEnum.enumValues)).max(4).nullish(),
    environment: z
      .string()
      .nonempty()
      .max(64)
      .nullish()
      .describe('Environment tag, e.g. "dev" or "staging"; case does not matter'),
    label: z
      .string()
      .nonempty()
      .max(64)
      .nullish()
      .describe('A label of the ticket or of its GitHub issue (githubLabels); case does not matter'),
    state: ticketStateInput
      .nullish()
      .describe(
        '"open" (not resolved), "closed" (resolved: a done status, or fix merged or deployed) or "all"; default "all", the same meaning of resolved as search_errors',
      ),
    source: ticketSourceInput
      .nullish()
      .describe(
        'Where the ticket comes from: "error" (a production error), "github" (a mirrored GitHub issue) or "desk" (filed by hand)',
      ),
    repo: repoFilterInput
      .nullish()
      .describe('Repository of the ticket\'s GitHub issue as owner/name, case-insensitive, e.g. "acme/shop"'),
    project: projectKeyInput.nullish(),
    releaseTracked: z
      .boolean()
      .nullish()
      .describe(
        'true: tickets whose release is tracked (rules and override applied); false: tickets that are not release-tracked; omit for both',
      ),
    boardVisibility: z
      .enum(boardVisibilityEnum.enumValues)
      .nullish()
      .describe(
        'column: tickets in a status the board shows as a column; archive: tickets in an archive status such as Released',
      ),
    text: z
      .string()
      .max(200)
      .nullish()
      .describe(
        'All words must occur (case, accents ignored; "quoted" whole) in key, title, error message, summary, operation, exception, code, service, component, labels, people, PR or issue number. Members also match mirrored GitHub issue bodies: githubBodySearch (complete, partial, rate_limited, unavailable, skipped); if not complete, narrow or add repo',
      ),
    assignee: z.string().nonempty().max(64).nullish().describe('"me" or "none" (any case), or a user id'),
    updatedSince: instantInput.nullish().describe('ISO 8601 instant'),
    sort: z.enum(TICKET_SORT_FIELDS).nullish().describe('Default "updated"; with text "relevance"'),
    direction: z.enum(['asc', 'desc']).nullish().describe('Default "desc"'),
    limit: z.number().int().min(1).max(MAX_TICKET_PAGE).nullish().describe(`Default ${DEFAULT_SEARCH_LIMIT}`),
    offset: z.number().int().min(0).max(1_000_000).nullish(),
  })
  .strict();

const GetTicketInput = z
  .object({
    key: ticketKeyInput,
    compact: z
      .boolean()
      .nullish()
      .describe('true leaves out markdown, the ticket rendered as the template (default false)'),
    commentLimit: z
      .number()
      .int()
      .min(0)
      .max(MAX_TICKET_COMMENTS)
      .nullish()
      .describe(`How many of the newest comments to return (default ${DEFAULT_TICKET_COMMENTS}, 0 for none)`),
  })
  .strict();

const TicketHistoryInput = z
  .object({
    key: ticketKeyInput,
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_HISTORY_LIMIT)
      .nullish()
      .describe(`Entries per page, default ${DEFAULT_HISTORY_LIMIT}`),
    offset: z.number().int().min(0).max(1_000_000).nullish().describe('Entries to skip from the oldest; default 0'),
  })
  .strict();

function workKeyField(exampleKey: string) {
  return z
    .string()
    .describe(`Ticket key (e.g. ${exampleKey}) or the GitHub issue of a ticket as owner/repo#n`)
    .transform(upperCaseTicketKey)
    .pipe(z.string().regex(WORK_KEY_PATTERN));
}

const WorkContextInput = z.object({ key: workKeyField('owner/repo#n') }).strict();

const BriefInput = z
  .object({
    key: ticketKeyInput,
    commentsSince: instantInput
      .nullish()
      .describe(
        'ISO 8601 instant: only the comments created after it; default every comment, of which the newest 50 are returned',
      ),
  })
  .strict();

const PeopleInput = z
  .object({
    text: z
      .string()
      .max(PEOPLE_TEXT_MAX_LENGTH)
      .nullish()
      .describe('Case-insensitive match on the handle and the display name'),
    limit: z.number().int().min(1).max(PEOPLE_MAX_LIMIT).nullish().describe(`Default ${PEOPLE_DEFAULT_LIMIT}`),
  })
  .strict();

const MyQueueInput = z
  .object({
    project: projectKeyInput.nullish(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MY_QUEUE_MAX_LIMIT)
      .nullish()
      .describe(`Tickets per list, default ${MY_QUEUE_DEFAULT_LIMIT}`),
  })
  .strict();

const ActivityInput = z
  .object({
    since: instantInput
      .nullish()
      .describe(`ISO 8601, at most ${ACTIVITY_MAX_DAYS} days back; default your last visit's end, else 24 h ago`),
    project: projectKeyInput.nullish(),
    by: activityByInput.nullish().describe('"me", "clients" (through AI clients) or a user id'),
    limit: z.number().int().min(1).max(ACTIVITY_MAX_PAGE).nullish().describe(`Tickets, default ${ACTIVITY_PAGE}`),
    cursor: ActivityCursorInput.nullish().describe('nextCursor of the page before'),
  })
  .strict();

const MoveInput = z
  .object({
    key: ticketKeyInput,
    status: statusKeyInput.describe('Target workflow status key (see list_statuses)'),
    comment: commentBodyInput.nullish().describe('Optional comment stored with the move'),
    force: z
      .boolean()
      .nullish()
      .describe('Admins only: move even when the workflow has no transition between the two statuses'),
    takeBack: z
      .boolean()
      .nullish()
      .describe("Undo the ticket's last move if yours, else refused. status: where it was"),
  })
  .strict();

const FieldsInput = z
  .object({
    key: ticketKeyInput,
    patch: AgentTicketPatchInput.describe(
      'Only the fields to change; null clears every field except title, labels, environments, project and releaseTracking (clear the two lists with []; set releaseTracking to auto to follow the rules again). Prefer addLabels and removeLabels to labels',
    ),
  })
  .strict();

const SetAssigneesInput = z
  .object({
    key: ticketKeyInput,
    add: assigneeListInput.nullish().describe('People to add, named as in assignees'),
    remove: assigneeListInput.nullish().describe('People to take off, locked-out ones too'),
    assignees: assigneeListInput
      .nullish()
      .describe(`${ASSIGNEES_HELP}; the whole list, [] clears; not with add or remove`),
  })
  .strict();

function oneFormOfPeople({ add, remove, assignees }: z.infer<typeof SetAssigneesInput>): boolean {
  return (assignees == null) !== (add == null && remove == null);
}

const CommentInput = z
  .object({
    key: ticketKeyInput,
    body: commentBodyInput.describe('Markdown text'),
    kind: commentKindInput.nullish().describe('"comment" (default) or "feedback" on the AI guess'),
    answers: commentIdInput.nullish().describe('Id of the question of this ticket that the comment answers'),
  })
  .strict();

const AskInput = z
  .object({
    key: ticketKeyInput,
    question: z
      .string()
      .trim()
      .nonempty()
      .max(QUESTION_MAX_LENGTH)
      .describe('The one question, and what you would do without an answer'),
    person: assigneeSelectorInput
      .nullish()
      .describe('Who decides: a user id, handle or GitHub login, as set_ticket_assignees takes; default your user'),
  })
  .strict();

const EditCommentInput = z
  .object({
    key: ticketKeyInput,
    commentId: commentIdInput.describe('Id of your comment, as get_ticket lists it'),
    body: commentBodyInput.describe('The new Markdown text; it replaces the whole comment'),
  })
  .strict();

const LinkPrInput = z
  .object({
    key: ticketKeyInput,
    url: linkUrlInput.describe(
      'Pull request URL as https://github.com/<owner>/<repo>/pull/<n>; stored without a trailing path, query or fragment',
    ),
    number: pullNumberInput
      .nullish()
      .describe(
        'PR number; derived from the URL when omitted, refused as pull_number_mismatch when the URL names another',
      ),
    state: linkStateInput.nullish().describe('e.g. "open", "merged", "closed"; blank is no state'),
  })
  .strict();

const LinkTicketInput = z
  .object({
    key: ticketKeyInput,
    kind: linkTicketKindInput.describe('"issue", "commit" or "trace"; a pull request is linked with link_pr'),
    url: linkUrlInput.describe('http or https URL of the issue, commit or trace'),
  })
  .strict();

const DEPENDENT_HELP = 'the child of a parent relation, or the ticket that is blocked';

const RelationInput = z
  .object({
    key: ticketKeyInput,
    kind: z
      .enum(TICKET_RELATION_KINDS)
      .describe('"parent": relatedKey is the parent of key; "blocked_by": relatedKey blocks key'),
    relatedKey: ticketKeyInput,
  })
  .strict();

const AddRelationInput = RelationInput.extend({
  replace: z.boolean().nullish().describe('Replaces the parent'),
});

const FixRequiredInput = z
  .object({
    key: ticketKeyInput,
    url: linkUrlInput.describe(
      'Pull request URL of a fix recorded on the ticket, e.g. https://github.com/org/repo/pull/123',
    ),
    required: z
      .boolean()
      .describe('false takes the pull request out of the set an environment must hold; true puts it back'),
    reason: fixRequiredReasonInput
      .nullish()
      .describe('Why the pull request is not part of the fix. Required when required is false.'),
  })
  .strict();

const DeleteStatusInput = z
  .object({
    key: statusKeyInput.describe('Key of the status to delete'),
    moveTo: statusKeyInput
      .nullish()
      .describe(
        'Key of a status without a lifecycle role that takes the tickets of the deleted status; required when it holds tickets',
      ),
    revision: z.string().nonempty().max(128).describe('The revision of the workflow you read (list_statuses)'),
  })
  .strict();

const ErrorKeyInput = z.object({ key: z.string() }).strict();

const MuteInput = z
  .object({
    key: z.string(),
    muted: z.boolean().nullish().describe('true (default) mutes the fingerprint, false unmutes it'),
  })
  .strict();

type Payload = Record<string, unknown>;

export function ok(payload: Payload): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
}

export function fail(error: string, details: Payload = {}): CallToolResult {
  const payload = { error, ...details };
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload, isError: true };
}

export function unknownProject(keys: readonly string[]): CallToolResult {
  return fail('unknown_project', { keys, hint: 'Call again with one of these project keys.' });
}

export function refMissed(miss: RefMiss, notFound: () => CallToolResult): CallToolResult {
  if (miss.kind === 'not_found') return notFound();
  return fail('ambiguous_ref', {
    keys: miss.keys,
    hint: 'Tickets of more than one project share this fingerprint ref; call again with the ticket key.',
  });
}

const ticketNotFound = (): CallToolResult => fail('ticket_not_found');

const AGENT_HIDDEN_TICKET_FIELDS = new Set(['id', 'fingerprintId', 'canonicalTicketId']);

function forClient<T extends { author: FiledAuthor }>(ticket: T) {
  const { via: _via, ...author } = ticket.author;
  return { ...ticket, author };
}

function agentTicket(ticket: TicketDetail, commentLimit: number): Payload {
  const comments = commentLimit === 0 ? [] : ticket.comments.slice(-commentLimit);
  return {
    ...Object.fromEntries(
      Object.entries(forClient(ticket)).filter(([field]) => !AGENT_HIDDEN_TICKET_FIELDS.has(field)),
    ),
    links: ticket.links.map(agentLink),
    activity: agentActivity(ticket.activity),
    comments,
    omittedComments: ticket.comments.length - comments.length,
  };
}

function linked(publicUrl: string | null, key: string): { url?: string } {
  return publicUrl === null ? {} : { url: new URL(`/tickets/${encodeURIComponent(key)}`, publicUrl).toString() };
}

function linkedRows<T extends { key: string }>(publicUrl: string | null, rows: readonly T[]) {
  return rows.map((row) => ({ ...row, ...linked(publicUrl, row.key) }));
}

function linkedQueue(publicUrl: string | null, { assigned, filedByMe, questions, ...queue }: MyQueue): Payload {
  const { forYou, answered } = questions;
  return {
    ...queue,
    assigned: { ...assigned, tickets: linkedRows(publicUrl, assigned.tickets) },
    filedByMe: { ...filedByMe, tickets: linkedRows(publicUrl, filedByMe.tickets) },
    questions: {
      forYou: { ...forYou, questions: linkedRows(publicUrl, forYou.questions) },
      answered: { ...answered, questions: linkedRows(publicUrl, answered.questions) },
    },
  };
}

function textRefused(failures: readonly { field: string; rule: FreeTextRule }[]): CallToolResult {
  return fail('text_refused', {
    fields: failures.map((failure) => ({ ...failure, hint: FREE_TEXT_HINTS[failure.rule] })),
  });
}

function relationsOf({ parent, subTickets, blockedBy, blocks }: TicketRelations): RelationPeer[] {
  return [...(parent === null ? [] : [parent]), ...subTickets, ...blockedBy, ...blocks];
}

function namedRelations(relations: TicketRelations, named: Headlined): TicketRelations {
  const { parent, subTickets, blockedBy, blocks } = relations;
  return {
    ...relations,
    parent: parent === null ? null : named(parent),
    subTickets: subTickets.map(named),
    blockedBy: blockedBy.map(named),
    blocks: blocks.map(named),
  };
}

function queueRows({ assigned, filedByMe, questions }: MyQueue) {
  return [...assigned.tickets, ...filedByMe.tickets, ...questions.forYou.questions, ...questions.answered.questions];
}

function namedQueue(queue: MyQueue, named: Headlined): MyQueue {
  const { assigned, filedByMe, questions } = queue;
  return {
    ...queue,
    assigned: { ...assigned, tickets: assigned.tickets.map(named) },
    filedByMe: { ...filedByMe, tickets: filedByMe.tickets.map(named) },
    questions: {
      forYou: { ...questions.forYou, questions: questions.forYou.questions.map(named) },
      answered: { ...questions.answered, questions: questions.answered.questions.map(named) },
    },
  };
}

function linkOutcome(result: AddLinkResult | TextRefused, visible: boolean): CallToolResult {
  switch (result.status) {
    case 'created':
      return ok(presentLinkAnswer({ link: result.link, created: true }, visible));
    case 'exists':
      return ok(presentLinkAnswer({ link: result.link, created: false }, visible));
    case 'text_refused':
      return textRefused(result.failures);
    case 'not_found':
      return ticketNotFound();
    case 'invalid_pull_url':
      return fail('invalid_pull_url');
    case 'pull_number_mismatch':
      return fail('pull_number_mismatch', { urlNumber: result.urlNumber });
    default:
      return result satisfies never;
  }
}

function relationOutcome(result: AddRelationResult | RemoveRelationResult): CallToolResult {
  switch (result.status) {
    case 'added':
    case 'removed':
      return ok({ changed: true });
    case 'unchanged':
      return ok({ changed: false });
    case 'not_found':
      return ticketNotFound();
    case 'relation_self':
      return fail('relation_self');
    case 'relation_cycle':
      return fail('relation_cycle');
    case 'parent_exists':
      return fail('parent_exists');
    case 'replace_needs_parent':
      return fail('replace_needs_parent');
    default:
      return result satisfies never;
  }
}

function pullSummary(pull: PullEvidenceView | null): Payload | null {
  if (pull === null) return null;
  return { url: pull.url, state: pull.state, ci: pull.checks.verdict, review: pull.reviews.decision };
}

function withoutNullKeys(row: Payload): Payload {
  return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null));
}

function summarize(ticket: TicketView) {
  return {
    key: ticket.key,
    title: ticket.title,
    status: { key: ticket.status.key, name: ticket.status.name, category: ticket.status.category },
    severity: ticket.severity,
    priority: ticket.priority,
    assignee: ticket.assignee,
    assignees: ticket.assignees,
    author: forClient(ticket).author,
    environments: ticket.environments,
    labels: ticket.labels,
    project: ticket.project,
    source: ticket.source,
    type: ticket.type,
    githubRepo: ticket.githubRepo,
    githubLabels: ticket.githubLabels,
    githubIssueUrl: ticket.githubIssueUrl,
    regressedAt: ticket.regressedAt,
    occurrences: ticket.occurrences,
    releaseTracked: ticket.releaseTracked,
    updatedAt: ticket.updatedAt,
  };
}

function workflowPayload(workflow: WorkflowView): Payload {
  return {
    statuses: workflow.statuses.map((status) => ({
      key: status.key,
      name: status.name,
      category: status.category,
      color: status.color,
      position: status.position,
      isInitial: status.isInitial,
      isTerminal: status.isTerminal,
      lifecycleRole: status.lifecycleRole,
      boardVisibility: status.boardVisibility,
    })),
    transitions: workflow.transitions.map((transition) => ({
      from: transition.from,
      to: transition.to,
      name: transition.name,
    })),
    revision: workflow.revision,
  };
}

const IgnoreRuleToolArgs = IgnoreRuleInputSchema.extend({ project: z.string() });

const LIMITED_WRITE_HINT =
  'This connection is limited to one project. Change this over a connection without ?project, or in the web settings.';

function changedWorkflow({ workflow, changedBy, changedAt }: WorkflowStale): CallToolResult {
  return fail('workflow_changed', { workflow: workflowPayload(workflow), changedBy, changedAt });
}

export function registerDeskTools(server: ToolRegistrar, context: DeskToolsContext): void {
  const { tickets, principal, connection, publicUrl } = context;
  const ticketKey = ticketKeyField(connection);
  const errorRef = errorRefField(connection);
  const project = projectField(connection);
  const forbidden = (): CallToolResult =>
    fail('forbidden', connection.limitedTo === null ? {} : { hint: LIMITED_WRITE_HINT });
  const actor: TicketActor = actorForPrincipal(principal, 'mcp');
  const typed = { ...tickets, redact: context.desk.redact };
  const adminServer = context.adminTools ? server : null;
  const githubVisible = (): Promise<boolean> => githubDetailsVisible(tickets, principal);
  const statusKeys = async (): Promise<string[]> =>
    (await loadWorkflow(tickets.db)).statuses.map((status) => status.key);
  const summarizeFor = async (ticket: TicketView, visible: boolean): Promise<Payload> => {
    const named = await headlinedFor(tickets, [ticket], { visible });
    return named(summarize(presentTicket(ticket, visible)));
  };
  const viewFor = async (ticket: TicketView, visible: boolean): Promise<Payload> => {
    const named = await headlinedFor(tickets, [ticket], { visible });
    return named(forClient(presentTicket(ticket, visible)));
  };

  const guarded =
    <A>(tool: DeskMcpToolName, run: (args: A) => Promise<CallToolResult>) =>
    async (args: A): Promise<CallToolResult> => {
      try {
        return await run(args);
      } catch (error) {
        context.onToolError(tool, error);
        return fail('internal_error');
      }
    };

  server.registerTool(
    'whoami',
    {
      description: 'Who the MCP token belongs to, its role (admin or member) and the projects this connection sees.',
      inputSchema: toolInput(NoInput),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('whoami', async () =>
      ok({
        userId: principal.userId,
        handle: principal.handle,
        role: principal.role,
        via: 'mcp',
        tokenExpiresAt: principal.expiresAt.toString(),
        projects: connection.projects,
        ...(connection.limitedTo === null ? {} : { limitedToProject: connection.limitedTo.key }),
      }),
    ),
  );

  server.registerTool(
    'list_statuses',
    {
      description:
        'The workflow: statuses in board order (key, name, category, lifecycleRole, boardVisibility, ...), the allowed transitions and the revision. Moves outside a transition need force (admins only).',
      inputSchema: toolInput(NoInput),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('list_statuses', async () => ok(workflowPayload(await loadWorkflow(tickets.db)))),
  );

  adminServer?.registerTool(
    'set_workflow',
    {
      description:
        'Admins only. Replace the whole workflow: revision from list_statuses, every status and transition. A missing status is status_removed. On closes_tickets ask the person, then send closeTickets: true.',
      inputSchema: toolInput(WorkflowReplaceBody),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    guarded('set_workflow', async (args: z.infer<typeof WorkflowReplaceBody>) => {
      const result = await replaceWorkflow(tickets, {
        revision: args.revision,
        statuses: args.statuses.map(toStatusInput),
        transitions: args.transitions.map(toTransitionInput),
        actor,
        closeTickets: args.closeTickets === true,
      });
      switch (result.status) {
        case 'forbidden':
          return forbidden();
        case 'ok':
          return ok(workflowPayload(result.workflow));
        case 'workflow_changed':
          return changedWorkflow(result);
        case 'closes_tickets':
          return fail('closes_tickets', { count: result.count, tickets: result.tickets, hint: WORKFLOW_CLOSING_ASK });
        case 'invalid':
          return fail('invalid_workflow', { reason: result.reason });
        case 'status_in_use':
          return fail('status_in_use', { uses: result.uses });
        case 'unknown_status':
          return fail('unknown_status', { keys: result.keys, statuses: args.statuses.map((status) => status.key) });
        case 'status_removed':
          return fail('status_removed', { keys: result.keys });
        case 'role_on_occupied_status':
          return fail('role_on_occupied_status', { keys: result.keys });
        case 'role_on_untracked_tickets':
          return fail('role_on_untracked_tickets', { keys: result.keys });
        default:
          return result satisfies never;
      }
    }),
  );

  adminServer?.registerTool(
    'delete_workflow_status',
    {
      description:
        'Admins only. Delete one workflow status; its tickets move to moveTo, a status without a lifecycle role. Pass the revision from list_statuses. After move_target_required name moveTo; after workflow_changed read list_statuses again.',
      inputSchema: toolInput(DeleteStatusInput),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    guarded('delete_workflow_status', async (args: z.infer<typeof DeleteStatusInput>) => {
      const result = await deleteStatus(tickets, {
        key: args.key,
        moveTo: args.moveTo ?? null,
        revision: args.revision,
        actor,
      });
      switch (result.status) {
        case 'deleted':
          return ok({ deleted: args.key, moved: result.moved, workflow: workflowPayload(result.workflow) });
        case 'forbidden':
          return forbidden();
        case 'not_found':
          return fail('status_not_found', { statuses: await statusKeys() });
        case 'initial_status':
          return fail('initial_status');
        case 'move_target_required':
          return fail('move_target_required', { ticketCount: result.ticketCount });
        case 'move_target_invalid':
          return fail('move_target_invalid', { statuses: await statusKeys() });
        case 'move_target_has_role':
          return fail('move_target_has_role');
        case 'close_target_required':
          return fail('close_target_required');
        case 'status_in_use':
          return fail('status_in_use', { uses: result.uses });
        case 'workflow_changed':
          return changedWorkflow(result);
        default:
          return result satisfies never;
      }
    }),
  );

  server.registerTool(
    'list_release_tracking_rules',
    {
      description:
        'The release tracking rules in order and their revision. The first matching rule says tracked or untracked; a ticket no rule matches is tracked, and a releaseTracking override ignores the rules.',
      inputSchema: toolInput(NoInput),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('list_release_tracking_rules', async () => ok(await readTrackingRules(tickets))),
  );

  adminServer?.registerTool(
    'set_release_tracking_rules',
    {
      description:
        'Admins only. Replace all release tracking rules: revision from list_release_tracking_rules and the rules. preview: true only lists what would close. closes_tickets: ask the person, then send closeTickets: true. After rules_changed read again.',
      inputSchema: toolInput(TrackingRulesBody),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    guarded('set_release_tracking_rules', async (args: z.infer<typeof TrackingRulesBody>) => {
      const result = await replaceTrackingRules(tickets, {
        revision: args.revision,
        rules: args.rules.map(toTrackingRuleInput),
        actor,
        closeTickets: args.closeTickets === true,
        preview: args.preview === true,
      });
      switch (result.status) {
        case 'forbidden':
          return forbidden();
        case 'preview':
          return ok({ count: result.count, tickets: result.tickets });
        case 'ok':
          return ok({ rules: result.rules, revision: result.revision, closed: result.closed, failed: result.failed });
        case 'invalid':
          return fail('invalid_release_tracking_rules', { reason: result.reason });
        case 'text_refused':
          return textRefused(result.failures);
        case 'rules_changed': {
          const { status, ...details } = result;
          return fail(status, details);
        }
        case 'closes_tickets':
          return fail('closes_tickets', { count: result.count, tickets: result.tickets, hint: CLOSING_ASK });
        default:
          return result satisfies never;
      }
    }),
  );

  server.registerTool(
    'list_projects',
    {
      description:
        'The projects: key, name, description, isDefault, repos, issueLabels, areaLabels, workRules, agentEnabled, agentDailyUsdCap, revision, repoStates. Issues go by issueLabels, then repo; errors by error source.',
      inputSchema: toolInput(NoInput),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('list_projects', async () => {
      const projects = await listProjects(tickets);
      const { github } = context;
      return ok({
        projects: projects.map((project) => ({
          ...project,
          repoStates:
            github === null
              ? null
              : repoReports(
                  github,
                  project.repos.map((setting) => setting.repo),
                ),
        })),
      });
    }),
  );

  adminServer?.registerTool(
    'create_project',
    {
      description:
        'Admins only. Add a project: key (permanent, never reused), name, settings. Refused as key_taken, name_taken, repo_issues_taken or label_in_other_project.',
      inputSchema: toolInput(ProjectCreateBody),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    guarded('create_project', async (args: z.infer<typeof ProjectCreateBody>) => {
      const result = await createProject(tickets, toCreateInput(args), actor);
      if (result.status === 'created') return ok({ project: result.project });
      const { status, ...details } = result;
      return fail(status, details);
    }),
  );

  adminServer?.registerTool(
    'update_project',
    {
      description:
        'Admins only. Change a project: key, revision from list_projects and only what changes. A profile that hides less is refused (privacy_weaker): ask the person, then send weakenPrivacy: true. After project_changed read list_projects again.',
      inputSchema: toolInput(ProjectUpdateArgs),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    guarded('update_project', async (args: z.infer<typeof ProjectUpdateArgs>) => {
      const { key, ...body } = args;
      const result = await updateProject({ ...tickets, log: context.log }, toUpdateInput(key, body), actor);
      if (result.status === 'updated') return ok({ project: result.project });
      if (result.status === 'privacy_weaker') {
        return fail(result.status, { from: result.from, to: result.to, hint: WEAKER_PRIVACY_ASK });
      }
      const { status, ...details } = result;
      return fail(status, details);
    }),
  );

  adminServer?.registerTool(
    'remove_project',
    {
      description:
        'Admins only. Remove one project: its key and revision. Refused for the default project, while live tickets belong to it (project_in_use) and while it has error sources (project_has_error_sources). Its key is never free again.',
      inputSchema: toolInput(ProjectRemoveArgs),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    guarded('remove_project', async (args: z.infer<typeof ProjectRemoveArgs>) => {
      const result = await removeProject(tickets, args, actor);
      if (result.status === 'removed') return ok({ removed: result.key });
      const { status, ...details } = result;
      return fail(status, details);
    }),
  );

  adminServer?.registerTool(
    'move_matching_tickets',
    {
      description:
        "Admins only. Move the GitHub issue tickets of other projects that this project's repos and labels take now. preview first; move needs its digest, and closeTickets when it closes some.",
      inputSchema: toolInput(MoveMatchingToolArgs),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    guarded('move_matching_tickets', async (args: z.infer<typeof MoveMatchingToolArgs>) => {
      const chosen = chosenProject(connection, args.project);
      if (chosen.status === 'unknown_project') return unknownProject(chosen.keys);
      const question = { project: args.project, includeFinished: args.includeFinished ?? false };
      if (args.mode !== 'move') {
        const page = { offset: args.offset ?? 0, limit: args.limit ?? MOVE_LISTED };
        const previewed = await previewMatchingMove(tickets, question, page);
        if (previewed.status !== 'ok') return unknownProject(projectKeys(connection));
        return ok({ preview: presentMovePreview(previewed.preview, await githubVisible()) });
      }
      const { digest } = args;
      if (digest === null || digest === undefined) {
        return fail('preview_first', { hint: 'Call with mode preview and pass its digest.' });
      }
      const result = await moveMatchingTickets(tickets, {
        ...question,
        digest,
        closeTickets: args.closeTickets ?? false,
        actor,
      });
      if (result.status === 'unknown_project') return unknownProject(projectKeys(connection));
      if (result.status === 'preview_changed') {
        return fail(result.status, { preview: presentMovePreview(result.preview, await githubVisible()) });
      }
      const { status, ...details } = result;
      return status === 'moved' ? ok({ moved: details }) : fail(status, details);
    }),
  );

  const ignoreRuleDeps = { ...tickets, ignoreTally: context.ignoreTally };

  adminServer?.registerTool(
    'list_ignore_rules',
    {
      description: 'Admins only. Ignore rules and how many errors each dropped.',
      inputSchema: toolInput(z.strictObject({ project })),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('list_ignore_rules', async (args: { project?: string | null | undefined }) => {
      const chosen = chosenProject(connection, args.project);
      if (chosen.status === 'unknown_project') return unknownProject(chosen.keys);
      const result = await listIgnoreRules(ignoreRuleDeps, chosen.key ?? null);
      if (result.status !== 'ok') return unknownProject(projectKeys(connection));
      return ok({ rules: result.rules, deskRules: await listDeskIgnoreRules(ignoreRuleDeps) });
    }),
  );

  adminServer?.registerTool(
    'create_ignore_rule',
    {
      description:
        'Admins only. Drop new errors whose field matches pattern: the whole value, * for anything, case ignored.',
      inputSchema: toolInput(IgnoreRuleToolArgs),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    guarded('create_ignore_rule', async (args: z.infer<typeof IgnoreRuleToolArgs>) => {
      const chosen = chosenProject(connection, args.project);
      if (chosen.status === 'unknown_project' || chosen.key === undefined) {
        return unknownProject(projectKeys(connection));
      }
      const { project: _named, ...rule } = args;
      const deps = { ...ignoreRuleDeps, redact: context.desk.redact };
      const result = await createIgnoreRule(deps, chosen.key, rule, actor);
      if (result.status === 'created') return ok({ rule: result.rule });
      if (result.status === 'text_refused') return textRefused(result.failures);
      return fail(result.status);
    }),
  );

  adminServer?.registerTool(
    'delete_ignore_rule',
    {
      description: 'Admins only. Delete an ignore rule. One of deskRules holds for every project.',
      inputSchema: toolInput(z.strictObject({ id: z.string().nonempty() })),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    guarded('delete_ignore_rule', async (args: { id: string }) => {
      const result = await deleteIgnoreRule(ignoreRuleDeps, { projectKey: null, id: args.id }, actor);
      return result.status === 'deleted' ? ok({ deleted: result.id }) : fail(result.status);
    }),
  );

  server.registerTool(
    'list_release_environments',
    {
      description:
        'Release environments per project, in rollout order: version URL, repository, closing, statusKey (the column a ticket gets there), grace, polling and the last poll.',
      inputSchema: toolInput(ListEnvironmentsInput.extend({ project })),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('list_release_environments', async (args: z.infer<typeof ListEnvironmentsInput>) => {
      const deps = { db: tickets.db, clock: tickets.clock, access: tickets.access };
      const chosen = chosenProject(connection, args.project);
      if (chosen.status === 'unknown_project') return unknownProject(chosen.keys);
      const environments =
        chosen.key === undefined
          ? await listReleaseEnvironments(deps)
          : (await projectEnvironments(deps, chosen.key))?.environments;
      if (environments === undefined) return unknownProject(projectKeys(connection));
      return ok({
        environments: environments.map((environment) => ({
          project: environment.project,
          key: environment.key,
          name: environment.name,
          position: environment.position,
          versionUrl: environment.versionUrl,
          versionField: environment.versionField,
          repo: environment.repo,
          isClosing: environment.isClosing,
          statusKey: environment.statusKey,
          graceMs: environment.graceMs,
          pollIntervalMs: environment.pollIntervalMs,
          enabled: environment.enabled,
          lastPolledAt: environment.lastPolledAt,
          lastPollError: environment.lastPollError,
          lastVersion: environment.lastVersion,
        })),
      });
    }),
  );

  server.registerTool(
    'list_ticket_templates',
    {
      description:
        'The ticket templates (bug, feature, task): per template the sections in order, each with its field, label, required flag, input kind, help text and placeholder. create_ticket takes these fields.',
      inputSchema: toolInput(NoInput),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('list_ticket_templates', async () => ok(describeTemplates())),
  );

  server.registerTool(
    'search_tickets',
    {
      description:
        'Search tickets by words (best match first), status, severity, label, people, project, repository, release tracking or update time. Compact rows with project and pull request CI/review; get_ticket has the detail.',
      inputSchema: toolInput(SearchInput.extend({ project })),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('search_tickets', async (args: z.infer<typeof SearchInput>) => {
      const asked = args.status ?? [];
      if (asked.length > 0) {
        const statuses = await statusKeys();
        const unknown = asked.filter((status) => !statuses.includes(status));
        if (unknown.length > 0) return fail('unknown_status', { unknown, statuses });
      }
      const chosen = chosenProject(connection, args.project);
      if (chosen.status === 'unknown_project') return unknownProject(chosen.keys);
      const visible = await githubVisible();
      const { githubBodySearch, ...result } = await searchTickets(tickets, {
        githubVisible: visible,
        statuses: args.status ?? undefined,
        severities: args.severity ?? undefined,
        priorities: args.priority ?? undefined,
        assigneeUserId: assigneeFilter(args.assignee, principal.userId),
        environment: args.environment ?? undefined,
        label: args.label ?? undefined,
        state: args.state ?? undefined,
        source: args.source ?? undefined,
        repo: args.repo ?? undefined,
        project: chosen.key,
        releaseTracked: args.releaseTracked ?? undefined,
        boardVisibility: args.boardVisibility ?? undefined,
        text: args.text ?? undefined,
        updatedSince: args.updatedSince == null ? undefined : tickets.clock.parseIso(args.updatedSince),
        sort: args.sort ?? (args.text == null ? 'updated' : 'relevance'),
        direction: args.direction ?? 'desc',
        limit: args.limit ?? DEFAULT_SEARCH_LIMIT,
        offset: args.offset ?? 0,
      });
      const named = await headlinedFor(tickets, result.tickets, { visible });
      return ok({
        tickets: result.tickets
          .map((ticket) => presentTicket(ticket, visible))
          .map((ticket) =>
            withoutNullKeys({ ...named(summarize(ticket)), pullRequest: pullSummary(ticket.pullRequest) }),
          ),
        total: result.total,
        limit: result.limit,
        offset: result.offset,
        ...(githubBodySearch === null ? {} : { githubBodySearch }),
      });
    }),
  );

  server.registerTool(
    'get_ticket',
    {
      description:
        'Full ticket: fields, the newest comments (commentLimit, default 20; omittedComments counts older ones), the latest 20 history entries (get_ticket_history), links with PR evidence, markdown and lifecycle. compact: true drops the markdown.',
      inputSchema: toolInput(GetTicketInput.extend({ key: ticketKey })),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('get_ticket', async (args: z.infer<typeof GetTicketInput>) => {
      const found = await getTicket(tickets, args.key);
      if (found === null) return ticketNotFound();
      const visible = await githubVisible();
      const presented = presentDetail(found, visible);
      const named = await headlinedFor(tickets, [presented, ...relationsOf(presented.relations)], { visible });
      const ticket = agentTicket(
        { ...named(presented), relations: namedRelations(presented.relations, named) },
        args.commentLimit ?? DEFAULT_TICKET_COMMENTS,
      );
      const lifecycle = agentLifecycle(presentLifecycle(await ticketLifecycle(tickets, found.id), visible));
      const attachmentCount = await countReadyAttachments(tickets.db, found.id);
      const shown = { ...ticket, ...linked(publicUrl, found.key) };
      if (args.compact === true) return ok({ ticket: shown, lifecycle, attachmentCount });
      const gap = await analysisGap(
        { db: tickets.db, access: tickets.access, hasApiKey: context.triage.enabled },
        found.key,
      );
      const titled = { ...presented, title: named(presented).headline ?? presented.title };
      const markdown = renderTicketMarkdown(titled, { analysisGap: gap?.message ?? null });
      return ok({ ticket: shown, markdown, lifecycle, attachmentCount });
    }),
  );

  server.registerTool(
    'get_ticket_history',
    {
      description:
        'The history of a ticket, oldest first, one page at a time: every change, move, comment, link and fix decision with who and via. Answers history, total, limit and offset; read on with offset plus limit.',
      inputSchema: toolInput(TicketHistoryInput.extend({ key: ticketKey })),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('get_ticket_history', async (args: z.infer<typeof TicketHistoryInput>) => {
      const limit = args.limit ?? DEFAULT_HISTORY_LIMIT;
      const offset = args.offset ?? 0;
      const page = await getTicketHistoryPage(tickets, args.key, { limit, offset });
      if (page === null) return ticketNotFound();
      const history = presentHistory(page.history, await githubVisible());
      return ok({ key: canonicalTicketKey(args.key), history, total: page.total, limit, offset });
    }),
  );

  server.registerTool(
    'get_work_context',
    {
      description:
        'What to know before picking up a ticket, from a key or a GitHub issue (owner/repo#n): target, environments, what each release environment runs and whether it has the fix, pull requests, base branch and rules.',
      inputSchema: toolInput(WorkContextInput.extend({ key: workKeyField(connection.exampleKey) })),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('get_work_context', async (args: z.infer<typeof WorkContextInput>) => {
      const visible = await githubVisible();
      if (!visible && !TICKET_KEY_PATTERN.test(args.key)) return ticketNotFound();
      const result = await loadWorkContext(tickets, { key: args.key });
      if (result.status === 'not_found') return ticketNotFound();
      const context = presentWorkContext(result.context, visible);
      return ok((await headlinedFor(tickets, [context], { visible }))(context));
    }),
  );

  server.registerTool(
    'get_implementation_brief',
    {
      description:
        'Everything needed to build a ticket in one read: fields, template sections, links by kind, work context and the newest 50 comments (omittedComments counts older ones; commentsSince filters). No evidence or history.',
      inputSchema: toolInput(BriefInput.extend({ key: ticketKey })),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('get_implementation_brief', async (args: z.infer<typeof BriefInput>) => {
      const result = await getImplementationBrief(tickets, {
        key: args.key,
        commentsSince: args.commentsSince == null ? null : tickets.clock.parseIso(args.commentsSince),
      });
      if (result.status === 'not_found') return ticketNotFound();
      const visible = await githubVisible();
      const brief = presentImplementationBrief(result.brief, visible);
      const named = await headlinedFor(tickets, [brief.ticket], { visible });
      const ticket = { ...named(brief.ticket), ...linked(publicUrl, brief.ticket.key) };
      return ok({ ...brief, ticket, workContext: named(brief.workContext), links: agentBriefLinks(brief.links) });
    }),
  );

  server.registerTool(
    'list_people',
    {
      description:
        'The enabled people a ticket can be assigned to, by handle: id, handle, displayName and role. text matches handle and display name. Never an e-mail address or GitHub account. Answers people, total and limit.',
      inputSchema: toolInput(PeopleInput),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('list_people', async (args: z.infer<typeof PeopleInput>) =>
      ok(await listPeople(tickets, { text: args.text ?? null, limit: args.limit ?? PEOPLE_DEFAULT_LIMIT })),
    ),
  );

  server.registerTool(
    'my_queue',
    {
      description:
        'Your open tickets, newest update first, each list with its total and limit: assigned (to you) and filedByMe (filed, not assigned). questions: forYou and the answers to yours. Compact rows.',
      inputSchema: toolInput(MyQueueInput.extend({ project })),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('my_queue', async (args: z.infer<typeof MyQueueInput>) => {
      const chosen = chosenProject(connection, args.project);
      if (chosen.status === 'unknown_project') return unknownProject(chosen.keys);
      const loaded = await loadMyQueue(tickets, {
        userId: principal.userId,
        limit: args.limit ?? MY_QUEUE_DEFAULT_LIMIT,
        project: chosen.key,
      });
      const visible = await githubVisible();
      const queue = presentQueue(loaded, visible);
      const named = await headlinedFor(tickets, queueRows(queue), { visible });
      return ok(linkedQueue(publicUrl, namedQueue(queue, named)));
    }),
  );

  server.registerTool(
    'list_activity',
    {
      description:
        'What happened on tickets since a moment, newest ticket first: moves, comments, files, people, links, errors that came back, fixes that went live. Compact rows.',
      inputSchema: toolInput(ActivityInput.extend({ project })),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('list_activity', async (args: z.infer<typeof ActivityInput>) => {
      const chosen = chosenProject(connection, args.project);
      if (chosen.status === 'unknown_project') return unknownProject(chosen.keys);
      const result = await loadActivity(tickets, {
        userId: principal.userId,
        since: args.since == null ? null : tickets.clock.parseIso(args.since),
        project: chosen.key ?? null,
        by: args.by ?? null,
        limit: args.limit ?? ACTIVITY_PAGE,
        cursor: args.cursor ?? null,
        githubVisible: await githubVisible(),
      });
      switch (result.status) {
        case 'ok':
          return ok(activityRows(result.page));
        case 'since_too_old':
          return fail('since_too_old', { maxDays: ACTIVITY_MAX_DAYS });
        case 'unknown_project':
          return unknownProject(projectKeys(connection));
        default:
          return result satisfies never;
      }
    }),
  );

  server.registerTool(
    'create_ticket',
    {
      description:
        'File a desk-only ticket. Refused: template_section_missing, template_section_unknown, unknown_project, assignee_invalid, no_initial_status, text_refused (healthcare-de: no patient data; lower case except the first word, or proper_noun).',
      inputSchema: toolInput(
        DeskTicketCreateInput.extend({
          project: projectKeyInput
            .nullish()
            .describe(
              `Project of the ticket, e.g. ${connection.exampleProject}; several and none given: project_required`,
            ),
        }),
      ),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    guarded('create_ticket', async (args: z.infer<typeof DeskTicketCreateInput>) => {
      const { desk } = context;
      const chosen = chosenProject(connection, args.project);
      if (chosen.status === 'unknown_project') return unknownProject(chosen.keys);
      if (chosen.key === undefined && connection.projects.length > 1) {
        return fail('project_required', {
          keys: projectKeys(connection),
          hint: 'Call again with project set to one of these keys.',
        });
      }
      const filedIn = chosen.key ?? connection.projects[0]?.key;
      const result = await createDeskTicket({ ...tickets, redact: desk.redact }, { ...args, project: filedIn }, actor);
      switch (result.status) {
        case 'created': {
          const created = forClient(presentTicket(result.ticket, await githubVisible()));
          return ok({ ticket: { ...created, ...linked(publicUrl, created.key) } });
        }
        case 'template_section_missing':
          return fail('template_section_missing', { sections: result.sections });
        case 'template_section_unknown':
          return fail('template_section_unknown', { fields: result.fields });
        case 'text_refused':
          return textRefused(result.failures);
        case 'assignee_invalid':
          return fail('assignee_invalid', result.problems === undefined ? {} : { problems: result.problems });
        case 'unknown_project':
          return unknownProject(projectKeys(connection));
        case 'no_initial_status':
          return fail('no_initial_status');
        default:
          return result satisfies never;
      }
    }),
  );

  server.registerTool(
    'update_ticket_status',
    {
      description:
        'Move a ticket to another status, optionally with a comment (kept even if unchanged). Refused: transition_not_allowed (with allowed targets), force_not_permitted, not_release_tracked, release_evidence_missing, text_refused, nothing_to_take_back.',
      inputSchema: toolInput(MoveInput.extend({ key: ticketKey })),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guarded('update_ticket_status', async (args: z.infer<typeof MoveInput>) => {
      const result = await moveDeskTicket(typed, {
        key: args.key,
        to: args.status,
        force: args.force ?? false,
        comment: args.comment ?? null,
        takeBackOnly: args.takeBack ?? false,
        actor,
      });
      const visible = await githubVisible();
      switch (result.status) {
        case 'moved':
          return ok({
            ticket: await summarizeFor(result.ticket, visible),
            forced: result.forced,
            unchanged: false,
            comment: result.comment,
          });
        case 'unchanged':
          return ok({
            ticket: await summarizeFor(result.ticket, visible),
            forced: false,
            unchanged: true,
            comment: result.comment,
          });
        case 'nothing_to_take_back':
          return fail('nothing_to_take_back', { status: result.from });
        case 'not_found':
          return ticketNotFound();
        case 'status_not_found':
          return fail('unknown_status', { status: args.status, statuses: await statusKeys() });
        case 'text_refused':
          return textRefused(result.failures);
        case 'transition_not_allowed':
          return fail('transition_not_allowed', { from: result.from, to: result.to, allowed: result.allowed });
        case 'force_not_permitted':
          return fail('force_not_permitted', {
            hint: 'Only admins may force a move. Move along a transition of list_statuses, or ask an admin.',
          });
        case 'not_release_tracked':
          return fail('not_release_tracked');
        case 'release_evidence_missing':
          return fail('release_evidence_missing');
        default:
          return result satisfies never;
      }
    }),
  );

  server.registerTool(
    'update_ticket_fields',
    {
      description:
        'Change ticket fields (title, labels, releaseTracking and more). patch.project moves it: key kept, a merged ticket may change status. Refused as text_refused (a secret, patient data under healthcare-de). Several assignees: set_ticket_assignees.',
      inputSchema: toolInput(FieldsInput.extend({ key: ticketKey })),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guarded('update_ticket_fields', async (args: z.infer<typeof FieldsInput>) => {
      const { addLabels, removeLabels, ...fields } = args.patch;
      const patch = toTicketPatch(fields);
      const chosen = chosenProject(connection, patch.project);
      if (chosen.status === 'unknown_project') return unknownProject(chosen.keys);
      if (chosen.key !== undefined) patch.project = chosen.key;
      const labelled = addLabels !== undefined || removeLabels !== undefined;
      const result = labelled
        ? await updateDeskTicketAndLabels(typed, {
            key: args.key,
            patch,
            add: addLabels ?? [],
            remove: removeLabels ?? [],
            actor,
          })
        : await updateDeskTicket(typed, { key: args.key, patch, actor });
      const visible = await githubVisible();
      switch (result.status) {
        case 'updated': {
          const { ticket, changed } = result;
          const moved = changed.includes('project')
            ? { note: `${ticket.key} keeps its key in project ${ticket.project.key}.` }
            : {};
          return ok({ ticket: await viewFor(ticket, visible), changed, ...moved });
        }
        case 'unchanged':
          return ok({ ticket: await viewFor(result.ticket, visible), changed: [] });
        case 'not_found':
          return ticketNotFound();
        case 'text_refused':
          return textRefused(result.failures);
        case 'assignee_invalid':
          return fail('assignee_invalid');
        case 'assignee_conflict':
          return fail('assignee_conflict', {
            hint: 'The ticket has several assignees; change them with set_ticket_assignees.',
          });
        case 'unknown_project':
          return unknownProject(projectKeys(connection));
        case 'too_many_labels':
          return fail('too_many_labels');
        default:
          return result satisfies never;
      }
    }),
  );

  server.registerTool(
    'set_ticket_assignees',
    {
      description:
        'Add or remove people of a ticket; assignees writes the whole list, only to set the order. The first is the primary. A bad entry is refused as assignee_invalid. Desk only.',
      inputSchema: toolInput(
        SetAssigneesInput.extend({ key: ticketKey }).refine(oneFormOfPeople, {
          message: 'assignees, or add and/or remove',
        }),
      ),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guarded('set_ticket_assignees', async (args: z.infer<typeof SetAssigneesInput>) => {
      const people =
        args.assignees == null
          ? { add: args.add ?? [], removeNamed: args.remove ?? [] }
          : { assignees: args.assignees };
      const result = await setTicketAssignees(tickets, { key: args.key, ...people, actor });
      switch (result.status) {
        case 'updated':
        case 'unchanged':
          return ok({
            ticket: await viewFor(result.ticket, await githubVisible()),
            changed: result.status === 'updated',
          });
        case 'not_found':
          return ticketNotFound();
        case 'assignee_invalid':
          return fail('assignee_invalid', { problems: result.problems });
        default:
          return result satisfies never;
      }
    }),
  );

  server.registerTool(
    'list_assignable_users',
    {
      description:
        'The desk users a ticket can be assigned to (live people, not the collector): id, handle, githubLogin and githubLoginState (verified, unverified or none).',
      inputSchema: toolInput(NoInput),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('list_assignable_users', async () => ok(await listAssignable(tickets.db))),
  );

  server.registerTool(
    'add_comment',
    {
      description:
        'Add a comment to a ticket. Use kind "feedback" to give feedback on the AI guess. Refused as text_refused for a secret, or for patient data under healthcare-de.',
      inputSchema: toolInput(CommentInput.extend({ key: ticketKey })),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    guarded('add_comment', async (args: z.infer<typeof CommentInput>) => {
      const result = await addDeskComment(typed, {
        key: args.key,
        body: args.body,
        kind: args.kind ?? 'comment',
        answers: args.answers ?? null,
        actor,
      });
      switch (result.status) {
        case 'created':
          return ok({
            comment: result.comment,
            ...(result.alreadyAnswered === true ? { alreadyAnswered: true } : {}),
          });
        case 'question_not_found':
          return fail('question_not_found', { hint: 'get_ticket lists the questions of a ticket with their ids.' });
        case 'not_found':
          return ticketNotFound();
        case 'text_refused':
          return textRefused(result.failures);
        default:
          return result satisfies never;
      }
    }),
  );

  server.registerTool(
    'ask_person',
    {
      description:
        'Ask a person to decide, only when ticket, code and errors cannot answer it. One question, with what you would do without an answer. Refused: person_unknown, too_many_questions, text_refused. Read the answer with get_ticket or my_queue.',
      inputSchema: toolInput(AskInput.extend({ key: ticketKey })),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    guarded('ask_person', async (args: z.infer<typeof AskInput>) => {
      const result = await askDeskPerson(
        { ...typed, accessOf: context.accessOf },
        { key: args.key, question: args.question, person: args.person ?? null, actor },
      );
      switch (result.status) {
        case 'asked':
          return ok({
            id: result.id,
            key: result.key,
            for: result.for,
            ...linked(publicUrl, result.key),
            answerIn: `questions of get_ticket ${result.key}, and my_queue`,
            ...(result.finished
              ? { note: `${result.key} is finished: the question is open only once it is opened again.` }
              : {}),
          });
        case 'not_found':
          return ticketNotFound();
        case 'text_refused':
          return textRefused(result.failures);
        case 'person_unknown':
          return fail('person_unknown', {
            reason: result.reason,
            hint: 'Name somebody who sees this ticket, by id, handle or GitHub login, or name nobody.',
          });
        case 'too_many_questions':
          return fail('too_many_questions', {
            limit: OPEN_QUESTION_LIMIT,
            open: result.open,
            hint: 'Read them; answer one with add_comment and its id in answers once you know.',
          });
        default:
          return result satisfies never;
      }
    }),
  );

  server.registerTool(
    'edit_comment',
    {
      description:
        'Edit your own comment while nobody else has commented after it. Refused: not_comment_author (also for an admin), comment_has_reply, comment_not_found, text_refused. The old text stays in history. Comment ids: get_ticket.',
      inputSchema: toolInput(EditCommentInput.extend({ key: ticketKey })),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guarded('edit_comment', async (args: z.infer<typeof EditCommentInput>) => {
      const result = await editDeskComment(typed, {
        key: args.key,
        commentId: args.commentId,
        body: args.body,
        actor,
      });
      switch (result.status) {
        case 'edited':
        case 'unchanged':
          return ok({ comment: result.comment });
        case 'not_found':
          return ticketNotFound();
        case 'comment_not_found':
          return fail('comment_not_found');
        case 'text_refused':
          return textRefused(result.failures);
        case 'not_comment_author':
          return fail('not_comment_author');
        case 'comment_has_reply':
          return fail('comment_has_reply');
        case 'question_not_editable':
          return fail('question_not_editable', { hint: 'Answer it with add_comment and ask again.' });
        default:
          return result satisfies never;
      }
    }),
  );

  server.registerTool(
    'link_pr',
    {
      description:
        'Link a pull request to a ticket by its URL, https://github.com/<owner>/<repo>/pull/<n>. Another URL is refused as invalid_pull_url, a contradicting number as pull_number_mismatch. Linking it again is a no-op (created false).',
      inputSchema: toolInput(LinkPrInput.extend({ key: ticketKey })),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guarded('link_pr', async (args: z.infer<typeof LinkPrInput>) => {
      return linkOutcome(
        await addDeskLink(typed, {
          key: args.key,
          kind: 'pr',
          url: args.url,
          number: args.number ?? null,
          state: args.state ?? null,
          actor,
        }),
        await githubVisible(),
      );
    }),
  );

  server.registerTool(
    'link_ticket',
    {
      description:
        'Link an issue, commit or trace to a ticket by its http or https URL (pull requests: link_pr). Answers { link, created }; a URL the ticket already holds is a no-op with created false. Nothing is posted to GitHub.',
      inputSchema: toolInput(LinkTicketInput.extend({ key: ticketKey })),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guarded('link_ticket', async (args: z.infer<typeof LinkTicketInput>) =>
      linkOutcome(
        await addDeskLink(typed, { key: args.key, kind: args.kind, url: args.url, number: null, state: null, actor }),
        await githubVisible(),
      ),
    ),
  );

  const relationInput = toolInput(
    RelationInput.extend({
      key: ticketKey.describe(`Ticket key, e.g. ${connection.exampleKey}: ${DEPENDENT_HELP}`),
      relatedKey: ticketKey.describe('The parent, or the blocker'),
    }),
  );

  server.registerTool(
    'add_ticket_relation',
    {
      description:
        'Relate tickets: "parent" makes relatedKey the parent of key, "blocked_by" its blocker. Answers { changed }. Refused as relation_self, relation_cycle, parent_exists or ticket_not_found. Desk only.',
      inputSchema: toolInput(relationInput.extend({ replace: AddRelationInput.shape.replace })),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guarded('add_ticket_relation', async (args: z.infer<typeof AddRelationInput>) =>
      relationOutcome(await addTicketRelation(tickets, { ...args, actor })),
    ),
  );

  server.registerTool(
    'remove_ticket_relation',
    {
      description:
        'Remove a parent or blocked_by relation: key is the child or the blocked ticket, relatedKey the parent or the blocker. Answers { changed }, false when it is not there. Refused as relation_self or ticket_not_found. Desk only.',
      inputSchema: relationInput,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guarded('remove_ticket_relation', async (args: z.infer<typeof RelationInput>) =>
      relationOutcome(await removeTicketRelation(tickets, { ...args, actor })),
    ),
  );

  server.registerTool(
    'set_fix_required',
    {
      description:
        'Take a fix pull request out of the set an environment must hold (required: false, with a reason) or put it back (true). Refused as last_required_fix or reason_required. Excluding the missing one completes that environment.',
      inputSchema: toolInput(FixRequiredInput.extend({ key: ticketKey })),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guarded('set_fix_required', async (args: z.infer<typeof FixRequiredInput>) => {
      const result = await setDeskFixRequired(typed, {
        key: args.key,
        url: args.url,
        required: args.required,
        reason: args.reason ?? null,
        actor,
      });
      switch (result.status) {
        case 'updated':
        case 'unchanged':
          return ok(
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
              await githubVisible(),
            ),
          );
        case 'not_found':
          return ticketNotFound();
        case 'text_refused':
          return textRefused(result.failures);
        case 'invalid_url':
          return fail('invalid_pull_url');
        case 'reason_required':
          return fail('reason_required');
        case 'fix_not_found':
          return fail('fix_not_found');
        case 'backport_not_required':
          return fail('backport_not_required');
        case 'last_required':
          return fail('last_required_fix');
        default:
          return result satisfies never;
      }
    }),
  );

  server.registerTool(
    'mute_fingerprint',
    {
      description:
        'Mute the error fingerprint behind a ticket: new occurrences are still counted but never open, reopen or comment on a ticket. Pass muted: false to unmute.',
      inputSchema: toolInput(MuteInput.extend({ key: errorRef })),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guarded('mute_fingerprint', async (args: z.infer<typeof MuteInput>) => {
      const found = await ticketKeyForRef(tickets, args.key);
      if (found.kind !== 'found') return refMissed(found, ticketNotFound);
      const result = await setFingerprintMuted(tickets, { key: found.value, muted: args.muted ?? true, actor });
      switch (result.status) {
        case 'updated':
        case 'unchanged':
          return ok({
            ticketKey: result.ticketKey,
            fingerprintId: result.fingerprintId,
            muted: result.muted,
            changed: result.status === 'updated',
          });
        case 'not_found':
          return ticketNotFound();
        case 'no_fingerprint':
          return fail('ticket_has_no_fingerprint');
        default:
          return result satisfies never;
      }
    }),
  );

  server.registerTool(
    'retriage',
    {
      description:
        'Queue a new AI agent run for an error ticket; it replaces the fields the AI agent wrote. Refused: agent_disabled (no key), agent_off, unknown_price, settings_unreadable, not_an_error_ticket, ticket_grouped, ticket_closed, no_occurrences.',
      inputSchema: toolInput(ErrorKeyInput.extend({ key: errorRef })),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    guarded('retriage', async (args: z.infer<typeof ErrorKeyInput>) => {
      if (!context.triage.enabled) return fail('agent_disabled');
      const found = await ticketKeyForRef(tickets, args.key);
      if (found.kind !== 'found') return refMissed(found, ticketNotFound);
      const ticket = await findTriageTicket(tickets.db, tickets.access, found.value);
      if (ticket === null) return ticketNotFound();
      const refusal = await agentRefusal(tickets.db, tickets.access, ticket);
      if (refusal !== null) return fail(refusal);
      const queued = context.triage.enqueue([
        { ticketKey: ticket.key, fingerprintId: ticket.fingerprintId, trigger: 'manual' },
      ]);
      return ok({ ticketKey: ticket.key, queued: queued > 0 });
    }),
  );
}
