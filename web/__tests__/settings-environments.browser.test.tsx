import type { ProjectView, TrackedEnvironment } from '@web/api.ts';
import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { environmentOf, openSettings, type SettingsDesk, type SettingsState, SHOP } from './settings-desk.tsx';
import { barButton, barSays, barText, panelText, standsOn, testId } from './settings-desk-parts.ts';
import { RELEASE_WORKFLOW } from './settings-release-workflow.ts';

const PATH = '/settings/projects/SHOP/environments';
const PUT = 'PUT /api/projects/SHOP/environments';

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const shop = (repos: readonly string[] = ['acme/shop']): ProjectView => ({
  ...SHOP,
  repos: repos.map((repo) => ({ repo, issues: 'all' as const })),
});

const environment = (key: string, position: number, fields: Partial<TrackedEnvironment> = {}) =>
  environmentOf('SHOP', key, position, { lastPolledAt: ago(2), ...fields });

const DEV = () => environment('dev', 0, { statusKey: 'ready-on-dev', lastVersion: '2.15.0-rc.2' });
const STAGING = () => environment('staging', 1, { statusKey: 'ready-on-staging', lastVersion: '2.15.0-rc.1' });
const PRODUCTION = () => environment('production', 2, { isClosing: true, lastVersion: '2.14.1' });

const stored = (...environments: TrackedEnvironment[]): SettingsState['environments'] => ({
  SHOP: { revision: 1, environments },
});

const button = (name: string) => page.getByRole('button', { name, exact: true });
const link = (name: string) => page.getByRole('link', { name, exact: true });
const row = (key: string) => testId('environment').filter({ has: button(`More for ${key}`) });
const goalWord = (name: string, goal: string) => button(`${goal}, change where tickets of ${name} go`);
const choice = (name: string) => page.getByRole('menuitemradio', { name, exact: true });
const menuItem = (name: string) => page.getByRole('menuitem', { name, exact: true });
const grip = (name: string) => button(`Move ${name}. Drag it, or press the arrow keys.`);
const saveButton = () => button('Save');
const question = () => page.getByRole('alertdialog', { name: 'Leave without saving?' });
const writes = (desk: SettingsDesk) =>
  desk
    .writes()
    .filter((call) => call.method === 'PUT')
    .map((call) => call.body);
const keysOf = (desk: SettingsDesk) => desk.state.environments.SHOP?.environments.map((entry) => entry.key);

const turn = () => new Promise((later) => setTimeout(later, 0));

const fromMenu = async (name: string, item: string) => {
  await button(`More for ${name}`).click();
  await menuItem(item).click();
};

async function open(overrides: Partial<SettingsState> = {}, path = PATH) {
  const desk = await openSettings(path, {
    projects: [shop()],
    environments: stored(DEV(), STAGING(), PRODUCTION()),
    workflow: RELEASE_WORKFLOW,
    ...overrides,
  });
  await expect.element(testId('settings-environments')).toBeVisible();
  return desk;
}

