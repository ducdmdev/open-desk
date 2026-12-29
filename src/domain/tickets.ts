import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { ticketAssignees } from '@desk/database/schemas/ticket-assignees.ts';
import { type TicketCommentKind, ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import {
  type HistoryActorKind,
  type HistoryVia,
  type JsonValue,
  ticketHistory,
} from '@desk/database/schemas/ticket-history.ts';
import { type TicketLinkKind, ticketLinks } from '@desk/database/schemas/ticket-links.ts';
import {
  type ReleaseTracking,
  releaseTrackingEnum,
  type TicketPriority,
  type TicketSeverity,
  type TicketSource,
  type TicketType,
  tickets,
} from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import {
  type BoardVisibility,
  type WorkflowCategory,
  workflowStatuses,
} from '@desk/database/schemas/workflow-statuses.ts';
import type { Principal } from '@desk/domain/auth.ts';
import { CANONICAL_FIELD, detachOtherProjects, lockWithGrouped } from '@desk/domain/canonical-tickets.ts';
import { fingerprintRef } from '@desk/domain/errors.ts';
import { environmentCoverage, loadCoverage } from '@desk/domain/fix-coverage.ts';
import { cleanGithubTextInTx, githubTitlesUnderProfile, isStricter } from '@desk/domain/moved-text.ts';
import {
  currentAssigneeIds,
  type NotificationEvent,
  notifyAnswered,
  notifyAsked,
  notifyAssigned,
  notifyInvolved,
  withdrawTakenBackMove,
} from '@desk/domain/notifications.ts';
import { privacyOfTicket } from '@desk/domain/privacy.ts';
import {
  canSee,
  type PersonAccess,
  type ProjectAccess,
  SYSTEM_ACCESS,
  visibleProjects,
  visibleRecords,
  visibleTickets,
} from '@desk/domain/project-access.ts';
import {
  findProjectById,
  findProjectByKey,
  findProjectFor,
  listReposWithoutIssues,
  PROJECT_HISTORY_FIELD,
  type ProjectRecord,
  projectIdOfTicket,
  projectKeyOf,
  repoVisibility,
  takeTicketNumber,
} from '@desk/domain/projects.ts';
import {
  historyTold,
  linkStateTold,
  loadLinkedPulls,
  loadRowPulls,
  type PullEvidenceView,
  type PullFactsView,
  pullsTold,
} from '@desk/domain/pull-evidence.ts';
import { parseGithubPullUrl } from '@desk/domain/pull-url.ts';
import {
  loadTicketQuestions,
  OPEN_QUESTION_LIMIT,
  QUESTION_HISTORY_FIELD,
  type QuestionPerson,
  type QuestionView,
  questionToAnswer,
  type TicketQuestions,
  unansweredQuestions,
} from '@desk/domain/questions.ts';
import { listReleaseEnvironments } from '@desk/domain/release-environments.ts';
import { followProjectInTx } from '@desk/domain/release-follow.ts';
import {
  loadTrackingRules,
  loadTrackingViews,
  lockRulesShared,
  RELEASE_TRACKING_HISTORY_FIELD,
  releaseTrackingOf,
  subjectOf,
  type TicketTrackingView,
  type TrackingRule,
  trackedCondition,
  untrackedCondition,
} from '@desk/domain/release-tracking.ts';
import { inRetriedTransaction } from '@desk/domain/retried-transaction.ts';
import { dropSightingsSince, stillCounts, TAKE_BACK_HISTORY_FIELD } from '@desk/domain/take-back.ts';
import {
  loadTicketActivity,
  loadTicketAnalysis,
  type TicketActivity,
  type TicketAnalysis,
} from '@desk/domain/ticket-activity.ts';
import {
  ASSIGNEE_LIMIT,
  ASSIGNEES_FIELD,
  type AssigneeProblem,
  type AssigneeView,
  activeAssigneeRows,
  assigneeIsValid,
  insertAssignees,
  loadAssigneeViews,
  orderedIds,
  peopleNamed,
  personName,
  placeAssignees,
  type ResolvedAssignees,
  replaceAssignees,
  resolveAssignees,
  resolveLeaving,
  sameOrder,
} from '@desk/domain/ticket-assignees.ts';
import { filedBy, loadAuthorViews, type TicketAuthor } from '@desk/domain/ticket-author.ts';
import {
  actorLabel,
  type BodySearchCoverage,
  type BodySearchHit,
  buildTicketHistoryRow,
  type DbExecutor,
  type DeskTx,
  type HistoryChange,
  type StatusChangedEvent,
  type TicketActor,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import { restoreSupersededFixes } from '@desk/domain/ticket-fixes.ts';
import { TICKET_KEY_PATTERN, ticketKeyCondition, ticketKeyOrder } from '@desk/domain/ticket-key.ts';
import { loadTicketRelations, RELATION_HISTORY_FIELD, type TicketRelations } from '@desk/domain/ticket-relations.ts';
import { queryWords, type TextSearch, textSearch } from '@desk/domain/ticket-search.ts';
import {
  allowedTargets,
  canTransition,
  hasResolvedRole,
  isPuttingAway,
  loadWorkflow,
  lockWorkflowShared,
  notPuttingAway,
  RESOLVED_LIFECYCLE_ROLES,
} from '@desk/domain/workflow.ts';
import type { PrivacyProfile } from '@desk/utilities/redact.ts';
import { oneSpaced } from '@desk/utilities/spaces.ts';
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  not,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { alias, type PgColumn } from 'drizzle-orm/pg-core';
import type { Temporal } from 'temporal-polyfill';

type TicketRow = typeof tickets.$inferSelect;
type CommentRow = typeof ticketComments.$inferSelect;

export const PATCHABLE_FIELDS = [
  'title',
  'summary',
  'severity',
  'priority',
  'assigneeUserId',
  'labels',
  'environments',
  'component',
  'suspectedRootCause',
  'reproduction',
  'suggestedFix',
  'expectedResult',
  'acceptanceCriteria',
  'confidence',
  'evidence',
  'triageModel',
  'releaseTracking',
] as const;

export type PatchableField = (typeof PATCHABLE_FIELDS)[number];

type ColumnsPatch = { [K in PatchableField]?: TicketRow[K] | undefined };

export type TicketFieldsPatch = ColumnsPatch & { project?: string | undefined };

export type ChangedField = PatchableField | typeof PROJECT_HISTORY_FIELD;

const CHANGED_FIELDS: readonly ChangedField[] = [...PATCHABLE_FIELDS, PROJECT_HISTORY_FIELD];

const HISTORY_TAIL = 20;

const COMMENTED: NotificationEvent = { kind: 'commented', statusName: null };

export type FiledAuthor = TicketAuthor & { via: HistoryVia | null };

export type TicketView = {
  id: string;
  key: string;
  number: number;
  title: string;
  status: { key: string; name: string; category: WorkflowCategory; color: string };
  severity: TicketSeverity | null;
  priority: TicketPriority | null;
  assignee: { id: string; handle: string } | null;
  assignees: AssigneeView[];
  author: FiledAuthor;
  summary: string | null;
  environments: string[];
  evidence: TicketRow['evidence'];
  suspectedRootCause: string | null;
  component: string | null;
  reproduction: string | null;
  suggestedFix: string | null;
  expectedResult: string | null;
  acceptanceCriteria: string | null;
  type: TicketType | null;
  confidence: TicketRow['confidence'];
  triageModel: string | null;
  fingerprintId: string | null;
  fingerprintRef: string | null;
  canonicalTicketId: string | null;
  canonicalKey: string | null;
  muted: boolean;
  labels: string[];
  project: { key: string; name: string };
  regressedAt: string | null;
  githubIssueNumber: number | null;
  githubIssueUrl: string | null;
  source: TicketSource;
  githubRepo: string | null;
  githubLabels: string[];
  releaseTracking: TicketTrackingView['releaseTracking'];
  releaseTracked: TicketTrackingView['releaseTracked'];
  releaseTrackingBy: TicketTrackingView['releaseTrackingBy'];
  closedAt: string | null;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
  occurrences: OccurrenceView | null;
};

export type OccurrenceView = { count: number; firstSeenAt: string; lastSeenAt: string };

export type ActorView = { kind: HistoryActorKind; userId: string | null; handle: string | null };

export type CommentView = {
  id: string;
  body: string;
  kind: TicketCommentKind;
  answers?: string;
  author: ActorView;
  via: HistoryVia | null;
  createdAt: string;
  editedAt: string | null;
};

export type HistoryView = {
  id: string;
  field: string;
  from: JsonValue;
  to: JsonValue;
  via: HistoryVia;
  forced: boolean;
  actor: ActorView;
  createdAt: string;
};

export type LinkView = {
  id: string;
  kind: TicketLinkKind;
  url: string;
  number: number | null;
  state: string | null;
  createdAt: string;
};

export type TicketLinkView = LinkView & PullFactsView & { evidence: PullEvidenceView | null };

export type TicketDetail = TicketView & {
  comments: CommentView[];
  history: HistoryView[];
  links: TicketLinkView[];
  relations: TicketRelations;
  activity: TicketActivity | null;
  analysis: TicketAnalysis | null;
  questions: TicketQuestions;
};

export type ClosedBy = { kind: HistoryActorKind; handle: string | null; via: HistoryVia; withoutComment?: true };

export type TicketListItem = TicketView & {
  pullRequest: PullEvidenceView | null;
  untoldPull?: true;
  closedBy?: ClosedBy;
  statusSince?: string;
};

export function actorForPrincipal(principal: Principal, via?: HistoryVia): TicketActor {
  return {
    kind: 'user',
    userId: principal.userId,
    via: via ?? (principal.via === 'session' ? 'ui' : 'api'),
    canForce: principal.role === 'admin',
  };
}

function iso(deps: Pick<TicketDeps, 'clock'>, value: Date): string {
  return deps.clock.fromDate(value).toString();
}

function isoOrNull(deps: Pick<TicketDeps, 'clock'>, value: Date | null): string | null {
  return value === null ? null : iso(deps, value);
}

const canonicalTicket = alias(tickets, 'canonical_ticket');

const ticketSelection = {
  ticket: tickets,
  statusKey: workflowStatuses.key,
  statusName: workflowStatuses.name,
  statusCategory: workflowStatuses.category,
  statusColor: workflowStatuses.color,
  assigneeHandle: users.handle,
  assigneeGithubLogin: users.githubLogin,
  assigneeGithubId: users.githubId,
  projectKey: projects.key,
  projectName: projects.name,
  canonicalKey: canonicalTicket.key,
  fingerprintHash: fingerprints.hash,
  fingerprintMuted: fingerprints.muted,
  occurrenceCount: fingerprints.count,
  firstSeenAt: fingerprints.firstSeenAt,
  lastSeenAt: fingerprints.lastSeenAt,
};

type TicketSelectionRow = {
  ticket: TicketRow;
  statusKey: string;
  statusName: string;
  statusCategory: WorkflowCategory;
  statusColor: string;
  assigneeHandle: string | null;
  assigneeGithubLogin: string | null;
  assigneeGithubId: number | null;
  projectKey: string;
  projectName: string;
  canonicalKey: string | null;
  fingerprintHash: string | null;
  fingerprintMuted: boolean | null;
  occurrenceCount: number | null;
  firstSeenAt: Date | null;
  lastSeenAt: Date | null;
};

function primaryView(userId: string, row: TicketSelectionRow): { id: string; handle: string } {
  const { handle } = personName({
    id: userId,
    handle: row.assigneeHandle ?? 'unknown',
    githubLogin: row.assigneeGithubLogin,
    githubId: row.assigneeGithubId,
  });
  return { id: userId, handle };
}

function toTicketView(
  deps: Pick<TicketDeps, 'clock'>,
  row: TicketSelectionRow,
  tracking: TicketTrackingView,
  assignees: AssigneeView[],
  author: FiledAuthor,
): TicketView {
  const { ticket } = row;
  return {
    id: ticket.id,
    key: ticket.key,
    number: ticket.number,
    title: ticket.title,
    status: { key: row.statusKey, name: row.statusName, category: row.statusCategory, color: row.statusColor },
    severity: ticket.severity,
    priority: ticket.priority,
    assignee: ticket.assigneeUserId === null ? null : primaryView(ticket.assigneeUserId, row),
    assignees,
    author,
    summary: ticket.summary,
    environments: ticket.environments,
    evidence: ticket.evidence,
    suspectedRootCause: ticket.suspectedRootCause,
    component: ticket.component,
    reproduction: ticket.reproduction,
    suggestedFix: ticket.suggestedFix,
    expectedResult: ticket.expectedResult,
    acceptanceCriteria: ticket.acceptanceCriteria,
    type: ticket.type,
    confidence: ticket.confidence,
    triageModel: ticket.triageModel,
    fingerprintId: row.fingerprintHash === null ? null : ticket.fingerprintId,
    fingerprintRef: row.fingerprintHash === null ? null : fingerprintRef(row.fingerprintHash),
    canonicalTicketId: row.canonicalKey === null ? null : ticket.canonicalTicketId,
    canonicalKey: row.canonicalKey,
    muted: row.fingerprintMuted ?? false,
    labels: ticket.labels,
    project: { key: row.projectKey, name: row.projectName },
    regressedAt: isoOrNull(deps, ticket.regressedAt),
    githubIssueNumber: ticket.githubIssueNumber,
    githubIssueUrl: ticket.githubIssueUrl,
    source: ticket.source,
    githubRepo: ticket.githubRepo,
    githubLabels: ticket.githubLabels,
    releaseTracking: tracking.releaseTracking,
    releaseTracked: tracking.releaseTracked,
    releaseTrackingBy: tracking.releaseTrackingBy,
    closedAt: isoOrNull(deps, ticket.closedAt),
    createdAt: iso(deps, ticket.createdAt),
    createdBy: ticket.createdBy,
    updatedAt: iso(deps, ticket.updatedAt ?? ticket.createdAt),
    updatedBy: ticket.updatedBy ?? ticket.createdBy,
    occurrences:
      row.occurrenceCount === null || row.firstSeenAt === null || row.lastSeenAt === null
        ? null
        : {
            count: row.occurrenceCount,
            firstSeenAt: iso(deps, row.firstSeenAt),
            lastSeenAt: iso(deps, row.lastSeenAt),
          },
  };
}

function ticketQuery(db: DbExecutor, access: ProjectAccess) {
  return db
    .select(ticketSelection)
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .leftJoin(users, eq(users.id, tickets.assigneeUserId))
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .leftJoin(fingerprints, and(eq(fingerprints.id, tickets.fingerprintId), visibleRecords(access, fingerprints)))
    .leftJoin(
      canonicalTicket,
      and(eq(canonicalTicket.id, tickets.canonicalTicketId), visibleTickets(access, canonicalTicket)),
    );
}

async function filedVias(db: DbExecutor, ticketIds: readonly string[]): Promise<Map<string, HistoryVia>> {
  if (ticketIds.length === 0) return new Map();
  const rows = await db
    .select({ ticketId: ticketHistory.ticketId, via: ticketHistory.via })
    .from(ticketHistory)
    .where(and(inArray(ticketHistory.ticketId, [...ticketIds]), eq(ticketHistory.field, 'created')));
  return new Map(rows.map((row) => [row.ticketId, row.via]));
}

async function toTicketViews(
  deps: Pick<TicketDeps, 'clock' | 'access'>,
  db: DbExecutor,
  rows: readonly TicketSelectionRow[],
  rules?: readonly TrackingRule[],
): Promise<TicketView[]> {
  const [tracking, assignees, authors, vias] = await Promise.all([
    loadTrackingViews(
      deps,
      db,
      rows.map((row) => ({ id: row.ticket.id, ...subjectOf(row.ticket) })),
      rules,
    ),
    loadAssigneeViews(
      db,
      rows.map((row) => ({ id: row.ticket.id, primary: row.ticket.assigneeUserId })),
    ),
    loadAuthorViews(
      db,
      rows.map((row) => row.ticket),
    ),
    filedVias(
      db,
      rows.map((row) => row.ticket.id),
    ),
  ]);
  return rows.map((row) => {
    const view = tracking.get(row.ticket.id);
    const author = authors.get(row.ticket.id);
    if (view === undefined) throw new Error(`release tracking view missing for ${row.ticket.key}`);
    if (author === undefined) throw new Error(`author view missing for ${row.ticket.key}`);
    const filed = { ...author, via: vias.get(row.ticket.id) ?? null };
    return toTicketView(deps, row, view, assignees.get(row.ticket.id) ?? [], filed);
  });
}

async function findTicketView(
  deps: Pick<TicketDeps, 'clock' | 'access'>,
  db: DbExecutor,
  where: SQL | undefined,
): Promise<TicketView | null> {
  const [row] = await ticketQuery(db, deps.access)
    .where(and(where, isNull(tickets.deletedAt), visibleTickets(deps.access)))
    .limit(1);
  if (row === undefined) return null;
  const [view] = await toTicketViews(deps, db, [row]);
  return view ?? null;
}

function normalizeLabels(values: readonly string[]): string[] {
  return [...new Set(values.map(oneSpaced).filter((value) => value !== ''))].sort();
}

function normalizePatch(patch: ColumnsPatch): ColumnsPatch {
  const normalized = { ...patch };
  if (patch.labels !== undefined) normalized.labels = normalizeLabels(patch.labels);
  if (patch.environments !== undefined) normalized.environments = normalizeLabels(patch.environments);
  return normalized;
}

function toJson(value: TicketRow[PatchableField]): JsonValue {
  return value ?? null;
}

function canonical(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key] ?? null)}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

