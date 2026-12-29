import '@web/styles.css';
import { createApiClient, type FetchLike, type Me, type NotificationFeed, type ProjectView } from '@web/api.ts';
import { DESK_ROUTES } from '@web/app.tsx';
import { InstallationGate } from '@web/components/installation-gate.tsx';
import { ApiContext, SessionWatchContext } from '@web/session.tsx';
import { createSessionWatch } from '@web/session-watch.ts';
import { createMemoryRouter, type RouteObject } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { render } from 'vitest-browser-react';
import desk from './fixtures/desk.json';

const AT = '2026-11-13T08:00:00.000Z';

export function project(key: string, name: string, isDefault = false): ProjectView {
  const agent = { agentEnabled: true, agentDailyUsdCap: null };
  return {
    key,
    name,
    isDefault,
    repos: [],
    areaLabels: [],
    issueLabels: [],
    privacy: 'standard',
    ...agent,
    revision: 1,
  };
}

export const SHOP = project('SHOP', 'Storefront', true);
const KIOSK = project('KIOSK', 'Kiosk app');
const BACK = project('BACK', 'Back office');

const ME: Me = {
  id: 'u-alice',
  handle: 'alice',
  displayName: 'Alice Admin',
  githubLogin: 'alice',
  role: 'admin',
  disabled: false,
  createdAt: AT,
  via: 'session',
  expiresAt: AT,
  deskVersion: '1.4.0',
};

const RECORDED_TICKET = desk.signedIn['/api/tickets/DESK-11'].body.ticket;

const TICKETS = [
  { key: 'SHOP-12', number: 12, title: 'Cart total wrong', project: SHOP },
  { key: 'KIOSK-3', number: 3, title: 'Screen freezes on pay', project: KIOSK },
  { key: 'BACK-4', number: 4, title: 'Export never finishes', project: BACK },
].map((entry) => ({
  ...RECORDED_TICKET,
  id: `t-${entry.key}`,
  key: entry.key,
  number: entry.number,
  title: entry.title,
  project: { key: entry.project.key, name: entry.project.name },
  status: { key: 'ready', name: 'Ready', category: 'open', color: '#0ea5e9' },
  comments: [],
  history: [],
  links: [],
}));

export function viewOf(projectKey: string | null) {
  return {
    id: 'v-1',
    name: 'Kiosk only',
    filters: {
      text: '',
      submitted: false,
      origin: { source: null, project: projectKey },
      assignee: { kind: 'all' },
      label: null,
      severity: null,
      priority: null,
      environment: null,
    },
  };
}

const FEED: NotificationFeed = {
  notifications: [
    {
      id: 'n-1',
      kind: 'commented',
      ticketKey: 'SHOP-12',
      ticketTitle: 'Cart total wrong',
      actorName: 'bob',
      statusName: null,
      createdAt: AT,
    },
    {
      id: 'n-2',
      kind: 'moved',
      ticketKey: 'KIOSK-3',
      ticketTitle: 'Screen freezes on pay',
      actorName: 'carol',
      statusName: 'In review',
      createdAt: AT,
    },
  ],
  unreadCount: 2,
  nextCursor: null,
};

const NO_FEED: NotificationFeed = { notifications: [], unreadCount: 0, nextCursor: null };

type DeskState = {
  me: Me;
  projects: ProjectView[];
  signedIn: boolean;
  reachable: boolean;
  feed: NotificationFeed;
  earlier: NotificationFeed;
  bell: 'answers' | 'fails' | 'offline' | 'hangs';
  views: ReturnType<typeof viewOf>[];
  logout: 'answers' | 'fails' | 'offline' | 'hangs';
  admins: string[] | null;
  hangs: string | null;
};

type Call = { method: string; path: string; body: unknown };

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function ticketAnswer(url: URL, method: string, body: unknown): Response {
  const [, , , key = '', part = ''] = url.pathname.split('/');
  const found = TICKETS.find((ticket) => ticket.key === key);
  if (found === undefined) return reply({ error: 'not_found' }, 404);
  if (part === '') return reply({ ticket: found });
  if (part === 'attachments') return reply(desk.signedIn['/api/tickets/DESK-11/attachments'].body);
  if (part === 'history') return reply({ history: [] });
  if (part === 'lifecycle') return reply(desk.signedIn['/api/tickets/DESK-11/lifecycle'].body);
  if (part === 'comments' && method === 'POST') {
    const comment = { id: 'c-1', authorType: 'user', authorId: 'u-alice', authorName: 'alice', via: 'ui' };
    return reply({ comment: { ...comment, ...(typeof body === 'object' ? body : {}), createdAt: AT } });
  }
  return reply({ error: 'not_found' }, 404);
}

