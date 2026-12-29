import '@web/styles.css';
import { DESK_ROUTES } from '@web/app.tsx';
import { DEFAULT_ACCENT } from '@web/theme/accent.ts';
import { applyAccent, applyTheme } from '@web/theme/theme.ts';
import type { RouteObject } from 'react-router';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { type Locator, page } from 'vitest/browser';
import { openAuthorize } from './authorize-desk.tsx';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { errorTicket, openPages, ticketOf } from './pages-desk.tsx';
import { openDesk, RECORDED } from './recorded-desk.tsx';
import { openSettings } from './settings-desk.tsx';
import { filled } from './settings-filled.ts';
import { acmeOverview, officeLogsDown, openToday } from './today-desk.tsx';

const testId = (id: string) => page.getByTestId(id);

const WIDTHS = [320, 375, 768, 1024, 1440] as const;
const AXE_WIDTHS = [375, 1440] as const;
const OTHER_ACCENTS = ['#ffffff', '#000000', '#ff0000'];

type PageCase = {
  route: string;
  name: string;
  open: () => Promise<unknown>;
  ready: () => Locator;
};

const settings = (path: string) => () => openSettings(path, filled());

function troubled() {
  const overview = acmeOverview();
  overview[0]?.sources.push(officeLogsDown());
  return { overview, total: 2431, me: { aiClientUsed: false } };
}

const PAGES: readonly PageCase[] = [
  { route: '/', name: 'the start', open: () => openToday('/'), ready: () => testId('today-row').first() },
  {
    route: '/today',
    name: 'Today',
    open: () => openToday('/today', troubled()),
    ready: () => testId('today-row').first(),
  },
  {
    route: '/today',
    name: 'what happened',
    open: () => openToday('/today?show=news'),
    ready: () => testId('feed-entry').first(),
  },
  { route: '/board', name: 'the board', open: () => openPages('/board'), ready: () => testId('card-title').first() },
  {
    route: '/archive',
    name: 'the archive',
    open: () => openDesk('/archive'),
    ready: () => testId('archive-row').first(),
  },
  {
    route: '/tickets/:key',
    name: 'a ticket',
    open: () => openPages('/tickets/DESK-1', { tickets: [errorTicket(1), ticketOf(2, 'backlog', 'Write notes')] }),
    ready: () => testId('evidence-block'),
  },
  {
    route: '/connect',
    name: 'connect an AI client',
    open: () => openDesk('/connect'),
    ready: () => testId('connected-row').first(),
  },
  {
    route: '/connect/authorize',
    name: 'approve a sign-in',
    open: () => openAuthorize(),
    ready: () => testId('authorize-approve'),
  },
  {
    route: '/signed-in',
    name: 'signed in again',
    open: () => openPages('/signed-in'),
    ready: () => testId('signed-in'),
  },
  {
    route: '/*',
    name: 'a page that does not exist',
    open: () => openPages('/nothing-here'),
    ready: () => testId('not-found'),
  },
  {
    route: '/login',
    name: 'the sign-in page',
    open: () => openDesk('/login', RECORDED.signedOut),
    ready: () => testId('sign-in-github'),
  },
  { route: '/ui', name: 'the gallery', open: () => openDesk('/ui'), ready: () => testId('gallery-floating') },
  {
    route: '/settings',
    name: 'the start of the settings',
    open: settings('/settings'),
    ready: () => testId('projects-list'),
  },
  {
    route: '/settings/projects',
    name: 'the projects',
    open: settings('/settings/projects'),
    ready: () => testId('projects-list'),
  },
  {
    route: '/settings/projects/new',
    name: 'a new project',
    open: settings('/settings/projects/new'),
    ready: () => testId('new-project-form'),
  },
  {
    route: '/settings/projects/:project',
    name: 'general',
    open: settings('/settings/projects/SHOP'),
    ready: () => testId('project-form'),
  },
  {
    route: '/settings/projects/:project/sources',
    name: 'error sources',
    open: settings('/settings/projects/SHOP/sources'),
    ready: () => testId('error-sources-editor'),
  },
  {
    route: '/settings/projects/:project/sources',
    name: 'one error source',
    open: settings('/settings/projects/SHOP/sources?source=shop-web'),
    ready: () => testId('source-page'),
  },
  {
    route: '/settings/projects/:project/sources',
    name: 'a source that fails',
    open: settings('/settings/projects/SHOP/sources?source=shop-logs'),
    ready: () => testId('source-page'),
  },
  {
    route: '/settings/projects/:project/sources',
    name: 'a new error source',
    open: settings('/settings/projects/SHOP/sources?add=victoria'),
    ready: () => testId('new-source'),
  },
  {
    route: '/settings/projects/:project/repositories',
    name: 'repositories',
    open: settings('/settings/projects/SHOP/repositories'),
    ready: () => testId('settings-repositories'),
  },
  {
    route: '/settings/projects/:project/environments',
    name: 'environments',
    open: settings('/settings/projects/SHOP/environments'),
    ready: () => testId('settings-environments'),
  },
  {
    route: '/settings/projects/:project/environments',
    name: 'one environment',
    open: settings('/settings/projects/SHOP/environments?environment=production'),
    ready: () => testId('environment-form'),
  },
  {
    route: '/settings/projects/:project/environments',
    name: 'a new environment',
    open: settings('/settings/projects/SHOP/environments?add=1'),
    ready: () => testId('environment-form'),
  },
  {
    route: '/settings/projects/:project/privacy',
    name: 'privacy',
    open: settings('/settings/projects/SHOP/privacy'),
    ready: () => testId('privacy-form'),
  },
  {
    route: '/settings/projects/:project/ignored',
    name: 'ignore rules',
    open: settings('/settings/projects/SHOP/ignored'),
    ready: () => testId('ignore-rule').first(),
  },
  {
    route: '/settings/projects/:project/ignored',
    name: 'a new ignore rule from a ticket',
    open: settings('/settings/projects/SHOP/ignored?ticket=SHOP-1'),
    ready: () => testId('ignore-rule-preview').getByText('Would have dropped 128 of 1,628 errors.'),
  },
  {
    route: '/settings/projects/:project/agent',
    name: 'the agent of a project',
    open: settings('/settings/projects/SHOP/agent'),
    ready: () => testId('agent-lessons').getByText('No closed error has taught it yet.'),
  },
  {
    route: '/settings/desk',
    name: 'name and accent',
    open: settings('/settings/desk'),
    ready: () => testId('installation-form'),
  },
  {
    route: '/settings/desk/workflow',
    name: 'the workflow',
    open: settings('/settings/desk/workflow'),
    ready: () => testId('workflow-editor'),
  },
  {
    route: '/settings/desk/workflow',
    name: 'a status of the workflow',
    open: async () => {
      await openSettings('/settings/desk/workflow', filled());
      await testId('workflow-status-open').first().click();
    },
    ready: () => testId('workflow-status-name'),
  },
  {
    route: '/settings/desk/release-tracking',
    name: 'release tracking',
    open: settings('/settings/desk/release-tracking'),
    ready: () => testId('tracking-rule').first(),
  },
  {
    route: '/settings/desk/agent',
    name: 'the agent of the desk',
    open: settings('/settings/desk/agent'),
    ready: () => testId('agent-form'),
  },
  {
    route: '/settings/people',
    name: 'people',
    open: settings('/settings/people'),
    ready: () => testId('people-list'),
  },
];