type FieldDiff = { set: ColumnsPatch; changes: HistoryChange[] };

function diffFields(row: TicketRow, patch: ColumnsPatch): FieldDiff {
  const set: ColumnsPatch = {};
  const changes: HistoryChange[] = [];
  const consider = <K extends PatchableField>(field: K): void => {
    const next = patch[field];
    if (next === undefined) return;
    const from = toJson(row[field]);
    const to = toJson(next);
    if (canonical(from) === canonical(to)) return;
    set[field] = next;
    changes.push({ field, from, to });
  };
  for (const field of PATCHABLE_FIELDS) consider(field);
  return { set, changes };
}

export type GithubIssueRef = {
  repo: string;
  issueNumber: number;
  issueUrl: string;
  labels: string[];
  updatedAt: Date;
  createdAt?: Date | undefined;
  authorLogin?: string | null | undefined;
};

export type ProjectChoice = { key: string } | { id: string };

export type CreateTicketInput = {
  source: TicketSource;
  fields: ColumnsPatch & {
    title: string;
    fingerprintId?: string | null | undefined;
    type?: TicketType | null | undefined;
  };
  actor: TicketActor;
  github?: GithubIssueRef | undefined;
  assigneeUserIds?: readonly string[] | undefined;
  project?: ProjectChoice | undefined;
};

export type CreateTicketResult =
  | { status: 'created'; ticket: TicketView }
  | { status: 'assignee_invalid'; problems?: AssigneeProblem[] }
  | { status: 'unknown_project' }
  | { status: 'no_initial_status' };

async function projectOnCreate(
  tx: DeskTx,
  input: CreateTicketInput,
  access: ProjectAccess,
): Promise<ProjectRecord | null> {
  const choice = input.project;
  if (choice === undefined) return findProjectFor(tx, { githubRepo: input.github?.repo ?? null }, access);
  return 'key' in choice ? findProjectByKey(tx, choice.key, access) : findProjectById(tx, choice.id, access);
}

function requestedAssignees(singular: string | null, listed: readonly string[] | undefined): string[] {
  if (listed !== undefined) return [...new Set(listed)];
  return singular === null ? [] : [singular];
}

async function assigneesAreValid(db: DbExecutor, userIds: readonly string[]): Promise<boolean> {
  for (const userId of userIds) {
    if (!(await assigneeIsValid(db, userId))) return false;
  }
  return true;
}

export async function createTicket(deps: TicketDeps, input: CreateTicketInput): Promise<CreateTicketResult> {
  const { actor } = input;
  const fields = normalizePatch(input.fields);
  return deps.db.transaction(async (tx): Promise<CreateTicketResult> => {
    await lockWorkflowShared(tx);
    const singular = fields.assigneeUserId ?? null;
    if (input.assigneeUserIds !== undefined && singular !== null) {
      return { status: 'assignee_invalid', problems: [{ reason: 'both_fields', index: null }] };
    }
    const assigneeIds = requestedAssignees(singular, input.assigneeUserIds);
    if (assigneeIds.length > ASSIGNEE_LIMIT) {
      return { status: 'assignee_invalid', problems: [{ reason: 'too_many', index: ASSIGNEE_LIMIT }] };
    }
    if (!(await assigneesAreValid(tx, assigneeIds))) return { status: 'assignee_invalid' };
    const project = await projectOnCreate(tx, input, deps.access);
    if (project === null) return { status: 'unknown_project' };
    const [initial] = await tx
      .select({ id: workflowStatuses.id, key: workflowStatuses.key })
      .from(workflowStatuses)
      .where(and(eq(workflowStatuses.isInitial, true), isNull(workflowStatuses.deletedAt)))
      .limit(1);
    if (initial === undefined) return { status: 'no_initial_status' };
    const now = deps.clock.nowDate();
    const title = input.fields.title.trim();
    const numbered = await takeTicketNumber(tx, project.id);
    const [inserted] = await tx
      .insert(tickets)
      .values({
        ...fields,
        ...numbered,
        assigneeUserId: assigneeIds[0] ?? null,
        projectId: project.id,
        id: deps.ids.generate(),
        title,
        statusId: initial.id,
        statusSince: now,
        source: input.source,
        fingerprintId: input.fields.fingerprintId ?? null,
        type: input.fields.type ?? null,
        ...(input.github === undefined
          ? {}
          : {
              githubRepo: input.github.repo,
              githubIssueNumber: input.github.issueNumber,
              githubIssueUrl: input.github.issueUrl,
              githubLabels: input.github.labels,
              githubAuthorLogin: input.github.authorLogin ?? null,
              githubUpdatedAt: input.github.updatedAt,
              githubCreatedAt: input.github.createdAt ?? null,
            }),
        createdAt: now,
        createdBy: actorLabel(actor),
      })
      .returning({ id: tickets.id });
    if (inserted === undefined) throw new Error('ticket insert returned no row');
    await insertAssignees(
      { db: tx, clock: deps.clock, ids: deps.ids },
      { ticketId: inserted.id, userIds: assigneeIds, actor, now },
    );
    await notifyAssigned(
      { db: tx, clock: deps.clock, ids: deps.ids },
      { ticketId: inserted.id, actor, added: assigneeIds, now },
    );
    await tx.insert(ticketHistory).values(
      buildTicketHistoryRow(deps, {
        ticketId: inserted.id,
        actor,
        change: { field: 'created', from: null, to: { status: initial.key, title } },
        now,
      }),
    );
    const ticket = await findTicketView(deps, tx, eq(tickets.id, inserted.id));
    if (ticket === null) throw new Error('created ticket vanished inside its transaction');
    return { status: 'created', ticket };
  });
}

