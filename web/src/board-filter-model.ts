import {
  type BoardViewFilters,
  type DeskPerson,
  type Me,
  PRIORITIES,
  type Priority,
  type SavedBoardView,
  SEVERITIES,
  type Severity,
  type Ticket,
} from '@web/api.ts';
import { epochMs } from '@web/format.ts';
import { isNew, urgency } from '@web/next-step-model.ts';
import { firstName, number } from '@web/say.ts';
import { holdsWords, queryWords } from '@web/text-match.ts';

export type BoardKind = NonNullable<BoardViewFilters['kind']>;
type BoardState = NonNullable<BoardViewFilters['is']>;
export type BoardOrder = NonNullable<BoardViewFilters['order']>;

export const NOBODY = 'nobody';
export const UNASSIGNED = 'unassigned';
export const MAX_WORDS = 200;

export const BOARD_ORDERS: readonly BoardOrder[] = ['urgent', 'changed', 'often', 'seen'];
const BOARD_KINDS: readonly BoardKind[] = ['error', 'bug', 'issue', 'filed'];
const BOARD_STATES: readonly BoardState[] = ['new', 'failing', 'blocked'];

export const ORDER_NAMES: Readonly<Record<BoardOrder, string>> = {
  urgent: 'most urgent',
  changed: 'last changed',
  often: 'most errors in 24 h',
  seen: 'last seen',
};

const KIND_NAMES: Readonly<Record<BoardKind, { choice: string; said: string }>> = {
  error: { choice: 'Errors', said: 'only errors' },
  bug: { choice: 'Bugs', said: 'only bugs' },
  issue: { choice: 'GitHub issues', said: 'only GitHub issues' },
  filed: { choice: 'Filed by people', said: 'only filed by people' },
};

const STATE_NAMES: Readonly<Record<BoardState, { choice: string; said: string }>> = {
  new: { choice: 'New in 24 h', said: 'new in 24 h' },
  failing: { choice: 'With failed checks', said: 'with failed checks' },
  blocked: { choice: 'Blocked', said: 'blocked' },
};

export const FACETS = ['severity', 'who', 'kind', 'is', 'label', 'environment', 'priority', 'by'] as const;

export type Facet = (typeof FACETS)[number];

export const FACET_NAMES: Readonly<Record<Facet, string>> = {
  severity: 'Severity',
  who: 'Who has it',
  kind: 'What it is',
  is: 'New, failing or blocked',
  label: 'Label',
  environment: 'Environment',
  priority: 'Priority',
  by: 'Filed by',
};

export type BoardFilter = {
  who: string | null;
  by: string | null;
  kind: BoardKind | null;
  is: BoardState | null;
  label: string | null;
  severity: Severity | null;
  priority: Priority | null;
  environment: string | null;
  muted: boolean;
  words: string;
  search: boolean;
  order: BoardOrder;
};

export const NO_FILTER: BoardFilter = {
  who: null,
  by: null,
  kind: null,
  is: null,
  label: null,
  severity: null,
  priority: null,
  environment: null,
  muted: false,
  words: '',
  search: false,
  order: 'urgent',
};

export type FilterFacts = {
  now: string;
  seesGithub: boolean;
  found: ReadonlySet<string> | null;
  placeName?: (project: string, environment: string) => string;
};

function placeOf(ticket: Pick<Ticket, 'project'>, facts: FilterFacts, environment: string): string {
  return facts.placeName?.(ticket.project.key, environment) ?? environment;
}

export function spelledPlace(value: string, tickets: readonly Ticket[], facts: FilterFacts): string {
  const wanted = value.toLowerCase();
  for (const ticket of tickets) {
    for (const environment of ticket.environments) {
      const place = placeOf(ticket, facts, environment);
      if (place.toLowerCase() === wanted || environment.toLowerCase() === wanted) return place;
    }
  }
  return value;
}

const LENGTHS = { person: 64, label: 100, environment: 120 } as const;

function written(value: string | null, limit: number): string | null {
  const text = value?.trim() ?? '';
  return text === '' || text.length > limit ? null : text;
}

