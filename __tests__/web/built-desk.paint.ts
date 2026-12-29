import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { diskWebSource } from '@desk/http/static.ts';
import { createWebApp } from '@desk/http/web-app.ts';
import { type Browser, type BrowserContext, type BrowserContextOptions, chromium, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { z } from 'zod';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const BACKGROUND = 'getComputedStyle(document.documentElement).backgroundColor';
const BAR = 'document.querySelector(\'meta[name="theme-color"]\').content';
const ICON = 'document.querySelector(\'link[rel="icon"]\').href';
const FIRST_FRAME = `window.firstFrame = new Promise((done) => requestAnimationFrame(() => done({
  scheme: getComputedStyle(document.documentElement).colorScheme,
  background: getComputedStyle(document.documentElement).backgroundColor,
})));`;
const STORE_DARK = "localStorage.setItem('desk.theme', 'dark')";

const SMALL_TARGETS = `(() => [...document.querySelectorAll('button, a[href], input:not([type="hidden"]), textarea, summary, [role="checkbox"], [role="radio"], [role="tab"], [role="combobox"]')]
  .filter((element) => {
    const box = element.getBoundingClientRect();
    if (box.width <= 1 || element.getAttribute('aria-hidden') === 'true') return false;
    if (element.tagName === 'A' && getComputedStyle(element).display === 'inline') return false;
    const around = getComputedStyle(element, '::after');
    const reach = (own, extra) => Math.max(own, around.content === '""' ? parseFloat(extra) || 0 : 0);
    return reach(box.width, around.width) < 43.5 || reach(box.height, around.height) < 43.5;
  })
  .map((element) => element.tagName + ' ' + (element.getAttribute('aria-label') || element.textContent || element.getAttribute('type'))))()`;

const SIDEWAYS = `(() => {
  const found = [];
  const root = document.documentElement;
  if (root.scrollWidth > root.clientWidth) found.push('page ' + (root.scrollWidth - root.clientWidth));
  for (const half of document.querySelectorAll('[data-testid="panel"], main')) {
    if (half.scrollWidth > half.clientWidth) found.push(half.tagName + ' ' + (half.scrollWidth - half.clientWidth));
    if (half.tagName === 'MAIN') continue;
    for (const child of half.querySelectorAll('a, button, select')) {
      const box = child.getBoundingClientRect();
      if (box.width > 1 && (box.right > window.innerWidth + 0.5 || box.left < -0.5)) {
        found.push('out of the window ' + child.textContent);
      }
    }
  }
  for (const layer of document.querySelectorAll('[role="dialog"]')) {
    const box = layer.getBoundingClientRect();
    const name = layer.getAttribute('data-testid') || layer.getAttribute('aria-label');
    if (box.left < -0.5 || box.right > window.innerWidth + 0.5) found.push('layer outside ' + name);
    if (box.top < -0.5 || box.bottom > window.innerHeight + 0.5) found.push('layer too tall ' + name);
    for (const part of [layer, ...layer.querySelectorAll('*')]) {
      const style = getComputedStyle(part);
      const scrolls = style.overflowX === 'auto' || style.overflowX === 'scroll' || part === layer;
      if (scrolls && part.scrollWidth > part.clientWidth) found.push('layer scrolls sideways ' + name);
    }
  }
  return found;
})()`;

const SETTLED = `Promise.all(document.getAnimations()
  .filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity)
  .map((animation) => animation.finished.catch(() => undefined)))`;

const MOVE_OPACITY = `[...document.querySelectorAll('[data-testid="ticket-card"] [data-testid^="move-menu-"]')]
  .map((button) => getComputedStyle(button.parentElement).opacity)`;

const FACES_TOP = `[...document.querySelectorAll('[data-testid="card-faces"]')]
  .map((faces) => faces.getBoundingClientRect().top - faces.closest('li').getBoundingClientRect().top)`;

const SETTINGS_PAGES = [
  '/settings/projects',
  '/settings/projects/new',
  '/settings/projects/DESK',
  '/settings/projects/DESK/sources',
  '/settings/projects/DESK/privacy',
  '/settings/projects/DESK/ignored',
  '/settings/projects/DESK/agent',
  '/settings/desk',
  '/settings/desk/agent',
  '/settings/desk/workflow',
  '/settings/people',
  '/settings/desk/release-tracking',
];

const REQUEST = `oar_${'a'.repeat(43)}`;
const PEOPLE_SCRIPT = '**/assets/people-*.js';
const ALLOW_PAGE = `/connect/authorize?request=${REQUEST}`;

const AUTHORIZATION = {
  status: 200,
  body: {
    client: { id: 'client-1', name: 'Claude Code' },
    redirectUri: 'http://localhost:53682/callback',
    redirect: { kind: 'loopback', host: 'localhost' },
    project: null,
    readOnly: false,
    expiresAt: '2027-12-13T12:10:00.000Z',
    resource: 'https://desk.example.com/mcp',
    user: { handle: 'alice', role: 'admin' },
  },
};

const DOOR_PAGES = [ALLOW_PAGE, '/signed-in', '/login?error=account-conflict', '/login?returnTo=%2Ftickets%2FDESK-11'];

const PAGES = [
  '/today',
  '/today?show=news',
  '/board',
  '/board?project=DESK',
  '/archive',
  '/tickets/DESK-11',
  '/tickets/DESK-12',
  '/tickets/DESK-99',
  ...SETTINGS_PAGES,
  '/connect',
  '/connect/authorize',
  ...DOOR_PAGES,
  '/nowhere',
  '/login',
];

const FRAME = `(() => {
  const panel = document.querySelector('[data-testid="panel"]').getBoundingClientRect();
  const main = document.querySelector('main').getBoundingClientRect();
  return { panel: Math.round(panel.width), main: Math.round(main.width), below: Math.round(main.top - panel.bottom) };
})()`;

const Recorded = z.object({ signedIn: z.record(z.string(), z.object({ status: z.number(), body: z.unknown() })) });
const Frame = z.object({ scheme: z.string(), background: z.string() });
const Board = z.looseObject({ tickets: z.array(z.looseObject({ key: z.string() })) });

const OVERVIEW = {
  status: 200,
  body: {
    githubApp: false,
    projects: [
      {
        key: 'DESK',
        name: 'Default',
        isDefault: true,
        agentEnabled: true,
        openTickets: 4,
        sources: [
          {
            key: 'local-fake',
            displayName: 'Local fake Victoria',
            kind: 'victoria',
            enabled: true,
            health: 'healthy',
            lastErrorAt: '2026-12-23T09:38:14.474Z',
            pulls: true,
            heartbeat: false,
          },
        ],
        repositories: 0,
        repoStates: [],
      },
    ],
  },
};

const DESK_PROJECT = {
  status: 200,
  body: {
    project: {
      key: 'DESK',
      name: 'Default',
      description: null,
      isDefault: true,
      repos: [],
      areaLabels: [],
      issueLabels: [],
      workRules: null,
      privacy: 'standard',
      agentEnabled: true,
      agentDailyUsdCap: 0.5,
      revision: 1,
      repoStates: null,
    },
  },
};

const SETTINGS_ANSWERS = {
  '/api/projects/DESK': DESK_PROJECT,
  '/api/projects/DESK/ignore-rules': {
    status: 200,
    body: {
      rules: [
        {
          id: 'rule-1',
          project: 'DESK',
          field: 'message',
          pattern: '*PaymentProviderTimeoutException_in_checkout_confirmation_step_for_returning_customers*',
          reason: 'Noise',
          enabled: true,
          droppedCount: 1204,
          lastDroppedAt: '2026-12-24T14:19:00.000Z',
        },
      ],
      deskRules: [
        {
          id: 'rule-2',
          field: 'operation',
          pattern: 'GET /health*',
          reason: 'Checks of the load balancer',
          enabled: false,
          droppedCount: 0,
          lastDroppedAt: null,
        },
      ],
    },
  },
  '/api/lessons/stats?months=36': { status: 200, body: { months: [] } },
};

const TODAY_ANSWERS = {
  '/api/activity': {
    status: 200,
    body: {
      since: '2026-12-24T18:00:00.000Z',
      until: '2026-12-25T09:00:00.000Z',
      totals: { changes: 1, throughClients: 1, tickets: 1 },
      tickets: [
        {
          key: 'DESK-11',
          title: 'PaymentProviderTimeoutException_in_checkout_confirmation_step_for_returning_customers',
          project: { key: 'DESK', name: 'Default' },
          severity: 'S1',
          status: { key: 'ready', name: 'Ready', category: 'open', color: '#0ea5e9' },
          source: 'error',
          muted: false,
          lastAt: '2026-12-25T08:00:00.000Z',
          changes: [
            {
              id: 'c-1',
              at: '2026-12-25T08:00:00.000Z',
              field: 'comment',
              from: null,
              to: null,
              via: 'mcp',
              forced: false,
              actor: { kind: 'user', userId: 'u-bob', name: 'Alexandra-Maximiliana Featherstonehaugh-Worthington' },
              text: 'https://payments.example.com/confirmations/returning-customers-with-vouchers-and-subscriptions',
            },
          ],
          omitted: 0,
        },
      ],
      nextCursor: null,
    },
  },
  '/api/setup': {
    status: 200,
    body: {
      setup: {
        project: null,
        source: null,
        firstTicket: null,
        closed: true,
        admins: ['alice'],
        aiClientUsed: true,
        have: { repositories: [], people: true, aiClient: true, tickets: true },
      },
    },
  },
  '/api/people?limit=200': { status: 200, body: { people: [] } },
};

let built = '';
let origin = '';
let server: Server;
let browser: Browser;
let answers: z.infer<typeof Recorded>['signedIn'];

beforeAll(async () => {
  built = await mkdtemp(join(tmpdir(), 'desk-paint-'));
  await promisify(execFile)(
    'bun',
    ['x', 'vite', 'build', '--config', 'web/vite.config.ts', '--outDir', built, '--emptyOutDir'],
    { cwd: ROOT, env: { ...process.env, NODE_ENV: 'production' } },
  );
  const app = createWebApp({ version: 'test', source: diskWebSource(built) });
  server = createServer((incoming, outgoing) => {
    void (async () => {
      const answer = await app.fetch(new Request(new URL(incoming.url ?? '/', 'http://localhost').href));
      outgoing.writeHead(answer.status, Object.fromEntries(answer.headers));
      outgoing.end(new Uint8Array(await answer.arrayBuffer()));
    })();
  });
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  const address = z.object({ port: z.number() }).parse(server.address());
  origin = `http://127.0.0.1:${address.port}`;
  const recorded = Recorded.parse(JSON.parse(await readFile(join(ROOT, 'web/__tests__/fixtures/desk.json'), 'utf8')));
  answers = {
    ...recorded.signedIn,
    '/api/project-overview': OVERVIEW,
    [`/api/oauth/authorizations/${REQUEST}`]: AUTHORIZATION,
    ...SETTINGS_ANSWERS,
    ...TODAY_ANSWERS,
  };
  browser = await chromium.launch();
}, 180_000);

afterAll(async () => {
  await browser?.close();
  server?.close();
  if (built !== '') await rm(built, { recursive: true, force: true });
});

const BOARD_PATH = '/api/tickets?limit=200&sort=updated&direction=desc&boardVisibility=column&view=board&offset=0';

type Desk = { context: BrowserContext; page: Page; requests: string[]; problems: string[] };
type Answers = typeof answers;

function acrossTwoProjects(recorded: Answers): Answers {
  return Object.fromEntries(
    Object.entries(recorded).map(([path, answer]) => {
      if (!path.includes('view=board')) return [path, answer];
      const board = Board.parse(answer.body);
      const tickets = board.tickets.map((ticket) =>
        ticket.key === 'DESK-14' ? { ...ticket, project: { key: 'SHOP', name: 'Shop' } } : ticket,
      );
      return [path, { status: answer.status, body: { ...board, tickets } }];
    }),
  );
}

function assigned(recorded: Answers): Answers {
  return Object.fromEntries(
    Object.entries(recorded).map(([path, answer]) => {
      if (!path.includes('view=board')) return [path, answer];
      const board = Board.parse(answer.body);
      const tickets = board.tickets.map((ticket) => ({ ...ticket, assignees: [{ id: 'u-alice', handle: 'alice' }] }));
      return [path, { status: answer.status, body: { ...board, tickets } }];
    }),
  );
}

const LONG_NAME = 'Acme Commerce Operations Desk, Europe';

function longNamed(recorded: Answers): Answers {
  const many = Array.from({ length: 29 }, (_, index) => ({
    key: `SHOP${String(index).padStart(2, '0')}`,
    name: `Customer loyalty, vouchers and subscriptions platform ${index}`,
    description: null,
    isDefault: false,
    repos: [],
    areaLabels: [],
    issueLabels: [],
    workRules: null,
    privacy: 'standard',
    agentEnabled: true,
    agentDailyUsdCap: null,
    revision: 1,
  }));
  const listed = z.object({ projects: z.array(z.unknown()) }).parse(recorded['/api/projects']?.body);
  const me = z.looseObject({}).parse(recorded['/api/me']?.body);
  const board = recorded[BOARD_PATH];
  if (board === undefined) throw new Error('no recorded board');
  const notifications = [1, 2, 3].map((index) => ({
    id: `n${index}`,
    kind: 'commented',
    ticketKey: `SHOPCHECK-1234${index}`,
    ticketTitle: 'PaymentProviderTimeoutException_in_checkout_confirmation_step_for_returning_customers_with_vouchers',
    actorName: 'Alexandra-Maximiliana Featherstonehaugh-Worthington',
    statusName: null,
    createdAt: '2026-12-20T09:00:00.000Z',
  }));
  return {
    ...recorded,
    '/api/installation': { status: 200, body: { name: LONG_NAME, accent: '#0b7285' } },
    '/api/projects': { status: 200, body: { projects: [...listed.projects, ...many] } },
    '/api/me': {
      status: 200,
      body: { ...me, githubLogin: 'alexandra-maximiliana-featherstonehaugh', deskVersion: '2026.12.1-rc.4' },
    },
    '/api/me/notifications': { status: 200, body: { notifications, unreadCount: 128, nextCursor: null } },
    [`${BOARD_PATH}&project=DESK`]: board,
  };
}

async function visitor(options: BrowserContextOptions = {}, recorded: Answers = answers): Promise<Desk> {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  const requests: string[] = [];
  const problems: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  page.on('console', (message) => {
    if (message.text().includes('Content Security Policy')) problems.push(message.text());
  });
  page.on('pageerror', (error) => problems.push(error.message));
  await page.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    const answer = recorded[`${url.pathname}${url.search}`] ?? { status: 404, body: { error: 'not_found' } };
    return route.fulfill({ status: answer.status, json: answer.body });
  });
  return { context, page, requests, problems };
}