export async function lockTicket(tx: DbExecutor, key: string, access: ProjectAccess): Promise<TicketRow | undefined> {
  if (!TICKET_KEY_PATTERN.test(key)) return undefined;
  const [row] = await tx
    .select()
    .from(tickets)
    .where(and(ticketKeyCondition(key), isNull(tickets.deletedAt), visibleTickets(access)))
    .limit(1)
    .for('no key update');
  return row;
}

export type UpdateFieldsResult =
  | { status: 'updated'; ticket: TicketView; changed: ChangedField[] }
  | { status: 'unchanged'; ticket: TicketView }
  | { status: 'not_found' }
  | { status: 'assignee_invalid' }
  | { status: 'assignee_conflict' }
  | { status: 'unknown_project' };

export type LabelledUpdateResult = UpdateFieldsResult | { status: 'too_many_labels' };

const TRACKING_INPUT_FIELDS: readonly PatchableField[] = ['labels', 'releaseTracking'];

type UpdateOutcome = {
  result: LabelledUpdateResult;
  trackingInputsChanged: boolean;
  moved: StatusChangedEvent | null;
};

function refused(result: LabelledUpdateResult): UpdateOutcome {
  return { result, trackingInputsChanged: false, moved: null };
}

async function lockForProjectChange(
  tx: DeskTx,
  access: ProjectAccess,
  input: { key: string; project: string },
): Promise<ProjectRecord | null> {
  await lockWorkflowShared(tx);
  await lockRulesShared(tx);
  const found = await findProjectByKey(tx, input.project, access);
  const ticketId = await findTicketId({ db: tx, access }, input.key);
  if (ticketId !== null) await lockWithGrouped(tx, ticketId);
  return found;
}

type ProjectChange = { change: HistoryChange | null; set: { projectId?: string }; stricter: PrivacyProfile | null };

async function projectChange(tx: DeskTx, row: TicketRow, found: ProjectRecord | null): Promise<ProjectChange> {
  if (found === null || found.id === row.projectId) return { change: null, set: {}, stricter: null };
  const left = await findProjectById(tx, row.projectId, SYSTEM_ACCESS);
  return {
    change: { field: PROJECT_HISTORY_FIELD, from: await projectKeyOf(tx, row.projectId), to: found.key },
    set: { projectId: found.id },
    stricter: left === null || isStricter(found.privacy, left.privacy) ? found.privacy : null,
  };
}

type FieldsUpdate = {
  key: string;
  actor: TicketActor;
  project: string | undefined;
  patchOf: (row: TicketRow) => ColumnsPatch | 'too_many_labels';
};

async function applyFields(deps: TicketDeps, input: FieldsUpdate): Promise<LabelledUpdateResult> {
  const { actor } = input;
  const requested = input.project;
  const outcome = await inRetriedTransaction(deps.db, async (tx): Promise<UpdateOutcome> => {
    const found =
      requested === undefined
        ? null
        : await lockForProjectChange(tx, deps.access, { key: input.key, project: requested });
    const row = await lockTicket(tx, input.key, deps.access);
    if (row === undefined) return refused({ status: 'not_found' });
    const patch = input.patchOf(row);
    if (patch === 'too_many_labels') return refused({ status: 'too_many_labels' });
    const { set, changes } = diffFields(row, patch);
    if (requested !== undefined && found === null) return refused({ status: 'unknown_project' });
    const project = await projectChange(tx, row, found);
    if (project.change !== null) changes.push(project.change);
    if (changes.length === 0) {
      const ticket = await findTicketView(deps, tx, eq(tickets.id, row.id));
      return refused(ticket === null ? { status: 'not_found' } : { status: 'unchanged', ticket });
    }
    const assigneeChanged = set.assigneeUserId !== undefined;
    const members = assigneeChanged ? await activeAssigneeRows(tx, row.id) : [];
    if (assigneeChanged && members.length > 1) return refused({ status: 'assignee_conflict' });
    const assignee = set.assigneeUserId ?? null;
    if (assignee !== null && !(await assigneeIsValid(tx, assignee))) return refused({ status: 'assignee_invalid' });
    const now = deps.clock.nowDate();
    await tx
      .update(tickets)
      .set({ ...set, ...project.set, updatedAt: now, updatedBy: actorLabel(actor) })
      .where(eq(tickets.id, row.id));
    await tx
      .insert(ticketHistory)
      .values(changes.map((change) => buildTicketHistoryRow(deps, { ticketId: row.id, actor, change, now })));
    if (project.stricter !== null) await cleanGithubTextInTx(tx, { ticketIds: [row.id], privacy: project.stricter });
    if (project.set.projectId !== undefined) {
      await detachOtherProjects(
        { db: tx, clock: deps.clock, ids: deps.ids, access: deps.access },
        { ticketId: row.id, projectId: project.set.projectId, actor },
      );
    }
    if (assigneeChanged) {
      const outbox = { db: tx, clock: deps.clock, ids: deps.ids };
      await replaceAssignees(outbox, {
        ticketId: row.id,
        current: members,
        nextIds: assignee === null ? [] : [assignee],
        actor,
        now,
      });
      const before = currentAssigneeIds(members, row.assigneeUserId);
      const added = assignee === null || before.includes(assignee) ? [] : [assignee];
      await notifyAssigned(outbox, { ticketId: row.id, actor, added, now });
    }
    const moved =
      project.set.projectId === undefined
        ? null
        : await followProjectInTx(
            tx,
            { clock: deps.clock, ids: deps.ids, access: deps.access },
            { ticketId: row.id, actor },
          );
    const ticket = await findTicketView(deps, tx, eq(tickets.id, row.id));
    if (ticket === null) throw new Error('updated ticket vanished inside its transaction');
    return {
      result: {
        status: 'updated',
        ticket,
        changed: CHANGED_FIELDS.filter((field) => changes.some((change) => change.field === field)),
      },
      trackingInputsChanged: changes.some((change) => TRACKING_INPUT_FIELDS.some((field) => field === change.field)),
      moved,
    };
  });
  const { result } = outcome;
  if (outcome.moved !== null) await deps.events.emitStatusChanged(outcome.moved);
  if (result.status !== 'updated' || !outcome.trackingInputsChanged) return result;
  await deps.events.emitTrackingInputsChanged({
    ticketId: result.ticket.id,
    ticketKey: result.ticket.key,
    actor,
    at: iso(deps, deps.clock.nowDate()),
  });
  const reread = await findTicketView(deps, deps.db, eq(tickets.id, result.ticket.id));
  return reread === null ? result : { ...result, ticket: reread };
}

function cleanedPatch(patch: TicketFieldsPatch): ColumnsPatch {
  const cleaned = normalizePatch(patch);
  if (cleaned.title !== undefined) cleaned.title = cleaned.title.trim();
  return cleaned;
}

export async function updateFields(
  deps: TicketDeps,
  input: { key: string; patch: TicketFieldsPatch; actor: TicketActor },
): Promise<UpdateFieldsResult> {
  const patch = cleanedPatch(input.patch);
  const { key, actor } = input;
  const result = await applyFields(deps, { key, actor, project: input.patch.project, patchOf: () => patch });
  if (result.status === 'too_many_labels') throw new Error('a field update met the label limit');
  return result;
}

export const LABEL_LIMIT = 50;

export type ChangeLabelsInput = { key: string; add: readonly string[]; remove: readonly string[]; actor: TicketActor };

export type ChangeLabelsResult =
  | Extract<UpdateFieldsResult, { status: 'updated' | 'unchanged' | 'not_found' }>
  | { status: 'too_many_labels' };

export type LabelledUpdateInput = ChangeLabelsInput & { patch: TicketFieldsPatch };

function changedLabels(stored: readonly string[], add: readonly string[], remove: readonly string[]): string[] {
  const off = new Set(normalizeLabels(remove));
  return normalizeLabels([...stored, ...add]).filter((label) => !off.has(label));
}

export async function updateFieldsAndLabels(
  deps: TicketDeps,
  input: LabelledUpdateInput,
): Promise<LabelledUpdateResult> {
  const patch = cleanedPatch(input.patch);
  return applyFields(deps, {
    key: input.key,
    actor: input.actor,
    project: input.patch.project,
    patchOf: (row) => {
      const labels = changedLabels(row.labels, input.add, input.remove);
      const full = labels.length > LABEL_LIMIT && labels.length > row.labels.length;
      return full ? 'too_many_labels' : { ...patch, labels };
    },
  });
}

export async function changeTicketLabels(deps: TicketDeps, input: ChangeLabelsInput): Promise<ChangeLabelsResult> {
  const result = await updateFieldsAndLabels(deps, { ...input, patch: {} });
  switch (result.status) {
    case 'updated':
    case 'unchanged':
    case 'not_found':
    case 'too_many_labels':
      return result;
    default:
      throw new Error(`a label change ended as ${result.status}`);
  }
}

export type SetAssigneesInput = { key: string; actor: TicketActor } & (
  | { assignees: readonly string[] }
  | { add: readonly string[]; remove: readonly string[] }
  | { add: readonly string[]; removeNamed: readonly string[] }
);

export type SetAssigneesResult =
  | { status: 'updated'; ticket: TicketView }
  | { status: 'unchanged'; ticket: TicketView }
  | { status: 'not_found' }
  | { status: 'assignee_invalid'; problems: AssigneeProblem[] };

function changedPeople(before: readonly string[], added: readonly string[], removed: readonly string[]): string[] {
  const off = new Set(removed);
  return [...before, ...added.filter((id) => !before.includes(id))].filter((id) => !off.has(id));
}

type PeopleRequest = { status: 'ok'; next: string[] } | { status: 'invalid'; problems: AssigneeProblem[] };

function inList(resolved: ResolvedAssignees, list: 'add' | 'remove'): AssigneeProblem[] {
  return resolved.status === 'invalid' ? resolved.problems.map((problem) => ({ ...problem, list })) : [];
}

async function requestedPeople(
  tx: DbExecutor,
  input: SetAssigneesInput,
  before: readonly string[],
): Promise<PeopleRequest> {
  if ('assignees' in input) {
    const whole = await resolveAssignees(tx, input.assignees);
    return whole.status === 'ok' ? { status: 'ok', next: whole.userIds } : whole;
  }
  const added = await resolveAssignees(tx, input.add);
  if ('remove' in input) {
    return added.status === 'ok' ? { status: 'ok', next: changedPeople(before, added.userIds, input.remove) } : added;
  }
  const addedIds = added.status === 'ok' ? added.userIds : [];
  const left = await resolveLeaving(tx, [...before, ...addedIds], input.removeNamed);
  if (added.status === 'ok' && left.status === 'ok') {
    return { status: 'ok', next: changedPeople(before, added.userIds, left.userIds) };
  }
  return { status: 'invalid', problems: [...inList(added, 'add'), ...inList(left, 'remove')] };
}