function oneOf<T extends string>(values: readonly T[], value: string | null): T | null {
  return values.find((entry) => entry === value) ?? null;
}

export function readFilter(search: string): BoardFilter {
  const asked = new URLSearchParams(search);
  const words = (asked.get('words') ?? '').slice(0, MAX_WORDS);
  return {
    who: written(asked.get('who'), LENGTHS.person),
    by: written(asked.get('by'), LENGTHS.person),
    kind: oneOf(BOARD_KINDS, asked.get('kind')),
    is: oneOf(BOARD_STATES, asked.get('is')),
    label: written(asked.get('label'), LENGTHS.label),
    severity: oneOf(SEVERITIES, asked.get('severity')),
    priority: oneOf(PRIORITIES, asked.get('priority')),
    environment: written(asked.get('environment'), LENGTHS.environment),
    muted: asked.get('muted') === '1',
    words,
    search: words.trim() !== '' && asked.get('search') === '1',
    order: oneOf(BOARD_ORDERS, asked.get('order')) ?? 'urgent',
  };
}

export function filterSearch(filter: BoardFilter, project: string | null): string {
  const query = new URLSearchParams();
  if (project !== null) query.set('project', project);
  for (const name of ['who', 'by', 'kind', 'is', 'label', 'severity', 'priority', 'environment'] as const) {
    const value = filter[name];
    if (value !== null) query.set(name, value);
  }
  if (filter.muted) query.set('muted', '1');
  if (filter.words.trim() !== '') {
    query.set('words', filter.words);
    if (filter.search) query.set('search', '1');
  }
  if (filter.order !== 'urgent') query.set('order', filter.order);
  const text = query.toString();
  return text === '' ? '' : `?${text}`;
}

export function isFiltered(filter: BoardFilter): boolean {
  return FACETS.some((facet) => filter[facet] !== null) || filter.muted || filter.words.trim() !== '';
}

export function isWordsAlone(filter: BoardFilter): boolean {
  return filter.words.trim() !== '' && !filter.muted && FACETS.every((facet) => filter[facet] === null);
}

function assigneesOf(ticket: Pick<Ticket, 'assignee' | 'assignees'>): readonly { id: string; handle: string }[] {
  if (ticket.assignees.length > 0) return ticket.assignees;
  return ticket.assignee == null ? [] : [ticket.assignee];
}

function authorOf(ticket: Pick<Ticket, 'author'>): { id: string; handle: string | null } | null {
  const author = ticket.author;
  if (author == null || (author.kind !== 'user' && author.kind !== 'github') || author.userId == null) return null;
  return { id: author.userId, handle: author.handle ?? null };
}

export type Known = ReadonlyMap<string, { name: string; handle: string }>;

export function knownPeople({
  people,
  tickets,
  views,
  me,
}: {
  people: readonly DeskPerson[];
  tickets: readonly Ticket[];
  views: readonly SavedBoardView[];
  me: Pick<Me, 'id' | 'handle' | 'displayName'>;
}): Known {
  const known = new Map<string, { name: string; handle: string }>();
  const add = (id: string, name: string, handle: string) => {
    if (!known.has(id)) known.set(id, { name, handle });
  };
  for (const person of people) add(person.id, person.displayName ?? person.handle, person.handle);
  add(me.id, me.displayName ?? me.handle, me.handle);
  for (const ticket of tickets) {
    for (const person of assigneesOf(ticket)) add(person.id, person.handle, person.handle);
    const author = authorOf(ticket);
    if (author?.handle != null) add(author.id, author.handle, author.handle);
  }
  for (const view of views) {
    for (const choice of [view.filters.assignee, view.filters.createdBy]) {
      if (choice?.kind === 'user') add(choice.id, choice.handle, choice.handle);
    }
  }
  return known;
}

export function knownFilter(
  filter: BoardFilter,
  known: Known,
  { complete, seesGithub }: { complete: boolean; seesGithub: boolean },
): BoardFilter {
  const person = (id: string | null) => (id === null || !complete || known.has(id) ? id : null);
  return {
    ...filter,
    who: filter.who === NOBODY || filter.who === UNASSIGNED ? filter.who : person(filter.who),
    by: person(filter.by),
    is: filter.is === 'failing' && !seesGithub ? null : filter.is,
  };
}