function routesOf(routes: readonly RouteObject[], base: string): string[] {
  return routes.flatMap((route) => {
    const path = route.path === undefined ? base : joined(base, route.path);
    if (route.children !== undefined) return routesOf(route.children, path);
    return [route.index === true ? base || '/' : path];
  });
}

function joined(base: string, path: string): string {
  return path.startsWith('/') ? path : `${base}/${path}`;
}

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.lang = 'en';
});

afterEach(() => {
  applyTheme('system');
  applyAccent(DEFAULT_ACCENT);
});

test('every route of the desk is in the list of pages', () => {
  const listed = new Set(PAGES.map((entry) => entry.route));
  const routes = [...new Set(routesOf(DESK_ROUTES, ''))];

  expect(routes.filter((route) => !listed.has(route))).toEqual([]);
  expect([...listed].filter((route) => !routes.includes(route))).toEqual([]);
});

describe('every page of the desk', () => {
  test.each(PAGES)('$name does not scroll sideways from 320 to 1440 pixels', async ({ open, ready }) => {
    await page.viewport(1440, 900);
    await open();
    await expect.element(ready()).toBeVisible();

    for (const width of WIDTHS) {
      await page.viewport(width, 900);
      await settled();
      await expect.poll(sideways, { message: `${width}px` }).toEqual([]);
    }
  });

  test.each(PAGES)('$name has no finding with other accents', async ({ open, ready }) => {
    await page.viewport(1440, 900);
    await open();
    await expect.element(ready()).toBeVisible();

    for (const accent of OTHER_ACCENTS) {
      applyAccent(accent);
      await inBothModes();
    }
  });

  test.each(PAGES.flatMap((entry) => AXE_WIDTHS.map((width) => ({ ...entry, width }))))(
    '$name has no finding at $width pixels, light and dark',
    async ({ open, ready, width }) => {
      await page.viewport(width, 900);
      await open();
      await expect.element(ready()).toBeVisible();
      window.scrollTo(0, 0);

      await inBothModes();
    },
  );
});