export async function setTicketAssignees(deps: TicketDeps, input: SetAssigneesInput): Promise<SetAssigneesResult> {
  const { actor } = input;
  return deps.db.transaction(async (tx): Promise<SetAssigneesResult> => {
    const row = await lockTicket(tx, input.key, deps.access);
    if (row === undefined) return { status: 'not_found' };
    const outbox = { db: tx, clock: deps.clock, ids: deps.ids };
    const members = await activeAssigneeRows(tx, row.id);
    const before = orderedIds(
      row.assigneeUserId,
      members.map((member) => member.userId),
    );
    const requested = await requestedPeople(tx, input, before);
    if (requested.status === 'invalid') return { status: 'assignee_invalid', problems: requested.problems };
    const { next } = requested;
    if (next.length > ASSIGNEE_LIMIT && !('assignees' in input)) {
      return { status: 'assignee_invalid', problems: [{ reason: 'too_many', index: ASSIGNEE_LIMIT }] };
    }
    if (sameOrder(before, next)) {
      const ticket = await findTicketView(deps, tx, eq(tickets.id, row.id));
      if (ticket === null) throw new Error('assigned ticket vanished inside its transaction');
      return { status: 'unchanged', ticket };
    }
    const now = deps.clock.nowDate();
    await placeAssignees(outbox, { ticketId: row.id, current: members, nextIds: next, actor, now });
    await tx
      .update(tickets)
      .set({ assigneeUserId: next[0] ?? null, updatedAt: now, updatedBy: actorLabel(actor) })
      .where(eq(tickets.id, row.id));
    await tx.insert(ticketHistory).values(
      buildTicketHistoryRow(deps, {
        ticketId: row.id,
        actor,
        change: { field: ASSIGNEES_FIELD, from: before, to: next },
        now,
      }),
    );
    const assigned = currentAssigneeIds(members, row.assigneeUserId);
    const added = next.filter((id) => !assigned.includes(id));
    await notifyAssigned(outbox, { ticketId: row.id, actor, added, now });
    const ticket = await findTicketView(deps, tx, eq(tickets.id, row.id));
    if (ticket === null) throw new Error('assigned ticket vanished inside its transaction');
    return { status: 'updated', ticket };
  });
}

export type MarkRegressionResult = { status: 'marked'; ticket: TicketView } | { status: 'not_found' };

export const REGRESSION_LABEL = 'regression';

export async function markRegression(
  deps: TicketDeps,
  input: { key: string; actor: TicketActor },
): Promise<MarkRegressionResult> {
  const { actor } = input;
  return deps.db.transaction(async (tx): Promise<MarkRegressionResult> => {
    const row = await lockTicket(tx, input.key, deps.access);
    if (row === undefined) return { status: 'not_found' };
    const now = deps.clock.nowDate();
    const labels = normalizeLabels([...row.labels, REGRESSION_LABEL]);
    const changes: HistoryChange[] = [];
    if (canonical(row.labels) !== canonical(labels)) changes.push({ field: 'labels', from: row.labels, to: labels });
    changes.push({ field: 'regressed_at', from: isoOrNull(deps, row.regressedAt), to: iso(deps, now) });
    await tx
      .update(tickets)
      .set({ labels, regressedAt: now, updatedAt: now, updatedBy: actorLabel(actor) })
      .where(eq(tickets.id, row.id));
    await tx
      .insert(ticketHistory)
      .values(changes.map((change) => buildTicketHistoryRow(deps, { ticketId: row.id, actor, change, now })));
    const ticket = await findTicketView(deps, tx, eq(tickets.id, row.id));
    if (ticket === null) throw new Error('regressed ticket vanished inside its transaction');
    return { status: 'marked', ticket };
  });
}

export type MoveTicketInput = {
  key: string;
  to: string;
  force: boolean;
  comment: string | null;
  commentBy?: TicketActor | undefined;
  actor: TicketActor;
  keepClosedAt?: boolean | undefined;
  closedOnly?: boolean | undefined;
  takeBack?: boolean | undefined;
  takeBackOnly?: boolean | undefined;
};

const CLOSED_AT_HISTORY_FIELD = 'closedAt';

async function takenBackMoveAt(
  tx: DbExecutor,
  ticketId: string,
  actor: TicketActor,
  move: { from: string; to: string },
): Promise<Date | null> {
  if (actor.kind !== 'user' || actor.userId === null) return null;
  const [last] = await tx
    .select({
      userId: ticketHistory.actorUserId,
      from: ticketHistory.fromValue,
      to: ticketHistory.toValue,
      at: ticketHistory.createdAt,
      stands: sql<boolean>`${stillCounts(tx)}`,
    })
    .from(ticketHistory)
    .where(and(eq(ticketHistory.ticketId, ticketId), eq(ticketHistory.field, 'status')))
    .orderBy(desc(ticketHistory.createdAt), desc(ticketHistory.id))
    .limit(1);
  const leads = last?.stands === true && last.userId === actor.userId && last.from === move.to && last.to === move.from;
  return leads ? last.at : null;
}

type HeldBefore = { statusSince: Date; closedAt: Date | null; releaseTracking: ReleaseTracking | null };

async function heldBefore(
  tx: DbExecutor,
  deps: Pick<TicketDeps, 'clock'>,
  ticket: TicketRow,
  movedAt: Date,
): Promise<HeldBefore> {
  const ofTicket = eq(ticketHistory.ticketId, ticket.id);
  const [entered] = await tx
    .select({ at: ticketHistory.createdAt })
    .from(ticketHistory)
    .where(and(ofTicket, eq(ticketHistory.field, 'status'), lt(ticketHistory.createdAt, movedAt), stillCounts(tx)))
    .orderBy(desc(ticketHistory.createdAt), desc(ticketHistory.id))
    .limit(1);
  const written = await tx
    .select({ field: ticketHistory.field, from: ticketHistory.fromValue })
    .from(ticketHistory)
    .where(and(ofTicket, eq(ticketHistory.createdAt, movedAt)));
  const was = (field: string) => written.find((row) => row.field === field)?.from;
  const closedAt = was(CLOSED_AT_HISTORY_FIELD);
  const trackedAs = was(RELEASE_TRACKING_HISTORY_FIELD);
  const tracking = releaseTrackingEnum.enumValues.find((value) => value === trackedAs);
  return {
    statusSince: entered?.at ?? ticket.createdAt,
    closedAt: typeof closedAt === 'string' ? deps.clock.toDate(deps.clock.parseIso(closedAt)) : null,
    releaseTracking: ticket.releaseTracking === 'tracked' ? (tracking ?? null) : null,
  };
}

export type MoveTicketResult =
  | {
      status: 'moved';
      ticket: TicketView;
      forced: boolean;
      comment: CommentView | null;
      event: StatusChangedEvent;
      trackingWas?: ReleaseTracking;
    }
  | { status: 'unchanged'; ticket: TicketView; comment: CommentView | null }
  | { status: 'not_found' }
  | { status: 'status_not_found' }
  | { status: 'nothing_to_take_back'; from: string }
  | { status: 'transition_not_allowed'; from: string; to: string; allowed: string[] }
  | { status: 'force_not_permitted' }
  | { status: 'not_release_tracked' }
  | { status: 'release_evidence_missing' };

function closedAtOnMove(input: { toDone: boolean; keep: boolean; current: Date | null; now: Date }): Date | null {
  if (!input.toDone) return null;
  if (input.keep && input.current !== null) return input.current;
  return input.now;
}

function commentChange(comment: CommentRow): HistoryChange {
  const to = { commentId: comment.id, kind: comment.kind };
  if (comment.kind === 'question') {
    const asked = comment.askedUserId ?? comment.authorUserId;
    return { field: QUESTION_HISTORY_FIELD, from: null, to: { ...to, for: asked } };
  }
  const answers = comment.answersCommentId === null ? {} : { answers: comment.answersCommentId };
  return { field: 'comment', from: null, to: { ...to, ...answers } };
}

type NewComment = {
  ticketId: string;
  body: string;
  kind: TicketCommentKind;
  actor: TicketActor;
  now: Date;
  askedUserId?: string | undefined;
  answersCommentId?: string | undefined;
};

async function insertComment(
  tx: DbExecutor,
  deps: Pick<TicketDeps, 'clock' | 'ids'>,
  input: NewComment,
): Promise<CommentRow> {
  const { actor, now } = input;
  const [comment] = await tx
    .insert(ticketComments)
    .values({
      id: deps.ids.generate(),
      ticketId: input.ticketId,
      authorKind: actor.kind,
      authorUserId: actor.userId,
      body: input.body,
      kind: input.kind,
      askedUserId: input.askedUserId ?? null,
      answersCommentId: input.answersCommentId ?? null,
      createdAt: now,
      createdBy: actorLabel(actor),
    })
    .returning();
  if (comment === undefined) throw new Error('comment insert returned no row');
  await tx
    .insert(ticketHistory)
    .values(buildTicketHistoryRow(deps, { ticketId: input.ticketId, actor, change: commentChange(comment), now }));
  return comment;
}

async function commentVias(
  db: DbExecutor,
  ticketId: string,
  commentIds?: readonly string[],
): Promise<Map<string, HistoryVia>> {
  const commentId = sql<string>`${ticketHistory.toValue} ->> 'commentId'`;
  const rows = await db
    .select({ commentId, via: ticketHistory.via })
    .from(ticketHistory)
    .where(
      and(
        eq(ticketHistory.ticketId, ticketId),
        inArray(ticketHistory.field, ['comment', QUESTION_HISTORY_FIELD]),
        commentIds === undefined ? undefined : inArray(commentId, [...commentIds]),
      ),
    );
  return new Map(rows.map((row) => [row.commentId, row.via]));
}

function commentView(
  deps: Pick<TicketDeps, 'clock'>,
  comment: CommentRow,
  handle: string | null,
  via: HistoryVia | null,
): CommentView {
  return {
    id: comment.id,
    body: comment.body,
    kind: comment.kind,
    ...(comment.answersCommentId === null ? {} : { answers: comment.answersCommentId }),
    author: { kind: comment.authorKind, userId: comment.authorUserId, handle },
    via,
    createdAt: iso(deps, comment.createdAt),
    editedAt: isoOrNull(deps, comment.updatedAt),
  };
}

async function toCommentView(
  deps: Pick<TicketDeps, 'clock'>,
  db: DbExecutor,
  comment: CommentRow,
): Promise<CommentView> {
  const [author] =
    comment.authorUserId === null
      ? []
      : await db.select({ handle: users.handle }).from(users).where(eq(users.id, comment.authorUserId)).limit(1);
  const vias = await commentVias(db, comment.ticketId, [comment.id]);
  return commentView(deps, comment, author?.handle ?? null, vias.get(comment.id) ?? null);
}

async function hasReleaseEvidence(
  tx: DeskTx,
  deps: Pick<TicketDeps, 'clock' | 'access'>,
  ticket: { id: string; projectId: string },
): Promise<boolean> {
  const environments = await listReleaseEnvironments(
    { db: tx, clock: deps.clock, access: deps.access },
    ticket.projectId,
  );
  const closing = environments.find((environment) => environment.enabled && environment.isClosing);
  if (closing === undefined) return false;
  const coverage = (await loadCoverage(tx, [ticket.id], 'history')).get(ticket.id);
  return coverage !== undefined && environmentCoverage(coverage, closing.id).complete;
}

