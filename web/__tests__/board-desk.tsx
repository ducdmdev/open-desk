import '@web/styles.css';
import {
  createApiClient,
  type DeskIgnoreRule,
  type FetchLike,
  type IgnoreRule,
  type Me,
  type SavedBoardView,
  type SetupState,
  type Workflow,
} from '@web/api.ts';
import { DESK_ROUTES } from '@web/app.tsx';
import { ApiContext } from '@web/session.tsx';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { render } from 'vitest-browser-react';
import desk from './fixtures/desk.json';
import {
  acmeOverview,
  acmeTickets,
  type FakeOverview,
  type FakeTicket,
  hoursAgo,
  PERSONS,
  SETUP,
  WORKFLOW,
} from './today-desk.tsx';

type Status = Workflow['statuses'][number];

const ARCHIVED: Status = {
  id: 's-archived',
  key: 'archived',
  name: 'Archived',
  position: 9,
  category: 'done',
  color: '#64748b',
  isInitial: false,
  isTerminal: true,
  lifecycleRole: null,
  boardVisibility: 'archive',
};

export const BOARD_WORKFLOW: Workflow = {
  ...WORKFLOW,
  statuses: [...WORKFLOW.statuses, ARCHIVED],
  transitions: [...WORKFLOW.transitions, { id: 'closed-archived', from: 'closed', to: 'archived', name: 'Archive' }],
};

type BoardTicket = Omit<FakeTicket, 'status'> & {
  status: { key: string; name: string; category: string; color: string };
};

type BoardDeskState = {
  me: Partial<Me>;
  tickets: BoardTicket[];
  total: number | null;
  statusTotals: Record<string, number> | null;
  workflow: Workflow;
  projects: readonly { key: string; name: string }[];
  overview: FakeOverview;
  setup: SetupState;
  views: SavedBoardView[];
  search: { keys: string[]; coverage: 'complete' | 'rate_limited' | 'partial'; deep?: string[] };
  fail: Set<'board' | 'views' | 'search' | 'move' | 'choices'>;
  hang: Set<'board' | 'search' | 'move'>;
  refuseView: boolean;
  repos: readonly string[];
  rules: IgnoreRule[];
  deskRules: DeskIgnoreRule[];
  stays: Set<string>;
  slow: Map<string, number>;
  signedOut: boolean;
  history: Record<string, readonly unknown[]>;
};

type Call = { method: string; path: string; body: unknown };

export type BoardDesk = {
  state: BoardDeskState;
  calls: Call[];
  path: () => string;
  go: (to: string) => Promise<void>;
  written: (method: string, path: string) => unknown[];
  reads: (path: string) => number;
  release: () => void;
};

const PROJECTS = [
  { key: 'SHOP', name: 'Online shop' },
  { key: 'KIOSK', name: 'Store kiosk' },
];

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const FAILED = () => reply({ error: 'internal' }, 500);

function meOf(state: BoardDeskState) {
  return {
    ...PERSONS.alice,
    role: 'admin',
    disabled: false,
    createdAt: hoursAgo(1000),
    via: 'session',
    expiresAt: hoursAgo(-24),
    githubVisible: true,
    aiClientUsed: true,
    ...state.me,
  };
}

function projectViews(state: BoardDeskState) {
  return state.projects.map((project) => ({
    ...project,
    description: null,
    isDefault: project.key === 'SHOP',
    repos: project.key === 'SHOP' ? state.repos.map((repo) => ({ repo, issues: 'all' })) : [],
    areaLabels: [],
    issueLabels: [],
    workRules: null,
    privacy: 'standard',
    agentEnabled: true,
    agentDailyUsdCap: null,
    revision: 1,
  }));
}

function fieldOf(body: unknown, name: string): unknown {
  return typeof body === 'object' && body !== null ? Object.fromEntries(Object.entries(body))[name] : undefined;
}

const SOURCES = ['error', 'github', 'desk'];

function archiveKeys(state: BoardDeskState): Set<string> {
  return new Set(
    state.workflow.statuses.filter((status) => status.boardVisibility === 'archive').map((status) => status.key),
  );
}

