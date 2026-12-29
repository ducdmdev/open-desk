import type { CommentAuthorKind } from '@desk/database/schemas/ticket-comments.ts';
import type { JsonValue } from '@desk/database/schemas/ticket-history.ts';
import { users } from '@desk/database/schemas/users.ts';
import type { Principal } from '@desk/domain/auth.ts';
import { CANONICAL_FIELD } from '@desk/domain/canonical-tickets.ts';
import { FINGERPRINT_MUTED_FIELD } from '@desk/domain/fingerprints.ts';
import type { ImplementationBrief } from '@desk/domain/implementation-brief.ts';
import { MIRROR_LINK_FIELD } from '@desk/domain/issue-mirror.ts';
import type { MyQueue, QueueList, QueueTicket } from '@desk/domain/my-queue.ts';
import type { NotificationPage } from '@desk/domain/notifications.ts';
import type { MovePreview } from '@desk/domain/project-move.ts';
import { PROJECT_HISTORY_FIELD } from '@desk/domain/projects.ts';
import { PR_LINK_STATE_FIELD } from '@desk/domain/pull-evidence.ts';
import { QUESTION_HISTORY_FIELD } from '@desk/domain/questions.ts';
import { ENVIRONMENT_STATE_HISTORY_FIELD, RELEASE_COMPLETED_FIELD } from '@desk/domain/release-rollout.ts';
import { RELEASE_CLOSE_FIELD, RELEASE_TRACKING_CLOSE_FIELD } from '@desk/domain/release-tracking-close.ts';
import { TAKE_BACK_HISTORY_FIELD } from '@desk/domain/take-back.ts';
import { ASSIGNEES_FIELD } from '@desk/domain/ticket-assignees.ts';
import { ATTACHMENT_ADDED_FIELD, ATTACHMENT_REMOVED_FIELD } from '@desk/domain/ticket-attachments.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import {
  FIX_COVERAGE_HISTORY_FIELD,
  FIX_REQUIRED_HISTORY_FIELD,
  FIXES_HISTORY_FIELD,
  RELEASE_REGRESSION_HISTORY_FIELD,
} from '@desk/domain/ticket-fixes.ts';
import type { TicketLifecycleView } from '@desk/domain/ticket-lifecycle.ts';
import { RELATION_HISTORY_FIELD, type RelationPeer, type TicketRelations } from '@desk/domain/ticket-relations.ts';
import {
  type CommentView,
  type HistoryView,
  type LinkView,
  PATCHABLE_FIELDS,
  type TicketDetail,
  type TicketView,
  titleWithoutIssueNumber,
} from '@desk/domain/tickets.ts';
import type { WorkContext } from '@desk/domain/work-context.ts';
import { and, eq, isNull } from 'drizzle-orm';

export async function githubDetailsVisible(deps: { db: DbExecutor }, principal: Principal): Promise<boolean> {
  const [row] = await deps.db
    .select({ internalTeam: users.internalTeam })
    .from(users)
    .where(and(eq(users.id, principal.userId), eq(users.disabled, false), isNull(users.deletedAt)))
    .limit(1);
  return row?.internalTeam === true;
}

export const GITHUB_HIDDEN_WHY =
  'this account does not see GitHub links. An admin of this desk can change that in Settings › People.';

export type HiddenLinks = { count: number; why: string };

type WithHidden<T> = T & { hiddenLinks?: HiddenLinks };

function saying<T extends object>(answer: T, count: number): WithHidden<T> {
  const hidden: { hiddenLinks?: HiddenLinks } = count === 0 ? {} : { hiddenLinks: { count, why: GITHUB_HIDDEN_WHY } };
  return { ...answer, ...hidden };
}

type PresentedBrief = WithHidden<ImplementationBrief> & { workContext: WithHidden<WorkContext> };

const GITHUB_REFERENCE = /(?:https?:\/\/)?(?:[\w-]+\.)*github\.com\/\S+|(?:[\w.-]+\/[\w.-]+)?#\d+/gi;
const TYPED_AUTHORS: ReadonlySet<CommentAuthorKind> = new Set(['user', 'agent']);

function leadsAwayFromGithub(url: JsonValue | undefined): boolean {
  if (typeof url !== 'string' || !URL.canParse(url)) return false;
  const host = new URL(url).hostname.replace(/\.$/, '');
  return host !== 'github.com' && !host.endsWith('.github.com');
}

function showsAddress(kind: JsonValue | undefined, url: JsonValue | undefined): boolean {
  return kind === 'trace' && leadsAwayFromGithub(url);
}

export function presentCommentText(authorKind: CommentAuthorKind, body: string, visible: boolean): string {
  return visible || TYPED_AUTHORS.has(authorKind) ? body : body.replace(GITHUB_REFERENCE, '(hidden)');
}

function presentComment(comment: CommentView): CommentView {
  return { ...comment, body: presentCommentText(comment.author.kind, comment.body, false) };
}