export async function moveTicketInTx(
  tx: DeskTx,
  deps: Pick<TicketDeps, 'clock' | 'ids' | 'access'>,
  input: MoveTicketInput,
): Promise<MoveTicketResult> {
  const { actor } = input;
  await lockWorkflowShared(tx);
  const workflow = await loadWorkflow(tx);
  const to = workflow.statuses.find((status) => status.key === input.to);
  if (to !== undefined && hasResolvedRole(to)) await lockRulesShared(tx);
  const row = await lockTicket(tx, input.key, deps.access);
  if (row === undefined) return { status: 'not_found' };
  if (to === undefined) return { status: 'status_not_found' };
  const from = workflow.statuses.find((status) => status.id === row.statusId);
  if (from !== undefined && from.id === to.id) {
    const note = actor.kind === 'user' ? input.comment : null;
    const now = deps.clock.nowDate();
    const comment =
      note === null
        ? null
        : await insertComment(tx, deps, { ticketId: row.id, body: note, kind: 'comment', actor, now });
    if (comment !== null) {
      await tx
        .update(tickets)
        .set({ updatedAt: now, updatedBy: actorLabel(actor) })
        .where(eq(tickets.id, row.id));
    }
    const ticket = await findTicketView(deps, tx, eq(tickets.id, row.id));
    if (ticket === null) return { status: 'not_found' };
    return { status: 'unchanged', ticket, comment: comment === null ? null : await toCommentView(deps, tx, comment) };
  }
  const fromKey = from?.key ?? 'unknown';
  const movedAt =
    input.takeBack === true || input.takeBackOnly === true
      ? await takenBackMoveAt(tx, row.id, actor, { from: fromKey, to: to.key })
      : null;
  if (movedAt === null && input.takeBackOnly === true) return { status: 'nothing_to_take_back', from: fromKey };
  if (input.closedOnly === true && (from?.category !== 'done' || from.boardVisibility !== 'column')) {
    return { status: 'transition_not_allowed', from: fromKey, to: to.key, allowed: allowedTargets(workflow, fromKey) };
  }
  const check = canTransition(workflow.statuses, workflow.transitions, fromKey, to.key);
  const forced = !check.allowed;
  if (forced && !input.force) {
    return {
      status: 'transition_not_allowed',
      from: fromKey,
      to: to.key,
      allowed: allowedTargets(workflow, fromKey),
    };
  }
  if (forced && !actor.canForce) return { status: 'force_not_permitted' };

  let turnsTrackingOn = false;
  if (hasResolvedRole(to)) {
    const verdict = releaseTrackingOf(subjectOf(row), await loadTrackingRules(tx));
    if (!verdict.tracked) {
      if (actor.kind !== 'user') return { status: 'not_release_tracked' };
      turnsTrackingOn = true;
    }
  }
  if (to.lifecycleRole === 'released' && movedAt === null && !(await hasReleaseEvidence(tx, deps, row))) {
    return { status: 'release_evidence_missing' };
  }

  const before = movedAt === null ? null : await heldBefore(tx, deps, row, movedAt);
  const now = deps.clock.nowDate();
  const closedAt = closedAtOnMove({
    toDone: to.category === 'done',
    keep: before?.closedAt != null || input.keepClosedAt === true || (from !== undefined && isPuttingAway(from, to)),
    current: before?.closedAt ?? row.closedAt,
    now,
  });
  const releaseTracking = turnsTrackingOn ? ('tracked' as const) : (before?.releaseTracking ?? null);
  await tx
    .update(tickets)
    .set({
      statusId: to.id,
      statusSince: before?.statusSince ?? now,
      closedAt,
      ...(releaseTracking === null ? {} : { releaseTracking }),
      updatedAt: now,
      updatedBy: actorLabel(actor),
    })
    .where(eq(tickets.id, row.id));
  const changes: HistoryChange[] = [{ field: 'status', from: from?.key ?? null, to: to.key, forced }];
  if (movedAt !== null) changes.push({ field: TAKE_BACK_HISTORY_FIELD, from: fromKey, to: to.key });
  if (actor.kind === 'user' && row.closedAt !== null && row.closedAt.getTime() !== closedAt?.getTime()) {
    changes.push({ field: CLOSED_AT_HISTORY_FIELD, from: iso(deps, row.closedAt), to: isoOrNull(deps, closedAt) });
  }
  await tx
    .insert(ticketHistory)
    .values(changes.map((change) => buildTicketHistoryRow(deps, { ticketId: row.id, actor, change, now })));
  if (movedAt !== null) {
    const fixDeps = { db: tx, clock: deps.clock, ids: deps.ids };
    await restoreSupersededFixes(fixDeps, { ticketId: row.id, actor, movedAt, now });
    await dropSightingsSince(tx, { ticketId: row.id, since: movedAt, by: actorLabel(actor), now });
  }
  const by = input.commentBy ?? actor;
  const comment =
    input.comment === null
      ? null
      : await insertComment(tx, deps, { ticketId: row.id, body: input.comment, kind: 'comment', actor: by, now });
  if (releaseTracking !== null) {
    await tx.insert(ticketHistory).values(
      buildTicketHistoryRow(deps, {
        ticketId: row.id,
        actor,
        change: { field: RELEASE_TRACKING_HISTORY_FIELD, from: row.releaseTracking, to: releaseTracking },
        now,
      }),
    );
  }
  if (turnsTrackingOn) {
    await insertComment(tx, deps, {
      ticketId: row.id,
      body: `Moved to ${to.name}, so its release is followed.`,
      kind: 'comment',
      actor,
      now,
    });
  }
  const ticket = await findTicketView(deps, tx, eq(tickets.id, row.id));
  if (ticket === null) throw new Error('moved ticket vanished inside its transaction');
  const fromRef =
    from === undefined
      ? { id: row.statusId, key: fromKey, name: fromKey, category: to.category }
      : { id: from.id, key: from.key, name: from.name, category: from.category };
  const event: StatusChangedEvent = {
    ticketId: row.id,
    ticketKey: row.key,
    from: fromRef,
    to: { id: to.id, key: to.key, name: to.name, category: to.category },
    forced,
    actor,
    at: iso(deps, now),
    ...(movedAt === null ? {} : { takenBack: true }),
  };
  return {
    status: 'moved',
    ticket,
    forced,
    comment: comment === null ? null : await toCommentView(deps, tx, comment),
    event,
    ...(turnsTrackingOn ? { trackingWas: row.releaseTracking } : {}),
  };
}

async function notifyOfMove(
  tx: DeskTx,
  deps: Pick<TicketDeps, 'clock' | 'ids'>,
  actor: TicketActor,
  outcome: MoveTicketResult,
): Promise<void> {
  if (outcome.status !== 'moved' && outcome.status !== 'unchanged') return;
  const outbox = { db: tx, clock: deps.clock, ids: deps.ids };
  const ticketId = outcome.ticket.id;
  const now = deps.clock.nowDate();
  const commented: NotificationEvent[] = outcome.comment === null ? [] : [COMMENTED];
  const undone =
    outcome.status === 'moved' &&
    (await withdrawTakenBackMove(outbox, {
      ticketId,
      actor,
      from: outcome.event.from.key,
      to: outcome.event.to.key,
      now,
    }));
  const moved: NotificationEvent[] =
    outcome.status === 'moved' && !undone ? [{ kind: 'moved', statusName: outcome.event.to.name }] : [];
  await notifyInvolved(outbox, { ticketId, actor, events: [...commented, ...moved], now });
}

export async function moveTicket(deps: TicketDeps, input: MoveTicketInput): Promise<MoveTicketResult> {
  const result = await inRetriedTransaction(deps.db, async (tx) => {
    const outcome = await moveTicketInTx(tx, deps, input);
    await notifyOfMove(tx, deps, input.actor, outcome);
    return outcome;
  });
  if (result.status === 'moved') await deps.events.emitStatusChanged(result.event);
  return result;
}

export type AddCommentResult =
  | { status: 'created'; comment: CommentView; alreadyAnswered?: true }
  | { status: 'not_found' }
  | { status: 'question_not_found' };

export type AddCommentInput = {
  key: string;
  body: string;
  kind: Exclude<TicketCommentKind, 'question'>;
  actor: TicketActor;
  answers?: string | null | undefined;
};

export async function addComment(deps: TicketDeps, input: AddCommentInput): Promise<AddCommentResult> {
  const { actor } = input;
  return deps.db.transaction(async (tx): Promise<AddCommentResult> => {
    const row = await lockTicket(tx, input.key, deps.access);
    if (row === undefined) return { status: 'not_found' };
    const question =
      input.answers == null ? null : await questionToAnswer({ db: tx, access: deps.access }, row.id, input.answers);
    if (input.answers != null && question === null) return { status: 'question_not_found' };
    const now = deps.clock.nowDate();
    const comment = await insertComment(tx, deps, {
      ticketId: row.id,
      body: input.body,
      kind: input.kind,
      actor,
      now,
      answersCommentId: question?.id,
    });
    await tx
      .update(tickets)
      .set({ updatedAt: now, updatedBy: actorLabel(actor) })
      .where(eq(tickets.id, row.id));
    const outbox = { db: tx, clock: deps.clock, ids: deps.ids };
    const told = new Set<string>();
    if (question !== null && !question.answered) {
      await notifyAnswered(outbox, { ticketId: row.id, actor, askerUserId: question.askerUserId, now, once: told });
    }
    await notifyInvolved(outbox, { ticketId: row.id, actor, events: [COMMENTED], now, once: told });
    const view = await toCommentView(deps, tx, comment);
    return { status: 'created', comment: view, ...(question?.answered === true ? { alreadyAnswered: true } : {}) };
  });
}

export type AskPersonInput = { key: string; question: string; person: string | null; actor: TicketActor };

export type AskPersonDeps = TicketDeps & { accessOf: PersonAccess };

export type PersonRefusal = 'unknown' | 'ambiguous';

export type AskPersonResult =
  | { status: 'asked'; id: string; key: string; for: QuestionPerson | null; finished: boolean }
  | { status: 'not_found' }
  | { status: 'person_unknown'; reason: PersonRefusal }
  | { status: 'too_many_questions'; open: QuestionView[] };

async function personToAsk(
  tx: DbExecutor,
  deps: Pick<AskPersonDeps, 'accessOf'>,
  input: { selector: string; projectId: string },
): Promise<{ status: 'ok'; userId: string } | { status: 'person_unknown'; reason: PersonRefusal }> {
  const seeing: string[] = [];
  for (const named of await peopleNamed(tx, input.selector)) {
    if (canSee(await deps.accessOf(named), input.projectId)) seeing.push(named.userId);
  }
  const [only, another] = seeing;
  if (only === undefined) return { status: 'person_unknown', reason: 'unknown' };
  return another === undefined ? { status: 'ok', userId: only } : { status: 'person_unknown', reason: 'ambiguous' };
}

export async function askPerson(deps: AskPersonDeps, input: AskPersonInput): Promise<AskPersonResult> {
  const { actor } = input;
  const askerId = actor.userId;
  if (askerId === null) throw new Error('a question is asked for a person');
  return deps.db.transaction(async (tx): Promise<AskPersonResult> => {
    const row = await lockTicket(tx, input.key, deps.access);
    if (row === undefined) return { status: 'not_found' };
    const asked =
      input.person === null
        ? ({ status: 'ok', userId: askerId } as const)
        : await personToAsk(tx, deps, { selector: input.person, projectId: row.projectId });
    if (asked.status !== 'ok') return asked;
    const reads = { db: tx, clock: deps.clock, access: deps.access };
    const open = await unansweredQuestions(reads, row.id);
    if (open.length >= OPEN_QUESTION_LIMIT) return { status: 'too_many_questions', open };
    const now = deps.clock.nowDate();
    const comment = await insertComment(tx, deps, {
      ticketId: row.id,
      body: input.question,
      kind: 'question',
      actor,
      now,
      askedUserId: asked.userId,
    });
    await tx
      .update(tickets)
      .set({ updatedAt: now, updatedBy: actorLabel(actor) })
      .where(eq(tickets.id, row.id));
    const outbox = { db: tx, clock: deps.clock, ids: deps.ids };
    const told = new Set<string>();
    await notifyAsked(outbox, { ticketId: row.id, actor, askedUserId: asked.userId, now, once: told });
    await notifyInvolved(outbox, { ticketId: row.id, actor, events: [COMMENTED], now, once: told });
    const stored = (await unansweredQuestions(reads, row.id)).find((question) => question.id === comment.id);
    const [status] = await tx
      .select({ category: workflowStatuses.category })
      .from(workflowStatuses)
      .where(eq(workflowStatuses.id, row.statusId));
    return {
      status: 'asked',
      id: comment.id,
      key: row.key,
      for: stored?.for ?? null,
      finished: status?.category === 'done',
    };
  });
}

export type EditCommentInput = { key: string; commentId: string; body: string; actor: TicketActor };