const bumped = (desk: SettingsDesk, change: (environments: TrackedEnvironment[]) => TrackedEnvironment[]) => {
  const current = desk.state.environments.SHOP;
  if (current === undefined) throw new Error('no environments');
  desk.state.environments.SHOP = { revision: current.revision + 1, environments: change(current.environments) };
};

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('Settings › Environments', () => {
  test('says which version runs where, when it was read and what happens to tickets', async () => {
    await open();

    await expect.element(panelText()).toHaveTextContent('3 environments. Production closes tickets.');
    await expect.element(testId('settings-environments')).toHaveTextContent('A fix passes them in this order.');
    await expect.element(row('Dev')).toHaveTextContent('Runs 2.15.0-rc.2. Tickets move to Ready on dev.');
    await expect.element(row('Staging')).toHaveTextContent('Runs 2.15.0-rc.1. Tickets move to Ready on staging.');
    await expect.element(row('Staging')).toHaveTextContent('Read 2 min ago');
    await expect.element(row('Production')).toHaveTextContent('Runs 2.14.1. Closes tickets.');
    await expect.element(row('Production')).not.toHaveTextContent('acme/shop');
    await expect.poll(() => document.title).toBe('Environments · Online shop · Settings · Acme Desk');
  });

  test('says why a version cannot be read, since when, and what ran before', async () => {
    const staging = environment('staging', 1, {
      statusKey: 'ready-on-staging',
      lastVersion: '3.2.0',
      lastPollError: 'http_502',
      lastGoodAt: ago(180),
    });
    const desk = await open({ environments: stored(DEV(), staging, PRODUCTION()) });

    await expect.element(panelText()).toHaveTextContent('3 environments. 1 cannot be read.');
    await expect.element(testId('settings-warning')).toHaveTextContent('Staging could not be read for 3 h.');
    await expect.element(row('Staging')).toHaveTextContent('Not read for 3 h. It answered HTTP 502. It ran 3.2.0.');
    await expect.element(row('Staging')).toHaveTextContent('Asked 2 min ago');
    await testId('settings-warning').getByRole('link', { name: 'Staging' }).click();
    await expect.poll(desk.path).toBe(`${PATH}?environment=staging`);
    await expect.element(panelText()).toHaveTextContent('Staging could not be read for 3 h.');
  });

  test('names the repository of each when the project has several', async () => {
    await open({ projects: [shop(['acme/shop', 'acme/web'])] });

    await expect.element(row('Production')).toHaveTextContent('acme/shop');
  });

  test('reads again by itself', async () => {
    const desk = await open();
    desk.state.environments = stored(DEV(), STAGING(), { ...PRODUCTION(), lastVersion: '2.16.0' });

    window.dispatchEvent(new Event('focus'));

    await expect.element(row('Production')).toHaveTextContent('Runs 2.16.0.');
  });

  test('offers the statuses from the word, saves at once and takes it back with Undo', async () => {
    const desk = await open();

    await goalWord('Staging', 'Ready on staging').click();
    await expect.element(choice('Ready on staging')).toHaveAttribute('aria-checked', 'true');
    await expect.element(choice('Closed')).toHaveAccessibleDescription('Only 1 environment does this.');
    await expect.element(choice('Nowhere')).toHaveAccessibleDescription('The desk only notes the fix.');
    await choice('Ready on dev').click();

    await barSays('Staging moves tickets to Ready on dev now.');
    await expect.element(row('Staging')).toHaveTextContent('Tickets move to Ready on dev.');
    expect(writes(desk)[0]).toMatchObject({
      revision: 1,
      closeTickets: false,
      environments: [{ key: 'dev' }, { key: 'staging', statusKey: 'ready-on-dev' }, { key: 'production' }],
    });
    await barButton('Undo').click();
    await barSays('Undone.');
    await expect.element(row('Staging')).toHaveTextContent('Tickets move to Ready on staging.');
  });

  test('lets 1 environment close tickets, and says which one stops', async () => {
    const desk = await open();

    await goalWord('Staging', 'Ready on staging').click();
    await choice('Closed').click();

    await barSays('Staging closes tickets now. Production no longer does.');
    await expect.element(row('Production')).toHaveTextContent('Tickets move nowhere.');
    await expect.element(panelText()).toHaveTextContent('Staging closes tickets.');
    expect(desk.state.environments.SHOP?.environments.filter((entry) => entry.isClosing)).toHaveLength(1);
  });

  test('asks first when a change closes tickets, and closes nothing on Keep editing', async () => {
    const desk = await open();
    desk.override(PUT, 409, { error: 'closes_tickets', count: 2, tickets: ['SHOP-7', 'SHOP-8'] });

    await goalWord('Staging', 'Ready on staging').click();
    await choice('Closed').click();

    await expect
      .element(page.getByRole('alertdialog'))
      .toHaveTextContent(
        'Saving closes SHOP-7 and SHOP-8. Nothing reopens them by itself. Production then closes no tickets.',
      );
    await expect.element(barButton('Keep editing')).toHaveFocus();
    expect(panelText().element().textContent).not.toContain('Closes 2 tickets.');
    await barButton('Keep editing').click();
    await expect.element(goalWord('Staging', 'Ready on staging')).toHaveFocus();
    expect(writes(desk)).toHaveLength(1);

    await goalWord('Staging', 'Ready on staging').click();
    await choice('Closed').click();
    await expect.element(barButton('Save and close')).toBeVisible();
    desk.restore(PUT);
    await barButton('Save and close').click();

    await barSays('Staging closes tickets now. Production no longer does. 2 tickets closed.');
    expect(barText()).not.toContain('Undo');
    const [, asked, confirmed] = writes(desk);
    expect(confirmed).toEqual({ ...Object(asked), closeTickets: true });
  });

  test('lists the first of many tickets in the panel while it asks, and takes them away with the question', async () => {
    const desk = await open();
    const tickets = ['SHOP-1', 'SHOP-2', 'SHOP-3', 'SHOP-4', 'SHOP-5'];
    desk.override(PUT, 409, { error: 'closes_tickets', count: 7, tickets });
    await goalWord('Staging', 'Ready on staging').click();
    await choice('Closed').click();

    await expect.element(page.getByRole('alertdialog')).toHaveTextContent('Saving closes 7 tickets.');
    await expect.element(panelText()).toHaveTextContent('Closes 7 tickets.');
    await expect.element(panelText()).toHaveTextContent('SHOP-1, SHOP-2, SHOP-3, SHOP-4, SHOP-5 and 2 more');
    await barButton('Keep editing').click();

    await expect.poll(barText).toBe('');
    expect(panelText().element().textContent).not.toContain('Closes 7 tickets.');
  });

  test('takes its question away when the reader leaves the page', async () => {
    const desk = await open();
    desk.override(PUT, 409, { error: 'closes_tickets', count: 2, tickets: ['SHOP-7', 'SHOP-8'] });
    await goalWord('Staging', 'Ready on staging').click();
    await choice('Closed').click();
    await expect.element(barButton('Save and close')).toBeVisible();

    await link('Privacy').click();

    await expect.poll(desk.path).toBe('/settings/projects/SHOP/privacy');
    await expect.poll(barText).toBe('');
    expect(writes(desk)).toHaveLength(1);
  });

  test('keeps 1 environment closing: it cannot move tickets elsewhere or be paused', async () => {
    const desk = await open();

    await goalWord('Production', 'Closes tickets').click();
    await choice('Nowhere').click();
    await barSays('Choose Closed at another environment first.');

    await button('More for Production').click();
    await expect.element(menuItem('Pause')).toHaveAttribute('aria-disabled', 'true');
    await expect.element(menuItem('Pause')).toHaveAccessibleDescription('It closes the tickets.');
    await userEvent.keyboard('{Escape}');
    await button('More for Dev').click();
    await expect.element(menuItem('Pause')).not.toHaveAttribute('aria-disabled');
    expect(desk.writes()).toEqual([]);
  });

  test('pauses the one that closes tickets once no other is asked', async () => {
    const paused = { ...STAGING(), enabled: false };
    await open({ environments: stored(paused, PRODUCTION()) });

    await fromMenu('Production', 'Pause');

    await barSays('Production is paused.');
  });

  test('pauses from the menu, keeps its tickets waiting and switches it on again', async () => {
    const desk = await open();

    await button('More for Staging').click();
    await expect.element(menuItem('Pause')).toHaveAccessibleDescription('The desk does not ask it. Its tickets wait.');
    await menuItem('Pause').click();

    await barSays('Staging is paused.');
    await expect.element(row('Staging')).toHaveTextContent('Paused. Its tickets wait.');
    await expect.element(panelText()).toHaveTextContent('3 environments. 1 is paused.');
    await fromMenu('Staging', 'Switch on');
    await barSays('Staging is asked again.');
    expect(desk.state.environments.SHOP?.environments[1]?.enabled).toBe(true);
  });

  test('changes the order with the arrow keys on the grip, and keeps it focused', async () => {
    const desk = await open();

    grip('Staging').element().focus();
    await userEvent.keyboard('{ArrowUp}');

    await barSays('Staging is number 1 now.');
    await expect.element(grip('Staging')).toHaveFocus();
    expect(keysOf(desk)).toEqual(['staging', 'dev', 'production']);
    await userEvent.keyboard('{ArrowUp}');
    expect(writes(desk)).toHaveLength(1);
    await userEvent.keyboard('{ArrowDown}');
    await barSays('Staging is number 2 now.');
    await barButton('Undo').click();
    await barSays('Undone.');
    expect(keysOf(desk)).toEqual(['staging', 'dev', 'production']);
  });

  test('shows the grip of the other ordered lists beside each number, and none for only one', async () => {
    await open();

    for (const [name, place] of [
      ['Dev', '1'],
      ['Staging', '2'],
      ['Production', '3'],
    ] as const) {
      await expect.element(grip(name)).toBeVisible();
      expect(grip(name).element().querySelector('.lucide-grip-vertical')).not.toBeNull();
      await expect.element(row(name).getByText(place, { exact: true })).toBeVisible();
    }
    expect(page.getByRole('button', { name: /is number/ }).query()).toBeNull();
  });

  test('has no grip when there is only one environment', async () => {
    await open({ environments: stored(PRODUCTION()) });

    expect(grip('Production').query()).toBeNull();
    await expect.element(row('Production').getByText('1', { exact: true })).toBeVisible();
  });

  test('changes the order from the menu', async () => {
    const desk = await open();

    await button('More for Dev').click();
    await expect.element(menuItem('Move up')).toHaveAttribute('aria-disabled', 'true');
    await menuItem('Move down').click();

    await barSays('Dev is number 2 now.');
    expect(keysOf(desk)).toEqual(['staging', 'dev', 'production']);
  });

  test('changes the order by dragging the grip with the mouse', async () => {
    const desk = await open();
    const production = row('Production').element().getBoundingClientRect();

    await userEvent.dragAndDrop(grip('Dev'), row('Production'), {
      targetPosition: { x: production.width / 2, y: production.height - 4 },
    });

    await barSays('Dev is number 3 now.');
    expect(keysOf(desk)).toEqual(['staging', 'production', 'dev']);
  });

  const pointer = (type: string, y: number) =>
    new PointerEvent(type, { bubbles: true, button: 0, clientY: y, pointerType: 'touch' });

  test('shows where a finger would put it, and moves it only once it is let go', async () => {
    const desk = await open();
    const rows = () => [...document.querySelectorAll('[data-testid="environment"]')];
    const last = rows().at(-1)?.getBoundingClientRect();
    if (last === undefined) throw new Error('no rows');

    grip('Dev').element().dispatchEvent(pointer('pointerdown', 0));
    window.dispatchEvent(pointer('pointermove', last.bottom - 2));

    await expect.poll(() => rows().map((entry) => entry.getAttribute('data-aim'))).toEqual([null, null, 'after']);
    expect(writes(desk)).toEqual([]);
    window.dispatchEvent(pointer('pointermove', 0));
    await expect.poll(() => rows().map((entry) => entry.getAttribute('data-aim'))).toEqual([null, null, null]);
    window.dispatchEvent(pointer('pointermove', last.top + 2));
    await expect.poll(() => rows().map((entry) => entry.getAttribute('data-aim'))).toEqual([null, null, 'before']);
    window.dispatchEvent(pointer('pointerup', last.top + 2));

    await barSays('Dev is number 2 now.');
    expect(keysOf(desk)).toEqual(['staging', 'dev', 'production']);
    expect(writes(desk)).toHaveLength(1);
    await expect.element(grip('Dev')).toHaveFocus();
  });

  test('leaves the order when the finger is taken away', async () => {
    const desk = await open();

    grip('Dev').element().dispatchEvent(pointer('pointerdown', 0));
    window.dispatchEvent(pointer('pointermove', window.innerHeight));
    window.dispatchEvent(pointer('pointercancel', window.innerHeight));

    await expect.element(grip('Dev')).toHaveFocus();
    expect(writes(desk)).toEqual([]);
  });

  test('scrolls at the edge of the window while it is held', async () => {
    await page.viewport(390, 500);
    await open();
    window.scrollTo(0, 0);

    grip('Dev').element().dispatchEvent(pointer('pointerdown', 100));
    window.dispatchEvent(pointer('pointermove', window.innerHeight - 4));

    await expect.poll(() => window.scrollY).toBeGreaterThan(40);
    window.dispatchEvent(pointer('pointercancel', 0));
  });

  test('removes from the menu, and brings it back with Undo', async () => {
    const desk = await open();

    await fromMenu('Staging', 'Remove');

    await barSays('Staging is removed.');
    await expect.element(row('Staging')).not.toBeInTheDocument();
    await expect.element(testId('environment-add')).toHaveFocus();
    await barButton('Undo').click();
    await barSays('Undone.');
    expect(keysOf(desk)).toEqual(['dev', 'staging', 'production']);
  });

  test('removes the only one, starts over and puts the cursor at the first address', async () => {
    const desk = await open({ environments: stored(PRODUCTION()) });

    await fromMenu('Production', 'Remove');

    await barSays('Production is removed.');
    await expect.element(testId('start-production')).toHaveFocus();
    expect(keysOf(desk)).toEqual([]);
  });

  test('offers to pause an environment that tickets need', async () => {
    const desk = await open({ heldFixes: { staging: ['SHOP-7', 'SHOP-9'] } });

    await fromMenu('Staging', 'Remove');

    await barSays('Staging has to stay. 2 tickets have a fix there: SHOP-7 and SHOP-9.');
    await barButton('Pause it').click();
    await barSays('Staging is paused.');
    expect(keysOf(desk)).toEqual(['dev', 'staging', 'production']);
  });

  test('does not offer to pause one that is paused already', async () => {
    const staging = { ...STAGING(), enabled: false };
    await open({ heldFixes: { staging: ['SHOP-7'] }, environments: stored(DEV(), staging, PRODUCTION()) });

    await fromMenu('Staging', 'Remove');

    await barSays('Staging has to stay. 1 ticket has a fix there: SHOP-7.');
    expect(button('Pause it').query()).toBeNull();
  });

  test('takes the question of a word away when Farah saves meanwhile', async () => {
    const desk = await open();
    desk.override(PUT, 409, { error: 'closes_tickets', count: 2, tickets: ['SHOP-7', 'SHOP-8'] });
    await goalWord('Staging', 'Ready on staging').click();
    await choice('Closed').click();
    await expect.element(barButton('Save and close')).toBeVisible();

    bumped(desk, (all) => all.map((entry) => (entry.key === 'dev' ? { ...entry, name: 'Test' } : entry)));
    window.dispatchEvent(new Event('focus'));

    await expect.element(row('Test')).toBeVisible();
    await expect.poll(barText).toBe('');
    expect(writes(desk)).toHaveLength(1);
  });

  test('does not try a word again over what Farah chose meanwhile', async () => {
    const desk = await open();
    desk.down(PUT);
    await goalWord('Staging', 'Ready on staging').click();
    await choice('Ready on dev').click();
    await barSays('Not saved. The desk does not answer.');
    desk.restore(PUT);
    bumped(desk, (all) => all.map((entry) => (entry.key === 'staging' ? { ...entry, statusKey: null } : entry)));
    window.dispatchEvent(new Event('focus'));
    await expect.element(row('Staging')).not.toHaveTextContent('Ready on staging');

    await barButton('Try again').click();

    await barSays('Farah saved this first.');
    expect(desk.state.environments.SHOP?.environments[1]?.statusKey).toBeNull();
  });

  test('keeps what Farah saved meanwhile, and applies the change only when told to', async () => {
    const desk = await open();
    bumped(desk, (all) => all.map((entry) => (entry.key === 'dev' ? { ...entry, name: 'Test' } : entry)));

    await goalWord('Staging', 'Ready on staging').click();
    await choice('Ready on dev').click();

    await barSays('Farah saved this first.');
    await expect.element(row('Test')).toBeVisible();
    await barButton('Save mine').click();

    await barSays('Staging moves tickets to Ready on dev now.');
    expect(desk.state.environments.SHOP?.environments.map((entry) => [entry.name, entry.statusKey])).toEqual([
      ['Test', 'ready-on-dev'],
      ['Staging', 'ready-on-dev'],
      ['Production', null],
    ]);
  });
});