const ARCHIVED = TICKETS.map((ticket) => ({
  ...ticket,
  status: { key: 'declined', name: 'Declined', category: 'done', color: '#f59e0b' },
  closedAt: AT,
}));

function listAnswer(url: URL): Response {
  const chosen = url.searchParams.get('project');
  const held = url.searchParams.get('boardVisibility') === 'archive' ? ARCHIVED : TICKETS;
  const tickets = held.filter((ticket) => chosen === null || ticket.project.key === chosen);
  return reply({ tickets, total: tickets.length, limit: Number(url.searchParams.get('limit')), offset: 0 });
}

const QUIET_ACTIVITY = {
  since: AT,
  until: AT,
  totals: { changes: 0, throughClients: 0, tickets: 0 },
  tickets: [],
  nextCursor: null,
};

function overviewOf({ key, name, isDefault }: ProjectView) {
  const agent = { agentEnabled: true, openTickets: 1 };
  return { key, name, isDefault, ...agent, sources: [], environments: [], repositories: 0, repoStates: [] };
}

function answer(state: DeskState, url: URL, method: string, body: unknown): Response {
  const path = url.pathname;
  if (path === '/api/installation') return reply(desk.signedIn['/api/installation'].body);
  if (!state.signedIn) return reply({ error: 'unauthenticated' }, 401);
  if (path === '/api/me') return reply(state.me);
  if (path === '/api/auth/logout') {
    if (state.logout === 'fails') return reply({ error: 'internal' }, 500);
    state.signedIn = false;
    return reply(null);
  }
  if (path === '/api/setup' && state.admins !== null) {
    const have = { repositories: [], people: true, aiClient: true, tickets: true };
    const setup = {
      project: null,
      source: null,
      firstTicket: null,
      closed: true,
      admins: state.admins,
      aiClientUsed: true,
      have,
    };
    return reply({ setup });
  }
  if (path === '/api/projects') return reply({ projects: state.projects });
  if (path === '/api/me/notifications') {
    return reply(url.searchParams.get('read') === 'true' ? state.earlier : state.feed);
  }
  if (path.startsWith('/api/me/notifications/')) {
    state.feed = NO_FEED;
    return reply(state.feed);
  }
  if (path === '/api/me/board-views') {
    if (method === 'GET') return reply({ views: state.views });
    return reply({ view: { id: 'v-new', ...(typeof body === 'object' ? body : {}) } }, 201);
  }
  if (path === '/api/activity') return reply(QUIET_ACTIVITY);
  if (path === '/api/people') return reply({ people: [{ id: ME.id, handle: ME.handle, displayName: ME.displayName }] });
  if (path === '/api/project-overview') return reply({ githubApp: false, projects: state.projects.map(overviewOf) });
  if (path === '/api/tickets') return listAnswer(url);
  if (path.startsWith('/api/tickets/')) return ticketAnswer(url, method, body);
  const recorded = Object.entries(desk.signedIn).find(([recordedPath]) => recordedPath === path)?.[1];
  return recorded === undefined ? reply({ error: 'not_found' }, 404) : reply(recorded.body, recorded.status);
}

type ShellDesk = {
  state: DeskState;
  calls: Call[];
  path: () => string;
  go: (to: string) => Promise<void>;
};

export async function openShell(
  path: string,
  options: Partial<DeskState> = {},
  routes: RouteObject[] = DESK_ROUTES,
): Promise<ShellDesk> {
  const state: DeskState = {
    me: ME,
    projects: [SHOP, KIOSK, BACK],
    signedIn: true,
    reachable: true,
    feed: FEED,
    earlier: NO_FEED,
    bell: 'answers',
    views: [viewOf('KIOSK')],
    logout: 'answers',
    admins: null,
    hangs: null,
    ...options,
  };
  const calls: Call[] = [];
  const fetch: FetchLike = async (target, init) => {
    const url = new URL(target, 'http://desk.invalid');
    const method = init.method ?? 'GET';
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: `${url.pathname}${url.search}`, body });
    if (!state.reachable) throw new TypeError('offline');
    if (state.hangs === url.pathname) return new Promise<Response>(() => {});
    if (url.pathname === '/api/me/notifications') {
      if (state.bell === 'hangs') return new Promise<Response>(() => {});
      if (state.bell === 'offline') throw new TypeError('offline');
      if (state.bell === 'fails') return reply({ error: 'internal' }, 500);
    }
    if (url.pathname === '/api/auth/logout') {
      if (state.logout === 'hangs') return new Promise<Response>(() => {});
      if (state.logout === 'offline') throw new TypeError('offline');
    }
    return answer(state, url, method, body);
  };
  const watch = createSessionWatch();
  const api = createApiClient({ fetch, onUnauthorized: watch.lost });
  const router = createMemoryRouter(routes, { initialEntries: [path] });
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
  };
}
