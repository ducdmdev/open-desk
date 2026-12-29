import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { KIOSK, openSettings, projectView, SHOP, sourceOf } from './settings-desk.tsx';
import { barButton, barSays, barText, panelText, regionOf, statusRegions, testId } from './settings-desk-parts.ts';
import { filled } from './settings-filled.ts';

const PROJECTS = '/settings/projects';

const row = (key: string) => testId('project-row').filter({ hasText: key });

const list = () => testId('projects-list');

const environment = (key: string, fields: object = {}) => ({
  key,
  name: key.slice(0, 1).toUpperCase() + key.slice(1),
  closing: key === 'production',
  enabled: true,
  version: '2.14.1',
  runningSince: '2026-11-25T06:00:00.000Z',
  pollError: null,
  ...fields,
});

const HEALTHY = [
  sourceOf('shop-web', 'SHOP', 'http', { displayName: 'Shop web', health: 'healthy' }),
  sourceOf('kiosk-web', 'KIOSK', 'http', { displayName: 'Kiosk web', health: 'healthy' }),
];

const FAILING = sourceOf('kiosk-logs', 'KIOSK', 'victoria', {
  displayName: 'Kiosk logs',
  health: 'failing',
  problem: { code: 'victoria_network_error', stream: 'logs', since: '2026-11-25T06:00:00.000Z' },
});

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('Settings › Projects', () => {
  test('says that everything works, one row per project with its key, open tickets and version', async () => {
    await openSettings(PROJECTS, {
      openTickets: { SHOP: 18, KIOSK: 1 },
      sources: HEALTHY,
      environmentsOfOverview: {
        SHOP: [environment('staging'), environment('production')],
        KIOSK: [environment('production', { name: 'Stores', version: '5.2.1' })],
      },
    });

    await expect.element(panelText()).toHaveTextContent('2 projects. Everything works.');
    await expect.element(row('SHOP')).toHaveTextContent('SHOP18 open tickets of Online shopProduction 2.14.1');
    await expect.element(row('KIOSK')).toHaveTextContent('1 open ticket of Kiosk');
    await expect.element(row('KIOSK')).toHaveTextContent('Stores 5.2.1');
    await expect.element(row('SHOP')).toHaveTextContent('Its error source works.');
    await expect
      .element(page.getByRole('link', { name: '18 open tickets of Online shop' }))
      .toHaveAttribute('href', '/board?project=SHOP');
    await expect
      .element(page.getByRole('link', { name: 'Online shop', exact: true }))
      .toHaveAttribute('href', '/settings/projects/SHOP');
    await expect
      .element(page.getByRole('link', { name: 'Error sources of Kiosk' }))
      .toHaveAttribute('href', '/settings/projects/KIOSK/sources');
  });

  test('leaves the version out while the desk sends no environments', async () => {
    await openSettings(PROJECTS, { sources: HEALTHY });

    await expect.element(row('SHOP')).toHaveTextContent('Takes tickets without a project');
    await expect.element(row('SHOP')).not.toHaveTextContent('Production');
    await expect.element(row('SHOP')).not.toHaveTextContent('environments');
  });

  test('gives each thing that needs a look its own line with the reason, and names the projects', async () => {
    const desk = await openSettings(PROJECTS, {
      projects: [
        { ...SHOP, repos: [{ repo: 'acme/web', issues: 'all' }] },
        { ...KIOSK, agentEnabled: false },
        projectView('MAIL', 'Mail'),
      ],
      repoStates: [{ repo: 'acme/web', state: 'app_not_installed', lastReadAt: null, installUrl: null }],
      sources: [
        sourceOf('shop-web', 'SHOP', 'http', { displayName: 'Shop web', health: 'no_token' }),
        FAILING,
        sourceOf('kiosk-web', 'KIOSK', 'http', { displayName: 'Kiosk web', health: 'healthy' }),
      ],
      environmentsOfOverview: { KIOSK: [environment('production', { pollError: 'timeout' })] },
    });

    await expect.element(panelText()).toHaveTextContent('3 projects.');
    await expect.element(panelText()).not.toHaveTextContent('Everything works');
    await expect.element(panelText()).toHaveTextContent('Kiosk and Online shop need a look.');
    await expect.element(row('SHOP')).toHaveTextContent('Shop web Nothing can send to it yet.');
    await expect.element(row('SHOP')).toHaveTextContent('acme/web Not seen by the GitHub App.');
    await expect.element(row('KIOSK')).toHaveTextContent('Kiosk logs Not read for');
    await expect.element(row('KIOSK')).toHaveTextContent('Production Not read: no answer in time.');
    await expect.element(row('KIOSK')).toHaveTextContent('1 error source works.');
    await expect.element(row('KIOSK')).toHaveTextContent('AI agent off');
    await expect.element(row('MAIL')).toHaveTextContent('No error source is connected.');

    await page.getByRole('link', { name: 'acme/web' }).click();
    await expect.poll(desk.path).toBe('/settings/projects/SHOP/repositories');
    await desk.go(PROJECTS);
    await page.getByRole('link', { name: 'Production', exact: true }).click();
    await expect.poll(desk.path).toBe('/settings/projects/KIOSK/environments');
  });

  test('counts no source as working while its reads fail, and leads to GitHub where that helps', async () => {
    const installUrl = 'https://github.com/apps/desk/installations/new';
    await openSettings(PROJECTS, {
      projects: [{ ...SHOP, repos: [{ repo: 'acme/office', issues: 'all' }] }, KIOSK],
      repoStates: [{ repo: 'acme/office', state: 'app_not_installed', lastReadAt: null, installUrl }],
      sources: [
        sourceOf('shop-web', 'SHOP', 'http', { displayName: 'Shop web', health: 'healthy' }),
        sourceOf('office-logs', 'SHOP', 'victoria', {
          displayName: 'Office logs',
          health: 'healthy',
          createdAt: '2026-11-20T08:00:00.000Z',
          problem: { code: 'victoria_connection_refused', stream: 'logs', since: '2026-11-25T06:00:00.000Z' },
        }),
        sourceOf('kiosk-web', 'KIOSK', 'http', { displayName: 'Kiosk web', health: 'healthy' }),
      ],
    });

    await expect.element(row('SHOP')).toHaveTextContent('Office logs Not read for');
    await expect.element(row('SHOP')).toHaveTextContent('1 error source works.');
    await expect.element(panelText()).toHaveTextContent('Online shop needs a look.');
    await expect.element(row('SHOP')).toHaveTextContent('acme/office Not seen by the GitHub App. Open GitHub');
    await expect
      .element(row('SHOP').getByRole('link', { name: 'Open GitHub', exact: true }))
      .toHaveAttribute('href', installUrl);
  });

  test('warns that the desk reads nothing from GitHub, while a project has a repository', async () => {
    await openSettings(PROJECTS, {
      githubApp: false,
      sources: HEALTHY,
      projects: [{ ...SHOP, repos: [{ repo: 'acme/shop', issues: 'all' }] }, KIOSK],
    });

    await expect.element(panelText()).toHaveTextContent('This desk reads nothing from GitHub.');
    await expect.element(panelText()).not.toHaveTextContent('Everything works');
  });

  test('keeps the projects in the order of their names when another one takes the loose tickets', async () => {
    await openSettings(PROJECTS, { sources: HEALTHY });
    const keys = () =>
      testId('project-row')
        .elements()
        .map((element) => element.getAttribute('data-key'));
    await expect.poll(keys).toEqual(['KIOSK', 'SHOP']);

    await page.getByRole('button', { name: 'Online shop, change where they go' }).click();
    await page.getByRole('menuitemradio', { name: 'Kiosk' }).click();

    await barSays('Tickets without a project go to Kiosk now.');
    await expect.element(row('KIOSK')).toHaveTextContent('Takes tickets without a project');
    expect(keys()).toEqual(['KIOSK', 'SHOP']);
  });

  test('chooses where tickets without a project go, at once, and takes it back with Undo', async () => {
    const desk = await openSettings(PROJECTS, { sources: HEALTHY });
    const word = () => page.getByRole('button', { name: 'Online shop, change where they go' });

    await expect.element(panelText()).toHaveTextContent('Tickets without a project go to Online shop.');
    await word().click();
    await expect
      .element(page.getByRole('menuitemradio', { name: 'Online shop' }))
      .toHaveAttribute('aria-checked', 'true');
    await page.getByRole('menuitemradio', { name: 'Kiosk' }).click();

    await barSays('Tickets without a project go to Kiosk now.');
    await expect.element(panelText()).toHaveTextContent('Tickets without a project go to Kiosk.');
    await expect.element(row('KIOSK')).toHaveTextContent('Takes tickets without a project');

    await barButton('Undo').click();

    await barSays('Tickets without a project go to Online shop again.');
    await expect.element(panelText()).toHaveTextContent('Tickets without a project go to Online shop.');
    expect(desk.writes()).toEqual([
      { method: 'PATCH', path: '/api/projects/KIOSK', body: { revision: 1, isDefault: true } },
      { method: 'PATCH', path: '/api/projects/SHOP', body: { revision: 2, isDefault: true } },
    ]);
  });

  test('says that Farah saved first, and sends the choice again only when told to', async () => {
    const desk = await openSettings(PROJECTS, { sources: HEALTHY });
    await expect.element(row('KIOSK')).toBeVisible();
    desk.change('KIOSK', { name: 'Kiosk app' });

    await page.getByRole('button', { name: 'Online shop, change where they go' }).click();
    await page.getByRole('menuitemradio', { name: 'Kiosk' }).click();

    await barSays('Farah saved this first.');
    expect(desk.writes()).toHaveLength(1);
    await barButton('Save mine').click();

    await barSays('Tickets without a project go to Kiosk now.');
    expect(desk.writes().at(-1)?.body).toEqual({ revision: 2, isDefault: true });
  });

  const overtaken = async () => {
    const projects = [SHOP, KIOSK, projectView('WEB', 'Web')];
    const desk = await openSettings(PROJECTS, { sources: HEALTHY, projects });
    await expect.element(row('KIOSK')).toBeVisible();
    desk.change('KIOSK', { name: 'Kiosk app' });
    await page.getByRole('button', { name: 'Online shop, change where they go' }).click();
    await page.getByRole('menuitemradio', { name: 'Kiosk' }).click();
    await barSays('Farah saved this first.');
    return desk;
  };
  const movedToWeb = (desk: Awaited<ReturnType<typeof overtaken>>) => {
    desk.change('SHOP', { isDefault: false });
    desk.change('WEB', { isDefault: true });
  };

  test('takes the question back when the choice has changed since', async () => {
    const desk = await overtaken();

    movedToWeb(desk);
    window.dispatchEvent(new Event('focus'));

    await expect.element(panelText()).toHaveTextContent('Tickets without a project go to Web.');
    await expect.poll(barText).toBe('');
    expect(desk.writes()).toHaveLength(1);
  });

  test('asks again when the yes comes after another choice it has not seen', async () => {
    const desk = await overtaken();
    movedToWeb(desk);

    await barButton('Save mine').click();

    await barSays('Somebody else saved this first.');
    expect(desk.writes()).toHaveLength(1);
    await barButton('Save mine').click();
    await barSays('Tickets without a project go to Kiosk now.');
    expect(desk.writes()).toHaveLength(2);
  });

  test('asks again when it is tried again after another choice', async () => {
    const projects = [SHOP, KIOSK, projectView('WEB', 'Web')];
    const desk = await openSettings(PROJECTS, { sources: HEALTHY, projects });
    await expect.element(row('KIOSK')).toBeVisible();
    desk.down('PATCH /api/projects/KIOSK');
    await page.getByRole('button', { name: 'Online shop, change where they go' }).click();
    await page.getByRole('menuitemradio', { name: 'Kiosk' }).click();
    await barSays('Not saved. The desk does not answer.');
    desk.restore('PATCH /api/projects/KIOSK');
    movedToWeb(desk);

    await barButton('Try again').click();

    await barSays('Somebody else saved this first.');
    expect(desk.state.projects.find((project) => project.isDefault)?.key).toBe('WEB');
    await barButton('Save mine').click();
    await barSays('Tickets without a project go to Kiosk now.');
  });

  test('takes no second choice while one is on its way', async () => {
    const desk = await openSettings(PROJECTS, { sources: HEALTHY });
    await expect.element(row('KIOSK')).toBeVisible();
    desk.hang('PATCH /api/projects/KIOSK');
    const word = () => page.getByRole('button', { name: 'Online shop, change where they go' });

    await word().click();
    await page.getByRole('menuitemradio', { name: 'Kiosk' }).click();
    await barSays('Saving');
    await word().click();

    await expect.element(page.getByRole('menuitemradio', { name: 'Kiosk' })).toHaveAttribute('aria-disabled', 'true');
    expect(desk.writes()).toHaveLength(1);
  });

  test('says why the choice was not saved, and tries again when the desk was away', async () => {
    const desk = await openSettings(PROJECTS, { sources: HEALTHY });
    await expect.element(row('KIOSK')).toBeVisible();
    desk.down('PATCH /api/projects/KIOSK');

    await page.getByRole('button', { name: 'Online shop, change where they go' }).click();
    await page.getByRole('menuitemradio', { name: 'Kiosk' }).click();

    await barSays('Not saved. The desk does not answer.');
    desk.restore('PATCH /api/projects/KIOSK');
    await barButton('Try again').click();

    await barSays('Tickets without a project go to Kiosk now.');
  });

  test('leaves the choice as it was when the session has ended', async () => {
    const desk = await openSettings(PROJECTS, { sources: HEALTHY });
    await expect.element(row('KIOSK')).toBeVisible();
    desk.override('PATCH /api/projects/KIOSK', 401, { error: 'unauthenticated' });

    await page.getByRole('button', { name: 'Online shop, change where they go' }).click();
    await page.getByRole('menuitemradio', { name: 'Kiosk' }).click();

    await expect.element(testId('session-ended-dialog')).toHaveTextContent('Nothing was sent');
    await expect.element(panelText()).toHaveTextContent('Tickets without a project go to Online shop.');
    expect(barText()).toBe('');
  });

  test('says nothing about where tickets go on a desk with 1 project', async () => {
    await openSettings(PROJECTS, { projects: [SHOP], sources: [HEALTHY[0] ?? FAILING] });

    await expect.element(panelText()).toHaveTextContent('1 project. Everything works.');
    await expect.element(panelText()).not.toHaveTextContent('Tickets without a project');
    await expect.element(testId('projects-add')).toHaveTextContent('New project');
  });

  test('says in place of the button that a desk has at most 50 projects', async () => {
    const many = Array.from({ length: 49 }, (_, index) => projectView(`P${index + 10}`, `Product ${index + 10}`));
    await openSettings(PROJECTS, { projects: [SHOP, ...many] });

    await expect.element(panelText()).toHaveTextContent('50 projects.');
    await expect.element(testId('settings-projects')).toHaveTextContent('A desk has at most 50 projects.');
    expect(testId('projects-add').query()).toBeNull();
    expect(testId('project-row').all()).toHaveLength(50);
  });

  test('reads again by itself, so a new version or a project that is gone shows', async () => {
    const desk = await openSettings(PROJECTS, {
      sources: HEALTHY,
      environmentsOfOverview: { SHOP: [environment('production')] },
    });
    await expect.element(row('SHOP')).toHaveTextContent('Production 2.14.1');

    desk.state.environmentsOfOverview = { SHOP: [environment('production', { version: '2.15.0' })] };
    desk.state.projects = [SHOP];
    window.dispatchEvent(new Event('focus'));

    await expect.element(row('SHOP')).toHaveTextContent('Production 2.15.0');
    await expect.poll(() => testId('project-row').all()).toHaveLength(1);
    await expect.element(panelText()).toHaveTextContent('1 project.');
  });

  test('keeps the rows when it cannot be read again, and says since when they are old', async () => {
    const desk = await openSettings(PROJECTS, { sources: HEALTHY });
    await expect.element(row('SHOP')).toBeVisible();
    const before = statusRegions();

    desk.down('GET /api/project-overview');
    window.dispatchEvent(new Event('focus'));

    await expect.element(panelText()).toHaveTextContent(/As of \d\d:\d\d\. The desk does not answer\./);
    expect(before.has(regionOf('settings-warning'))).toBe(true);
    await expect.element(row('SHOP')).toBeVisible();
    desk.restore('GET /api/project-overview');
    window.dispatchEvent(new Event('focus'));
    await expect.element(panelText()).not.toHaveTextContent('As of');
  });

  test('says which page could not be loaded and why, with a way to try again', async () => {
    const desk = await openSettings('/connect');
    desk.override('GET /api/project-overview', 500, { error: 'internal' });
    await desk.go(PROJECTS);

    await expect.element(panelText()).toHaveTextContent('Projects could not be loaded.');
    await expect.element(panelText()).toHaveTextContent('The desk made a mistake.');
    await expect.element(panelText()).not.toHaveTextContent('Try again.');
    desk.restore('GET /api/project-overview');
    await testId('projects-error').getByRole('button', { name: 'Try again' }).click();

    await expect.element(list()).toBeVisible();
  });

  test('is opened from the list with the keyboard, and the project chosen from the panel', async () => {
    const desk = await openSettings(PROJECTS, { sources: HEALTHY });
    await expect.element(row('KIOSK')).toBeVisible();
    const word = page.getByRole('button', { name: 'Online shop, change where they go' });

    word.element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByRole('menuitemradio', { name: 'Kiosk' })).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(page.getByRole('menuitemradio', { name: 'Online shop' })).toHaveFocus();
    await userEvent.keyboard('{ArrowUp}');
    await userEvent.keyboard('{Enter}');

    await barSays('Tickets without a project go to Kiosk now.');
    expect(desk.writes()).toHaveLength(1);
  });
});

describe('Settings › Projects in its states', () => {
  test.each([390, 820, 1440])('has no finding and no sideways scroll at %d pixels, in both themes', async (width) => {
    await page.viewport(width, 1600);
    await openSettings(PROJECTS, filled());
    await expect.element(list()).toBeVisible();

    await settled();
    await expect.poll(sideways).toEqual([]);
    await inBothModes();
  });
});