describe('Settings › Environments, one environment', () => {
  const openStaging = (overrides: Partial<SettingsState> = {}) => open(overrides, `${PATH}?environment=staging`);
  const name = () => testId('environment-name');
  const url = () => testId('environment-url');

  test('shows its fields, the field and timing folded, and the key only as text', async () => {
    await openStaging();

    await expect.element(panelText()).toHaveTextContent('Staging runs 2.15.0-rc.1.');
    await expect.element(panelText()).toHaveTextContent('Read 2 min ago.');
    await expect.element(testId('settings-environments')).toHaveTextContent('Key staging');
    await expect.element(url()).toHaveValue('https://staging.acme.example/api/version');
    await expect
      .element(url())
      .toHaveAccessibleDescription('It answers with JSON such as {"version": "1.4.0"}. The desk sends no sign-in.');
    await expect.element(testId('environment-key')).not.toBeInTheDocument();
    await expect.element(testId('environment-repo')).not.toBeInTheDocument();
    await expect.element(testId('settings-environments')).toHaveTextContent('Asked every 5 min.');
    await expect.element(testId('environment-ask')).not.toBeInTheDocument();
    expect(saveButton().query()).toBeNull();
    await expect.poll(() => document.title).toBe('Staging · Environments · Online shop · Settings · Acme Desk');
  });

  test('saves what belongs together at once, and refuses at the folded field', async () => {
    const desk = await openStaging();
    await button('Field and timing').click();
    await testId('environment-ask').fill('0');
    await button('Field and timing').click();

    await saveButton().click();

    await expect.element(testId('environment-ask')).toHaveFocus();
    await expect.element(testId('environment-ask')).toHaveAccessibleDescription('Between 1 and 1,440 minutes.');
    expect(desk.writes()).toEqual([]);
    await testId('environment-ask').fill('15');
    await name().fill('Test stand');
    await saveButton().click();

    await barSays('Name and timing saved.');
    expect(writes(desk)[0]).toMatchObject({
      revision: 1,
      environments: [{ key: 'dev' }, { key: 'staging', name: 'Test stand', pollIntervalMs: 900_000 }, {}],
    });
    await expect.element(panelText()).toHaveTextContent('Test stand runs 2.15.0-rc.1.');
    await barButton('Undo').click();
    await barSays('Undone.');
    await expect.element(name()).toHaveValue('Staging');
  });

  test('keeps the fold a mistake opened while the value is corrected', async () => {
    await openStaging();
    await button('Field and timing').click();
    await testId('environment-ask').fill('0');
    await button('Field and timing').click();
    await saveButton().click();
    await expect.element(testId('environment-ask')).toHaveFocus();

    await userEvent.keyboard('{Backspace}15');

    await expect.element(testId('environment-ask')).toHaveValue('15');
    await expect.element(testId('environment-ask')).toHaveFocus();
    await expect.element(button('Field and timing')).toHaveAttribute('aria-expanded', 'true');
    await button('Field and timing').click();
    await expect.element(testId('environment-ask')).not.toBeInTheDocument();
  });

  test('chooses the repository it runs when the project has several', async () => {
    const desk = await openStaging({ projects: [shop(['acme/shop', 'acme/web'])] });

    await testId('environment-repo').click();
    await page.getByRole('option', { name: 'acme/web', exact: true }).click();
    await saveButton().click();

    await barSays('Repository saved.');
    expect(desk.state.environments.SHOP?.environments[1]?.repo).toBe('acme/web');
  });

  test('says why the address cannot be read under its field', async () => {
    const staging = environment('staging', 1, { lastPollError: 'timeout' });
    await openStaging({ environments: stored(staging, PRODUCTION()) });

    await expect.element(url()).toHaveAccessibleDescription('No answer in time.');
    await url().fill('https://other.acme.example/version');
    await expect.element(url()).toHaveAccessibleDescription(expect.stringContaining('It answers with JSON'));
  });

  test('says which field it looked for, and which fields the answer has', async () => {
    const staging = environment('staging', 1, {
      lastPollError: 'field_missing',
      lastPollMissing: { field: 'appVersion', present: false, found: ['version', 'commit'], more: false },
    });
    await openStaging({ environments: stored(staging, PRODUCTION()) });

    await expect.element(url()).toHaveAccessibleDescription('It has no field appVersion. It has version and commit.');
    await expect.element(panelText()).toHaveTextContent('It has no field appVersion. It has version and commit.');
    await link('Environments').first().click();
    await expect
      .element(row('Staging'))
      .toHaveTextContent('Not read. It has no field appVersion. It has version and commit.');
  });

  test('reads once on Read now and says what it found', async () => {
    const desk = await openStaging({
      readings: { staging: { lastVersion: '2.16.0', lastPollError: null, lastPolledAt: ago(0) } },
    });

    await button('Read now').click();

    await barSays('Staging runs 2.16.0.');
    await expect.element(panelText()).toHaveTextContent('Staging runs 2.16.0.');
    expect(desk.writes().map((call) => call.path)).toEqual(['/api/projects/SHOP/environments/staging/read-now']);
  });

  test('says why Read now found nothing, or could not ask', async () => {
    const desk = await openStaging({
      readings: { staging: { lastPollError: 'connection_refused', lastPolledAt: ago(0) } },
    });
    await button('Read now').click();
    await barSays('Staging: connection refused.');

    desk.override('POST /api/projects/SHOP/environments/staging/read-now', 409, { error: 'read_in_progress' });
    await button('Read now').click();
    await barSays('A read is running already.');
  });

  test('switches a paused one on from its page, and keeps what was typed', async () => {
    const staging = { ...STAGING(), enabled: false };
    const desk = await openStaging({ environments: stored(DEV(), staging, PRODUCTION()) });
    await expect.element(panelText()).toHaveTextContent('Staging is paused.');
    await name().fill('Half typed');

    await button('Switch on').click();

    await barSays('Staging is asked again.');
    await expect.element(name()).toHaveValue('Half typed');
    await saveButton().click();
    await barSays('Name saved.');
    expect(desk.state.environments.SHOP?.environments[1]).toMatchObject({ name: 'Half typed', enabled: true });
  });

  test('asks before a save closes tickets, and keeps what was typed on Keep editing', async () => {
    const desk = await openStaging();
    await name().fill('Release');
    await testId('environment-goal').click();
    await page.getByRole('option', { name: 'Closed', exact: true }).click();
    desk.override(PUT, 409, { error: 'closes_tickets', count: 1, tickets: ['SHOP-7'] });

    await saveButton().click();

    await expect
      .element(page.getByRole('alertdialog'))
      .toHaveTextContent('Saving closes SHOP-7. Nothing reopens it by itself. Production then closes no tickets.');
    await barButton('Keep editing').click();
    await expect.element(saveButton()).toHaveFocus();
    await expect.element(name()).toHaveValue('Release');
    expect(desk.state.environments.SHOP?.environments[2]?.isClosing).toBe(true);

    await saveButton().click();
    await expect.element(barButton('Save and close')).toBeVisible();
    desk.restore(PUT);
    await barButton('Save and close').click();

    await barSays('Release closes tickets now. Production no longer does. 1 ticket closed.');
    await expect.element(name()).toHaveValue('Release');
    expect(saveButton().query()).toBeNull();
    expect(writes(desk).at(-1)).toMatchObject({ closeTickets: true });
  });

  test('closes nothing when somebody else saved between the question and the yes', async () => {
    const desk = await openStaging();
    await name().fill('Release');
    await testId('environment-goal').click();
    await page.getByRole('option', { name: 'Closed', exact: true }).click();
    desk.override(PUT, 409, { error: 'closes_tickets', count: 12, tickets: ['SHOP-7'] });
    await saveButton().click();
    await expect.element(page.getByRole('alertdialog')).toHaveTextContent('Saving closes 12 tickets.');
    await expect.element(panelText()).toHaveTextContent('Closes 12 tickets.');
    await expect.element(panelText()).toHaveTextContent('SHOP-7 and 11 more');
    await expect.element(link('SHOP-7')).toHaveAttribute('href', '/tickets/SHOP-7');
    await settled();
    await inBothModes();
    desk.restore(PUT);
    bumped(desk, (all) => all.map((entry) => (entry.key === 'dev' ? { ...entry, name: 'Test' } : entry)));

    await barButton('Save and close').click();

    await barSays('Farah saved this first.');
    expect(desk.state.environments.SHOP?.environments[1]).toMatchObject({ name: 'Staging', isClosing: false });
    await expect.element(name()).toHaveValue('Release');
  });

  test('says that the environment is gone when it went between the question and the yes', async () => {
    const desk = await openStaging();
    await name().fill('Release');
    await testId('environment-goal').click();
    await page.getByRole('option', { name: 'Closed', exact: true }).click();
    desk.override(PUT, 409, { error: 'closes_tickets', count: 1, tickets: ['SHOP-7'] });
    await saveButton().click();
    await expect.element(barButton('Save and close')).toBeVisible();
    desk.restore(PUT);
    bumped(desk, (all) => all.filter((entry) => entry.key !== 'staging'));

    await barButton('Save and close').click();

    await barSays('Not saved. Staging is gone.');
    expect(button('Try again').query()).toBeNull();
    expect(button('Save mine').query()).toBeNull();
    expect(keysOf(desk)).toEqual(['dev', 'production']);
    await expect.element(name()).toHaveValue('Release');
  });

  const goal = async (name: string) => {
    await testId('environment-goal').click();
    await page.getByRole('option', { name, exact: true }).click();
  };
  const asks = { error: 'closes_tickets', count: 2, tickets: ['SHOP-7', 'SHOP-8'] };
  const askToClose = async (desk: SettingsDesk) => {
    await goal('Closed');
    desk.override(PUT, 409, asks);
    await saveButton().click();
    await expect.element(barButton('Save and close')).toBeVisible();
  };
  const staging = (desk: SettingsDesk) => desk.state.environments.SHOP?.environments[1];

  test('takes the question back on Discard, so a change thrown away closes nothing', async () => {
    const desk = await openStaging();
    await askToClose(desk);

    await button('Discard').click();

    await expect.element(testId('environment-goal')).toHaveTextContent('Ready on staging');
    await expect.poll(barText).toBe('');
    expect(writes(desk)).toHaveLength(1);
  });

  test('takes the question back when the choice is changed back', async () => {
    const desk = await openStaging();
    await askToClose(desk);

    await goal('Ready on staging');

    await expect.poll(barText).toBe('');
    expect(writes(desk)).toHaveLength(1);
  });

  test('takes the question back when Farah saves meanwhile', async () => {
    const desk = await openStaging();
    await askToClose(desk);

    bumped(desk, (all) => all.map((entry) => (entry.key === 'dev' ? { ...entry, name: 'Test' } : entry)));
    window.dispatchEvent(new Event('focus'));

    await expect.poll(barText).toBe('');
    await expect.element(testId('environment-goal')).toHaveTextContent('Closed');
    expect(writes(desk)).toHaveLength(1);
  });

  test('asks nothing about a choice that changed while the answer was on its way', async () => {
    const desk = await openStaging();
    await goal('Closed');
    const release = desk.hold(PUT);
    await saveButton().click();
    await barSays('Saving');
    await goal('Ready on dev');
    desk.override(PUT, 409, asks);

    release();

    await expect.poll(barText).toBe('');
    await expect.element(saveButton()).toBeVisible();
    expect(writes(desk)).toHaveLength(1);
  });

  test('closes nothing when it is tried again after the form has changed', async () => {
    const desk = await openStaging();
    await askToClose(desk);
    desk.down(PUT);
    await barButton('Save and close').click();
    await barSays('Not saved. The desk does not answer.');
    await goal('Ready on dev');
    desk.restore(PUT);

    await barButton('Try again').click();

    await expect.poll(() => staging(desk)?.statusKey).toBe('ready-on-dev');
    expect(staging(desk)?.isClosing).toBe(false);
    expect(writes(desk).at(-1)).toMatchObject({ closeTickets: false });
  });

  test('takes Try again away with the change it would have saved', async () => {
    const desk = await openStaging();
    await askToClose(desk);
    desk.down(PUT);
    await barButton('Save and close').click();
    await barSays('Not saved. The desk does not answer.');

    await button('Discard').click();

    await expect.poll(barText).toBe('');
  });

  test('asks again before it closes anything for what Farah saved', async () => {
    const desk = await openStaging();
    await name().fill('Release');
    await askToClose(desk);
    bumped(desk, (all) => all.map((entry) => (entry.key === 'dev' ? { ...entry, name: 'Test' } : entry)));
    desk.restore(PUT);
    await barButton('Save and close').click();
    await barSays('Farah saved this first.');
    desk.override(PUT, 409, { error: 'closes_tickets', count: 1, tickets: ['SHOP-9'] });

    await barButton('Save mine').click();

    await expect.element(page.getByRole('alertdialog')).toHaveTextContent('Saving closes SHOP-9.');
    expect(writes(desk).at(-1)).toMatchObject({ closeTickets: false });
    desk.restore(PUT);
    await barButton('Save and close').click();

    await barSays('1 ticket closed.');
    expect(desk.state.environments.SHOP?.environments.map((entry) => [entry.name, entry.isClosing])).toEqual([
      ['Test', false],
      ['Release', true],
      ['Production', false],
    ]);
  });

  test('offers nothing that would save a change left behind', async () => {
    const desk = await openStaging();
    await name().fill('Release');
    const release = desk.hold(PUT);
    await saveButton().click();
    await link('Privacy').click();
    await barButton('Leave').click();
    await expect.element(testId('settings-privacy')).toBeVisible();
    desk.down(PUT);

    release();

    await barSays('Not saved. The desk does not answer.');
    expect(barButton('Try again').query()).toBeNull();
  });

  test('shows a refusal of the desk at a field that was not there', async () => {
    const desk = await openStaging();
    await name().fill('Release');
    desk.override(PUT, 400, { error: 'invalid_release_environments', reason: 'invalid_repo' });

    await saveButton().click();

    await expect.element(testId('environment-repo')).toHaveFocus();
    await expect.element(testId('environment-repo')).toHaveAccessibleDescription('Choose the repository it runs.');
  });

  test('keeps what was typed when Farah saved first, and says what they saved', async () => {
    const desk = await openStaging();
    await name().fill('Mine');
    bumped(desk, (all) => all.map((entry) => (entry.key === 'staging' ? { ...entry, name: 'Theirs' } : entry)));

    await saveButton().click();

    await barSays('Farah saved this first.');
    await expect.element(name()).toHaveValue('Mine');
    await expect.element(name()).toHaveAccessibleDescription('Farah saved “Theirs”.');
    await barButton('Save mine').click();
    await barSays('Name saved.');
    expect(desk.state.environments.SHOP?.environments[1]?.name).toBe('Mine');
  });

  test('takes what Farah saved when told to', async () => {
    const desk = await openStaging();
    await url().fill('https://mine.acme.example');
    bumped(desk, (all) => all.map((entry) => (entry.key === 'staging' ? { ...entry, name: 'Theirs' } : entry)));
    await saveButton().click();

    await barButton('Take theirs').click();

    await expect.element(name()).toHaveValue('Theirs');
    await expect.element(url()).toHaveValue('https://staging.acme.example/api/version');
    expect(saveButton().query()).toBeNull();
  });

  test('asks before leaving with changes: the way back, the pages, Back and closing the tab', async () => {
    const desk = await open();
    await link('Edit Staging').click();
    await name().fill('Half typed');

    const closing = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(closing);
    expect(closing.defaultPrevented).toBe(true);
    await link('Environments').first().click();
    await question().getByRole('button', { name: 'Stay' }).click();
    await link('Privacy').click();
    await question().getByRole('button', { name: 'Stay' }).click();
    await desk.back();
    await question().getByRole('button', { name: 'Stay' }).click();
    await expect.element(name()).toHaveValue('Half typed');

    await desk.back();
    await question().getByRole('button', { name: 'Leave' }).click();

    await expect.poll(desk.path).toBe(PATH);
    await expect.element(row('Staging')).toBeVisible();
    await expect.element(page.getByRole('heading', { level: 1 })).toHaveFocus();
  });

  test('says that the environment is gone, keeps what was typed and saves nothing', async () => {
    const desk = await openStaging();
    await name().fill('Mine');
    bumped(desk, (all) => all.filter((entry) => entry.key !== 'staging'));
    window.dispatchEvent(new Event('focus'));
    await expect.element(testId('settings-warning')).toHaveTextContent('Staging is gone.');

    await saveButton().click();

    await barSays('Not saved. Staging is gone.');
    expect(button('Try again').query()).toBeNull();
    await expect.element(name()).toHaveValue('Mine');
    expect(desk.writes()).toEqual([]);
  });

  test('keeps the fields when somebody else saves while something is typed', async () => {
    const desk = await openStaging();
    await name().fill('Mine.');
    bumped(desk, (all) => all.map((entry) => ({ ...entry, lastVersion: '9.9.9' })));

    window.dispatchEvent(new Event('focus'));

    await expect.element(panelText()).toHaveTextContent('Staging runs 9.9.9.');
    await expect.element(name()).toHaveValue('Mine.');
  });
});

