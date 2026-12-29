import type {
  ApiError,
  BodySearchCoverage,
  Me,
  Projects,
  ProjectView,
  Ticket,
  Workflow,
  WorkflowStatus,
} from '@web/api.ts';
import { SOMEBODY_ANSWERED } from '@web/comment-model.ts';
import { installationName } from '@web/installation.ts';
import type { Resource } from '@web/resource-controller.ts';
import { SIGNED_OUT } from '@web/signed-out.ts';

export type StatusOption = { key: string; name: string; color: string; current: boolean; allowed: boolean };

type TextSegment = { kind: 'text' | 'code'; value: string };

export type BoardTickets = { tickets: Ticket[]; total: number };

export function isArchiveStatus(status: Pick<WorkflowStatus, 'boardVisibility'>): boolean {
  return status.boardVisibility === 'archive';
}

function orderedStatuses(workflow: Workflow): WorkflowStatus[] {
  return [...workflow.statuses].sort((left, right) => left.position - right.position);
}

export function repoShortName(repo: string): string {
  return repo.slice(repo.lastIndexOf('/') + 1);
}

const BODY_SEARCH_NOTICES: Record<Exclude<BodySearchCoverage, 'complete'>, string> = {
  partial: 'GitHub search is incomplete. Showing available matches.',
  rate_limited: 'GitHub search is rate-limited. Showing available matches.',
  unavailable: 'GitHub search is unavailable. Showing available matches.',
  skipped: 'GitHub issue bodies were not searched for this wording. Showing available matches.',
};

export function bodySearchNotice(coverage: BodySearchCoverage | null | undefined): string | null {
  if (coverage == null || coverage === 'complete') return null;
  return BODY_SEARCH_NOTICES[coverage];
}

const GITHUB_ITEM_URL = /^https:\/\/github\.com\/(?<repo>[^/\s]+\/[^/\s]+)\/(?:pull|issues)\/(?<number>\d+)$/;

const GITHUB_REPO_URL = /^https:\/\/github\.com\/(?<repo>[^/\s]+\/[^/\s]+)\/(?:pull|issues|commit)\//;

export function reposOf(urls: readonly (string | null | undefined)[]): string[] {
  return urls.flatMap((url) => (url == null ? [] : (GITHUB_REPO_URL.exec(url)?.groups?.repo ?? [])));
}

export function repoLabel(repo: string, among: readonly string[]): string {
  const short = repoShortName(repo);
  const alike = among.some(
    (other) => other.toLowerCase() !== repo.toLowerCase() && repoShortName(other).toLowerCase() === short.toLowerCase(),
  );
  return alike ? repo : short;
}

export function linkLabel(
  link: { url: string; number?: number | null | undefined },
  among: readonly string[] = [],
): string {
  const groups = GITHUB_ITEM_URL.exec(link.url)?.groups;
  if (groups?.repo !== undefined && groups.number !== undefined) {
    return `${repoLabel(groups.repo, among)} #${groups.number}`;
  }
  return link.number == null ? link.url : `#${link.number}`;
}

function listFacts(ticket: Ticket) {
  const { lifecycle, pullRequest, errorsDay, blockedBy, headline, titleBy, question, openQuestions } = ticket;
  return { lifecycle, pullRequest, errorsDay, blockedBy, headline, titleBy, question, openQuestions };
}

export function replaceTicket(tickets: readonly Ticket[], updated: Ticket): Ticket[] {
  return tickets.map((ticket) => (ticket.key === updated.key ? { ...listFacts(ticket), ...updated } : ticket));
}

export function applyMovedTicket(workflow: Workflow, board: BoardTickets, updated: Ticket): BoardTickets {
  const leavesBoard = workflow.statuses.some((status) => status.key === updated.status.key && isArchiveStatus(status));
  if (!leavesBoard) return { tickets: replaceTicket(board.tickets, updated), total: board.total };
  const present = board.tickets.some((ticket) => ticket.key === updated.key);
  return {
    tickets: board.tickets.filter((ticket) => ticket.key !== updated.key),
    total: present ? Math.max(0, board.total - 1) : board.total,
  };
}

export function statusOptions(workflow: Workflow, currentKey: string): StatusOption[] {
  const targets = new Set(
    workflow.transitions.filter((transition) => transition.from === currentKey).map((transition) => transition.to),
  );
  return orderedStatuses(workflow).map((status) => ({
    key: status.key,
    name: status.name,
    color: status.color,
    current: status.key === currentKey,
    allowed: targets.has(status.key),
  }));
}

export function canForce(me: Me): boolean {
  return me.role === 'admin';
}

export function projectList(resource: Resource<Projects>): readonly ProjectView[] | null {
  return resource.state === 'ready' ? resource.data.projects : null;
}

const REQUEST_MESSAGES = new Map<string, string>(
  Object.entries({
    force_not_permitted: 'Only admins move against the workflow.',
    unknown_status: 'That status is gone. Reload the page.',
    ticket_not_found: 'This ticket is gone.',
    forbidden: 'You may not do that.',
    unknown_project: 'That project is gone. Reload the page.',
    invalid_request: 'The desk refused this change.',
    assignee_invalid: 'That person cannot take the ticket.',
    too_many_labels: 'A ticket holds 50 labels at most.',
    comment_has_reply: SOMEBODY_ANSWERED,
    not_comment_author: 'Only its author can edit a comment.',
    comment_not_found: 'This comment is gone. Reload the page.',
    question_not_found: 'The question is gone. Send it as a comment.',
    release_evidence_missing: 'Not every fix is live yet. Wait for the release.',
    not_release_tracked: 'Its release is not followed. Choose “Follow its release” first.',
  }),
);

const RETRIED_STATUSES: ReadonlySet<number> = new Set([408, 429]);

export function canRetry(error: ApiError): boolean {
  if (error.kind === 'network' || error.kind === 'invalid_response') return true;
  return error.kind === 'request_failed' && (error.status >= 500 || RETRIED_STATUSES.has(error.status));
}

function unexplained(status: number): string {
  if (status >= 500) return 'The desk made a mistake. Try again.';
  return status === 429 ? 'Too many requests. Wait a moment.' : 'The desk refused this.';
}

export function describeApiError(error: ApiError): string {
  switch (error.kind) {
    case 'unauthorized':
      return SIGNED_OUT;
    case 'network':
      return 'The desk does not answer.';
    case 'invalid_response':
      return 'The desk sent an unreadable answer. Reload the page.';
    case 'transition_not_allowed':
      return `No move leads to ${error.to} from here.`;
    case 'request_failed':
      if (error.code === 'origin_mismatch') {
        return `This address is not the desk’s own. Open ${installationName()} at its own address.`;
      }
      return REQUEST_MESSAGES.get(error.code) ?? unexplained(error.status);
    default:
      return error satisfies never;
  }
}

const CITATION_PATTERN = /[\w@.-]+(?:\/[\w@.-]+)*\.[A-Za-z0-9]+:\d+(?::\d+)?/g;

export function rootCauseSegments(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(CITATION_PATTERN)) {
    const start = match.index;
    if (start > cursor) segments.push({ kind: 'text', value: text.slice(cursor, start) });
    segments.push({ kind: 'code', value: match[0] });
    cursor = start + match[0].length;
  }
  if (cursor < text.length) segments.push({ kind: 'text', value: text.slice(cursor) });
  return segments;
}

export function safeExternalUrl(url: string | null | undefined): string | null {
  if (url === null || url === undefined) return null;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}
