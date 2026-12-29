import '@web/styles.css';
import { createApiClient, type FetchLike, type Me, type SetupState } from '@web/api.ts';
import { DESK_ROUTES } from '@web/app.tsx';
import { InstallationGate } from '@web/components/installation-gate.tsx';
import { ApiContext, SessionWatchContext } from '@web/session.tsx';
import { createSessionWatch } from '@web/session-watch.ts';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { Temporal } from 'temporal-polyfill';
import { render } from 'vitest-browser-react';
import desk from './fixtures/desk.json';

export const hoursAgo = (hours: number): string =>
  Temporal.Now.instant()
    .subtract({ minutes: Math.round(hours * 60) })
    .toString();

const yesterdayEvening = (): string =>
  Temporal.Now.zonedDateTimeISO().startOfDay().subtract({ hours: 3 }).toInstant().toString();

const PROJECT_NAMES = { SHOP: 'Online shop', KIOSK: 'Store kiosk' } as const;

type ProjectKey = keyof typeof PROJECT_NAMES;

const STATUSES = [
  ['backlog', 'Backlog', 'open', null],
  ['ready', 'To do', 'open', null],
  ['in-progress', 'In progress', 'active', null],
  ['in-review', 'In review', 'active', 'in_review'],
  ['fix-merged', 'Fix merged', 'active', 'fix_merged'],
  ['closed', 'Closed', 'done', null],
] as const;

type StatusKey = (typeof STATUSES)[number][0];

function statusRef(key: StatusKey) {
  const found = STATUSES.find(([status]) => status === key) ?? STATUSES[0];
  return { key: found[0], name: found[1], category: found[2], color: '#64748b' };
}

const MOVES: readonly (readonly [StatusKey, StatusKey])[] = [
  ['backlog', 'ready'],
  ['ready', 'in-progress'],
  ['ready', 'closed'],
  ['in-progress', 'ready'],
  ['in-progress', 'in-review'],
  ['in-review', 'in-progress'],
  ['in-review', 'fix-merged'],
  ['fix-merged', 'closed'],
];

export const WORKFLOW = {
  statuses: STATUSES.map(([key, name, category, lifecycleRole], position) => ({
    id: `s-${key}`,
    key,
    name,
    position,
    category,
    color: '#64748b',
    isInitial: position === 0,
    isTerminal: category === 'done',
    lifecycleRole,
  })),
  transitions: MOVES.map(([from, to]) => ({ id: `${from}-${to}`, from, to, name: `${from} to ${to}` })),
  revision: 'rev-1',
};

export const PERSONS = {
  alice: { id: 'u-alice', handle: 'alice', displayName: 'Alice Novak' },
  bob: { id: 'u-bob', handle: 'bob', displayName: 'Bob Miller' },
  dana: { id: 'u-dana', handle: 'dana', displayName: 'Dana Ali' },
} as const;

type Person = keyof typeof PERSONS;

const assignee = (name: Person) => ({ id: PERSONS[name].id, handle: PERSONS[name].handle });

type RowQuestion = {
  id: string;
  text: string;
  textCut: boolean;
  by: { userId: string; handle: string; name: string };
  for: { userId: string; handle: string; name: string } | null;
  at: string;
};

export type TicketFields = Record<string, unknown> & {
  in?: StatusKey;
  with?: readonly Person[];
  question?: RowQuestion | null;
};

export function ticketOf(project: ProjectKey, number: number, title: string, fields: TicketFields = {}) {
  const { in: status = 'ready', with: people = [], question = null, ...rest } = fields;
  return {
    question,
    id: `t-${project}-${number}`,
    key: `${project}-${number}`,
    number,
    title,
    status: statusRef(status),
    assignees: people.map(assignee),
    environments: [] as string[],
    labels: [] as string[],
    source: 'desk',
    githubLabels: [] as string[],
    project: { key: project, name: PROJECT_NAMES[project] },
    createdAt: hoursAgo(72),
    createdBy: 'u-bob',
    statusSince: hoursAgo(48),
    updatedAt: hoursAgo(1),
    ...rest,
  };
}

export type FakeTicket = ReturnType<typeof ticketOf>;

