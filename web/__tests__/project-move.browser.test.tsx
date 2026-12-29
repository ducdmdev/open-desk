import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { errorTicket, openPages, type PagesDesk, type PagesState, projectOf } from './pages-desk.tsx';
import { barSays } from './settings-desk-parts.ts';

const testId = (id: string) => page.getByTestId(id);
const button = (name: string) => page.getByRole('button', { name, exact: true });
const item = (name: string) => page.getByRole('menuitem', { name, exact: true });
const question = () => page.getByRole('alertdialog');
const facts = () => testId('ticket-facts');
const environments = () =>
  page
    .getByTestId('release-environment')
    .elements()
    .map((element) => element.getAttribute('data-key'));
const patches = (desk: PagesDesk) => desk.written('PATCH', '/api/tickets/DESK-1');

const MOVE = { to: { key: 'done', name: 'Done' }, reason: 'none_deploys', recorded: [] };

const SIZES = [
  { name: 'a wide screen', width: 1440, height: 900 },
  { name: 'a phone', width: 375, height: 812 },
];

function open(options: Partial<PagesState> = {}) {
  return openPages('/tickets/DESK-1', {
    tickets: [errorTicket(1, 'ready')],
    projects: [projectOf('DESK', 'Default'), projectOf('KIOSK', 'Kiosk')],
    releaseEnvironments: { DESK: ['Shop dev', 'Shop live'], KIOSK: ['Kiosk preview', 'Kiosk live'] },
    ...options,
  });
}

async function choose(project: string): Promise<void> {
  await testId('ticket-menu').click();
  await item('Move to another project').click();
  await item(project).click();
}

beforeEach(async () => {
  window.localStorage.clear();
  document.documentElement.lang = 'en';
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('changing the project of a ticket whose status goes with it', () => {
  test.each(SIZES)('says what will happen and does it only after a yes, on $name', async ({ width, height }) => {
    await page.viewport(width, height);
    const desk = await open({ projectMove: MOVE });
    await expect.poll(environments).toEqual(['shop-live', 'shop-dev', 'production']);

    await choose('Kiosk');

    await expect.element(question()).toHaveTextContent('In Kiosk it closes. Nothing there runs its fix.');
    expect(patches(desk)).toEqual([]);
    await settled();
    expect(sideways()).toEqual([]);
    await inBothModes();

    await button('Move it').click();

    await expect.poll(() => question().query()).toBeNull();
    await expect.element(facts()).toHaveTextContent('Done');
    await barSays('DESK-1 is in Kiosk now. The key stays.');
    await expect.poll(environments).toEqual(['kiosk-live', 'kiosk-preview', 'production']);
    expect(patches(desk)).toEqual([{ project: 'KIOSK' }]);
  });

  test('leaves the ticket where it was on a no', async () => {
    const desk = await open({ projectMove: MOVE });

    await choose('Kiosk');
    await expect.element(question()).toBeVisible();
    await button('Leave it').click();

    await expect.poll(() => question().query()).toBeNull();
    await expect.element(testId('ticket-menu')).toHaveFocus();
    await expect.element(facts()).toHaveTextContent('ready');
    await expect.poll(environments).toEqual(['shop-live', 'shop-dev', 'production']);
    expect(patches(desk)).toEqual([]);
  });

  test.each([
    { reason: 'not_recorded', recorded: [] },
    { reason: 'recorded', recorded: ['Dev', 'Staging'] },
  ])('names the status it gets: $reason', async ({ reason, recorded }) => {
    await open({ projectMove: { to: { key: 'in-review', name: 'In review' }, reason, recorded } });

    await choose('Kiosk');

    await expect.element(question()).toHaveTextContent('Its status changes to In review.');
  });

  test('asks nothing when the status stays, and shows the new environments at once', async () => {
    const desk = await open();
    await expect.poll(environments).toEqual(['shop-live', 'shop-dev', 'production']);

    await choose('Kiosk');

    await expect.poll(environments).toEqual(['kiosk-live', 'kiosk-preview', 'production']);
    await expect.element(facts()).toHaveTextContent('ready');
    expect(question().query()).toBeNull();
    expect(patches(desk)).toEqual([{ project: 'KIOSK' }]);
  });

  test('says that written text stays when the new project is stricter, even if the status stays', async () => {
    const desk = await open({ stricterProject: true });

    await choose('Kiosk');

    await expect.element(question()).toHaveTextContent('Kiosk hides more. Texts from GitHub are cleaned for good.');
    expect(question().element().textContent).not.toContain('Its status changes');
    expect(patches(desk)).toEqual([]);
    await button('Move it').click();
    await expect.poll(() => patches(desk)).toEqual([{ project: 'KIOSK' }]);
  });

  test('changes nothing when the desk cannot say what will happen', async () => {
    const desk = await open({ fail: new Set(['project-move']) });

    await choose('Kiosk');

    await expect.element(question()).toHaveTextContent('DESK-1 is not moved.');
    await expect.element(button('Try again')).toBeVisible();
    await expect.poll(environments).toEqual(['shop-live', 'shop-dev', 'production']);
    expect(patches(desk)).toEqual([]);
  });
});