export type EditCommentResult =
  | { status: 'edited'; comment: CommentView }
  | { status: 'unchanged'; comment: CommentView }
  | { status: 'not_found' }
  | { status: 'comment_not_found' }
  | { status: 'not_comment_author' }
  | { status: 'question_not_editable' }
  | { status: 'comment_has_reply' };

type CommentEditRefusal = 'comment_has_reply' | 'question_not_editable';

async function hasReplyByAnotherAuthor(tx: DbExecutor, comment: CommentRow, authorUserId: string): Promise<boolean> {
  const [reply] = await tx
    .select({ id: ticketComments.id })
    .from(ticketComments)
    .where(
      and(
        eq(ticketComments.ticketId, comment.ticketId),
        isNull(ticketComments.deletedAt),
        or(
          gt(ticketComments.createdAt, comment.createdAt),
          and(eq(ticketComments.createdAt, comment.createdAt), gt(ticketComments.id, comment.id)),
        ),
        or(ne(ticketComments.authorKind, 'user'), ne(ticketComments.authorUserId, authorUserId)),
      ),
    )
    .limit(1);
  return reply !== undefined;
}

async function commentEditRefusal(
  tx: DbExecutor,
  comment: CommentRow,
  authorUserId: string,
): Promise<CommentEditRefusal | null> {
  if (comment.kind === 'question') return 'question_not_editable';
  if (await hasReplyByAnotherAuthor(tx, comment, authorUserId)) return 'comment_has_reply';
  return null;
}

export async function editComment(deps: TicketDeps, input: EditCommentInput): Promise<EditCommentResult> {
  const { actor } = input;
  return deps.db.transaction(async (tx): Promise<EditCommentResult> => {
    const row = await lockTicket(tx, input.key, deps.access);
    if (row === undefined) return { status: 'not_found' };
    const [comment] = await tx
      .select()
      .from(ticketComments)
      .where(
        and(
          eq(ticketComments.id, input.commentId),
          eq(ticketComments.ticketId, row.id),
          isNull(ticketComments.deletedAt),
        ),
      )
      .limit(1);
    if (comment === undefined) return { status: 'comment_not_found' };
    const editorId = actor.kind === 'user' ? actor.userId : null;
    if (editorId === null || comment.authorKind !== 'user' || comment.authorUserId !== editorId) {
      return { status: 'not_comment_author' };
    }
    const refusal = await commentEditRefusal(tx, comment, editorId);
    if (refusal !== null) return { status: refusal };
    if (comment.body === input.body) return { status: 'unchanged', comment: await toCommentView(deps, tx, comment) };
    const now = deps.clock.nowDate();
    const [updated] = await tx
      .update(ticketComments)
      .set({ body: input.body, updatedAt: now, updatedBy: actorLabel(actor) })
      .where(eq(ticketComments.id, comment.id))
      .returning();
    if (updated === undefined) throw new Error('comment update returned no row');
    await tx.insert(ticketHistory).values(
      buildTicketHistoryRow(deps, {
        ticketId: row.id,
        actor,
        change: {
          field: 'comment_edited',
          from: { commentId: comment.id, body: comment.body },
          to: { commentId: comment.id },
        },
        now,
      }),
    );
    await tx
      .update(tickets)
      .set({ updatedAt: now, updatedBy: actorLabel(actor) })
      .where(eq(tickets.id, row.id));
    return { status: 'edited', comment: await toCommentView(deps, tx, updated) };
  });
}

export type AddLinkInput = {
  key: string;
  kind: TicketLinkKind;
  url: string;
  number: number | null;
  state: string | null;
  actor: TicketActor;
};

export type AddLinkResult =
  | { status: 'created'; link: LinkView }
  | { status: 'exists'; link: LinkView }
  | { status: 'not_found' }
  | { status: 'invalid_pull_url' }
  | { status: 'pull_number_mismatch'; urlNumber: number };

type LinkTarget =
  | { status: 'ok'; url: string; number: number | null }
  | { status: 'invalid_pull_url' }
  | { status: 'pull_number_mismatch'; urlNumber: number };

function linkTarget(input: Pick<AddLinkInput, 'kind' | 'url' | 'number'>): LinkTarget {
  if (input.kind !== 'pr') return { status: 'ok', url: input.url, number: input.number };
  const pull = parseGithubPullUrl(input.url);
  if (pull === null) return { status: 'invalid_pull_url' };
  if (input.number !== null && input.number !== pull.number) {
    return { status: 'pull_number_mismatch', urlNumber: pull.number };
  }
  return { status: 'ok', url: pull.url, number: pull.number };
}

function toLinkView(deps: Pick<TicketDeps, 'clock'>, row: typeof ticketLinks.$inferSelect): LinkView {
  return {
    id: row.id,
    kind: row.kind,
    url: row.url,
    number: row.number,
    state: row.state,
    createdAt: iso(deps, row.createdAt),
  };
}

async function presentLinkHeld(
  deps: Pick<TicketDeps, 'clock' | 'access'>,
  db: DbExecutor,
  row: typeof ticketLinks.$inferSelect,
): Promise<LinkView> {
  const told = await pullsTold({ db, access: deps.access });
  return { ...toLinkView(deps, row), state: linkStateTold(row, told) };
}

export async function addLink(deps: TicketDeps, input: AddLinkInput): Promise<AddLinkResult> {
  const { actor } = input;
  const target = linkTarget(input);
  if (target.status !== 'ok') return target;
  return deps.db.transaction(async (tx): Promise<AddLinkResult> => {
    const row = await lockTicket(tx, input.key, deps.access);
    if (row === undefined) return { status: 'not_found' };
    const sameUrl =
      input.kind === 'pr'
        ? sql`lower(${ticketLinks.url}) = ${target.url.toLowerCase()}`
        : eq(ticketLinks.url, target.url);
    const [present] = await tx
      .select()
      .from(ticketLinks)
      .where(and(eq(ticketLinks.ticketId, row.id), sameUrl))
      .limit(1);
    if (present !== undefined) return { status: 'exists', link: await presentLinkHeld(deps, tx, present) };
    const now = deps.clock.nowDate();
    const [inserted] = await tx
      .insert(ticketLinks)
      .values({
        id: deps.ids.generate(),
        ticketId: row.id,
        kind: input.kind,
        url: target.url,
        number: target.number,
        state: input.state,
        createdAt: now,
        createdBy: actorLabel(actor),
      })
      .onConflictDoNothing({ target: [ticketLinks.ticketId, ticketLinks.url] })
      .returning();
    if (inserted === undefined) {
      const [existing] = await tx
        .select()
        .from(ticketLinks)
        .where(and(eq(ticketLinks.ticketId, row.id), eq(ticketLinks.url, target.url)))
        .limit(1);
      if (existing === undefined) throw new Error('conflicting ticket link not found');
      return { status: 'exists', link: await presentLinkHeld(deps, tx, existing) };
    }
    await tx.insert(ticketHistory).values(
      buildTicketHistoryRow(deps, {
        ticketId: row.id,
        actor,
        change: { field: 'link', from: null, to: { kind: inserted.kind, url: inserted.url } },
        now,
      }),
    );
    await tx
      .update(tickets)
      .set({ updatedAt: now, updatedBy: actorLabel(actor) })
      .where(eq(tickets.id, row.id));
    return { status: 'created', link: toLinkView(deps, inserted) };
  });
}

const historyPeer = alias(tickets, 'history_peer');

export function shownHistory(db: DbExecutor, access: ProjectAccess): SQL | undefined {
  if (access.kind === 'all') return undefined;
  const peer = db
    .select({ id: historyPeer.id })
    .from(historyPeer)
    .where(
      and(
        sql`${historyPeer.key} = coalesce(${ticketHistory.toValue} ->> 'key', ${ticketHistory.fromValue} ->> 'key')`,
        visibleTickets(access, historyPeer),
      ),
    );
  return or(ne(ticketHistory.field, RELATION_HISTORY_FIELD), exists(peer));
}

function historyWithin(db: DbExecutor, access: ProjectAccess, ticketId: string): SQL | undefined {
  return and(eq(ticketHistory.ticketId, ticketId), shownHistory(db, access));
}

function namedTicket(value: JsonValue): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return typeof value.ticket === 'string' ? value.ticket : null;
}

export async function withoutHiddenNames<E extends HistoryView>(
  db: DbExecutor,
  access: ProjectAccess,
  entries: E[],
): Promise<E[]> {
  if (access.kind === 'all') return entries;
  const named = entries
    .filter((entry) => entry.field === CANONICAL_FIELD)
    .flatMap((entry) => [namedTicket(entry.from), namedTicket(entry.to)])
    .flatMap((key) => (key === null ? [] : [key]));
  const shownTickets = new Set(
    (
      await db
        .select({ key: tickets.key })
        .from(tickets)
        .where(and(inArray(tickets.key, named), visibleTickets(access)))
    ).map((row) => row.key),
  );
  const shownProjects = new Set(
    (await db.select({ key: projects.key }).from(projects).where(visibleProjects(access))).map((row) => row.key),
  );
  const project = (value: JsonValue): JsonValue =>
    typeof value === 'string' && shownProjects.has(value) ? value : null;
  const canonical = (value: JsonValue): JsonValue => {
    const key = namedTicket(value);
    if (key === null || shownTickets.has(key) || value === null || typeof value !== 'object') return value;
    return { ...value, ticket: null };
  };
  const told = await pullsTold({ db, access });
  return entries.map((entry) => {
    if (entry.field === PROJECT_HISTORY_FIELD) return { ...entry, from: project(entry.from), to: project(entry.to) };
    if (entry.field === CANONICAL_FIELD) return { ...entry, from: canonical(entry.from), to: canonical(entry.to) };
    return historyTold(entry, told);
  });
}

async function selectHistory(
  deps: Pick<TicketDeps, 'clock' | 'access'>,
  db: DbExecutor,
  ticketId: string,
  page: { limit: number; offset: number; newestFirst: boolean },
): Promise<HistoryView[]> {
  const order = page.newestFirst
    ? [desc(ticketHistory.createdAt), desc(ticketHistory.id)]
    : [asc(ticketHistory.createdAt), asc(ticketHistory.id)];
  const rows = await db
    .select({ entry: ticketHistory, handle: users.handle })
    .from(ticketHistory)
    .leftJoin(users, eq(users.id, ticketHistory.actorUserId))
    .where(historyWithin(db, deps.access, ticketId))
    .orderBy(...order)
    .limit(page.limit)
    .offset(page.offset);
  const views = rows.map(({ entry, handle }) => ({
    id: entry.id,
    field: entry.field,
    from: entry.fromValue ?? null,
    to: entry.toValue ?? null,
    via: entry.via,
    forced: entry.forced,
    actor: { kind: entry.actorKind, userId: entry.actorUserId, handle },
    createdAt: iso(deps, entry.createdAt),
  }));
  const shown = await githubTitlesUnderProfile(db, ticketId, page.newestFirst ? views.reverse() : views);
  return withoutHiddenNames(db, deps.access, shown);
}

export async function getTicketView(deps: TicketDeps, key: string): Promise<TicketView | null> {
  if (!TICKET_KEY_PATTERN.test(key)) return null;
  return findTicketView(deps, deps.db, ticketKeyCondition(key));
}

export type TicketWithLinks = TicketView & { links: TicketLinkView[] };