export function pullOf(number: number, author: Person | string, fields: Record<string, unknown> = {}) {
  const known = author === 'alice' || author === 'bob' || author === 'dana' ? PERSONS[author] : null;
  return {
    url: `https://github.com/acme/shop/pull/${number}`,
    repo: 'acme/shop',
    number,
    state: 'open',
    headSha: 'a'.repeat(40),
    author: {
      login: known?.handle ?? author,
      person: known === null ? null : { id: known.id, name: known.displayName },
    },
    checks: { verdict: 'success', passed: 3, failed: 0, pending: 0 },
    reviews: { decision: 'none', approvals: 0, changesRequested: 0 },
    closingIssues: [],
    ...fields,
  };
}

export function errorFields(now: number, before: number, count = now + before) {
  return {
    source: 'error',
    occurrences: { count, firstSeenAt: hoursAgo(100), lastSeenAt: hoursAgo(now > 0 ? 0.1 : 30) },
    errorsDay: { now, before },
    environments: ['production'],
  };
}

export function acmeTickets(): FakeTicket[] {
  return [
    ticketOf('SHOP', 1, 'GET /checkout: CartError', {
      ...errorFields(138, 20, 512),
      severity: 'S1',
      titleBy: 'desk',
      headline: 'The basket could not be read',
    }),
    ticketOf('SHOP', 2, 'Vouchers are taken off twice', {
      severity: 'S2',
      in: 'in-review',
      with: ['bob'],
      pullRequest: pullOf(12, 'bob'),
    }),
    ticketOf('SHOP', 3, 'The order confirmation arrives twice', {
      severity: 'S1',
      in: 'in-progress',
      with: ['alice'],
    }),
    ticketOf('SHOP', 4, 'Search finds no umlauts', { severity: 'S3', in: 'in-progress', with: ['dana'] }),
    ticketOf('KIOSK', 5, 'The receipt printer stalls', {
      severity: 'S2',
      in: 'fix-merged',
      with: ['alice'],
      lifecycle: {
        environments: [
          {
            key: 'production',
            name: 'Production',
            statusKey: 'closed',
            isClosing: true,
            runningVersion: '3.1.0',
            runningSince: hoursAgo(30),
            fixed: false,
            covered: 0,
            total: 1,
          },
        ],
      },
    }),
    ticketOf('KIOSK', 6, 'The screen stays dark after sleep', { severity: 'S3', createdAt: hoursAgo(2) }),
    ticketOf('SHOP', 7, 'Prices show three decimals', { in: 'closed', with: ['bob'], closedAt: hoursAgo(5) }),
    ticketOf('SHOP', 8, 'Image cache misses on Safari', { ...errorFields(4, 4), muted: true, fingerprintId: 'f-8' }),
  ];
}

export function changeBy(id: string, who: Person, field: string, fields: Record<string, unknown> = {}) {
  const { displayName } = PERSONS[who];
  return {
    id,
    at: hoursAgo(2),
    field,
    from: null,
    to: null,
    via: 'ui',
    forced: false,
    actor: { kind: 'user', userId: PERSONS[who].id, name: displayName },
    ...fields,
  };
}

export function feedTicket(ticket: FakeTicket, changes: ReturnType<typeof changeBy>[]) {
  const { key, title, project, status, source } = ticket;
  return {
    key,
    title,
    headline: 'headline' in ticket && typeof ticket.headline === 'string' ? ticket.headline : title,
    project,
    severity: 'severity' in ticket ? ticket.severity : null,
    status,
    source,
    muted: false,
    lastAt:
      changes
        .map((change) => change.at)
        .sort()
        .at(-1) ?? hoursAgo(1),
    changes,
    omitted: 0,
  };
}

type FeedTicket = ReturnType<typeof feedTicket>;

export function acmeFeed(tickets: readonly FakeTicket[]): FeedTicket[] {
  const found = (key: string) => tickets.find((ticket) => ticket.key === key) ?? ticketOf('SHOP', 99, 'Gone');
  return [
    feedTicket(found('SHOP-2'), [
      changeBy('c-1', 'bob', 'status', { at: hoursAgo(3), from: 'in-progress', to: 'in-review', via: 'mcp' }),
      changeBy('c-2', 'bob', 'comment', { at: hoursAgo(2.5), text: 'Ready for a look.', via: 'mcp' }),
    ]),
    feedTicket(found('SHOP-7'), [
      changeBy('c-3', 'bob', 'status', { at: hoursAgo(5), from: 'fix-merged', to: 'closed' }),
    ]),
    feedTicket(found('SHOP-4'), [changeBy('c-4', 'dana', 'severity', { at: hoursAgo(1), to: 'S3' })]),
  ];
}

