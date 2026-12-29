import {
  type BodySearchCoverage,
  type DeskIgnoreRule,
  type IgnoreRule,
  PRIORITIES,
  type SavedBoardView,
  SEVERITIES,
  type Ticket,
  type Workflow,
} from '@web/api.ts';
import { archiveSearch } from '@web/archive-model.ts';
import {
  type BoardFilter,
  type FilterFacts,
  filterSearch,
  isFiltered,
  isWordsAlone,
  matches,
  NO_FILTER,
  NOBODY,
} from '@web/board-filter-model.ts';
import { onBoard, poolOf } from '@web/board-groups-model.ts';
import { isArchiveStatus } from '@web/board-model.ts';
import { urgency } from '@web/next-step-model.ts';
import { ALL_PROJECTS_PARAM, type ScopeProject, scopedPath, sortedProjects } from '@web/project-scope-model.ts';
import { number } from '@web/say.ts';
import {
  CLIENTS_PATH,
  DESK_AGENT_PATH,
  DESK_LINKS,
  DESK_SETTINGS_PATH,
  NEW_PROJECT_PATH,
  PEOPLE_PATH,
  PROJECTS_PATH,
  projectLinks,
  projectSettingsPath,
  TRACKING_PATH,
  WORKFLOW_PATH,
} from '@web/settings-pages-model.ts';
import { byRelevance, foldText, isSmallWord, queryWords } from '@web/text-match.ts';

export const TICKETS_LISTED = 7;
const PAGES_LISTED = 8;
const RULES_LISTED = 4;

export type FindReader = { meId: string; admin: boolean; seesGithub: boolean };

export function exampleQueries({ seesGithub, readsGithub }: { seesGithub: boolean; readsGithub: boolean }): string[] {
  return ['my tickets', 'unassigned S1', ...(seesGithub && readsGithub ? ['failed checks'] : []), 'new errors'];
}

