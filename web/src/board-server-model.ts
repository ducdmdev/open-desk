import type { ChoicesQuery, Ticket, TicketChoices, TicketSource, TicketType } from '@web/api.ts';
import {
  type BoardFilter,
  type BoardKind,
  type Counts,
  type Facet,
  type FilterFacts,
  NOBODY,
  UNASSIGNED,
} from '@web/board-filter-model.ts';
import { environmentName, type NamedEnvironment } from '@web/environment-names.ts';

export type Places = ReadonlyMap<string, readonly NamedEnvironment[] | null | undefined>;

export type AskFrom = { meId: string; project: string | null; environments: Places };

const KINDS: Readonly<Record<BoardKind, { source: TicketSource; type?: TicketType }>> = {
  error: { source: 'error' },
  bug: { source: 'desk', type: 'bug' },
  issue: { source: 'github' },
  filed: { source: 'desk' },
};

export function narrowsOnServer(filter: BoardFilter): boolean {
  const { severity, priority, who, by, kind, label, environment } = filter;
  const chosen = [severity, priority, who, by, kind, label, environment].some((value) => value !== null);
  return chosen || filter.muted || filter.words.trim() !== '';
}

export function serverCanSayAll(filter: BoardFilter): boolean {
  return filter.is === null;
}

function holderAsked(who: string, meId: string): string {
  if (who === NOBODY) return 'nobody';
  if (who === UNASSIGNED) return 'none';
  return who === meId ? 'me' : who;
}

export function placesNamed(environment: string, environments: Places): string[] {
  const wanted = environment.toLowerCase();
  return [...environments].flatMap(([project, known]) => {
    const values = (known ?? []).flatMap((entry) => [entry.key, entry.name, ...(entry.tags ?? [])]);
    const named = values
      .map((value) => value.toLowerCase())
      .filter((value) => value !== wanted && environmentName(known, value).toLowerCase() === wanted);
    return [...new Set(named)].map((value) => `${project}:${value}`);
  });
}

export function serverQuery(filter: BoardFilter, { meId, project, environments }: AskFrom): ChoicesQuery {
  const words = filter.words.trim();
  const kind = filter.kind === null ? null : KINDS[filter.kind];
  const places = filter.environment === null ? [] : placesNamed(filter.environment, environments);
  return {
    text: words,
    project,
    source: kind?.source ?? null,
    ...(kind?.type === undefined ? {} : { type: kind.type }),
    assignee: filter.who === null ? null : holderAsked(filter.who, meId),
    createdBy: filter.by === meId ? 'me' : filter.by,
    label: filter.label,
    severity: filter.severity,
    priority: filter.priority,
    environment: filter.environment,
    ...(places.length === 0 ? {} : { places }),
    muted: filter.muted,
    ...(filter.search && words !== '' ? {} : { bodies: false }),
  };
}

export type Answered = {
  tickets: readonly Ticket[];
  total: number;
  statusTotals: Readonly<Record<string, number>> | null;
};

export function unloadedOf({ tickets, total, statusTotals }: Answered): number {
  if (statusTotals === null) return Math.max(0, total - tickets.length);
  const loaded = tickets.filter((ticket) => ticket.canonicalKey == null).length;
  const all = Object.values(statusTotals).reduce((sum, count) => sum + count, 0);
  return Math.max(0, all - loaded);
}

function counted(entries: Iterable<readonly [string, number]>): Map<string, number> {
  const values = new Map<string, number>();
  for (const [value, count] of entries) if (count > 0) values.set(value, (values.get(value) ?? 0) + count);
  return values;
}

function placeCounts(served: TicketChoices['environment'], facts: FilterFacts): Counts {
  const names: string[] = [];
  const entries = served.flatMap(({ project, values, count }) => {
    const places = values.map((value) => facts.placeName?.(project, value) ?? value);
    names.push(...places);
    return [...new Set(places.map((place) => place.toLowerCase()))].map((place) => [place, count] as const);
  });
  return { values: counted(entries), names };
}

export function servedCounts(facet: Exclude<Facet, 'is'>, served: TicketChoices, facts: FilterFacts): Counts {
  const plain = (entries: Iterable<readonly [string, number]>): Counts => ({ values: counted(entries), names: [] });
  switch (facet) {
    case 'severity':
      return plain(Object.entries(served.severity));
    case 'priority':
      return plain(Object.entries(served.priority));
    case 'kind':
      return plain(Object.entries(served.kind));
    case 'who':
      return plain([[NOBODY, served.who.nobody], ...Object.entries(served.who.people)]);
    case 'by':
      return plain(Object.entries(served.by));
    case 'label': {
      const values = counted(served.label.map(({ name, count }) => [name.toLowerCase(), count] as const));
      return { values, names: served.label.map(({ name }) => name) };
    }
    case 'environment':
      return placeCounts(served.environment, facts);
    default:
      return facet satisfies never;
  }
}