function failsChecks(ticket: Pick<Ticket, 'pullRequest'>): boolean {
  const pull = ticket.pullRequest;
  return pull != null && pull.staleSince == null && pull.checks.verdict === 'failure';
}

function statesOf(ticket: Ticket, facts: FilterFacts): BoardState[] {
  const states: BoardState[] = [];
  if (isNew(ticket, facts.now)) states.push('new');
  if (facts.seesGithub && failsChecks(ticket)) states.push('failing');
  if ((ticket.blockedBy ?? []).length > 0) states.push('blocked');
  return states;
}

function kindsOf(ticket: Ticket): BoardKind[] {
  if (ticket.source === 'error') return ['error'];
  if (ticket.source === 'github') return ['issue'];
  return ticket.type === 'bug' ? ['filed', 'bug'] : ['filed'];
}

function holdersOf(ticket: Ticket): string[] {
  const people = assigneesOf(ticket);
  if (people.length > 0) return people.map((person) => person.id);
  return ticket.status.category === 'done' ? [UNASSIGNED] : [UNASSIGNED, NOBODY];
}

function valuesOf(ticket: Ticket, facet: Facet, facts: FilterFacts): readonly string[] {
  switch (facet) {
    case 'severity':
      return ticket.severity == null ? [] : [ticket.severity];
    case 'priority':
      return ticket.priority == null ? [] : [ticket.priority];
    case 'kind':
      return kindsOf(ticket);
    case 'is':
      return statesOf(ticket, facts);
    case 'who':
      return holdersOf(ticket);
    case 'by': {
      const author = authorOf(ticket);
      return author === null ? [] : [author.id];
    }
    case 'label':
      return ticket.labels.map((label) => label.toLowerCase());
    case 'environment':
      return ticket.environments.map((environment) => placeOf(ticket, facts, environment).toLowerCase());
    default:
      return facet satisfies never;
  }
}

function wantedOf(filter: BoardFilter, facet: Facet): string | null {
  const value = filter[facet];
  if (value === null) return null;
  return facet === 'label' || facet === 'environment' ? value.toLowerCase() : value;
}

function holdsTyped(ticket: Ticket, typed: string, found: ReadonlySet<string> | null): boolean {
  if (found?.has(ticket.key) === true) return true;
  return holdsWords(ticket, queryWords(typed));
}

export function matches(ticket: Ticket, filter: BoardFilter, facts: FilterFacts): boolean {
  if (filter.muted && ticket.muted !== true) return false;
  if (!holdsTyped(ticket, filter.words, facts.found)) return false;
  return FACETS.every((facet) => {
    const wanted = wantedOf(filter, facet);
    if (wanted === null || valuesOf(ticket, facet, facts).includes(wanted)) return true;
    return facet === 'environment' && ticket.environments.some((environment) => environment.toLowerCase() === wanted);
  });
}

export function withChoice(filter: BoardFilter, facet: Facet, value: string | null): BoardFilter {
  switch (facet) {
    case 'severity':
      return { ...filter, severity: oneOf(SEVERITIES, value) };
    case 'priority':
      return { ...filter, priority: oneOf(PRIORITIES, value) };
    case 'kind':
      return { ...filter, kind: oneOf(BOARD_KINDS, value) };
    case 'is':
      return { ...filter, is: oneOf(BOARD_STATES, value) };
    case 'who':
      return { ...filter, who: value };
    case 'by':
      return { ...filter, by: value };
    case 'label':
      return { ...filter, label: value };
    case 'environment':
      return { ...filter, environment: value };
    default:
      return facet satisfies never;
  }
}

export type Choice = { value: string; name: string; count: number | null; on: boolean };

export type Counts = { values: ReadonlyMap<string, number>; names: readonly string[] };

type Candidate = { value: string; name: string };

