import type { ActivityFeed, ActivityTicket, Ticket, Workflow } from '@web/api.ts';
import { epochMs } from '@web/format.ts';

export type Held = {
  tickets: readonly Ticket[];
  total: number;
  workflow: Workflow;
  feed: ActivityFeed | null;
  statusTotals?: Readonly<Record<string, number>> | null | undefined;
  loaded?: number | undefined;
  edge?: number | null | ((ticket: Ticket) => number | null) | undefined;
};

function changedMs(ticket: Pick<Ticket, 'createdAt' | 'updatedAt'>): number {
  return epochMs(ticket.updatedAt ?? ticket.createdAt);
}

export function edgeOf(loaded: readonly Ticket[]): number | null {
  return loaded.length === 0 ? null : Math.min(...loaded.map(changedMs));
}

function beyond(ticket: Ticket, edge: Held['edge']): boolean {
  const oldest = typeof edge === 'function' ? edge(ticket) : edge;
  return oldest != null && changedMs(ticket) <= oldest;
}

function rowFacts(ticket: Ticket, own: ReadonlySet<string>): string {
  const pull = ticket.pullRequest;
  return JSON.stringify([
    ticket.status.key,
    ticket.severity ?? null,
    ticket.assignees.map((person) => person.id).sort(),
    ticket.headline ?? ticket.title,
    ticket.muted === true,
    ticket.canonicalKey ?? null,
    (ticket.blockedBy ?? []).filter((key) => !own.has(key)),
    ticket.regressedAt ?? null,
    ticket.closedAt ?? null,
    ticket.project.key,
    ticket.question?.id ?? null,
    ticket.openQuestions ?? 0,
    pull == null
      ? null
      : [
          pull.number,
          pull.state,
          pull.checks.verdict,
          pull.checks.failed,
          pull.reviews.decision,
          pull.staleSince == null,
        ],
    (ticket.lifecycle?.environments ?? []).map((environment) => [
      environment.key,
      environment.fixed,
      environment.lapsed ?? false,
      environment.covered ?? 0,
      environment.total ?? 0,
    ]),
  ]);
}

function changeIds(entry: ActivityTicket): string[] {
  return entry.changes.map((change) => change.id);
}

function onlyPaged(shown: Held, latest: Held, key: string): boolean {
  const at = shown.tickets.findIndex((ticket) => ticket.key === key);
  const after = latest.tickets.find((ticket) => ticket.key === key);
  if (at === -1) return after !== undefined && beyond(after, shown.edge);
  const before = shown.tickets[at];
  const pinned = at >= (shown.loaded ?? shown.tickets.length);
  return !pinned && after === undefined && before !== undefined && beyond(before, latest.edge);
}

export function changedKeys(shown: Held, latest: Held, own: ReadonlySet<string>): Set<string> {
  const before = new Map(shown.tickets.map((ticket) => [ticket.key, rowFacts(ticket, own)]));
  const after = new Map(latest.tickets.map((ticket) => [ticket.key, rowFacts(ticket, own)]));
  const paged = shown.edge != null || latest.edge != null;
  const changed = new Set(
    [...new Set([...before.keys(), ...after.keys()])].filter(
      (key) => before.get(key) !== after.get(key) && !(paged && onlyPaged(shown, latest, key)),
    ),
  );
  const seen = new Set((shown.feed?.tickets ?? []).flatMap(changeIds));
  for (const entry of shown.feed === null ? [] : (latest.feed?.tickets ?? [])) {
    if (changeIds(entry).some((id) => !seen.has(id))) changed.add(entry.key);
  }
  for (const key of own) changed.delete(key);
  return changed;
}

function replaced<T extends { key: string }>(shown: readonly T[], latest: readonly T[], own: ReadonlySet<string>): T[] {
  const next = new Map(latest.map((row) => [row.key, row]));
  const kept = shown.flatMap((row) => {
    if (!own.has(row.key)) return [row];
    const newer = next.get(row.key);
    return newer === undefined ? [] : [newer];
  });
  const known = new Set(shown.map((row) => row.key));
  return [...kept, ...latest.filter((row) => own.has(row.key) && !known.has(row.key))];
}

export function withOwn(shown: Held, latest: Held, own: ReadonlySet<string>): Held {
  if (own.size === 0) return shown;
  const feed =
    shown.feed === null || latest.feed === null
      ? shown.feed
      : { ...shown.feed, tickets: replaced(shown.feed.tickets, latest.feed.tickets, own) };
  const { total, statusTotals, loaded } = latest;
  return { ...shown, total, statusTotals, loaded, tickets: replaced(shown.tickets, latest.tickets, own), feed };
}