function holdsAll(ticket: BoardTicket, term: string): boolean {
  const summary = 'summary' in ticket && typeof ticket.summary === 'string' ? ticket.summary : '';
  const text = `${ticket.key} ${ticket.title} ${summary}`.toLowerCase();
  return term
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== '')
    .every((word) => text.includes(word));
}

const NARROWING = ['severity', 'priority', 'type', 'assignee', 'createdBy', 'label', 'environment', 'muted'];

const OWN_PARAMS: Readonly<Record<string, readonly string[]>> = {
  severity: ['severity'],
  priority: ['priority'],
  kind: ['source', 'type'],
  who: ['assignee'],
  by: ['createdBy'],
  label: ['label'],
  environment: ['environment', 'place'],
  muted: ['muted'],
};

function heldBy(ticket: BoardTicket, who: string, meId: string): boolean {
  const ids: string[] = ticket.assignees.map((person) => person.id);
  if (who === 'nobody') return ids.length === 0 && ticket.status.category !== 'done';
  if (who === 'none') return ids.length === 0;
  return ids.includes(who === 'me' ? meId : who);
}

function authorIdOf(ticket: BoardTicket): string | null {
  const author = 'author' in ticket ? ticket.author : null;
  return typeof author === 'object' && author !== null && 'userId' in author ? String(author.userId) : null;
}

function seenOn(ticket: BoardTicket, environment: string, places: readonly string[]): boolean {
  const seen = ticket.environments.map((value) => value.toLowerCase());
  const named = places.some((place) => {
    const [project, value = ''] = place.split(':');
    return project === ticket.project.key && seen.includes(value.toLowerCase());
  });
  return named || seen.includes(environment.toLowerCase());
}

const fieldIn = (ticket: BoardTicket, name: string): unknown =>
  Object.entries(ticket).find(([key]) => key === name)?.[1];

function fits(ticket: BoardTicket, query: URLSearchParams, meId: string, without: readonly string[] = []): boolean {
  const asked = (name: string) => (without.includes(name) ? null : query.get(name));
  const level = (name: 'severity' | 'priority' | 'type') => {
    const wanted = asked(name);
    return wanted === null || fieldIn(ticket, name) === wanted;
  };
  const source = asked('source');
  const assignee = asked('assignee');
  const createdBy = asked('createdBy');
  const label = asked('label');
  const environment = asked('environment');
  const muted = asked('muted');
  return (
    level('severity') &&
    level('priority') &&
    level('type') &&
    (source === null || !SOURCES.includes(source) || ticket.source === source) &&
    (assignee === null || heldBy(ticket, assignee, meId)) &&
    (createdBy === null || authorIdOf(ticket) === (createdBy === 'me' ? meId : createdBy)) &&
    (label === null || ticket.labels.some((held) => held.toLowerCase() === label.toLowerCase())) &&
    (environment === null || seenOn(ticket, environment, query.getAll('place'))) &&
    (muted === null || fieldIn(ticket, 'muted') === true)
  );
}

function boardTickets(state: BoardDeskState, url: URL): BoardTicket[] {
  const project = url.searchParams.get('project');
  const term = url.searchParams.get('text') ?? '';
  return state.tickets.filter(
    (ticket) =>
      (project === null || ticket.project.key === project) &&
      !archiveKeys(state).has(ticket.status.key) &&
      fieldIn(ticket, 'canonicalKey') == null &&
      holdsAll(ticket, term),
  );
}

function totalsOf(tickets: readonly BoardTicket[]): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const ticket of tickets) totals[ticket.status.key] = (totals[ticket.status.key] ?? 0) + 1;
  return totals;
}