type Redaction = (value: JsonValue) => JsonValue;

function isRecord(value: JsonValue): value is { [key: string]: JsonValue } {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function only(keys: readonly string[]): Redaction {
  return (value) =>
    isRecord(value) ? Object.fromEntries(Object.entries(value).filter(([key]) => keys.includes(key))) : null;
}

const linkEntry: Redaction = (value) =>
  only(isRecord(value) && showsAddress(value.kind, value.url) ? ['kind', 'url', 'state'] : ['kind', 'state'])(value);

const liveFixCount: Redaction = (value) => {
  if (!isRecord(value) || !Array.isArray(value.live)) return null;
  const kept = Object.entries(value).filter(([key]) => key === 'reason' || key === 'undoes');
  return { ...Object.fromEntries(kept), live: value.live.length };
};

const attachmentEntry: Redaction = only(['id', 'contentType', 'sizeBytes']);

const titleEntry: Redaction = (value) => (typeof value === 'string' ? titleWithoutIssueNumber(value) : null);

function createdEntry(value: JsonValue): JsonValue {
  const kept = only(['status', 'title'])(value);
  return isRecord(kept) && typeof kept.title === 'string'
    ? { ...kept, title: titleWithoutIssueNumber(kept.title) }
    : kept;
}

export const OPEN_HISTORY_FIELDS: ReadonlySet<string> = new Set([
  'status',
  TAKE_BACK_HISTORY_FIELD,
  'closedAt',
  'regressed_at',
  ...PATCHABLE_FIELDS.filter((field) => field !== 'title'),
  ASSIGNEES_FIELD,
  PROJECT_HISTORY_FIELD,
  CANONICAL_FIELD,
  FINGERPRINT_MUTED_FIELD,
  MIRROR_LINK_FIELD,
  RELEASE_CLOSE_FIELD,
  RELEASE_COMPLETED_FIELD,
  RELEASE_TRACKING_CLOSE_FIELD,
]);

export const REDACTED_HISTORY_FIELDS: ReadonlyMap<string, Redaction> = new Map([
  ['created', createdEntry],
  ['title', titleEntry],
  ['comment', only(['commentId', 'kind', 'answers'])],
  [QUESTION_HISTORY_FIELD, only(['commentId', 'kind', 'for'])],
  ['comment_edited', only(['commentId'])],
  ['link', linkEntry],
  [PR_LINK_STATE_FIELD, only(['state'])],
  [FIXES_HISTORY_FIELD, liveFixCount],
  [FIX_COVERAGE_HISTORY_FIELD, () => null],
  [FIX_REQUIRED_HISTORY_FIELD, only(['required', 'reason'])],
  [RELEASE_REGRESSION_HISTORY_FIELD, only(['environment', 'serviceVersion', 'fixVersion'])],
  [ENVIRONMENT_STATE_HISTORY_FIELD, only(['environment', 'version'])],
  [ATTACHMENT_ADDED_FIELD, attachmentEntry],
  [ATTACHMENT_REMOVED_FIELD, attachmentEntry],
  [RELATION_HISTORY_FIELD, only(['kind', 'direction', 'key'])],
]);

function redactEntry<E extends HistoryView>(entry: E): E {
  if (OPEN_HISTORY_FIELDS.has(entry.field)) return entry;
  const redact = REDACTED_HISTORY_FIELDS.get(entry.field);
  if (redact === undefined) return { ...entry, from: null, to: null };
  return { ...entry, from: redact(entry.from), to: redact(entry.to) };
}

export function presentHistory<E extends HistoryView>(entries: E[], visible: boolean): E[] {
  return visible ? entries : entries.map(redactEntry);
}

export function presentTicket<T extends TicketView>(ticket: T, visible: boolean): T {
  if (visible) return ticket;
  const hidden = {
    ...ticket,
    title: titleWithoutIssueNumber(ticket.title),
    githubIssueNumber: null,
    githubIssueUrl: null,
  };
  return {
    ...hidden,
    ...('pullRequest' in hidden ? { pullRequest: null } : {}),
    ...('untoldPull' in hidden ? { untoldPull: undefined } : {}),
    ...('headline' in hidden && typeof hidden.headline === 'string'
      ? { headline: titleWithoutIssueNumber(hidden.headline) }
      : {}),
    ...('githubCreatedAt' in hidden ? { githubCreatedAt: null } : {}),
  };
}

function presentRelationPeer(peer: RelationPeer): RelationPeer {
  return { ...peer, title: titleWithoutIssueNumber(peer.title) };
}

function presentRelations(relations: TicketRelations): TicketRelations {
  return {
    ...relations,
    parent: relations.parent === null ? null : presentRelationPeer(relations.parent),
    subTickets: relations.subTickets.map(presentRelationPeer),
    blockedBy: relations.blockedBy.map(presentRelationPeer),
    blocks: relations.blocks.map(presentRelationPeer),
  };
}

export function presentDetail<T extends TicketDetail>(detail: T, visible: boolean): WithHidden<T> {
  if (visible) return detail;
  const links = detail.links.filter((link) => showsAddress(link.kind, link.url));
  const { githubIssueUrl } = detail;
  const issue = githubIssueUrl !== null && !detail.links.some((link) => link.url === githubIssueUrl) ? 1 : 0;
  return saying(
    {
      ...presentTicket(detail, false),
      comments: detail.comments.map(presentComment),
      links,
      history: presentHistory(detail.history, false),
      relations: presentRelations(detail.relations),
    },
    detail.links.length - links.length + issue,
  );
}

export function presentImplementationBrief(brief: ImplementationBrief, visible: boolean): PresentedBrief {
  if (visible) return brief;
  const { pr, issue, commit, trace } = brief.links;
  const shown = trace.filter((link) => showsAddress(link.kind, link.url));
  return saying(
    {
      ...brief,
      ticket: { ...brief.ticket, title: titleWithoutIssueNumber(brief.ticket.title) },
      links: { pr: [], issue: [], commit: [], trace: shown },
      workContext: presentWorkContext(brief.workContext, false),
      comments: brief.comments.map(presentComment),
    },
    pr.length + issue.length + commit.length + trace.length - shown.length,
  );
}

function presentQueueTicket(ticket: QueueTicket): QueueTicket {
  return { ...ticket, title: titleWithoutIssueNumber(ticket.title), githubIssueUrl: null };
}

function presentQueueList(list: QueueList): QueueList {
  return { ...list, tickets: list.tickets.map(presentQueueTicket) };
}

function untitled<T extends { title: string }>(row: T): T {
  return { ...row, title: titleWithoutIssueNumber(row.title) };
}

export function presentMovePreview(preview: MovePreview, visible: boolean): MovePreview {
  if (visible) return preview;
  return {
    ...preview,
    tickets: preview.tickets.map(untitled),
    skipped: { ...preview.skipped, tickets: preview.skipped.tickets.map(untitled) },
    rows: { ...preview.rows, tickets: preview.rows.tickets.map(untitled) },
  };
}

function presentQuestions({ forYou, answered }: MyQueue['questions']): MyQueue['questions'] {
  return {
    forYou: { ...forYou, questions: forYou.questions.map(untitled) },
    answered: { ...answered, questions: answered.questions.map(untitled) },
  };
}

export function presentQueue(queue: MyQueue, visible: boolean): MyQueue {
  if (visible) return queue;
  return {
    ...queue,
    assigned: presentQueueList(queue.assigned),
    filedByMe: presentQueueList(queue.filedByMe),
    questions: presentQuestions(queue.questions),
  };
}

export function presentNotifications(page: NotificationPage, visible: boolean): NotificationPage {
  if (visible) return page;
  return {
    ...page,
    notifications: page.notifications.map((item) => ({
      ...item,
      ticketTitle: titleWithoutIssueNumber(item.ticketTitle),
      headline: titleWithoutIssueNumber(item.headline),
    })),
  };
}

export function presentLifecycle(view: TicketLifecycleView, visible: boolean): TicketLifecycleView {
  if (visible) return view;
  return {
    ...view,
    fixes: [],
    fixesHidden: true,
    environments: view.environments.map((environment) => ({
      ...environment,
      fixed: environment.fixed === null ? null : { ...environment.fixed, prNumber: null },
      lapsed: environment.lapsed === null ? null : { ...environment.lapsed, prNumber: null },
    })),
  };
}

export function presentWorkContext(context: WorkContext, visible: boolean): WithHidden<WorkContext> {
  if (visible) return context;
  const pulls = new Set([...context.pullRequests, ...context.fixes].map((pull) => pull.url));
  return saying(
    {
      ...context,
      title: titleWithoutIssueNumber(context.title),
      issue: null,
      pullRequests: [],
      fixes: [],
      release: {
        ...context.release,
        environments: context.release.environments.map((environment) => {
          const { completedBy } = environment.fix;
          return {
            ...environment,
            fix: { ...environment.fix, completedBy: completedBy === null ? null : { ...completedBy, prNumber: null } },
          };
        }),
      },
    },
    pulls.size + (context.issue === null ? 0 : 1),
  );
}

type LinkAnswer = { link: LinkView; created: boolean };

export function presentLinkAnswer(answer: LinkAnswer, visible: boolean): LinkAnswer | Omit<LinkAnswer, 'link'> {
  return visible ? answer : { created: answer.created };
}

type FixAnswer = {
  changed: boolean;
  fix: { repo: string; prNumber: number; required: boolean; excludedReason: string | null };
  requiredFixes: number;
};

export function presentFixAnswer(answer: FixAnswer, visible: boolean): FixAnswer | Omit<FixAnswer, 'fix'> {
  return visible ? answer : { changed: answer.changed, requiredFixes: answer.requiredFixes };
}
