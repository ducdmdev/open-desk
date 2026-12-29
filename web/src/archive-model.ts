import type { Archived, LifecycleRole, Ticket, TicketSource, Workflow, WorkflowStatus } from '@web/api.ts';
import { MAX_WORDS } from '@web/board-filter-model.ts';
import { onBoard } from '@web/board-groups-model.ts';
import { isArchiveStatus } from '@web/board-model.ts';
import { epochMs } from '@web/format.ts';
import { ago, clock, count, day, firstName, number } from '@web/say.ts';

export const ARCHIVE_STEP = 20;
const OLD_PAGE_SIZE = 50;

export type ArchiveKind = 'all' | 'error' | 'issue' | 'filed';

export const ARCHIVE_KINDS: readonly ArchiveKind[] = ['all', 'error', 'issue', 'filed'];

export const KIND_WORDS: Readonly<Record<ArchiveKind, { one: string; many: string }>> = {
  all: { one: 'ticket', many: 'tickets' },
  error: { one: 'error', many: 'errors' },
  issue: { one: 'GitHub issue', many: 'GitHub issues' },
  filed: { one: 'filed ticket', many: 'filed tickets' },
};

const SOURCE_OF_KIND: Readonly<Record<ArchiveKind, TicketSource | null>> = {
  all: null,
  error: 'error',
  issue: 'github',
  filed: 'desk',
};

export function sourceOfKind(kind: ArchiveKind): TicketSource | null {
  return SOURCE_OF_KIND[kind];
}

export type ArchiveAddress = { words: string; kind: ArchiveKind; search: boolean };

function kindFrom(params: URLSearchParams): ArchiveKind {
  const asked = params.get('kind');
  const source = params.get('source');
  return (
    ARCHIVE_KINDS.find((kind) => kind === asked) ??
    ARCHIVE_KINDS.find((kind) => source !== null && SOURCE_OF_KIND[kind] === source) ??
    'all'
  );
}

export function readArchiveAddress(params: URLSearchParams): ArchiveAddress {
  const typed = params.get('words');
  const words = (typed ?? params.get('text') ?? '').slice(0, MAX_WORDS);
  const asksGithub = params.get('search') === '1' || typed === null;
  return { words, kind: kindFrom(params), search: words.trim() !== '' && asksGithub };
}

export function shownOfOldPage(params: URLSearchParams): number {
  const page = Number(params.get('page') ?? '1');
  return Number.isInteger(page) && page > 1 ? page * OLD_PAGE_SIZE : ARCHIVE_STEP;
}

export function archiveSearch({ words, kind, search }: ArchiveAddress, project: string | null): string {
  const query = new URLSearchParams();
  if (project !== null) query.set('project', project);
  if (kind !== 'all') query.set('kind', kind);
  if (words.trim() !== '') {
    query.set('words', words);
    if (search) query.set('search', '1');
  }
  const written = query.toString();
  return written === '' ? '' : `?${written}`;
}

function archiveStatuses(workflow: Workflow): WorkflowStatus[] {
  return workflow.statuses.filter(isArchiveStatus);
}

export function shelfOf(workflow: Workflow): WorkflowStatus | null {
  const shelves = archiveStatuses(workflow).filter((status) => status.category === 'done' && !status.lifecycleRole);
  return [...shelves].sort((left, right) => left.position - right.position)[0] ?? null;
}

export function broughtBackTo(workflow: Workflow): WorkflowStatus | null {
  const columns = workflow.statuses
    .filter((status) => status.category === 'done' && !status.lifecycleRole && !isArchiveStatus(status))
    .sort((left, right) => left.position - right.position);
  return columns.find((status) => status.isTerminal) ?? columns[0] ?? null;
}

function ofKind(ticket: Pick<Ticket, 'source'>, kind: ArchiveKind): boolean {
  const source = SOURCE_OF_KIND[kind];
  return source === null || ticket.source === source;
}

function changedMs(ticket: Pick<Ticket, 'createdAt' | 'updatedAt'>): number {
  return epochMs(ticket.updatedAt ?? ticket.createdAt);
}

export function closedOnBoard(
  tickets: readonly Ticket[],
  workflow: Workflow,
  { project, kind }: { project: string | null; kind: ArchiveKind },
): Ticket[] {
  return onBoard(tickets, workflow)
    .filter((ticket) => ticket.status.category === 'done' && ofKind(ticket, kind))
    .filter((ticket) => project === null || ticket.project.key === project)
    .sort((left, right) => changedMs(right) - changedMs(left));
}

function arrival(role: LifecycleRole | null | undefined): string {
  switch (role) {
    case 'released':
    case 'deployed':
      return 'when their fix is live';
    case 'fix_merged':
      return 'when their fix is merged';
    case 'in_review':
      return 'when their pull request is open';
    case null:
    case undefined:
      return 'when somebody moves them there';
    default:
      return role satisfies never;
  }
}

const NAMES = new Intl.ListFormat('en');

function arrivalSentences(workflow: Workflow): string[] {
  const grouped = new Map<string, string[]>();
  for (const status of archiveStatuses(workflow)) {
    const when = arrival(status.lifecycleRole);
    grouped.set(when, [...(grouped.get(when) ?? []), status.name]);
  }
  return [...grouped].map(
    ([when, names]) => `${NAMES.format(names)} ${names.length === 1 ? 'gets' : 'get'} tickets ${when}.`,
  );
}