function choicesAnswer(state: BoardDeskState, url: URL): Response {
  if (state.fail.has('choices')) return FAILED();
  const meId = String(meOf(state).id);
  const under = (facet: string) =>
    boardTickets(state, url).filter((ticket) => fits(ticket, url.searchParams, meId, OWN_PARAMS[facet]));
  const count = (tickets: readonly BoardTicket[], valuesOf: (ticket: BoardTicket) => readonly string[]) => {
    const found: Record<string, number> = {};
    for (const ticket of tickets) {
      for (const value of valuesOf(ticket)) found[value] = (found[value] ?? 0) + 1;
    }
    return found;
  };
  const level = (name: 'severity' | 'priority') =>
    count(under(name), (ticket) => {
      const value = fieldIn(ticket, name);
      return typeof value === 'string' ? [value] : [];
    });
  const kinds = under('kind');
  const of = (wanted: (ticket: BoardTicket) => boolean) => kinds.filter(wanted).length;
  const holders = under('who');
  const labels = count(under('label'), (ticket) => ticket.labels);
  const places = under('environment').filter((ticket) => ticket.environments.length > 0);
  const grouped = count(places, (ticket) => [JSON.stringify([ticket.project.key, ticket.environments])]);
  return reply({
    severity: level('severity'),
    priority: level('priority'),
    kind: {
      error: of((ticket) => ticket.source === 'error'),
      bug: of((ticket) => ticket.source === 'desk' && fieldIn(ticket, 'type') === 'bug'),
      issue: of((ticket) => ticket.source === 'github'),
      filed: of((ticket) => ticket.source === 'desk'),
    },
    who: {
      nobody: holders.filter((ticket) => heldBy(ticket, 'nobody', meId)).length,
      people: count(holders, (ticket) => ticket.assignees.map((person) => person.id)),
    },
    by: count(under('by'), (ticket) => [authorIdOf(ticket)].flatMap((id) => (id === null ? [] : [id]))),
    label: Object.entries(labels).map(([name, found]) => ({ name, count: found })),
    environment: Object.entries(grouped).map(([entry, found]) => {
      const [project, values] = JSON.parse(entry);
      return { project, values, count: found };
    }),
    muted: under('muted').filter((ticket) => fieldIn(ticket, 'muted') === true).length,
  });
}

const changedAt = (ticket: BoardTicket) =>
  Date.parse(String(fieldIn(ticket, 'updatedAt') ?? fieldIn(ticket, 'createdAt')));

function listed(state: BoardDeskState, url: URL): Response {
  const project = url.searchParams.get('project');
  const source = url.searchParams.get('source');
  const shelved = url.searchParams.get('boardVisibility') === 'archive';
  const closedOnly = url.searchParams.get('closedOnBoard') === 'true';
  const archive = archiveKeys(state);
  const meId = String(meOf(state).id);
  const narrowed = NARROWING.some((name) => url.searchParams.has(name));
  const stillOnBoard = (ticket: BoardTicket) =>
    ticket.status.category === 'done' && !archive.has(ticket.status.key) && fieldIn(ticket, 'canonicalKey') == null;
  const scoped = state.tickets
    .filter((ticket) => project === null || ticket.project.key === project)
    .filter((ticket) => !shelved || archive.has(ticket.status.key))
    .filter((ticket) => !closedOnly || stillOnBoard(ticket))
    .filter((ticket) => source === null || !SOURCES.includes(source) || ticket.source === source)
    .filter((ticket) => !narrowed || fits(ticket, url.searchParams, meId));
  if (closedOnly) scoped.sort((left, right) => changedAt(right) - changedAt(left));
  const offset = Number(url.searchParams.get('offset') ?? 0);
  const limit = Number(url.searchParams.get('limit') ?? 200);
  const term = url.searchParams.get('text');
  if (term === null) {
    if (state.fail.has(narrowed ? 'search' : 'board')) return FAILED();
    const total = narrowed || closedOnly ? scoped.length : (state.total ?? scoped.length);
    const counted = scoped.filter((ticket) => !archive.has(ticket.status.key));
    const statusTotals = narrowed ? totalsOf(counted) : (state.statusTotals ?? undefined);
    return reply({ tickets: scoped.slice(offset, offset + limit), total, limit, offset, statusTotals });
  }
  if (state.fail.has('search')) return FAILED();
  const reads = url.searchParams.get('bodies') !== 'false';
  const found = scoped.filter(
    (ticket) =>
      holdsAll(ticket, term) ||
      state.search.deep?.includes(ticket.key) === true ||
      (reads && state.search.keys.includes(ticket.key)),
  );
  return reply({
    tickets: found.slice(offset, offset + limit),
    total: found.length,
    limit,
    offset,
    ...(reads ? { githubBodySearch: state.search.coverage } : {}),
  });
}