describe('Settings › Environments, a new one', () => {
  const create = () => testId('environment-create');

  test('takes the key and the status from the name and stands before the one that closes', async () => {
    const desk = await open({ environments: stored(DEV(), PRODUCTION()) });
    await testId('environment-add').click();
    await expect.element(panelText()).toHaveTextContent('Online shop gets an environment.');
    await expect.element(panelText()).toHaveTextContent('A fix passes it before Production.');

    await testId('environment-name').fill('Staging');
    await expect.element(testId('environment-key')).toHaveValue('staging');
    await expect.element(testId('environment-goal')).toHaveTextContent('Ready on staging');
    await testId('environment-url').fill('https://staging.shop.example.com/version');
    await create().click();

    await barSays('Staging is added.');
    await expect.poll(desk.path).toBe(PATH);
    expect(keysOf(desk)).toEqual(['dev', 'staging', 'production']);
    expect(writes(desk)[0]).toMatchObject({
      environments: [
        {},
        { key: 'staging', statusKey: 'ready-on-staging', versionField: 'appVersion', enabled: true },
        {},
      ],
    });
  });

  test('adds once however often it is pressed, and is busy until the desk has answered', async () => {
    const desk = await open({ environments: stored(DEV(), PRODUCTION()) });
    await testId('environment-add').click();
    await testId('environment-name').fill('Staging');
    await testId('environment-url').fill('https://staging.shop.example.com/version');
    const release = desk.hold(PUT);

    await create().click();

    await expect.element(create()).toHaveAttribute('aria-busy', 'true');
    await expect.element(create()).toBeDisabled();
    await expect.element(button('Cancel')).toBeDisabled();
    await testId('environment-name').click();
    await userEvent.keyboard('{Enter}');
    release();

    await barSays('Staging is added.');
    await turn();
    expect(writes(desk)).toHaveLength(1);
  });

  test('refuses at the field a key another one has, and puts the cursor there', async () => {
    const desk = await open();
    await testId('environment-add').click();

    await testId('environment-name').fill('Production');
    await testId('environment-url').fill('https://p.shop.example.com/version');
    await create().click();

    await expect.element(testId('environment-key')).toHaveFocus();
    await expect.element(testId('environment-key')).toHaveAccessibleDescription(/Another environment has this key/);
    expect(desk.writes()).toEqual([]);
  });

  test('opens the fold that hides what is refused, and puts the cursor there', async () => {
    const desk = await open();
    await testId('environment-add').click();
    await testId('environment-name').fill('Quality');
    await testId('environment-url').fill('https://qa.shop.example.com/version');
    await button('Field and timing').click();
    await testId('environment-grace').fill('2000');
    await button('Field and timing').click();

    await create().click();

    await expect.element(testId('environment-grace')).toHaveFocus();
    await expect
      .element(testId('environment-grace'))
      .toHaveAccessibleDescription(expect.stringContaining('Between 0 and 1,440 minutes.'));
    expect(desk.writes()).toEqual([]);
    await userEvent.keyboard('{Backspace>4/}30');
    await expect.element(testId('environment-grace')).toHaveValue('30');
    await expect.element(testId('environment-grace')).toHaveFocus();
  });

  test('saves a key somebody typed, and the status somebody chose', async () => {
    const desk = await open();
    await testId('environment-add').click();

    await testId('environment-key').fill('qa');
    await testId('environment-goal').click();
    await page.getByRole('option', { name: 'Ready on dev', exact: true }).click();
    await testId('environment-name').fill('Quality');
    await testId('environment-url').fill('https://qa.shop.example.com/version');
    await create().click();

    await barSays('Quality is added.');
    expect(desk.state.environments.SHOP?.environments[2]).toMatchObject({ key: 'qa', statusKey: 'ready-on-dev' });
  });

  test('keeps a typed one when Farah saved first, and adds it to theirs', async () => {
    const desk = await open();
    await testId('environment-add').click();
    await testId('environment-name').fill('Test');
    await testId('environment-url').fill('https://test.shop.example.com/version');
    bumped(desk, (all) => all.map((entry) => (entry.key === 'dev' ? { ...entry, name: 'Theirs' } : entry)));

    await create().click();

    await barSays('Farah saved this first.');
    await expect.element(testId('environment-name')).toHaveValue('Test');
    await barButton('Save mine').click();
    await barSays('Test is added.');
    expect(desk.state.environments.SHOP?.environments.map((entry) => entry.name)).toEqual([
      'Theirs',
      'Staging',
      'Test',
      'Production',
    ]);
  });

  test('drops a typed one when told to take what Farah saved, and asks nothing', async () => {
    const desk = await open();
    await testId('environment-add').click();
    await testId('environment-name').fill('Test');
    await testId('environment-url').fill('https://test.shop.example.com/version');
    bumped(desk, (all) => all.map((entry) => (entry.key === 'dev' ? { ...entry, name: 'Theirs' } : entry)));
    await create().click();
    await barSays('Farah saved this first.');

    await barButton('Take theirs').click();

    await expect.element(row('Theirs')).toBeVisible();
    expect(testId('environment-form').query()).toBeNull();
    expect(question().query()).toBeNull();
    expect(keysOf(desk)).toEqual(['dev', 'staging', 'production']);
  });

  const goal = async (name: string) => {
    await testId('environment-goal').click();
    await page.getByRole('option', { name, exact: true }).click();
  };
  const typed = async (name: string) => {
    await testId('environment-add').click();
    await testId('environment-name').fill(name);
    await testId('environment-url').fill('https://test.shop.example.com/version');
  };
  const added = (desk: SettingsDesk, name: string) =>
    desk.state.environments.SHOP?.environments.find((entry) => entry.name === name);

  test('adds what the form says when the yes comes, not what it said before', async () => {
    const desk = await open();
    await typed('Quality');
    await goal('Closed');
    desk.override(PUT, 409, { error: 'closes_tickets', count: 2, tickets: ['SHOP-7', 'SHOP-8'] });
    await create().click();
    await expect.element(barButton('Save and close')).toBeVisible();

    await goal('Ready on dev');

    await expect.poll(barText).toBe('');
    desk.restore(PUT);
    await create().click();
    await barSays('Quality is added.');
    expect(added(desk, 'Quality')).toMatchObject({ statusKey: 'ready-on-dev', isClosing: false });
    expect(writes(desk).at(-1)).toMatchObject({ closeTickets: false });
  });

  test('tries a failed one again with what the form says now', async () => {
    const desk = await open();
    await typed('Test');
    desk.down(PUT);
    await create().click();
    await barSays('Not saved. The desk does not answer.');
    await testId('environment-name').fill('Quality');
    desk.restore(PUT);

    await barButton('Try again').click();

    await barSays('Quality is added.');
    expect(added(desk, 'Test')).toBeUndefined();
  });

  test('does not bring the reader back when the answer comes after they left', async () => {
    const desk = await open();
    await typed('Quality');
    const release = desk.hold(PUT);
    await create().click();
    await link('Privacy').click();
    await barButton('Leave').click();
    await standsOn('Privacy');

    release();

    await barSays('Quality is added.');
    expect(desk.path()).toBe('/settings/projects/SHOP/privacy');
    expect(added(desk, 'Quality')).toBeDefined();
  });

  test.each([
    {
      answer: 'refuses a field',
      status: 400,
      body: { error: 'invalid_release_environments', reason: 'invalid_url' },
      says: 'Environment not saved on Environments.',
    },
    {
      answer: 'wants a yes to close tickets',
      status: 409,
      body: { error: 'closes_tickets', count: 2, tickets: ['SHOP-7', 'SHOP-8'] },
      says: 'Environment not saved on Environments. Saving closes SHOP-7 and SHOP-8.',
    },
  ])('says so in the bar when the desk $answer after the reader left', async ({ status, body, says }) => {
    const desk = await open({ environments: stored(DEV(), PRODUCTION()) });
    await testId('environment-add').click();
    await testId('environment-name').fill('Staging');
    await testId('environment-url').fill('https://staging.shop.example.com/version');
    const release = desk.hold(PUT);
    await create().click();
    await link('Privacy').click();
    await barButton('Leave').click();
    await standsOn('Privacy');
    desk.override(PUT, status, body);

    release();

    await barSays(says);
  });

  test('asks before leaving a typed one behind, also on Cancel', async () => {
    const desk = await open();
    await testId('environment-add').click();
    await testId('environment-name').fill('Half');

    await button('Cancel').click();
    await question().getByRole('button', { name: 'Stay' }).click();
    await expect.element(testId('environment-name')).toHaveValue('Half');
    await button('Cancel').click();
    await question().getByRole('button', { name: 'Leave' }).click();

    await expect.poll(desk.path).toBe(PATH);
    expect(desk.writes()).toEqual([]);
  });
});