function peopleCandidates(ids: Iterable<string>, meId: string, known: Known): Candidate[] {
  const found = [...ids].flatMap((id) => {
    const person = known.get(id);
    return person === undefined || id === meId ? [] : [{ id, full: person.name, first: firstName(person.name) }];
  });
  const shared = new Set(
    found.filter((one) => found.some((other) => other.id !== one.id && other.first === one.first)).map((one) => one.id),
  );
  const others = found
    .map((one) => ({ value: one.id, name: shared.has(one.id) ? one.full : one.first }))
    .sort((left, right) => left.name.localeCompare(right.name));
  const [me] = [...ids].filter((id) => id === meId);
  return me === undefined ? others : [{ value: me, name: 'You' }, ...others];
}

function writtenNames(facet: 'label' | 'environment', tickets: readonly Ticket[], facts: FilterFacts): string[] {
  return tickets.flatMap((ticket) =>
    facet === 'label' ? ticket.labels : ticket.environments.map((environment) => placeOf(ticket, facts, environment)),
  );
}

function namedCandidates(values: Iterable<string>, names: readonly string[], chosen: string | null): Candidate[] {
  const spelled = new Map<string, string>();
  for (const name of names) {
    if (!spelled.has(name.toLowerCase())) spelled.set(name.toLowerCase(), name);
  }
  return [...values]
    .map((value) => ({ value, name: spelled.get(value) ?? chosen ?? value }))
    .sort((left, right) => left.name.localeCompare(right.name));
}

function candidatesOf(
  facet: Facet,
  values: ReadonlySet<string>,
  names: readonly string[],
  filter: BoardFilter,
  facts: FilterFacts,
  meId: string,
  known: Known,
): Candidate[] {
  switch (facet) {
    case 'severity':
      return SEVERITIES.map((value) => ({ value, name: value }));
    case 'priority':
      return PRIORITIES.map((value) => ({ value, name: value }));
    case 'kind':
      return BOARD_KINDS.map((value) => ({ value, name: KIND_NAMES[value].choice }));
    case 'is':
      return BOARD_STATES.filter((value) => value !== 'failing' || facts.seesGithub).map((value) => ({
        value,
        name: STATE_NAMES[value].choice,
      }));
    case 'who': {
      const people = [...values].filter((value) => value !== NOBODY && value !== UNASSIGNED);
      return [{ value: NOBODY, name: 'Nobody' }, ...peopleCandidates(people, meId, known)];
    }
    case 'by':
      return peopleCandidates(values, meId, known);
    case 'label':
    case 'environment':
      return namedCandidates(values, names, filter[facet]);
    default:
      return facet satisfies never;
  }
}

export function countsOf(facet: Facet, tickets: readonly Ticket[], filter: BoardFilter, facts: FilterFacts): Counts {
  const rest = withChoice(filter, facet, null);
  const values = new Map<string, number>();
  for (const ticket of tickets) {
    if (!matches(ticket, rest, facts)) continue;
    for (const value of new Set(valuesOf(ticket, facet, facts))) values.set(value, (values.get(value) ?? 0) + 1);
  }
  const names = facet === 'label' || facet === 'environment' ? writtenNames(facet, tickets, facts) : [];
  return { values, names };
}

export function choicesFrom({
  facet,
  counts,
  counted,
  filter,
  facts,
  meId,
  known,
}: {
  facet: Facet;
  counts: Counts;
  counted: boolean;
  filter: BoardFilter;
  facts: FilterFacts;
  meId: string;
  known: Known;
}): Choice[] {
  const chosen = wantedOf(filter, facet);
  const values = new Set(counts.values.keys());
  if (chosen !== null && chosen !== UNASSIGNED) values.add(chosen);
  const on = (value: string) => value === chosen || (facet === 'who' && value === NOBODY && chosen === UNASSIGNED);
  return candidatesOf(facet, values, counts.names, filter, facts, meId, known).flatMap((candidate) => {
    const count = counts.values.get(candidate.value) ?? 0;
    const choice = { ...candidate, count: counted ? count : null, on: on(candidate.value) };
    return count > 0 || choice.on ? [choice] : [];
  });
}