function archivedBy(state: BoardDeskState, body: unknown): Response {
  const keys = fieldOf(body, 'keys');
  const status = state.workflow.statuses.find((entry) => entry.key === 'archived');
  if (!Array.isArray(keys) || status === undefined) return reply({ error: 'no_archive_status' }, 409);
  const results = keys.map((key: string) => {
    const ticket = state.tickets.find((entry) => entry.key === key);
    if (ticket === undefined) return { key, outcome: 'not_found' };
    const from = ticket.status.key;
    if (state.stays.has(key)) return { key, outcome: 'not_allowed', from };
    const next = { key: status.key, name: status.name, category: status.category, color: status.color };
    state.tickets = state.tickets.map((entry) => (entry.key === key ? { ...entry, status: next } : entry));
    return { key, outcome: 'archived', from };
  });
  return reply({ to: status.key, results });
}

function moved(state: BoardDeskState, key: string, body: unknown): Response {
  if (state.fail.has('move')) return FAILED();
  if (state.signedOut) return reply({ error: 'unauthenticated' }, 401);
  const ticket = state.tickets.find((entry) => entry.key === key);
  const status = state.workflow.statuses.find((entry) => entry.key === fieldOf(body, 'status'));
  if (ticket === undefined || status === undefined) return reply({ error: 'unknown_status' }, 400);
  const from = ticket.status.key;
  const allowed = state.workflow.transitions.filter((move) => move.from === from).map((move) => move.to);
  if (fieldOf(body, 'force') !== true && !allowed.includes(status.key)) {
    return reply({ error: 'transition_not_allowed', from, to: status.key, allowed }, 409);
  }
  const next = {
    ...ticket,
    status: { key: status.key, name: status.name, category: status.category, color: status.color },
    statusSince: hoursAgo(0),
  };
  state.tickets = state.tickets.map((entry) => (entry.key === key ? next : entry));
  return reply({ ticket: next, from });
}

function ticketAnswer(state: BoardDeskState, url: URL, method: string, body: unknown): Response {
  const [, , , key = '', part = ''] = url.pathname.split('/');
  const found = state.tickets.find((ticket) => ticket.key === key);
  if (found === undefined) return reply({ error: 'not_found' }, 404);
  if (part === 'status') return moved(state, key, body);
  if (part === 'attachments') return reply(desk.signedIn['/api/tickets/DESK-11/attachments'].body);
  if (part === 'history') return reply({ history: [] });
  if (part === 'lifecycle') return reply(desk.signedIn['/api/tickets/DESK-11/lifecycle'].body);
  if (part !== '' || method !== 'GET') return reply({ error: 'not_found' }, 404);
  const recorded = desk.signedIn['/api/tickets/DESK-11'].body.ticket;
  const history = state.history[key] ?? [];
  return reply({ ticket: { ...recorded, ...found, comments: [], history, links: [], evidence: null } });
}

function filtersOf(body: unknown): SavedBoardView['filters'] {
  return JSON.parse(JSON.stringify(fieldOf(body, 'filters')));
}

function viewsAnswer(state: BoardDeskState, url: URL, method: string, body: unknown): Response {
  if (state.fail.has('views')) return FAILED();
  const [, , , , id] = url.pathname.split('/');
  if (method === 'GET') return reply({ views: state.views });
  if (method === 'DELETE') {
    state.views = state.views.filter((view) => view.id !== id);
    return reply({ deleted: id });
  }
  if (state.refuseView) return reply({ error: 'text_refused', fields: [{ field: 'name', rule: 'email' }] }, 422);
  const view = {
    id: `v-${state.views.length + 1}`,
    name: String(fieldOf(body, 'name')),
    filters: filtersOf(body),
  };
  state.views = [...state.views, view];
  return reply({ view }, 201);
}