function source(key: string, displayName: string, fields: Record<string, unknown> = {}) {
  return {
    key,
    displayName,
    kind: 'victoria',
    enabled: true,
    health: 'healthy',
    lastErrorAt: hoursAgo(0.2),
    pulls: true,
    heartbeat: false,
    ...fields,
  };
}

function environment(key: string, name: string, closing: boolean, version: string, since: number) {
  return { key, name, closing, enabled: true, version, runningSince: hoursAgo(since), pollError: null };
}

export function acmeOverview() {
  const project = { agentEnabled: true, repositories: 1, repoStates: [] };
  return [
    {
      key: 'SHOP',
      name: 'Online shop',
      isDefault: true,
      openTickets: 5,
      sources: [source('shop-web', 'Shop web')],
      environments: [
        environment('dev', 'Dev', false, '2.15.0', 5),
        environment('production', 'Production', true, '2.14.1', 72),
      ],
      ...project,
    },
    {
      key: 'KIOSK',
      name: 'Store kiosk',
      isDefault: false,
      openTickets: 2,
      sources: [source('kiosk-app', 'Kiosk app', { kind: 'http', pulls: false })],
      environments: [environment('production', 'Production', true, '3.1.0', 30)],
      ...project,
    },
  ];
}

export type FakeOverview = ReturnType<typeof acmeOverview>;

export const officeLogsDown = () =>
  source('office-logs', 'Office logs', {
    problem: { code: 'victoria_network_error', stream: 'logs', since: hoursAgo(2) },
  });

export const SETUP: SetupState = {
  project: { key: 'SHOP', name: 'Online shop' },
  source: { project: 'SHOP', key: 'shop-web', kind: 'victoria' },
  firstTicket: { key: 'SHOP-1', title: 'GET /checkout: CartError', project: 'SHOP' },
  closed: true,
  admins: ['Alice Novak', 'Farah Khan'],
  aiClientUsed: true,
  have: { repositories: ['SHOP'], people: true, aiClient: true, tickets: true },
};

type TodayState = {
  me: Partial<Me>;
  tickets: FakeTicket[];
  total: number | null;
  older: FakeTicket[];
  feed: FeedTicket[];
  feedFails: boolean;
  listFails: boolean;
  feedGate: Promise<void> | null;
  feedPage: number | null;
  overview: FakeOverview;
  overviewFails: boolean;
  setup: SetupState;
  people: unknown[];
};