async function cornerColour(page: Page): Promise<number[]> {
  const png = (await page.screenshot()).toString('base64');
  const reader = await browser.newPage();
  const colour = await reader.evaluate(`(async () => {
    const image = await createImageBitmap(await (await fetch('data:image/png;base64,${png}')).blob());
    const canvas = new OffscreenCanvas(image.width, image.height);
    const context = canvas.getContext('2d');
    context.drawImage(image, 0, 0);
    return [...context.getImageData(image.width - 3, image.height - 3, 1, 1).data.slice(0, 3)];
  })()`);
  await reader.close();
  return z.array(z.number()).parse(colour);
}

async function firstFrame({ context, page }: Desk) {
  await context.addInitScript(FIRST_FRAME);
  await page.route('**/assets/*.js', (route) => route.abort());
  await page.goto(`${origin}/board`, { waitUntil: 'commit' });
  await page.waitForFunction('window.firstFrame !== undefined');
  const frame = Frame.parse(await page.evaluate('window.firstFrame'));
  return { ...frame, corner: await cornerColour(page) };
}

const DARK = 'rgb(12, 18, 20)';
const LIGHT = 'rgb(250, 253, 254)';

describe('the first frame', () => {
  test('is dark when dark is stored and the system is light, before any code of the app ran', async () => {
    const desk = await visitor({ colorScheme: 'light' });
    await desk.context.addInitScript(STORE_DARK);

    const frame = await firstFrame(desk);

    expect(frame).toMatchObject({ scheme: 'dark', background: DARK });
    expect(Math.max(...frame.corner)).toBeLessThan(40);
    expect(desk.problems).toEqual([]);
    await desk.context.close();
  });

  test('is dark for a dark system with nothing stored, and light for a light one', async () => {
    const dark = await visitor({ colorScheme: 'dark' });
    const light = await visitor({ colorScheme: 'light' });

    const [atNight, byDay] = [await firstFrame(dark), await firstFrame(light)];

    expect(atNight.background).toEqual(DARK);
    expect(Math.max(...atNight.corner)).toBeLessThan(40);
    expect(byDay.background).toEqual(LIGHT);
    expect(Math.min(...byDay.corner)).toBeGreaterThan(230);
    await dark.context.close();
    await light.context.close();
  });

  test('says what to do in a browser without script, in the colours of the panel', async () => {
    const desk = await visitor({
      javaScriptEnabled: false,
      viewport: { width: 320, height: 800 },
      colorScheme: 'dark',
    });
    const { page } = desk;

    await page.goto(`${origin}/board`);

    await page.getByRole('heading', { level: 1, name: 'This page needs JavaScript.' }).waitFor();
    expect(await page.locator('main p').textContent()).toBe('Turn it on, then load the page again.');
    expect(await page.evaluate(SIDEWAYS)).toEqual([]);
    expect(await page.evaluate('getComputedStyle(document.body).backgroundColor')).toBe('rgb(0, 45, 55)');
    await desk.context.close();
  });

  test('would be light without the script in the head', async () => {
    const desk = await visitor({ colorScheme: 'light' });
    await desk.context.addInitScript(STORE_DARK);
    await desk.page.route('**/theme-boot.js', (route) => route.fulfill({ contentType: 'text/javascript', body: '' }));

    expect((await firstFrame(desk)).background).toEqual(LIGHT);
    await desk.context.close();
  });
});