function answer(state: BoardDeskState, url: URL, method: string, body: unknown): Response {
  const path = url.pathname;
  if (path === '/api/me') return reply(meOf(state));
  if (path === '/api/me/notifications') return reply({ notifications: [], unreadCount: 0, nextCursor: null });
  if (path.startsWith('/api/me/board-views')) return viewsAnswer(state, url, method, body);
  if (path === '/api/projects') return reply({ projects: projectViews(state) });
  if (path === '/api/users/assignable') return reply({ users: Object.values(PERSONS) });
  if (path === '/api/people') return reply({ people: Object.values(PERSONS) });
  if (path === '/api/workflow') return reply(state.workflow);
  if (path === '/api/setup') return reply({ setup: state.setup });
  if (path === '/api/ticket-templates') return reply(desk.signedIn['/api/ticket-templates'].body);
  if (path === '/api/project-overview') return reply({ githubApp: true, projects: state.overview });
  if (path === '/api/tickets') return listed(state, url);
  if (path === '/api/tickets/choices') return choicesAnswer(state, url);
  if (path === '/api/tickets/archive' && method === 'POST') return archivedBy(state, body);
  if (/^\/api\/projects\/[^/]+\/ignore-rules$/.test(path)) {
    const project = path.split('/')[3];
    return reply({ rules: state.rules.filter((rule) => rule.project === project), deskRules: state.deskRules });
  }
  if (path.startsWith('/api/tickets/')) return ticketAnswer(state, url, method, body);
  return reply({ error: 'not_found' }, 404);
}

function hanging(state: BoardDeskState, url: URL): boolean {
  if (url.pathname === '/api/tickets') {
    const plain = url.searchParams.get('text') === null && !NARROWING.some((name) => url.searchParams.has(name));
    return plain ? state.hang.has('board') : state.hang.has('search');
  }
  return url.pathname.endsWith('/status') && state.hang.has('move');
}

export async function openBoard(path = '/board?project=all', fields: Partial<BoardDeskState> = {}): Promise<BoardDesk> {
  const state: BoardDeskState = {
    me: {},
    tickets: acmeTickets(),
    total: null,
    statusTotals: null,
    workflow: BOARD_WORKFLOW,
    projects: PROJECTS,
    overview: acmeOverview(),
    setup: SETUP,
    views: [],
    search: { keys: [], coverage: 'complete' },
    fail: new Set(),
    hang: new Set(),
    refuseView: false,
    repos: [],
    rules: [],
    deskRules: [],
    stays: new Set(),
    history: {},
    slow: new Map(),
    signedOut: false,
    ...fields,
  };
  const calls: Call[] = [];
  const held: (() => void)[] = [];
  const fetch: FetchLike = async (target, init) => {
    const url = new URL(target, 'http://desk.invalid');
    const method = init.method ?? 'GET';
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: `${url.pathname}${url.search}`, body });
    if (state.signedOut && url.pathname === '/api/tickets') return reply({ error: 'unauthenticated' }, 401);
    if (hanging(state, url)) {
      return new Promise<Response>((resolve) => held.push(() => resolve(answer(state, url, method, body))));
    }
    const wait = state.slow.get(url.searchParams.get('text') ?? '');
    if (wait !== undefined) await new Promise((resolve) => setTimeout(resolve, wait));
    return answer(state, url, method, body);
  };
  const api = createApiClient({ fetch, onUnauthorized: () => undefined });
  const router = createMemoryRouter(DESK_ROUTES, { initialEntries: [path] });
  await render(
    <ApiContext.Provider value={api}>
      <RouterProvider router={router} />
    </ApiContext.Provider>,
  );
  return {
    state,
    calls,
    path: () => `${router.state.location.pathname}${router.state.location.search}`,
    go: async (to) => {
      await router.navigate(to);
    },
    written: (method, wanted) =>
      calls.filter((call) => call.method === method && call.path === wanted).map((call) => call.body),
    reads: (wanted) => calls.filter((call) => call.method === 'GET' && call.path.startsWith(wanted)).length,
    release: () => {
      state.hang.clear();
      for (const go of held.splice(0)) go();
    },
  };
}