export function mutedCount(tickets: readonly Ticket[], filter: BoardFilter, facts: FilterFacts): number {
  const rest = { ...filter, muted: false };
  return tickets.filter((ticket) => ticket.muted === true && matches(ticket, rest, facts)).length;
}

function changedMs(ticket: Pick<Ticket, 'createdAt' | 'updatedAt'>): number {
  return epochMs(ticket.updatedAt ?? ticket.createdAt);
}

export function compareKeys(left: string, right: string): number {
  const cut = (key: string) => {
    const at = key.lastIndexOf('-');
    return [key.slice(0, at), Number(key.slice(at + 1))] as const;
  };
  const [leftProject, leftNumber] = cut(left);
  const [rightProject, rightNumber] = cut(right);
  return leftProject.localeCompare(rightProject) || leftNumber - rightNumber;
}

function weighed(ticket: Ticket, order: BoardOrder, now: string, ranks: ReadonlyMap<string, number> | null): number {
  switch (order) {
    case 'urgent':
      return ranks?.get(ticket.key) ?? urgency(ticket, now);
    case 'changed':
      return changedMs(ticket);
    case 'often':
      return ticket.errorsDay?.now ?? 0;
    case 'seen':
      return ticket.occurrences == null ? 0 : epochMs(ticket.occurrences.lastSeenAt);
    default:
      return order satisfies never;
  }
}

export function ordered(
  tickets: readonly Ticket[],
  order: BoardOrder,
  now: string,
  ranks: ReadonlyMap<string, number> | null = null,
): Ticket[] {
  return tickets
    .map((ticket) => ({ ticket, weight: weighed(ticket, order, now, ranks), changed: changedMs(ticket) }))
    .sort(
      (left, right) =>
        right.weight - left.weight || right.changed - left.changed || compareKeys(left.ticket.key, right.ticket.key),
    )
    .map((entry) => entry.ticket);
}

export type Phrase = { key: Facet | 'muted' | 'words'; text: string };

function personSaid(id: string, meId: string, known: Known): string {
  if (id === meId) return 'you';
  const person = known.get(id);
  return person === undefined ? 'somebody' : firstName(person.name);
}

function whoSaid(who: string, meId: string, known: Known): string {
  if (who === NOBODY) return 'unassigned';
  if (who === UNASSIGNED) return 'unassigned, closed ones too';
  return `with ${personSaid(who, meId, known)}`;
}

export function phrasesOf(
  filter: BoardFilter,
  meId: string,
  known: Known,
  place: (environment: string) => string = (environment) => environment,
): Phrase[] {
  const { severity, priority, kind, who, by, label, environment } = filter;
  const words = filter.words.trim();
  const said: [Phrase['key'], string | null][] = [
    ['severity', severity === null ? null : `at ${severity}`],
    ['priority', priority === null ? null : `with ${priority}`],
    ['kind', kind === null ? null : KIND_NAMES[kind].said],
    ['is', filter.is === null ? null : STATE_NAMES[filter.is].said],
    ['who', who === null ? null : whoSaid(who, meId, known)],
    ['by', by === null ? null : `filed by ${personSaid(by, meId, known)}`],
    ['label', label === null ? null : `labelled ${label}`],
    ['environment', environment === null ? null : `seen on ${place(environment)}`],
    ['muted', filter.muted ? 'muted' : null],
    ['words', words === '' ? null : `about “${words}”`],
  ];
  return said.flatMap(([key, text]) => (text === null ? [] : [{ key, text }]));
}

const READS_ON = /^(?:at|with|about|seen|labelled|filed) /;

export function joinOf(index: number, text: string): ' ' | ', ' {
  return index === 0 && READS_ON.test(text) ? ' ' : ', ';
}

export function countOf(shown: number | null, total: number, filtered: boolean): string {
  if (shown === null) return 'Tickets';
  const noun = total === 1 ? 'ticket' : 'tickets';
  return filtered ? `${number(shown)} of ${number(total)} ${noun}` : `${number(total)} ${noun}`;
}