describe('the theme of the built desk', () => {
  test('survives a reload, follows the system live and asks no other host for anything', async () => {
    const desk = await visitor({ colorScheme: 'light' });
    const { page } = desk;
    await page.goto(`${origin}/settings/desk`);
    const option = (name: string) => page.getByTestId('theme-switch').getByRole('radio', { name });
    const openAccount = () => page.getByTestId('user-menu').click();

    await openAccount();
    await option('Dark').click();
    await page.reload();
    await openAccount();
    await option('Dark').waitFor();
    expect(await option('Dark').getAttribute('aria-checked')).toBe('true');
    expect(await page.evaluate(BACKGROUND)).toEqual(DARK);
    expect(await page.evaluate(BAR)).toBe('#002d37');
    expect(await page.evaluate(ICON)).toContain('data:image/svg+xml,');

    await option('System').click();
    expect(await page.evaluate(BACKGROUND)).toEqual(LIGHT);
    await page.emulateMedia({ colorScheme: 'dark' });
    expect(await page.evaluate(BACKGROUND)).toEqual(DARK);
    await page.emulateMedia({ colorScheme: 'light' });
    expect(await page.evaluate(BACKGROUND)).toEqual(LIGHT);

    await page.getByTestId('accent-preview').waitFor();
    await page.evaluate('document.fonts.ready');
    expect(desk.requests.filter((url) => !url.startsWith(`${origin}/`) && !url.startsWith('data:'))).toEqual([]);
    expect(desk.requests.filter((url) => url.endsWith('.woff2')).length).toBeGreaterThan(0);
    expect(desk.problems).toEqual([]);
    await desk.context.close();
  });

  test('has targets of at least 44 px and no sideways scroll on a small touch screen', async () => {
    const small = { viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true };
    const desk = await visitor(small, acrossTwoProjects(answers));
    const { page } = desk;
    const found: Record<string, unknown> = {};

    const paths = [
      '/today',
      '/board',
      ...SETTINGS_PAGES,
      '/connect',
      '/archive',
      '/tickets/DESK-11',
      '/tickets/DESK-12',
    ];
    for (const path of [...paths, ...DOOR_PAGES]) {
      await page.goto(`${origin}${path}`);
      await page.waitForLoadState('networkidle');
      if (path === '/board') await page.getByTestId('project-chip').first().waitFor();
      found[path] = { small: await page.evaluate(SMALL_TARGETS), sideways: await page.evaluate(SIDEWAYS) };
    }

    expect(found).toEqual(Object.fromEntries(Object.keys(found).map((path) => [path, { small: [], sideways: [] }])));
    expect(desk.requests.filter((url) => !url.startsWith(`${origin}/`) && !url.startsWith('data:'))).toEqual([]);
    await desk.context.close();
  });

  test('shows Move on every card of the board on a touch screen, with the faces at its top', async () => {
    const small = { viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true };
    const desk = await visitor(small, assigned(answers));
    const { page } = desk;

    await page.goto(`${origin}/board`);
    await page.getByTestId('ticket-card').first().waitFor();

    const shown = await page.evaluate(MOVE_OPACITY);
    expect(z.array(z.string()).parse(shown).length).toBeGreaterThan(0);
    expect(shown).toEqual(
      z
        .array(z.string())
        .parse(shown)
        .map(() => '1'),
    );
    const faces = z.array(z.number()).parse(await page.evaluate(FACES_TOP));
    expect(faces.length).toBeGreaterThan(0);
    expect(Math.max(...faces)).toBeLessThan(16);
    await desk.context.close();
  });

  test.each([
    { width: 1440, frame: { panel: 432, main: 1008 } },
    { width: 820, frame: { panel: 820, main: 820, below: 0 } },
    { width: 390, frame: { panel: 390, main: 390, below: 0 } },
    { width: 320, frame: { panel: 320, main: 320, below: 0 } },
  ])('stands the panel and the page as the frame says at $width px', async ({ width, frame }) => {
    const desk = await visitor({ viewport: { width, height: 800 } }, longNamed(acrossTwoProjects(answers)));
    const { page } = desk;

    await page.goto(`${origin}/archive`);
    await page.waitForLoadState('networkidle');
    await page.getByRole('heading', { level: 1 }).waitFor();

    expect(await page.evaluate(FRAME)).toMatchObject(frame);
    await desk.context.close();
  });

  test.each([320, 390, 820, 1440])(
    'no page and no open menu scrolls sideways at %i px, with long names and thirty projects',
    async (width) => {
      const touch = width < 640;
      const desk = await visitor(
        { viewport: { width, height: 800 }, hasTouch: touch, isMobile: touch },
        longNamed(acrossTwoProjects(answers)),
      );
      const { page } = desk;
      const found: Record<string, unknown> = {};
      const measure = async (name: string) => {
        await page.evaluate(SETTLED);
        found[name] = await page.evaluate(SIDEWAYS);
      };

      for (const path of PAGES) {
        await page.goto(`${origin}${path}`);
        await page.waitForLoadState('networkidle');
        await page.getByRole('heading', { level: 1 }).waitFor({ state: 'attached' });
        await measure(path);
      }

      await page.goto(`${origin}/board`);
      await page.waitForLoadState('networkidle');
      const openers = ['project-switcher', 'notification-bell', 'user-menu'];
      for (const opener of openers) {
        await page.getByTestId(opener).click();
        await page.getByRole('dialog').waitFor();
        await measure(opener);
        if (touch) found[`${opener} targets`] = await page.evaluate(SMALL_TARGETS);
        await page.keyboard.press('Escape');
        await page.getByRole('dialog').waitFor({ state: 'detached' });
      }
      await page.keyboard.press('Control+k');
      await page.getByRole('combobox', { name: 'Find' }).fill('a ticket with a very long name of nothing');
      await measure('find');
      if (touch) found['find targets'] = await page.evaluate(SMALL_TARGETS);
      await page.keyboard.press('Escape');
      await page.getByRole('dialog').waitFor({ state: 'detached' });
      await page.keyboard.press('?');
      await page.getByTestId('shortcut-list').waitFor();
      await measure('shortcut list');

      expect(found).toEqual(Object.fromEntries(Object.keys(found).map((name) => [name, []])));
      expect(desk.problems).toEqual([]);
      await desk.context.close();
    },
    60_000,
  );

  test('is built without the component gallery', async () => {
    const files = await readdir(join(built, 'assets'));
    const scripts = await Promise.all(
      files.filter((file) => file.endsWith('.js')).map((file) => readFile(join(built, 'assets', file), 'utf8')),
    );

    expect(scripts.some((script) => script.includes('sign-in-github'))).toBe(true);
    expect(scripts.filter((script) => script.includes('gallery-'))).toEqual([]);
    expect(files.filter((file) => file.startsWith('gallery'))).toEqual([]);
  });
});