describe('Settings › Environments, a project without any', () => {
  test('says first to add a repository', async () => {
    const desk = await open({ projects: [shop([])], environments: {} });

    await expect.element(testId('settings-environments')).toHaveTextContent('Follow a fix to production');
    await expect
      .element(testId('settings-environments'))
      .toHaveTextContent('Add a repository first. The desk compares its release tags.');
    await link('a repository').click();
    await expect.poll(desk.path).toBe('/settings/projects/SHOP/repositories');
  });

  test('follows a fix with 1 address, and closes tickets at production', async () => {
    const desk = await open({ environments: {} });
    await expect.element(panelText()).toHaveTextContent('A merged fix closes tickets here.');

    await testId('environments-follow').click();
    await expect.element(testId('start-production')).toHaveFocus();
    await expect.element(testId('start-production')).toHaveAccessibleDescription(/The desk needs an address to ask/);
    await testId('start-production').fill('https://shop.example.com/version');
    await testId('environments-follow').click();

    await barSays('Production is asked now.');
    await expect.element(row('Production')).toHaveTextContent('Closes tickets.');
    expect(writes(desk)).toEqual([
      {
        revision: 1,
        closeTickets: false,
        environments: [
          {
            key: 'production',
            name: 'Production',
            versionUrl: 'https://shop.example.com/version',
            versionField: 'appVersion',
            repo: 'acme/shop',
            isClosing: true,
            statusKey: null,
            graceMs: 600_000,
            pollIntervalMs: 300_000,
            enabled: true,
          },
        ],
      },
    ]);
  });

  test('says in the bar that nothing was saved when the desk refuses an address after the reader left', async () => {
    const desk = await open({ environments: {} });
    await testId('start-production').fill('https://shop.example.com/version');
    const release = desk.hold(PUT);
    await testId('environments-follow').click();
    await link('Privacy').click();
    await barButton('Leave').click();
    await standsOn('Privacy');
    desk.override(PUT, 400, { error: 'invalid_release_environments', reason: 'invalid_url' });

    release();

    await barSays('Not saved on Environments.');
  });

  test('follows once however often it is pressed, and is busy until the desk has answered', async () => {
    const desk = await open({ environments: {} });
    await testId('start-production').fill('https://shop.example.com/version');
    const release = desk.hold(PUT);

    await testId('environments-follow').click();

    await expect.element(testId('environments-follow')).toHaveAttribute('aria-busy', 'true');
    await expect.element(testId('environments-follow')).toBeDisabled();
    await testId('start-production').click();
    await userEvent.keyboard('{Enter}');
    release();

    await barSays('Production is asked now.');
    await turn();
    expect(writes(desk)).toHaveLength(1);
  });

  test('takes staging and dev before production, each with the status of its name', async () => {
    const desk = await open({ environments: {} });
    await testId('start-production').fill('https://shop.example.com/version');
    await testId('start-staging').fill('https://staging.shop.example.com/version');
    await testId('start-dev').fill('https://dev.shop.example.com/version');

    await userEvent.keyboard('{Enter}');

    await barSays('3 environments are asked now.');
    expect(desk.state.environments.SHOP?.environments.map((entry) => [entry.key, entry.statusKey])).toEqual([
      ['dev', 'ready-on-dev'],
      ['staging', 'ready-on-staging'],
      ['production', null],
    ]);
  });

  test('does not replace the environments somebody else added meanwhile', async () => {
    const desk = await open({ environments: {} });
    await testId('start-production').fill('https://shop.example.com/version');
    desk.state.environments = stored(DEV(), PRODUCTION());
    desk.state.environments.SHOP = { revision: 2, environments: [DEV(), PRODUCTION()] };

    await testId('environments-follow').click();

    await barSays('Farah saved this first.');
    await expect.element(testId('start-production')).toHaveValue('https://shop.example.com/version');
    expect(button('Save mine').query()).toBeNull();
    await button('Take theirs').click();
    await expect.element(row('Dev')).toBeVisible();
    expect(keysOf(desk)).toEqual(['dev', 'production']);
  });

  test('tries again with the addresses as they are typed now', async () => {
    const desk = await open({ environments: {} });
    await testId('start-production').fill('https://shop.example.com/version');
    desk.down(PUT);
    await testId('environments-follow').click();
    await barSays('Not saved. The desk does not answer.');
    await testId('start-production').fill('https://new.shop.example.com/version');
    desk.restore(PUT);

    await barButton('Try again').click();

    await barSays('Production is asked now.');
    expect(desk.state.environments.SHOP?.environments[0]?.versionUrl).toBe('https://new.shop.example.com/version');
  });

  test('keeps the typed addresses when somebody else adds one, and says who was first', async () => {
    const desk = await open({ environments: {} });
    await testId('start-production').fill('https://shop.example.com/version');
    await testId('start-staging').fill('https://staging.shop.example.com/version');

    desk.state.environments = { SHOP: { revision: 2, environments: [PRODUCTION()] } };
    window.dispatchEvent(new Event('focus'));

    await expect.element(panelText()).toHaveTextContent('Somebody else saved this first.');
    await expect.element(testId('start-production')).toHaveValue('https://shop.example.com/version');
    await expect.element(testId('start-staging')).toHaveValue('https://staging.shop.example.com/version');
    await testId('environments-follow').click();
    await barSays('Farah saved this first.');
    await expect.element(panelText()).toHaveTextContent('Farah saved this first.');
    expect(keysOf(desk)).toEqual(['production']);
    await button('Take theirs').click();
    await expect.element(row('Production')).toBeVisible();
    expect(testId('environments-start').query()).toBeNull();
    expect(question().query()).toBeNull();
  });

  test('opens the fold that hides the field name it refuses', async () => {
    await open({ environments: {} });
    await testId('start-production').fill('https://shop.example.com/version');
    await button('Field with the version').click();
    await testId('start-field').fill(' ');
    await button('Field with the version').click();

    await testId('environments-follow').click();

    await expect.element(testId('start-field')).toHaveFocus();
    await expect.element(testId('start-field')).toHaveAccessibleDescription('Name the field, for example appVersion.');
    await userEvent.keyboard('{Backspace}version');
    await expect.element(testId('start-field')).toHaveValue('version');
    await expect.element(testId('start-field')).toHaveFocus();
  });

  test('asks before leaving a typed address behind', async () => {
    await open({ environments: {} });
    await testId('start-production').fill('https://shop.example.com/version');

    await link('Privacy').click();

    await expect.element(question()).toBeVisible();
  });
});

