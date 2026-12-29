import type { OverviewProject, Ticket, Workflow, WorkflowStatus } from '@web/api.ts';
import { PROJECTS_PATH, projectSettingsPath } from '@web/settings-pages-model.ts';
import { inScope } from '@web/today-model.ts';
import { canConnect, NO_SOURCE } from '@web/today-words.ts';

export type GroupKey = 'waiting' | 'work' | 'way' | 'done';

export const GROUPS: readonly { key: GroupKey; name: string }[] = [
  { key: 'waiting', name: 'Waiting' },
  { key: 'work', name: 'In work' },
  { key: 'way', name: 'On the way' },
  { key: 'done', name: 'Done' },
];

type ColumnStatus = { key: string; name: string; color: string | null };

export type Column = { status: ColumnStatus; tickets: Ticket[]; count: number; older: number };

export type Group = { key: GroupKey; name: string; columns: Column[]; total: number; busy: number };

const UNKNOWN: ColumnStatus = { key: 'unknown', name: 'Unknown status', color: null };

export const MORE_AT_ONCE = 50;

const FOLD = 10;
const FOLD_FEW = 4;

export function foldOf({ busy, phone, opened }: { busy: number; phone: boolean; opened: number }): number {
  return (phone || busy > 1 ? FOLD_FEW : FOLD) + opened;
}

export function groupOfStatus(status: Pick<WorkflowStatus, 'category' | 'lifecycleRole' | 'boardVisibility'>) {
  if (status.boardVisibility === 'archive') return null;
  if (status.lifecycleRole === 'fix_merged' || status.lifecycleRole === 'deployed') return 'way';
  if (status.category === 'open') return 'waiting';
  return status.category === 'active' ? 'work' : 'done';
}

export function onBoard(tickets: readonly Ticket[], workflow: Workflow): Ticket[] {
  const archived = new Set(
    workflow.statuses.filter((status) => status.boardVisibility === 'archive').map((status) => status.key),
  );
  return tickets.filter(
    (ticket) => ticket.canonicalKey == null && ticket.canonicalTicketId == null && !archived.has(ticket.status.key),
  );
}

export function poolOf(tickets: readonly Ticket[], workflow: Workflow, found: readonly Ticket[] | null): Ticket[] {
  const onTheBoard = onBoard(tickets, workflow);
  if (found === null) return onTheBoard;
  const have = new Set(tickets.map((ticket) => ticket.key));
  return [
    ...onTheBoard,
    ...onBoard(
      found.filter((ticket) => !have.has(ticket.key)),
      workflow,
    ),
  ];
}

function movedFirst(tickets: Ticket[], moved: string | null): Ticket[] {
  const found = tickets.find((ticket) => ticket.key === moved);
  return found === undefined ? tickets : [found, ...tickets.filter((ticket) => ticket !== found)];
}

export type Beyond = { older: ReadonlyMap<string, number>; counted: boolean };

const NOTHING_BEYOND: Beyond = { older: new Map(), counted: false };

export function olderByStatus(
  totals: Readonly<Record<string, number>>,
  loaded: readonly Ticket[],
): ReadonlyMap<string, number> {
  const held = new Map<string, number>();
  for (const ticket of loaded) held.set(ticket.status.key, (held.get(ticket.status.key) ?? 0) + 1);
  return new Map(
    Object.entries(totals).flatMap(([status, total]) => {
      const rest = total - (held.get(status) ?? 0);
      return rest > 0 ? [[status, rest] as const] : [];
    }),
  );
}

export function groupsOf(
  workflow: Workflow,
  tickets: readonly Ticket[],
  moved: string | null,
  beyond: Beyond = NOTHING_BEYOND,
): Group[] {
  const statuses = [...workflow.statuses].sort((left, right) => left.position - right.position);
  const held = new Map<string, Ticket[]>();
  for (const ticket of tickets) {
    const list = held.get(ticket.status.key);
    if (list === undefined) held.set(ticket.status.key, [ticket]);
    else list.push(ticket);
  }
  const known = new Set(statuses.map((status) => status.key));
  const column = (status: ColumnStatus, found: Ticket[]): Column => {
    const older = beyond.older.get(status.key) ?? 0;
    const count = found.length + (beyond.counted ? older : 0);
    return { status, tickets: movedFirst(found, moved), count, older };
  };
  return GROUPS.map(({ key, name }) => {
    const columns: Column[] = statuses
      .filter((status) => groupOfStatus(status) === key)
      .map((status) => column(status, held.get(status.key) ?? []));
    const lost = key === 'waiting' ? tickets.filter((ticket) => !known.has(ticket.status.key)) : [];
    if (lost.length > 0) columns.push(column(UNKNOWN, lost));
    const total = columns.reduce((sum, entry) => sum + entry.count, 0);
    return { key, name, columns, total, busy: columns.filter((entry) => entry.tickets.length > 0).length };
  });
}

export function trailOf(groups: readonly Group[]): string[] {
  return groups.flatMap((group) => group.columns.flatMap((column) => column.tickets.map((ticket) => ticket.key)));
}

export type Neighbours = { group: GroupKey; keys: readonly string[] };

export function neighboursOf(groups: readonly Group[], key: string): Neighbours | null {
  for (const group of groups) {
    const keys = group.columns.flatMap((column) => column.tickets.map((ticket) => ticket.key));
    const at = keys.indexOf(key);
    if (at !== -1) return { group: group.key, keys: [...keys.slice(at + 1), ...keys.slice(0, at).reverse()] };
  }
  return null;
}

type EmptyBoard = { says: string; connect: string | null };

export function emptyBoard({
  admin,
  project,
  projects,
  admins,
}: {
  admin: boolean;
  project: string | null;
  projects: readonly OverviewProject[] | null;
  admins: readonly string[];
}): EmptyBoard {
  const covered = projects === null ? [] : inScope(projects, project);
  const missing = covered.length > 0 && covered.every((entry) => entry.sources.length === 0);
  if (!missing) return { says: 'No tickets here yet.', connect: null };
  const [only, ...others] = covered;
  const source = only === undefined || others.length > 0 ? PROJECTS_PATH : projectSettingsPath(only.key, 'sources');
  const who = admin ? '' : ` ${canConnect(admins)}`;
  return { says: `No tickets here yet. ${NO_SOURCE}${who}`, connect: admin ? source : null };
}