describe('a page that loads on demand', () => {
  const wide = { viewport: { width: 1440, height: 900 } };

  async function heldPeople({ page }: Desk) {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    await page.route(PEOPLE_SCRIPT, async (route) => {
      await held;
      await route.continue();
    });
    return () => release();
  }

  const toPeople = (page: Page) => page.getByTestId('settings-nav').getByRole('link', { name: 'People' }).click();

  test('leaves the old page standing until its script is there', async () => {
    const desk = await visitor(wide);
    const { page } = desk;
    await page.goto(`${origin}/settings/desk`);
    await page.getByTestId('settings-desk').waitFor();
    const release = await heldPeople(desk);
    const asked = page.waitForRequest(PEOPLE_SCRIPT);

    await toPeople(page);
    await asked;

    expect(await page.getByTestId('settings-desk').isVisible()).toBe(true);
    release();
    await page.getByTestId('settings-people').waitFor();
    expect(desk.problems).toEqual([]);
    await desk.context.close();
  });

  test('opened directly, stands in the frame with grey lines and warns about nothing', async () => {
    const desk = await visitor(wide);
    const { page } = desk;
    const warnings: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'warning' || message.type() === 'error') warnings.push(message.text());
    });
    const release = await heldPeople(desk);

    await page.goto(`${origin}/settings/people`, { waitUntil: 'commit' });

    await page.getByTestId('settings-page-loading').waitFor();
    expect(await page.getByTestId('settings-nav').isVisible()).toBe(true);
    expect(await page.getByTestId('user-menu').isVisible()).toBe(true);
    release();
    await page.getByTestId('settings-people').waitFor();
    expect(warnings).toEqual([]);
    expect(desk.problems).toEqual([]);
    await desk.context.close();
  });

  test('reached through an old address of the settings, shows grey lines until its script is there', async () => {
    const desk = await visitor(wide);
    const { page } = desk;
    const release = await heldPeople(desk);
    const asked = page.waitForRequest(PEOPLE_SCRIPT);

    await page.goto(`${origin}/settings#people`, { waitUntil: 'commit' });
    await asked;

    await page.getByTestId('settings-loading').waitFor({ timeout: 5000 });
    release();
    await page.getByTestId('settings-people').waitFor();
    await desk.context.close();
  });

  test('says so when an update of the desk took its script away, and "Load it again" works', async () => {
    const desk = await visitor(wide);
    const { page } = desk;
    await page.goto(`${origin}/settings/desk`);
    await page.getByTestId('settings-desk').waitFor();
    await page.route(PEOPLE_SCRIPT, (route) => route.fulfill({ status: 404, json: { error: 'not_found' } }));

    await toPeople(page);

    await page.getByRole('heading', { level: 1, name: 'This page stopped working.' }).waitFor();
    await page.unroute(PEOPLE_SCRIPT);
    await page.getByRole('button', { name: 'Load it again' }).click();
    await page.getByTestId('settings-people').waitFor();
    expect(new URL(page.url()).pathname).toBe('/settings/people');
    await desk.context.close();
  });
});