describe('Settings › Environments where less is there', () => {
  test('says that nothing is read from GitHub, and promises no move in any row', async () => {
    await open({ githubApp: false, environments: stored({ ...DEV(), enabled: false }, STAGING(), PRODUCTION()) });

    await expect.element(panelText()).toHaveTextContent('This desk reads nothing from GitHub.');
    await expect
      .element(panelText())
      .toHaveTextContent('So no release moves a ticket. Whoever runs the desk sets up a GitHub App.');
    await expect.element(row('Staging')).toHaveTextContent('Runs 2.15.0-rc.1.');
    await expect.element(row('Staging')).toHaveTextContent('Read 2 min ago');
    for (const name of ['Dev', 'Staging', 'Production']) {
      await expect.element(row(name)).not.toHaveTextContent(/tickets/i);
    }
    await expect.element(row('Dev')).toHaveTextContent('Paused.');
    expect(page.getByRole('button', { name: /change where tickets of/ }).query()).toBeNull();
  });

  test('offers only closing or nowhere when the workflow has no deployed status', async () => {
    await open({ workflow: { ...RELEASE_WORKFLOW, statuses: RELEASE_WORKFLOW.statuses.slice(-1) } });

    await goalWord('Staging', 'ready-on-staging').click();

    await expect.poll(() => page.getByRole('menuitemradio').elements().length).toBe(2);
    await expect.element(choice('Closed')).toBeVisible();
    await expect.element(choice('Nowhere')).toBeVisible();
  });

  test('is for admins only', async () => {
    await openSettings(PATH, { role: 'member', projects: [shop()] });

    await expect.element(testId('settings-forbidden')).toBeVisible();
    await expect.element(testId('settings-environments')).not.toBeInTheDocument();
  });

  test('says Saving until the desk has answered, and sends nothing twice', async () => {
    const desk = await open();
    desk.hang(PUT);

    await fromMenu('Dev', 'Move down');
    await barSays('Saving');
    await fromMenu('Dev', 'Move down');

    expect(writes(desk)).toHaveLength(1);
  });

  test('says that nothing was saved while the desk is away, and sends it again when told to', async () => {
    const desk = await open();
    desk.down(PUT);

    await fromMenu('Dev', 'Move down');

    await barSays('Not saved. The desk does not answer.');
    desk.restore(PUT);
    await barButton('Try again').click();
    await barSays('Dev is number 2 now.');
  });

  test('keeps what was typed when the session has ended', async () => {
    const desk = await open({}, `${PATH}?environment=staging`);
    await testId('environment-name').fill('Mine');
    desk.override(PUT, 401, { error: 'unauthenticated' });

    await saveButton().click();

    await expect.element(testId('session-ended-dialog')).toHaveTextContent('Nothing was sent');
    await page.getByRole('button', { name: 'Back to the page' }).click();
    await expect.element(testId('environment-name')).toHaveValue('Mine');
    expect(barText()).toBe('');
  });

  test.each([390, 820, 1440])('has no finding and no sideways scroll at %d pixels, in both themes', async (width) => {
    await page.viewport(width, 2400);
    const long = 'A very long name of an environment that people gave it by hand once';
    const failing = environment('staging', 1, {
      name: long,
      lastPollError: 'certificate_invalid',
      lastGoodAt: ago(4000),
      lastVersion: '12.34.567-rc.8',
    });
    const desk = await open({
      projects: [shop(['acme/shop', 'acme/a-very-long-name-of-a-repository'])],
      environments: stored(DEV(), failing, PRODUCTION()),
    });
    const check = async () => {
      await settled();
      await expect.poll(sideways).toEqual([]);
      window.scrollTo(0, 0);
      await inBothModes();
    };
    await check();

    await desk.go(`${PATH}?environment=staging`);
    await button('Field and timing').click();
    await testId('environment-ask').fill('nothing');
    await testId('environment-url').fill('nothing');
    await saveButton().click();
    await expect.element(testId('environment-ask')).toHaveAttribute('aria-invalid', 'true');
    await check();

    await button('Discard').click();
    await desk.go(`${PATH}?add=1`);
    await testId('environment-create').click();
    await expect.element(testId('environment-name')).toHaveAttribute('aria-invalid', 'true');
    await check();

    await desk.go(PATH);
    await expect.element(row('Dev')).toBeVisible();
    desk.state.environments = {};
    window.dispatchEvent(new Event('focus'));
    await testId('environments-follow').click();
    await expect.element(testId('start-production')).toHaveAttribute('aria-invalid', 'true');
    await check();
  });
});