export async function getTicketWithLinks(deps: TicketDeps, key: string): Promise<TicketWithLinks | null> {
  const ticket = await getTicketView(deps, key);
  if (ticket === null) return null;
  const linkRows = await deps.db
    .select()
    .from(ticketLinks)
    .where(and(eq(ticketLinks.ticketId, ticket.id), isNull(ticketLinks.deletedAt)))
    .orderBy(asc(ticketLinks.createdAt), asc(ticketLinks.id));
  const pulls = await loadLinkedPulls(
    deps,
    linkRows.filter((row) => row.kind === 'pr').map((row) => row.url),
    await privacyOfTicket(deps.db, deps.access, { id: ticket.id }),
  );
  const told = await pullsTold(deps);
  return {
    ...ticket,
    links: linkRows.map((row) => {
      const link = toLinkView(deps, row);
      const pull = row.kind === 'pr' ? pulls.get(row.url) : undefined;
      return {
        ...link,
        state: linkStateTold(row, told) ?? pull?.state ?? null,
        title: pull?.title ?? null,
        author: pull?.author ?? null,
        evidence: pull?.evidence ?? null,
      };
    }),
  };
}

export type CommentWindow = { comments: CommentView[]; omitted: number };

export async function selectCommentWindow(
  deps: Pick<TicketDeps, 'clock'>,
  db: DbExecutor,
  ticketId: string,
  window: { after: Temporal.Instant | null; limit: number },
): Promise<CommentWindow> {
  const matching = and(
    eq(ticketComments.ticketId, ticketId),
    isNull(ticketComments.deletedAt),
    window.after === null ? undefined : gt(ticketComments.createdAt, deps.clock.toDate(window.after)),
  );
  const [total] = await db.select({ n: count() }).from(ticketComments).where(matching);
  const rows = await db
    .select({ comment: ticketComments, handle: users.handle })
    .from(ticketComments)
    .leftJoin(users, eq(users.id, ticketComments.authorUserId))
    .where(matching)
    .orderBy(desc(ticketComments.createdAt), desc(ticketComments.id))
    .limit(window.limit);
  const vias = await commentVias(
    db,
    ticketId,
    rows.map(({ comment }) => comment.id),
  );
  const comments = rows
    .reverse()
    .map(({ comment, handle }) => commentView(deps, comment, handle, vias.get(comment.id) ?? null));
  return { comments, omitted: Math.max((total?.n ?? 0) - comments.length, 0) };
}

export async function getTicket(deps: TicketDeps, key: string): Promise<TicketDetail | null> {
  const ticket = await getTicketWithLinks(deps, key);
  if (ticket === null) return null;
  const commentRows = await deps.db
    .select({ comment: ticketComments, handle: users.handle })
    .from(ticketComments)
    .leftJoin(users, eq(users.id, ticketComments.authorUserId))
    .where(and(eq(ticketComments.ticketId, ticket.id), isNull(ticketComments.deletedAt)))
    .orderBy(asc(ticketComments.createdAt), asc(ticketComments.id));
  const history = await selectHistory(deps, deps.db, ticket.id, { limit: HISTORY_TAIL, offset: 0, newestFirst: true });
  const vias = await commentVias(deps.db, ticket.id);
  const relations = await loadTicketRelations(deps.db, ticket.id, deps.access);
  const questions = await loadTicketQuestions(deps, ticket.id);
  const activity =
    ticket.fingerprintId === null
      ? null
      : await loadTicketActivity(deps, {
          fingerprintId: ticket.fingerprintId,
          projectId: await projectIdOfTicket(deps.db, ticket.id),
        });
  const analysis = ticket.triageModel === null ? null : await loadTicketAnalysis(deps, ticket.id);
  return {
    ...ticket,
    comments: commentRows.map(({ comment, handle }) =>
      commentView(deps, comment, handle, vias.get(comment.id) ?? null),
    ),
    history,
    relations,
    activity,
    analysis,
    questions,
  };
}

export async function findTicketId(deps: Pick<TicketDeps, 'db' | 'access'>, key: string): Promise<string | null> {
  if (!TICKET_KEY_PATTERN.test(key)) return null;
  const [row] = await deps.db
    .select({ id: tickets.id })
    .from(tickets)
    .where(and(ticketKeyCondition(key), isNull(tickets.deletedAt), visibleTickets(deps.access)))
    .limit(1);
  return row?.id ?? null;
}

export async function getTicketHistory(
  deps: TicketDeps,
  key: string,
  page: { limit: number; offset: number },
): Promise<HistoryView[] | null> {
  const ticketId = await findTicketId(deps, key);
  if (ticketId === null) return null;
  return selectHistory(deps, deps.db, ticketId, { ...page, newestFirst: false });
}

export type HistoryPage = { history: HistoryView[]; total: number };

export async function getTicketHistoryPage(
  deps: TicketDeps,
  key: string,
  page: { limit: number; offset: number },
): Promise<HistoryPage | null> {
  const ticketId = await findTicketId(deps, key);
  if (ticketId === null) return null;
  const history = await selectHistory(deps, deps.db, ticketId, { ...page, newestFirst: false });
  const [total] = await deps.db
    .select({ n: count() })
    .from(ticketHistory)
    .where(historyWithin(deps.db, deps.access, ticketId));
  return { history, total: total?.n ?? 0 };
}

export const TICKET_SORT_FIELDS = ['created', 'updated', 'key', 'severity', 'priority', 'status', 'relevance'] as const;
export type TicketSortField = (typeof TICKET_SORT_FIELDS)[number];
export const MAX_TICKET_PAGE = 200;

export const TICKET_STATES = ['open', 'closed', 'all'] as const;
export type TicketState = (typeof TICKET_STATES)[number];

const PLACEHOLDER_TITLE_PATTERN = /^(?:GitHub issue|Issue) #\d+$/;
const PLACEHOLDER_NUMBER_SUFFIX = / #\d+$/;

export function titleWithoutIssueNumber(title: string): string {
  return PLACEHOLDER_TITLE_PATTERN.test(title) ? title.replace(PLACEHOLDER_NUMBER_SUFFIX, '') : title;
}

export function searchedTitle(githubVisible: boolean): SQL {
  if (githubVisible) return sql`${tickets.title}`;
  return sql`case when ${tickets.title} ~ ${PLACEHOLDER_TITLE_PATTERN.source} then regexp_replace(${tickets.title}, ${PLACEHOLDER_NUMBER_SUFFIX.source}, '') else ${tickets.title} end`;
}

export type ProjectPlace = { project: string; value: string };

export type TicketListQuery = {
  githubVisible?: boolean | undefined;
  statuses?: string[] | undefined;
  severities?: TicketSeverity[] | undefined;
  priorities?: TicketPriority[] | undefined;
  assigneeUserId?: string | null | undefined;
  environment?: string | undefined;
  label?: string | undefined;
  state?: TicketState | undefined;
  text?: string | undefined;
  updatedSince?: Temporal.Instant | undefined;
  fingerprintId?: string | undefined;
  source?: TicketSource | undefined;
  repo?: string | undefined;
  project?: string | undefined;
  createdByUserId?: string | undefined;
  authorUserId?: string | undefined;
  excludeAssigneeUserId?: string | undefined;
  releaseTracked?: boolean | undefined;
  muted?: boolean | undefined;
  type?: TicketType | undefined;
  unassignedOpen?: boolean | undefined;
  places?: readonly ProjectPlace[] | undefined;
  boardVisibility?: BoardVisibility | undefined;
  boardView?: boolean | undefined;
  closedOnBoard?: boolean | undefined;
  bodyMatches?: readonly BodySearchHit[] | undefined;
  githubBodies?: boolean | undefined;
  sort: TicketSortField;
  direction: 'asc' | 'desc';
  limit: number;
  offset: number;
};

export type TicketListResult = {
  tickets: TicketListItem[];
  total: number;
  limit: number;
  offset: number;
  statusTotals?: Record<string, number>;
};

export type TicketSearchResult = TicketListResult & { githubBodySearch: BodySearchCoverage | null };

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

function resolvedStatus(): SQL {
  return sql`(${eq(workflowStatuses.category, 'done')} or ${and(
    isNotNull(workflowStatuses.lifecycleRole),
    inArray(workflowStatuses.lifecycleRole, [...RESOLVED_LIFECYCLE_ROLES]),
  )})`;
}

function closedStillOnBoard(): SQL {
  return sql`(${and(
    eq(workflowStatuses.category, 'done'),
    eq(workflowStatuses.boardVisibility, 'column'),
    isNull(tickets.canonicalTicketId),
  )})`;
}

export function carriesListFacts(query: TicketListQuery): boolean {
  return query.boardView === true || query.boardVisibility === 'archive' || query.closedOnBoard === true;
}

function holdsIgnoringCase(column: PgColumn, value: string): SQL {
  return sql`exists (select 1 from unnest(${column}) as entry(value) where lower(entry.value) = lower(${value}))`;
}

function inProject(key: string): SQL {
  return sql`${tickets.projectId} in (select ${projects.id} from ${projects} where ${projects.key} = ${key} and ${projects.deletedAt} is null)`;
}

export function hasAssignee(userId?: string): SQL {
  const member = userId === undefined ? sql`` : sql` and ${ticketAssignees.userId} = ${userId}`;
  return sql`exists (select 1 from ${ticketAssignees} where ${ticketAssignees.ticketId} = ${tickets.id} and ${ticketAssignees.deletedAt} is null${member})`;
}

export function mutedError(): SQL {
  return sql`exists (select 1 from ${fingerprints} where ${fingerprints.id} = ${tickets.fingerprintId} and ${fingerprints.muted})`;
}

function liveMirrorLink(): SQL[] {
  return [
    eq(tickets.source, 'github'),
    isNull(tickets.canonicalTicketId),
    isNotNull(tickets.githubRepo),
    isNotNull(tickets.githubIssueNumber),
    eq(issuePublications.ticketId, tickets.id),
    isNull(issuePublications.deletedAt),
    isNull(issuePublications.lastError),
  ];
}

function hasBodyMatch(hits: readonly BodySearchHit[]): SQL {
  const rows = sql.join(
    hits.map((hit) => sql`(${hit.repo.toLowerCase()}::text, ${hit.number}::int, ${hit.nodeId}::text)`),
    sql`, `,
  );
  return sql`exists (select 1 from ${issuePublications} inner join (values ${rows}) as hit(repo, issue_number, node_id) on hit.repo = lower(${tickets.githubRepo}) and hit.issue_number = ${tickets.githubIssueNumber} where ${and(...liveMirrorLink())} and ${issuePublications.issueNodeId} = hit.node_id)`;
}

function seenIn(environment: string, places: readonly ProjectPlace[]): SQL | undefined {
  const elsewhere = places.map((place) =>
    and(inProject(place.project), holdsIgnoringCase(tickets.environments, place.value)),
  );
  return or(holdsIgnoringCase(tickets.environments, environment), ...elsewhere);
}