export const NO_WAY = 'No status leads here.';

export function archiveNote({
  workflow,
  closed,
  total,
  kind = 'all',
}: {
  workflow: Workflow;
  closed: number;
  total: number;
  kind?: ArchiveKind;
}): string | null {
  if (archiveStatuses(workflow).length === 0) return NO_WAY;
  const shelf = shelfOf(workflow);
  if (shelf !== null && closed > 0) return `${count(closed, 'closed ticket')} can go here.`;
  if (total > 0 || kind !== 'all') return null;
  return shelf === null ? arrivalSentences(workflow).join(' ') : 'Closed tickets can go here.';
}

export type EndingReader = { handle: string; names: ReadonlyMap<string, string>; now: string };

function closerOf({ kind, handle, via }: NonNullable<Ticket['closedBy']>, reader: EndingReader): string {
  switch (kind) {
    case 'user': {
      if (handle == null) return 'Somebody';
      if (handle === reader.handle) return via === 'mcp' ? 'Your AI' : 'You';
      const first = firstName(reader.names.get(handle) ?? handle);
      return via === 'mcp' ? `${first}'s AI` : first;
    }
    case 'github':
      return 'GitHub';
    case 'agent':
      return 'The AI agent';
    case 'system':
      return 'The desk';
    default:
      return kind satisfies never;
  }
}

type Ending = { text: string; silent: boolean };

export function endingOf(ticket: Ticket, reader: EndingReader): Ending {
  const live = ticket.lifecycle?.environments.find((environment) => environment.isClosing && environment.fixedAt);
  if (live?.fixedAt != null && live.fixedVersion != null) {
    const since = `${day(live.fixedAt, reader.now)}, ${clock(live.fixedAt)}`;
    const seen = ticket.occurrences;
    return {
      text: `Fix live since ${since}, with ${live.fixedVersion}.`,
      silent: seen != null && epochMs(seen.lastSeenAt) < epochMs(live.fixedAt),
    };
  }
  const { closedBy, closedAt } = ticket;
  if (closedBy == null || closedAt == null) return { text: 'Closed.', silent: false };
  const when = ago(closedAt, reader.now);
  const closer = closerOf(closedBy, reader);
  const how = closedBy.withoutComment ? 'closed it, without a comment,' : 'closed it';
  return { text: `${closer} ${how} ${when}.`, silent: false };
}

export function errorsLine(ticket: Pick<Ticket, 'occurrences'>, now: string): string | null {
  const seen = ticket.occurrences;
  if (seen == null || seen.count === 0) return null;
  return `${count(seen.count, 'error')}, last ${ago(seen.lastSeenAt, now)}`;
}

export type Moved = { key: string; from: string };

type ArchiveReply = { said: string; moved: Moved[] };

type Result = Archived['results'][number];

function stays(result: Result, to: string, statusName: (key: string) => string): string {
  if (result.outcome === 'not_found') return `${result.key} is gone.`;
  if (result.outcome === 'not_closed') return `${result.key} stays: it is open again.`;
  return `${result.key} stays: ${statusName(result.from ?? '')} does not lead to ${statusName(to)}.`;
}

function archivedSaid(moved: readonly Moved[]): string | null {
  const [first] = moved;
  if (first === undefined) return null;
  return moved.length === 1 ? `${first.key} archived.` : `${count(moved.length, 'ticket')} archived.`;
}

function keptSaid(kept: readonly Result[], to: string, statusName: (key: string) => string): string | null {
  const [first] = kept;
  if (first === undefined) return null;
  return kept.length === 1 ? stays(first, to, statusName) : `${number(kept.length)} tickets stay on the board.`;
}

export function archiveReply({ to, results }: Archived, statusName: (key: string) => string): ArchiveReply {
  const moved = results.flatMap((result) =>
    result.outcome === 'archived' && result.from != null ? [{ key: result.key, from: result.from }] : [],
  );
  const kept = results.filter((result) => result.outcome !== 'archived' && result.outcome !== 'already_archived');
  const said = [archivedSaid(moved), keptSaid(kept, to, statusName)].filter((part) => part !== null).join(' ');
  return { said: said === '' ? 'Archived already.' : said, moved };
}

function backSaid(keys: readonly string[], statusName: string | null): string | null {
  const [first] = keys;
  if (first === undefined) return null;
  if (keys.length > 1) return `${count(keys.length, 'ticket')} are back.`;
  return statusName === null ? `${first} is back.` : `${first} is back in ${statusName}.`;
}

function leftSaid(left: readonly string[]): string | null {
  const [first] = left;
  if (first === undefined) return null;
  return left.length === 1 ? `${first} changed since. It stays.` : `${number(left.length)} changed since. They stay.`;
}

type Unsent = { keys: readonly string[]; why: string };

function unsentSaid({ keys, why }: Unsent): string | null {
  const [first] = keys;
  if (first === undefined) return null;
  return keys.length === 1 ? `${first} is not back. ${why}` : `${number(keys.length)} tickets are not back. ${why}`;
}

export function broughtBack(
  keys: readonly string[],
  statusName: string | null,
  left: readonly string[],
  unsent: Unsent = { keys: [], why: '' },
): string {
  return [backSaid(keys, statusName), leftSaid(left), unsentSaid(unsent)].filter((part) => part !== null).join(' ');
}