type Call = { method: string; path: string; body: unknown; away: boolean };

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function meOf(state: TodayState) {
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

function projectViews() {
  return Object.entries(PROJECT_NAMES).map(([key, name]) => ({
    key,
    name,
    description: null,
    isDefault: key === 'SHOP',
    repos: [],
    areaLabels: [],
    issueLabels: [],
    workRules: null,
    privacy: 'standard',
    agentEnabled: true,
    agentDailyUsdCap: null,
    revision: 1,
  }));
}

function inScope<T extends { project: { key: string } }>(rows: readonly T[], url: URL): T[] {
  const project = url.searchParams.get('project');
  return rows.filter((row) => project === null || row.project.key === project);
}

function ticketList(state: TodayState, url: URL): Response {
  const severity = url.searchParams.get('severity');
  const mine = url.searchParams.get('assignee') === 'me';
  const narrowed = severity !== null || mine;
  const tickets = inScope(narrowed ? [...state.tickets, ...state.older] : state.tickets, url)
    .filter((ticket) => severity === null || ('severity' in ticket && ticket.severity === severity))
    .filter((ticket) => !mine || ticket.assignees.some((person) => person.id === PERSONS.alice.id));
  const offset = Number(url.searchParams.get('offset') ?? 0);
  return reply({
    tickets: tickets.slice(offset, offset + 200),
    total: narrowed ? tickets.length : (state.total ?? tickets.length),
    limit: 200,
    offset,
  });
}

function byFilter(by: string | null) {
  return (change: ReturnType<typeof changeBy>) => {
    if (by === null) return true;
    return by === 'clients' ? change.via === 'mcp' : change.actor.userId === by;
  };
}

function activity(state: TodayState, url: URL): Response {
  if (state.feedFails) return reply({ error: 'internal' }, 500);
  const by = url.searchParams.get('by');
  const tickets = inScope(state.feed, url).flatMap((entry) => {
    const changes = entry.changes.filter(byFilter(by));
    return changes.length === 0 ? [] : [{ ...entry, changes }];
  });
  const changes = tickets.flatMap((entry) => entry.changes);
  const totals = {
    changes: changes.length,
    throughClients: changes.filter((change) => change.via === 'mcp').length,
    tickets: tickets.length,
  };
  const since = url.searchParams.get('since') ?? yesterdayEvening();
  const from = Number(url.searchParams.get('cursor') ?? 0);
  const next = from + (state.feedPage ?? tickets.length);
  return reply({
    since,
    until: hoursAgo(0),
    totals,
    tickets: tickets.slice(from, next),
    nextCursor: next < tickets.length ? String(next) : null,
  });
}

function change(state: TodayState, key: string, fields: Record<string, unknown>): FakeTicket | null {
  state.tickets = state.tickets.map((ticket) => (ticket.key === key ? { ...ticket, ...fields } : ticket));
  return state.tickets.find((ticket) => ticket.key === key) ?? null;
}

function fieldOf(body: unknown, name: string): unknown {
  return typeof body === 'object' && body !== null ? Object.fromEntries(Object.entries(body))[name] : undefined;
}

function person(name: Person) {
  const { id, handle, displayName } = PERSONS[name];
  return { userId: id, handle, name: displayName };
}

export function asksOf(id: string, text: string, by: Person, to: Person | null = by, open = 1) {
  const question: RowQuestion = {
    id,
    text,
    textCut: false,
    by: person(by),
    for: to === null ? null : person(to),
    at: hoursAgo(1),
  };
  return { question, openQuestions: open };
}

function detailOf(ticket: FakeTicket) {
  const recorded = desk.signedIn['/api/tickets/DESK-11'].body.ticket;
  const open = ticket.question === null ? [] : [ticket.question];
  const comments = open.map((question) => ({
    id: question.id,
    body: question.text,
    kind: 'question',
    author: { kind: 'user', userId: question.by.userId, handle: question.by.handle },
    via: 'mcp',
    createdAt: question.at,
  }));
  return {
    ...recorded,
    ...ticket,
    comments,
    history: [],
    links: [],
    evidence: null,
    questions: { open, answered: [] },
  };
}

function ticketAnswer(state: TodayState, url: URL, method: string, body: unknown): Response {
  const [, , , key = '', part = ''] = url.pathname.split('/');
  const found = state.tickets.find((ticket) => ticket.key === key);
  if (found === undefined) return reply({ error: 'not_found' }, 404);
  if (part === '' && method === 'GET') return reply({ ticket: detailOf(found) });
  if (part === 'attachments') return reply(desk.signedIn['/api/tickets/DESK-11/attachments'].body);
  if (part === 'comments') {
    change(state, key, { question: null, openQuestions: 0 });
    const author = { kind: 'user', userId: PERSONS.alice.id, handle: PERSONS.alice.handle };
    const text = String(fieldOf(body, 'body'));
    const answers = fieldOf(body, 'answers');
    return reply({
      comment: { id: 'c-new', body: text, kind: 'comment', answers, author, createdAt: hoursAgo(0) },
    });
  }
  if (part === 'history') return reply({ history: [] });
  if (part === 'lifecycle') return reply(desk.signedIn['/api/tickets/DESK-11/lifecycle'].body);
  if (part === 'assignees') {
    const listed = (name: string) => {
      const ids = fieldOf(body, name);
      return Array.isArray(ids) ? ids.map((id) => String(id).replace(/^id:/, '')) : null;
    };
    const whole = listed('assignees');
    const removed = listed('remove') ?? [];
    const held: string[] = found.assignees.map((person) => person.id).filter((id) => !removed.includes(id));
    const wanted = whole ?? [...held, ...(listed('add') ?? []).filter((id) => !held.includes(id))];
    const people = Object.values(PERSONS).filter((person) => wanted.some((id) => id === person.id));
    return reply({
      ticket: change(state, key, { assignees: people.map(({ id, handle }) => ({ id, handle })) }),
      changed: true,
    });
  }
  if (part === 'status') {
    const status = STATUSES.find(([name]) => name === fieldOf(body, 'status'));
    if (status === undefined) return reply({ error: 'unknown_status' }, 422);
    return reply({ ticket: change(state, key, { status: statusRef(status[0]), statusSince: hoursAgo(0) }) });
  }
  if (part === 'mute') {
    const muted = fieldOf(body, 'muted') === true;
    return reply({ muted, changed: true, ticket: change(state, key, { muted }) });
  }
  return reply({ error: 'not_found' }, 404);
}

function answer(state: TodayState, url: URL, method: string, body: unknown): Response {
  const path = url.pathname;
  if (path === '/api/installation') return reply(desk.signedIn['/api/installation'].body);
  if (path === '/api/me') return reply(meOf(state));
  if (path === '/api/me/notifications') return reply({ notifications: [], unreadCount: 0, nextCursor: null });
  if (path === '/api/me/board-views') return reply({ views: [] });
  if (path === '/api/projects') return reply({ projects: projectViews() });
  if (path === '/api/users/assignable') return reply({ users: Object.values(PERSONS) });
  if (path === '/api/people') return reply({ people: state.people });
  if (path === '/api/workflow') return reply(WORKFLOW);
  if (path === '/api/setup') {
    return reply({ setup: { ...state.setup, aiClientUsed: state.me.aiClientUsed ?? state.setup.aiClientUsed } });
  }
  if (path === '/api/ticket-templates') return reply(desk.signedIn['/api/ticket-templates'].body);
  if (path === '/api/activity') return activity(state, url);
  if (path === '/api/project-overview') {
    if (state.overviewFails) return reply({ error: 'internal' }, 500);
    return reply({ githubApp: true, projects: state.overview });
  }
  if (path === '/api/tickets') return state.listFails ? reply({ error: 'internal' }, 500) : ticketList(state, url);
  if (path.startsWith('/api/tickets/')) return ticketAnswer(state, url, method, body);
  return reply({ error: 'not_found' }, 404);
}

type TodayDesk = {
  state: TodayState;
  calls: Call[];
  path: () => string;
  go: (to: string) => Promise<void>;
  reads: (path: string) => number;
  written: (method: string, path: string) => unknown[];
};

export function acmeDesk(fields: Partial<TodayState> = {}): TodayState {
  const tickets = fields.tickets ?? acmeTickets();
  return {
    me: {},
    total: null,
    older: [],
    feed: acmeFeed(tickets),
    feedFails: false,
    listFails: false,
    feedGate: null,
    feedPage: null,
    overview: acmeOverview(),
    overviewFails: false,
    setup: SETUP,
    people: Object.values(PERSONS),
    ...fields,
    tickets,
  };
}

export async function openToday(path = '/today', fields: Partial<TodayState> = {}): Promise<TodayDesk> {
  const state = acmeDesk(fields);
  const calls: Call[] = [];
  const fetch: FetchLike = async (target, init) => {
    const url = new URL(target, 'http://desk.invalid');
    const method = init.method ?? 'GET';
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    const away = new Headers(init.headers).has('x-desk-away');
    calls.push({ method, path: `${url.pathname}${url.search}`, body, away });
    if (url.pathname === '/api/activity' && state.feedGate !== null) await state.feedGate;
    return answer(state, url, method, body);
  };
  const watch = createSessionWatch();
  const api = createApiClient({ fetch, onUnauthorized: watch.lost });
  const router = createMemoryRouter(DESK_ROUTES, { initialEntries: [path] });
  await render(
    <ApiContext.Provider value={api}>
      <SessionWatchContext.Provider value={watch}>
        <InstallationGate>
          <RouterProvider router={router} />
        </InstallationGate>
      </SessionWatchContext.Provider>
    </ApiContext.Provider>,
  );
  return {
    state,
    calls,
    path: () => `${router.state.location.pathname}${router.state.location.search}`,
    go: async (to) => {
      await router.navigate(to);
    },
    reads: (wanted) => calls.filter((call) => call.method === 'GET' && call.path.startsWith(wanted)).length,
    written: (method, wanted) =>
      calls.filter((call) => call.method === method && call.path === wanted).map((call) => call.body),
  };
}