export function listFilters(
  deps: Pick<TicketDeps, 'clock' | 'access'>,
  query: TicketListQuery,
  rules: readonly TrackingRule[],
): SQL | undefined {
  const filters: (SQL | undefined)[] = [isNull(tickets.deletedAt), visibleTickets(deps.access)];
  if (query.statuses !== undefined && query.statuses.length > 0) {
    filters.push(inArray(workflowStatuses.key, query.statuses));
  }
  if (query.severities !== undefined && query.severities.length > 0) {
    filters.push(inArray(tickets.severity, query.severities));
  }
  if (query.priorities !== undefined && query.priorities.length > 0) {
    filters.push(inArray(tickets.priority, query.priorities));
  }
  if (query.assigneeUserId === null) filters.push(sql`not ${hasAssignee()}`);
  if (typeof query.assigneeUserId === 'string') filters.push(hasAssignee(query.assigneeUserId));
  if (query.excludeAssigneeUserId !== undefined) filters.push(sql`not ${hasAssignee(query.excludeAssigneeUserId)}`);
  if (query.createdByUserId !== undefined) filters.push(eq(tickets.createdBy, query.createdByUserId));
  if (query.authorUserId !== undefined) filters.push(filedBy(query.authorUserId));
  if (query.environment !== undefined) filters.push(seenIn(query.environment, query.places ?? []));
  if (query.label !== undefined) {
    const githubLabel = query.boardView === true ? undefined : holdsIgnoringCase(tickets.githubLabels, query.label);
    filters.push(or(holdsIgnoringCase(tickets.labels, query.label), githubLabel));
  }
  if (query.state === 'open') filters.push(not(resolvedStatus()));
  if (query.state === 'closed') filters.push(resolvedStatus());
  if (query.fingerprintId !== undefined) filters.push(eq(tickets.fingerprintId, query.fingerprintId));
  if (query.muted !== undefined) filters.push(query.muted ? mutedError() : not(mutedError()));
  if (query.source !== undefined) filters.push(eq(tickets.source, query.source));
  if (query.type !== undefined) filters.push(eq(tickets.type, query.type));
  if (query.unassignedOpen === true) filters.push(sql`not ${hasAssignee()}`, ne(workflowStatuses.category, 'done'));
  if (query.repo !== undefined) filters.push(sql`lower(${tickets.githubRepo}) = ${query.repo.toLowerCase()}`);
  if (query.project !== undefined) filters.push(inProject(query.project));
  if (query.releaseTracked !== undefined) {
    filters.push(query.releaseTracked ? trackedCondition(rules) : untrackedCondition(rules));
  }
  if (query.boardVisibility !== undefined) filters.push(eq(workflowStatuses.boardVisibility, query.boardVisibility));
  if (query.closedOnBoard !== undefined) {
    filters.push(query.closedOnBoard ? closedStillOnBoard() : not(closedStillOnBoard()));
  }
  if (query.updatedSince !== undefined) {
    const since = deps.clock.toDate(query.updatedSince);
    filters.push(or(gte(tickets.updatedAt, since), and(isNull(tickets.updatedAt), gte(tickets.createdAt, since))));
  }
  return and(...filters);
}

const CHANGED_AT = sql`coalesce(${tickets.updatedAt}, ${tickets.createdAt})`;

function sortColumns(query: TicketListQuery): SQL[] {
  const direction = query.direction === 'asc' ? sql`asc` : sql`desc`;
  const age = [sql`${tickets.createdAt} ${direction}`, sql`${tickets.id} ${direction}`];
  if (query.sort === 'key') return [...ticketKeyOrder(tickets, direction), ...age];
  const column = {
    created: sql`${tickets.createdAt}`,
    updated: CHANGED_AT,
    severity: sql`${tickets.severity}`,
    priority: sql`${tickets.priority}`,
    status: sql`${workflowStatuses.position}`,
    relevance: CHANGED_AT,
  }[query.sort];
  return [sql`${column} ${direction} nulls last`, ...age];
}

function orderOfSearch(query: TicketListQuery, search: TextSearch): SQL[] {
  if (query.sort !== 'relevance') return sortColumns(query);
  return [asc(search.rank), desc(CHANGED_AT), desc(tickets.createdAt), desc(tickets.id)];
}

export type TicketViewPage = {
  views: TicketView[];
  statusTimes: ReadonlyMap<string, Date>;
  total: number;
  limit: number;
  offset: number;
  statusTotals?: Record<string, number>;
};

type PageBounds = { limit: number; offset: number };

async function countsOfStatuses(deps: TicketDeps, where: SQL | undefined) {
  const rows = await deps.db
    .select({
      status: workflowStatuses.key,
      all: count(),
      alone: sql<number>`count(*) filter (where ${isNull(tickets.canonicalTicketId)})`.mapWith(Number),
    })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(where)
    .groupBy(workflowStatuses.key);
  return {
    total: rows.reduce((sum, row) => sum + row.all, 0),
    statusTotals: Object.fromEntries(rows.flatMap((row) => (row.alone === 0 ? [] : [[row.status, row.alone]]))),
  };
}

async function countOfTickets(deps: TicketDeps, where: SQL | undefined) {
  const [counted] = await deps.db
    .select({ n: count() })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(where);
  return { total: counted?.n ?? 0 };
}

async function rowsListed(deps: TicketDeps, query: TicketListQuery, where: SQL | undefined, bounds: PageBounds) {
  const [rows, counts] = await Promise.all([
    ticketQuery(deps.db, deps.access)
      .where(where)
      .orderBy(...sortColumns(query))
      .limit(bounds.limit)
      .offset(bounds.offset),
    query.boardView === true ? countsOfStatuses(deps, where) : countOfTickets(deps, where),
  ]);
  return { rows, ...counts };
}

async function idsFound(
  deps: TicketDeps,
  query: TicketListQuery,
  search: TextSearch,
  filtered: SQL | undefined,
  bounds: PageBounds,
) {
  const bodyMatch =
    query.bodyMatches === undefined || query.bodyMatches.length === 0 ? undefined : hasBodyMatch(query.bodyMatches);
  const where = and(filtered, or(search.matches, bodyMatch));
  const ofFingerprint = and(eq(fingerprints.id, tickets.fingerprintId), visibleRecords(deps.access, fingerprints));
  return deps.db.transaction(async (tx) => {
    const found = await tx
      .select({ id: tickets.id, total: sql<number>`count(*) over()`.mapWith(Number) })
      .from(tickets)
      .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
      .leftJoin(fingerprints, ofFingerprint)
      .innerJoinLateral(search.join, sql`true`)
      .where(where)
      .orderBy(...orderOfSearch(query, search))
      .limit(bounds.limit)
      .offset(bounds.offset);
    const ids = found.map((row) => row.id);
    if (found.length > 0 || bounds.offset === 0) return { ids, total: found[0]?.total ?? 0 };
    const [counted] = await tx
      .select({ n: count() })
      .from(tickets)
      .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
      .leftJoin(fingerprints, ofFingerprint)
      .innerJoinLateral(search.join, sql`true`)
      .where(where);
    return { ids, total: counted?.n ?? 0 };
  });
}

async function rowsFound(
  deps: TicketDeps,
  query: TicketListQuery,
  search: TextSearch,
  filtered: SQL | undefined,
  bounds: PageBounds,
) {
  const { ids, total } = await idsFound(deps, query, search, filtered, bounds);
  if (ids.length === 0) return { rows: [], total };
  const rows = await ticketQuery(deps.db, deps.access).where(inArray(tickets.id, ids));
  const place = new Map(ids.map((id, index) => [id, index]));
  return {
    rows: rows.sort((left, right) => (place.get(left.ticket.id) ?? 0) - (place.get(right.ticket.id) ?? 0)),
    total,
  };
}

export async function pageTicketViews(deps: TicketDeps, query: TicketListQuery): Promise<TicketViewPage> {
  const limit = Math.min(Math.max(Math.trunc(query.limit), 1), MAX_TICKET_PAGE);
  const offset = Math.max(Math.trunc(query.offset), 0);
  const rules = await loadTrackingRules(deps.db);
  const filtered = listFilters(deps, query, rules);
  const githubVisible = query.githubVisible === true;
  const search =
    query.text === undefined
      ? null
      : await textSearch(deps.db, query.text, { title: searchedTitle(githubVisible), githubVisible });
  const bounds = { limit, offset };
  const found =
    search === null
      ? await rowsListed(deps, query, filtered, bounds)
      : await rowsFound(deps, query, search, filtered, bounds);
  const { rows, ...counts } = found;
  const views = await toTicketViews(deps, deps.db, rows, rules);
  const statusTimes = new Map(rows.map((row) => [row.ticket.id, row.ticket.statusSince]));
  return { views, statusTimes, limit, offset, ...counts };
}

const SAID_NOTHING = sql<boolean>`${ticketHistory.via} = 'mcp' and ${ticketHistory.actorKind} = 'user' and not exists (
  select 1 from ${ticketComments} where ${ticketComments.ticketId} = ${ticketHistory.ticketId}
    and ${ticketComments.authorUserId} = ${ticketHistory.actorUserId} and ${ticketComments.deletedAt} is null
    and ${ticketComments.createdAt} between ${ticketHistory.createdAt} - interval '2 hours'
      and ${ticketHistory.createdAt} + interval '2 hours')`;

export async function closingChanges(db: DbExecutor, views: readonly TicketView[]): Promise<Map<string, ClosedBy>> {
  const closed = views.filter((view) => view.closedAt !== null).map((view) => view.id);
  if (closed.length === 0) return new Map();
  const rows = await db
    .selectDistinctOn([ticketHistory.ticketId], {
      ticketId: ticketHistory.ticketId,
      kind: ticketHistory.actorKind,
      handle: users.handle,
      via: ticketHistory.via,
      silent: SAID_NOTHING,
    })
    .from(ticketHistory)
    .leftJoin(users, eq(users.id, ticketHistory.actorUserId))
    .where(
      and(
        inArray(ticketHistory.ticketId, closed),
        eq(ticketHistory.field, 'status'),
        notPuttingAway(),
        stillCounts(db),
      ),
    )
    .orderBy(ticketHistory.ticketId, desc(ticketHistory.createdAt), desc(ticketHistory.id));
  return new Map(
    rows.map(({ ticketId, silent, ...closedBy }) => [
      ticketId,
      silent ? { ...closedBy, withoutComment: true as const } : closedBy,
    ]),
  );
}

export async function listTickets(deps: TicketDeps, query: TicketListQuery): Promise<TicketListResult> {
  const { views, statusTimes, limit, offset, ...counts } = await pageTicketViews(deps, query);
  const facts = carriesListFacts(query);
  const [pullOf, closers] = await Promise.all([
    loadRowPulls(
      deps,
      views.map((view) => view.id),
    ),
    facts ? closingChanges(deps.db, views) : new Map<string, ClosedBy>(),
  ]);
  return {
    tickets: views.map((view) => {
      const closedBy = closers.get(view.id);
      const since = statusTimes.get(view.id);
      return {
        ...view,
        ...pullOf(view.id),
        ...(closedBy === undefined ? {} : { closedBy }),
        ...(facts && since !== undefined ? { statusSince: iso(deps, since) } : {}),
      };
    }),
    ...counts,
    limit,
    offset,
  };
}

async function mirrorRepos(deps: TicketDeps, query: TicketListQuery): Promise<string[]> {
  const rules = await loadTrackingRules(deps.db);
  const where = and(
    listFilters(deps, { ...query, text: undefined, bodyMatches: undefined }, rules),
    ...liveMirrorLink(),
  );
  const rows = await deps.db
    .selectDistinct({ repo: sql<string>`lower(${tickets.githubRepo})` })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .innerJoin(issuePublications, eq(issuePublications.ticketId, tickets.id))
    .where(where);
  const unread = new Set(await listReposWithoutIssues(deps.db, SYSTEM_ACCESS));
  const visible = await repoVisibility(deps.db, deps.access);
  return rows.map((row) => row.repo).filter((repo) => visible(repo) && !unread.has(repo));
}

export async function searchTickets(deps: TicketDeps, query: TicketListQuery): Promise<TicketSearchResult> {
  const text = query.text ?? '';
  const bodySearch = deps.bodySearch;
  const searchesBodies =
    bodySearch !== undefined &&
    query.githubVisible === true &&
    query.githubBodies !== false &&
    queryWords(text).length > 0 &&
    (query.source === undefined || query.source === 'github');
  if (!searchesBodies) return { ...(await listTickets(deps, query)), githubBodySearch: null };
  const repos = await mirrorRepos(deps, query);
  if (repos.length === 0) return { ...(await listTickets(deps, query)), githubBodySearch: 'complete' };
  const found = await bodySearch.search({ text, repos });
  const result = await listTickets(deps, { ...query, bodyMatches: found.hits });
  return { ...result, githubBodySearch: found.coverage };
}