const TOKENS = /"[^"]*"|“[^“”]*”|„[^“”]*[“”]|\S+/g;
const QUOTE_FIRST = /^["“„]/;
const FILLER = /^tickets?$/;

function meaningOf(word: string, { meId, seesGithub }: FindReader): Partial<BoardFilter> | null {
  const severity = SEVERITIES.find((level) => level.toLowerCase() === word);
  if (severity !== undefined) return { severity };
  const priority = PRIORITIES.find((level) => level.toLowerCase() === word);
  if (priority !== undefined) return { priority };
  if (/^(my|mine|me)$/.test(word)) return { who: meId };
  if (/^(nobody|unassigned)$/.test(word)) return { who: NOBODY };
  if (/^errors?$/.test(word)) return { kind: 'error' };
  if (/^bugs?$/.test(word)) return { kind: 'bug' };
  if (/^issues?$/.test(word)) return { kind: 'issue' };
  if (word === 'new' || word === 'blocked') return { is: word };
  if (seesGithub && /^fail(ing|ed)$/.test(word)) return { is: 'failing' };
  return word === 'muted' ? { muted: true } : null;
}

export function understood(typed: string, reader: FindReader): BoardFilter {
  let filter: BoardFilter = NO_FILTER;
  const rest: string[] = [];
  for (const token of typed.match(TOKENS) ?? []) {
    const meant = QUOTE_FIRST.test(token) ? null : meaningOf(foldText(token), reader);
    if (meant === null) rest.push(token);
    else filter = { ...filter, ...meant };
  }
  if (!isFiltered(filter)) return { ...NO_FILTER, words: typed.trim() };
  const words = rest.filter((token) => {
    const word = foldText(token);
    return !FILLER.test(word) && !isSmallWord(word) && !(word === 'checks' && filter.is === 'failing');
  });
  return { ...filter, words: words.join(' ') };
}

type FindBoard = { tickets: readonly Ticket[]; workflow: Workflow };

export type ServerWords = {
  board: readonly Ticket[];
  boardTotal: number;
  archived: readonly Ticket[];
  archivedTotal: number;
};

export type GithubWords = {
  words: string;
  tickets: readonly Ticket[];
  total: number;
  coverage: BodySearchCoverage | null;
};

export type ServerFilter = 'pending' | { tickets: readonly Ticket[]; unloaded: number } | null;

export type TicketSources = {
  board: FindBoard;
  server: ReadonlyMap<string, ServerWords>;
  filtered?: ServerFilter;
  github: GithubWords | null;
  now: string;
};

export function narrowedBeyondWords(typed: string, reader: FindReader): BoardFilter | null {
  const meant = understood(typed, reader);
  return isFiltered({ ...meant, words: '' }) ? meant : null;
}

function factsOf(reader: FindReader, now: string, found: ReadonlySet<string> | null): FilterFacts {
  return { now, seesGithub: reader.seesGithub, found };
}

function keysOf(tickets: readonly Ticket[]): Set<string> {
  return new Set(tickets.map((ticket) => ticket.key));
}

export function wordsToAsk(typed: string, reader: FindReader, board: FindBoard | null, now: string): string[] {
  const raw = typed.trim();
  if (raw === '') return [];
  const meant = understood(raw, reader);
  if (!isFiltered({ ...meant, words: '' })) return [raw];
  const onTheBoard = board === null ? [] : onBoard(board.tickets, board.workflow);
  if (onTheBoard.some((ticket) => matches(ticket, meant, factsOf(reader, now, null)))) {
    return meant.words === '' ? [] : [meant.words];
  }
  return meant.words === '' ? [raw] : [meant.words, raw];
}

const KEY_SHAPE = /^[a-z][a-z0-9]{1,9}-[1-9]\d*$/i;

function open(ticket: Ticket): number {
  return ticket.status.category === 'done' ? 1 : 0;
}

function openFirst(tickets: readonly Ticket[], now: string): Ticket[] {
  return [...tickets].sort((left, right) => open(left) - open(right) || urgency(right, now) - urgency(left, now));
}

type ListedTicket = { ticket: Ticket; archived: boolean };

type FoundTickets = {
  filter: BoardFilter;
  listed: ListedTicket[];
  keys: string[];
  onBoard: number | null;
  onBoardListed: number;
  archived: number | null;
  archivedListed: number;
  github: number;
};

export const NOTHING: FoundTickets = {
  filter: NO_FILTER,
  listed: [],
  keys: [],
  onBoard: 0,
  onBoardListed: 0,
  archived: 0,
  archivedListed: 0,
  github: 0,
};

function filteredTickets({ filtered = null }: TicketSources): readonly Ticket[] {
  return filtered === null || filtered === 'pending' ? [] : filtered.tickets;
}

function effectiveFilter(typed: string, reader: FindReader, sources: TicketSources): BoardFilter {
  const { board, server, now } = sources;
  const meant = understood(typed, reader);
  const plain = { ...NO_FILTER, words: typed.trim() };
  if (!isFiltered({ ...meant, words: '' })) return plain;
  const onTheBoard = onBoard(board.tickets, board.workflow);
  if (onTheBoard.some((ticket) => matches(ticket, meant, factsOf(reader, now, null)))) return meant;
  const beyond = filteredTickets(sources);
  if (beyond.some((ticket) => matches(ticket, meant, factsOf(reader, now, keysOf(beyond))))) return meant;
  const asked = meant.words === '' ? undefined : server.get(meant.words);
  if (asked === undefined || onTheBoard.some((ticket) => matches(ticket, plain, factsOf(reader, now, null)))) {
    return plain;
  }
  const pool = poolOf(board.tickets, board.workflow, asked.board);
  const facts = factsOf(reader, now, keysOf(asked.board));
  return pool.some((ticket) => matches(ticket, meant, facts)) ? meant : plain;
}

function archivedCount(words: string, waiting: boolean, total: number): number | null {
  if (words === '') return 0;
  return waiting ? null : total;
}

function boardCount(
  filter: BoardFilter,
  held: number,
  server: ServerWords | undefined,
  filtered: ServerFilter,
): number {
  if (server !== undefined && isWordsAlone(filter)) return Math.max(held, server.boardTotal);
  if (filtered === null || filtered === 'pending' || filter.is !== null) return held;
  return held + filtered.unloaded;
}

function once(tickets: readonly Ticket[]): Ticket[] {
  return [...new Map(tickets.map((ticket) => [ticket.key, ticket])).values()];
}

export function foundTickets(typed: string, reader: FindReader, sources: TicketSources): FoundTickets {
  const raw = typed.trim();
  if (raw === '') return NOTHING;
  const { board, now } = sources;
  const filter = effectiveFilter(raw, reader, sources);
  const archivedStatuses = new Set(board.workflow.statuses.filter(isArchiveStatus).map((status) => status.key));
  const isArchived = (ticket: Ticket) => archivedStatuses.has(ticket.status.key);
  const server = filter.words === '' ? undefined : sources.server.get(filter.words);
  const narrowed = isFiltered({ ...filter, words: '' });
  const waiting = (filter.words !== '' && server === undefined) || (narrowed && sources.filtered === 'pending');
  const github = sources.github?.words === filter.words ? sources.github : null;
  const fromGithub = github?.tickets ?? [];
  const serverBoard = server?.board ?? [];
  const serverKeys = keysOf(serverBoard);
  const extraBoard = fromGithub.filter((ticket) => !isArchived(ticket) && !serverKeys.has(ticket.key));
  const answeredBoard = once([...serverBoard, ...extraBoard, ...(narrowed ? filteredTickets(sources) : [])]);
  const found = keysOf(answeredBoard);
  const facts = factsOf(reader, now, found);
  const onTheBoard = poolOf(board.tickets, board.workflow, answeredBoard).filter((ticket) =>
    matches(ticket, filter, facts),
  );
  const serverArchived = server?.archived ?? [];
  const facetsOnly = { ...filter, words: '' };
  const archived = serverArchived.filter((ticket) => matches(ticket, facetsOnly, facts));
  const local = onBoard(board.tickets, board.workflow).filter((ticket) =>
    matches(ticket, filter, factsOf(reader, now, null)),
  );
  const localKeys = keysOf(local);
  const githubOnly = keysOf(extraBoard);
  const beyond = onTheBoard.filter((ticket) => !localKeys.has(ticket.key) && !githubOnly.has(ticket.key));
  const ordered = filter.words === '' ? openFirst([...local, ...beyond], now) : byRelevance(local, filter.words);
  const added = server === undefined ? [] : byRelevance([...beyond, ...archived], filter.words);
  const keyWanted = KEY_SHAPE.test(raw) && !local.some((ticket) => ticket.key === raw.toUpperCase());
  const keyed = waiting ? [] : byRelevance([...local, ...added], filter.words);
  const first = keyWanted ? keyed : [...ordered, ...added];
  const shownKeys = keysOf(first);
  const searched = keysOf([...serverBoard, ...serverArchived]);
  const extras =
    github === null
      ? []
      : byRelevance(
          fromGithub.filter((ticket) => !shownKeys.has(ticket.key) && !searched.has(ticket.key)),
          filter.words,
        );
  const listed = [...first.slice(0, TICKETS_LISTED), ...extras.slice(0, TICKETS_LISTED)].map((ticket) => ({
    ticket,
    archived: isArchived(ticket),
  }));
  const complete = github !== null && github.total <= github.tickets.length;
  const archivedTotal = complete ? fromGithub.filter(isArchived).length : (server?.archivedTotal ?? 0);
  return {
    filter,
    listed,
    keys: [...first, ...extras].map((ticket) => ticket.key),
    onBoard: waiting
      ? null
      : boardCount(filter, onTheBoard.length, server, narrowed ? (sources.filtered ?? null) : null),
    onBoardListed: listed.filter((entry) => !entry.archived).length,
    archived: archivedCount(filter.words, waiting, archivedTotal),
    archivedListed: listed.filter((entry) => entry.archived).length,
    github:
      github === null || server === undefined
        ? 0
        : Math.max(0, github.total - server.boardTotal - server.archivedTotal),
  };
}

type PageEntry = { label: string; to: string; also: string };

const ALSO: Readonly<Record<string, string>> = {
  [CLIENTS_PATH]: 'mcp claude codex token ai',
  [PROJECTS_PATH]: 'project',
  [DESK_SETTINGS_PATH]: 'colour color logo',
  [WORKFLOW_PATH]: 'status column board',
  [TRACKING_PATH]: 'follow close release rule',
  [DESK_AGENT_PATH]: 'ai agent anthropic claude price cost',
  [PEOPLE_PATH]: 'invite admin member role user',
  sources:
    'python javascript node java go php curl http opentelemetry otlp victorialogs victoriatraces collector token',
  repositories: 'github pull request issues',
  environments: 'release version production staging dev',
  privacy: 'patient personal data hidden healthcare',
  ignored: 'noise drop rule',
  agent: 'limit cost analysis',
};

function alsoOf(to: string): string {
  const slug = to.split('/').at(-1) ?? '';
  return ALSO[to] ?? (to.startsWith(PROJECTS_PATH) ? (ALSO[slug] ?? '') : '');
}

export function findPages({
  projects,
  admin,
  places,
}: {
  projects: readonly ScopeProject[];
  admin: boolean;
  places: { today: string; board: string; archive: string };
}): PageEntry[] {
  const listed = sortedProjects(projects);
  const main: PageEntry[] = [
    { label: 'Today', to: places.today, also: '' },
    { label: 'Board', to: places.board, also: '' },
    { label: 'Archive', to: places.archive, also: '' },
    { label: 'Connect an AI client', to: CLIENTS_PATH, also: alsoOf(CLIENTS_PATH) },
    ...listed.map((project) => ({
      label: project.name,
      to: scopedPath('/today', project.key),
      also: project.key,
    })),
  ];
  if (!admin) return main;
  const desk = [
    { to: NEW_PROJECT_PATH, label: 'New project' },
    ...DESK_LINKS.filter((link) => link.to !== CLIENTS_PATH),
  ];
  return [
    ...main,
    ...desk.map((link) => ({
      label: link.to === NEW_PROJECT_PATH ? link.label : `Settings: ${link.label}`,
      to: link.to,
      also: alsoOf(link.to),
    })),
    ...listed.flatMap((project) =>
      projectLinks(project.key).map((link) => ({
        label: `${project.name}: ${link.label}`,
        to: link.to,
        also: alsoOf(link.to),
      })),
    ),
  ];
}

type Deed = 'new-ticket' | 'theme' | 'shortcuts';

type DeedEntry = { deed: Deed; label: string };

export function findDeeds({ canStart, dark }: { canStart: boolean; dark: boolean }): DeedEntry[] {
  return [
    ...(canStart ? [{ deed: 'new-ticket' as const, label: 'New ticket' }] : []),
    { deed: 'theme', label: dark ? 'Light theme' : 'Dark theme' },
    { deed: 'shortcuts', label: 'Keyboard shortcuts' },
  ];
}

export type AskState = 'idle' | 'waits' | 'done' | 'failed' | 'out';

export type ServerState = {
  pending: boolean;
  failure: 'failed' | 'out' | null;
  offersGithub: boolean;
  github: { state: AskState; coverage: BodySearchCoverage | null; found: number };
};

type ServerLine = { text: string; act: 'github' | 'retry' | null };

const SEARCHING: ServerLine = { text: 'Searching', act: null };
const SIGNED_OUT: ServerLine = { text: 'You are signed out.', act: null };
const DID_NOT_WORK = 'That did not work. Try again';

function answered(coverage: BodySearchCoverage | null, found: number): ServerLine {
  if (coverage === 'unavailable' || coverage === 'skipped') return { text: DID_NOT_WORK, act: 'github' };
  if (coverage === 'partial' || coverage === 'rate_limited') {
    return { text: 'GitHub answered only in part. There may be more.', act: null };
  }
  return { text: found > 0 ? `GitHub found ${number(found)} more.` : 'Nothing more there.', act: null };
}

export function serverLine({ pending, failure, offersGithub, github }: ServerState): ServerLine | null {
  if (pending) return SEARCHING;
  if (failure === 'out') return SIGNED_OUT;
  if (failure === 'failed') return { text: DID_NOT_WORK, act: 'retry' };
  if (!offersGithub) return null;
  switch (github.state) {
    case 'idle':
      return { text: 'Search the texts of GitHub issues', act: 'github' };
    case 'waits':
      return SEARCHING;
    case 'out':
      return SIGNED_OUT;
    case 'failed':
      return { text: DID_NOT_WORK, act: 'github' };
    case 'done':
      return answered(github.coverage, github.found);
    default:
      return github.state satisfies never;
  }
}

type ListedRule = Pick<IgnoreRule, 'id' | 'field' | 'pattern' | 'reason' | 'enabled'>;

export type Answer =
  | { kind: 'example'; id: string; text: string }
  | { kind: 'page'; id: string; label: string; to: string }
  | { kind: 'deed'; id: string; label: string; deed: Deed }
  | { kind: 'ticket'; id: string; ticket: Ticket; archived: boolean }
  | { kind: 'view'; id: string; view: SavedBoardView }
  | { kind: 'rule'; id: string; rule: ListedRule; of: string; to: string }
  | { kind: 'more'; id: string; label: string; to: string }
  | { kind: 'server'; id: string; line: ServerLine };

type Section = { name: string; answers: Answer[] };

type FindInput = {
  typed: string;
  examples: readonly string[];
  found: FoundTickets;
  pages: readonly PageEntry[];
  deeds: readonly DeedEntry[];
  views: readonly SavedBoardView[];
  rules: readonly IgnoreRule[];
  deskRules: readonly DeskIgnoreRule[];
  deskRulesAt: string | null;
  projects: readonly ScopeProject[];
  line: ServerLine | null;
};

function fits(text: string, words: readonly string[]): boolean {
  const folded = foldText(text);
  return words.every((word) => folded.includes(word));
}

function more(found: FoundTickets, projects: readonly ScopeProject[]): Answer[] {
  const scope = projects.length > 1 ? ALL_PROJECTS_PARAM : null;
  const search = found.github > 0;
  const answers: Answer[] = [];
  if (found.onBoard !== null && found.onBoard > found.onBoardListed) {
    const to = `/board${filterSearch({ ...found.filter, search }, scope)}`;
    answers.push({ kind: 'more', id: 'board', label: `Show all ${number(found.onBoard)} on the board`, to });
  }
  if (found.archived !== null && found.archived > found.archivedListed) {
    const to = `/archive${archiveSearch({ words: found.filter.words, kind: 'all', search }, scope)}`;
    answers.push({ kind: 'more', id: 'archive', label: `Show all ${number(found.archived)} in the archive`, to });
  }
  return answers;
}

function ruleAnswers(
  { rules, deskRules, deskRulesAt }: FindInput,
  words: readonly string[],
  projectName: (key: string) => string,
): Answer[] {
  const own = rules.map((rule) => ({ rule, of: projectName(rule.project), at: rule.project }));
  const wide = deskRulesAt === null ? [] : deskRules.map((rule) => ({ rule, of: 'The whole desk', at: deskRulesAt }));
  return [...own, ...wide]
    .filter(({ rule }) => fits(`${ruleLabel(rule)} ${rule.reason}`, words))
    .slice(0, RULES_LISTED)
    .map(
      ({ rule, of, at }): Answer => ({
        kind: 'rule',
        id: `rule-${rule.id}`,
        rule,
        of,
        to: projectSettingsPath(at, 'ignored'),
      }),
    );
}

export function findSections(input: FindInput): Section[] {
  const { typed, found, pages, deeds, views, projects, line } = input;
  const raw = typed.trim();
  if (raw === '') {
    const answers = input.examples.map((text): Answer => ({ kind: 'example', id: `example-${text}`, text }));
    return [{ name: 'For example', answers }];
  }
  const words = queryWords(raw);
  const starts = (label: string) => foldText(label).startsWith(foldText(raw));
  const pageAnswer = ({ label, to }: PageEntry): Answer => ({ kind: 'page', id: `page-${to}-${label}`, label, to });
  const deedAnswer = ({ label, deed }: DeedEntry): Answer => ({ kind: 'deed', id: `deed-${deed}`, label, deed });
  const matching = words.length === 0 ? [] : pages.filter((page) => fits(`${page.label} ${page.also}`, words));
  const shownPages = matching.slice(0, PAGES_LISTED);
  const shownDeeds = words.length === 0 ? [] : deeds.filter((deed) => fits(deed.label, words));
  const exactPages = shownPages.filter((page) => starts(page.label));
  const exactDeeds = shownDeeds.filter((deed) => starts(deed.label));
  const projectName = (key: string) => projects.find((project) => project.key === key)?.name ?? key;
  const sections: Section[] = [
    { name: 'Do', answers: exactDeeds.map(deedAnswer) },
    { name: 'Pages', answers: exactPages.map(pageAnswer) },
    {
      name: 'Tickets',
      answers: found.listed.map(
        ({ ticket, archived }): Answer => ({ kind: 'ticket', id: `ticket-${ticket.key}`, ticket, archived }),
      ),
    },
    {
      name: 'Your views',
      answers: views
        .filter((view) => fits(view.name, words))
        .map((view): Answer => ({ kind: 'view', id: `view-${view.id}`, view })),
    },
    { name: 'Pages', answers: shownPages.filter((page) => !exactPages.includes(page)).map(pageAnswer) },
    { name: 'Ignore rules', answers: ruleAnswers(input, words, projectName) },
    { name: 'Do', answers: shownDeeds.filter((deed) => !exactDeeds.includes(deed)).map(deedAnswer) },
    {
      name: 'More',
      answers: [...more(found, projects), ...(line === null ? [] : [{ kind: 'server' as const, id: 'server', line }])],
    },
  ];
  return sections.filter((section) => section.answers.length > 0);
}

export function ruleLabel(rule: Pick<IgnoreRule, 'field' | 'pattern'>): string {
  return `${rule.field.charAt(0).toUpperCase()}${rule.field.slice(1)} ${rule.pattern}`;
}

export function ruleHint(rule: Pick<IgnoreRule, 'enabled' | 'reason'>, of: string): string {
  return `${of}. ${rule.enabled ? rule.reason : 'Off.'}`;
}

export function matchesSomething(sections: readonly Section[]): boolean {
  return sections.some((section) => section.answers.some((answer) => answer.kind !== 'server'));
}
