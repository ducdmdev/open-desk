import type { TrackedEnvironment, Workflow } from '@web/api.ts';
import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { environmentOf, openSettings, type SettingsDesk, type SettingsState } from './settings-desk.tsx';
import { barButton, barSays, barText, panelText, testId } from './settings-desk-parts.ts';
import { DESK_WORKFLOW, statusOf, workflowFrom } from './settings-workflow-desk.ts';

const PATH = '/settings/desk/workflow';
const PUT = 'PUT /api/workflow';

const TICKETS = {
  backlog: 25,
  ready: 6,
  'in-progress': 3,
  'in-review': 6,
  'fix-merged': 1,
  'ready-on-dev': 2,
  'ready-on-staging': 1,
  closed: 3,
  archived: 1,
};

const environment = (key: string, position: number, fields: Partial<TrackedEnvironment> = {}) =>
  environmentOf('SHOP', key, position, fields);

const environments = (): SettingsState['environments'] => ({
  SHOP: {
    revision: 1,
    environments: [
      environment('dev', 0, { statusKey: 'ready-on-dev' }),
      environment('staging', 1, { statusKey: 'ready-on-staging' }),
      environment('production', 2, { isClosing: true }),
    ],
  },
});

const button = (name: string) => page.getByRole('button', { name, exact: true });
const link = (name: string) => page.getByRole('link', { name, exact: true });
const saveButton = () => button('Save');
const problem = () => testId('workflow-problem');
const effects = () => testId('workflow-effects');
const option = (name: string) => page.getByRole('option', { name, exact: true });
const entry = (name: string) => page.getByRole('menuitem', { name, exact: true });
const box = (name: string) => page.getByRole('checkbox', { name, exact: true });
const nameField = () => testId('workflow-status-name');
const startWord = (name: string) => button(`${name}, change where new tickets start`);
const question = () => page.getByRole('alertdialog', { name: 'Leave without saving?' });

function row(key: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-testid="workflow-status-row"][data-status="${key}"]`);
  if (found === null) throw new Error(`no row ${key}`);
  return found;
}

function inRow(key: string, selector: string): HTMLElement {
  const found = row(key).querySelector<HTMLElement>(selector);
  if (found === null) throw new Error(`no ${selector} in ${key}`);
  return found;
}

const toggle = (key: string) => inRow(key, '[data-testid="workflow-status-open"]');
const handle = (key: string) => inRow(key, '[data-testid="workflow-status-handle"]');

const placed = (place: string) =>
  [...(document.querySelector(`[data-entry="#${place}"]`)?.parentElement?.querySelectorAll('[data-status]') ?? [])].map(
    (found) => found.getAttribute('data-status'),
  );

async function openRow(key: string): Promise<void> {
  if (toggle(key).getAttribute('aria-expanded') !== 'true') await userEvent.click(toggle(key));
  await expect.element(nameField()).toBeVisible();
}

async function choose(trigger: string, name: string): Promise<void> {
  await testId(trigger).click();
  await option(name).click();
}

async function addIn(place: string): Promise<void> {
  await testId('workflow-add').click();
  await entry(place).click();
  await expect.element(nameField()).toHaveFocus();
}

async function open(overrides: Partial<SettingsState> = {}, path = PATH) {
  const desk = await openSettings(path, {
    workflow: DESK_WORKFLOW,
    statusTickets: { ...TICKETS },
    environments: environments(),
    ...overrides,
  });
  await expect.element(testId('workflow-editor')).toHaveAttribute('data-tickets', 'known');
  return desk;
}

const sent = (desk: SettingsDesk) =>
  desk
    .writes()
    .filter((call) => call.method === 'PUT')
    .map((call) => call.body);

const statusSent = (desk: SettingsDesk, key: string) => {
  const body = sent(desk).at(-1);
  const found = JSON.stringify(body);
  const statuses: unknown = JSON.parse(found).statuses;
  return Array.isArray(statuses) ? statuses.find((each) => each.key === key) : undefined;
};

async function save(): Promise<void> {
  await saveButton().click();
  await barSays('Workflow saved.');
}

const theirs = (desk: SettingsDesk, change: (workflow: Workflow) => Workflow) => {
  desk.state.workflow = { ...change(desk.state.workflow), revision: 'theirs' };
};

const renamed = (workflow: Workflow, key: string, name: string): Workflow => ({
  ...workflow,
  statuses: workflow.statuses.map((status) => (status.key === key ? { ...status, name } : status)),
});

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('Settings › Workflow', () => {
  test('lists every status in its place with its tickets and what it is for', async () => {
    await open();

    await expect.element(panelText()).toHaveTextContent('9 statuses. New tickets start in Backlog.');
    expect([placed('waiting'), placed('work'), placed('way'), placed('done'), placed('archive')]).toEqual([
      ['backlog', 'ready'],
      ['in-progress', 'in-review'],
      ['fix-merged', 'ready-on-dev', 'ready-on-staging'],
      ['closed'],
      ['archived'],
    ]);
    expect(toggle('backlog').textContent).toBe('BacklogNew tickets start here25 tickets');
    expect(toggle('fix-merged').textContent).toBe('Fix mergedWhen a fix is merged1 ticket');
    expect(toggle('ready-on-dev').textContent).toBe('Ready on devWhen Dev runs the fix2 tickets');
    expect(toggle('closed').textContent).toBe('ClosedWhen the fix is live3 tickets');
    expect(toggle('in-progress').textContent).toBe('In progress3 tickets');
    expect(saveButton().query()).toBeNull();
  });

  test('scrolls with the row, so that Move down stays under the pointer', async () => {
    await open();
    await openRow('ready');
    const place = inRow('ready', '[data-move="down"]').getBoundingClientRect();
    const under = () => document.elementFromPoint(place.x + place.width / 2, place.y + place.height / 2);

    await userEvent.click(inRow('ready', '[data-move="down"]'));

    await expect.poll(() => placed('work')).toEqual(['ready', 'in-progress', 'in-review']);
    expect(under()?.closest('[data-move]')).toBe(inRow('ready', '[data-move="down"]'));
    await userEvent.click(page.elementLocator(under() ?? document.body));
    await expect.poll(() => placed('work')).toEqual(['in-progress', 'ready', 'in-review']);
    expect(under()?.closest('[data-move]')).toBe(inRow('ready', '[data-move="down"]'));
  });

  test('says the name of the chosen colour beside the word Colour', async () => {
    await open();
    await openRow('ready');
    const colour = () => testId('workflow-status-color');
    await expect.element(colour()).toHaveTextContent('Colour Sky');

    await page.getByRole('radio', { name: 'Red' }).click();

    await expect.element(colour()).toHaveTextContent('Colour Red');
    await expect.element(page.getByRole('group', { name: 'Colour', exact: true })).toBeVisible();
    await openRow('archived');
    await expect.element(colour()).toHaveTextContent('Colour #94a3b8');
  });

  test('adds a status in the place asked for and takes its name in the new row', async () => {
    const desk = await open();

    await addIn('In work');
    await nameField().fill('Testing');

    await expect.element(panelText()).toHaveTextContent('The workflow is not saved.');
    await expect.element(effects()).toHaveTextContent('Testing is new.');
    await expect.element(testId('settings-warning')).toHaveTextContent('No move leads to Testing yet.');
    await save();
    await expect.element(testId('settings-warning')).toHaveTextContent('No move leads to Testing yet.');
    expect(statusSent(desk, 'testing')).toMatchObject({ name: 'Testing', category: 'active', lifecycleRole: null });
    await expect.poll(() => placed('work')).toEqual(['in-progress', 'in-review', 'testing']);
    await expect.element(nameField()).toHaveValue('Testing');
    expect(effects().query()).toBeNull();
  });

  test('renames a status, and its key stays', async () => {
    const desk = await open();
    await openRow('ready');

    await nameField().fill('Queue');

    await expect.element(effects()).toHaveTextContent('To do becomes Queue.');
    await save();
    expect(statusSent(desk, 'ready')).toMatchObject({ name: 'Queue' });
    expect(toggle('ready').textContent).toContain('Queue');
  });

  test('says what is open, in work or done by the place', async () => {
    const desk = await open();
    await openRow('ready');

    await choose('workflow-status-place', 'Done');

    await expect.poll(() => placed('done')).toEqual(['closed', 'ready']);
    await expect.element(effects()).toHaveTextContent('6 tickets in To do count as closed.');
    await save();
    expect(statusSent(desk, 'ready')).toMatchObject({ category: 'done', boardVisibility: 'column' });
  });

  test('takes a status off the board into the archive, in its row or by dragging it there', async () => {
    const desk = await open();
    await openRow('ready');
    await choose('workflow-status-place', 'Only in the archive');
    await expect.poll(() => placed('archive')).toEqual(['archived', 'ready']);
    await expect.element(effects()).toHaveTextContent('6 tickets in To do leave the board.');
    await button('Discard').click();
    await expect.poll(() => placed('archive')).toEqual(['archived']);

    const below = row('archived').getBoundingClientRect().bottom + 20;
    handle('ready').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    window.dispatchEvent(new PointerEvent('pointermove', { clientY: below }));
    window.dispatchEvent(new PointerEvent('pointerup'));

    await expect.poll(() => placed('archive')).toEqual(['archived', 'ready']);
    await openRow('ready');
    await box('Its tickets count as closed').click();
    await expect.element(effects()).toHaveTextContent('6 tickets in To do leave the board.');
    await expect.element(effects()).not.toHaveTextContent('count as closed');
    await save();
    expect(statusSent(desk, 'ready')).toMatchObject({ category: 'open', boardVisibility: 'archive' });
  });

  test('colours a status by the name of the colour', async () => {
    const desk = await open();
    await openRow('ready');

    await expect.element(page.getByRole('radio', { name: 'Sky' })).toBeChecked();
    await page.getByRole('radio', { name: 'Pink' }).click();

    await expect.element(effects()).toHaveTextContent('To do turns pink.');
    await save();
    expect(statusSent(desk, 'ready')).toMatchObject({ color: '#ec4899' });
  });

  test('chooses what a status is for, and names the environments on its row', async () => {
    const desk = await open();
    await openRow('in-progress');

    await choose('workflow-status-meaning', 'When a pull request opens');

    expect(toggle('in-progress').textContent).toContain('When a pull request opens');
    expect(toggle('in-review').textContent).toBe('In review6 tickets');
    await expect.element(effects()).toHaveTextContent('An open pull request brings tickets to In progress.');
    await userEvent.click(toggle('ready-on-staging'));
    expect(toggle('ready-on-staging').textContent).toContain('When Staging runs the fix');
    await expect.element(page.getByText('Online shop: Staging.')).toBeVisible();
    await save();
    expect(statusSent(desk, 'in-progress')).toMatchObject({ lifecycleRole: 'in_review' });
    expect(statusSent(desk, 'in-review')).toMatchObject({ lifecycleRole: null });
  });

  test('chooses where new tickets start in the panel', async () => {
    const desk = await open();

    await startWord('Backlog').click();
    await page.getByRole('menuitemradio', { name: 'To do', exact: true }).click();

    await expect.element(panelText()).toHaveTextContent('The workflow is not saved.');
    await expect.element(startWord('To do')).toBeVisible();
    expect(toggle('ready').textContent).toContain('New tickets start here');
    await save();
    expect(statusSent(desk, 'ready')).toMatchObject({ isInitial: true });
    expect(statusSent(desk, 'backlog')).toMatchObject({ isInitial: false });
  });

  test('marks where tickets closed without a release go, only while Done holds more than 1 status', async () => {
    const desk = await open();
    await openRow('closed');
    expect(box('Tickets closed without a release go here').query()).toBeNull();
    await expect
      .element(testId('workflow-closes'))
      .toHaveTextContent('the environment that closes tickets runs its fix');

    await addIn('Done');
    await nameField().fill('Declined');
    await box('Tickets closed without a release go here').click();

    await expect.element(box('Tickets closed without a release go here')).toBeDisabled();
    await expect.element(effects()).toHaveTextContent('The desk closes tickets into Declined.');
    await save();
    expect(statusSent(desk, 'declined')).toMatchObject({ isTerminal: true, category: 'done' });
    expect(statusSent(desk, 'closed')).toMatchObject({ isTerminal: false });
  });

  test('orders statuses by dragging, with the arrow keys and with Move up and down, and says the place', async () => {
    await open();
    const announced = testId('workflow-order-announcement');
    const second = row('ready').getBoundingClientRect();

    handle('backlog').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    window.dispatchEvent(new PointerEvent('pointermove', { clientY: second.bottom - 2 }));
    window.dispatchEvent(new PointerEvent('pointerup'));
    await expect.poll(() => placed('waiting')).toEqual(['ready', 'backlog']);
    await expect.poll(() => document.activeElement).toBe(handle('backlog'));

    await userEvent.keyboard('{ArrowUp}');
    await expect.poll(() => placed('waiting')).toEqual(['backlog', 'ready']);
    await expect.element(announced).toHaveTextContent('Backlog is 1 of 2 in Waiting.');
    await expect.poll(() => document.activeElement).toBe(handle('backlog'));
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    await expect.poll(() => placed('work')).toEqual(['backlog', 'in-progress', 'in-review']);
    await expect.element(announced).toHaveTextContent('Backlog is 1 of 3 in In work.');

    await openRow('in-review');
    await button('Move up').click();
    await expect.poll(() => placed('work')).toEqual(['backlog', 'in-review', 'in-progress']);
    await expect.poll(() => document.activeElement?.textContent).toBe('Move up');
    await button('Move up').click();
    await button('Move down').click();
    await expect.element(effects()).toHaveTextContent('In work has a new order.');
  });
});

describe('Settings › Workflow, moves', () => {
  test('shows a table with a dot for each move, walked with the arrow keys', async () => {
    const desk = await open();
    await expect.element(testId('workflow-matrix')).toBeVisible();
    await expect.element(box('From Backlog to To do')).toBeChecked();
    await expect.element(box('From Backlog to Closed')).not.toBeChecked();

    box('From Backlog to To do').element().focus();
    await userEvent.keyboard('{ArrowRight}');
    await expect.element(box('From Backlog to In progress')).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(box('From To do to In progress')).toHaveFocus();
    await userEvent.keyboard(' ');
    await expect.element(box('From To do to In progress')).not.toBeChecked();
    await userEvent.tab();
    expect(document.activeElement?.closest('table')).toBeNull();

    await expect.element(effects()).toHaveTextContent('The move from To do to In progress ends.');
    await box('From Backlog to Closed').click();
    await expect.element(effects()).toHaveTextContent('The move from Backlog to Closed is new.');
    await save();
    const body = JSON.stringify(sent(desk).at(-1));
    expect(body).toContain('{"from":"backlog","to":"closed"}');
    expect(body).not.toContain('{"from":"ready","to":"in-progress"}');
    expect(body).not.toContain('"name":"backlog to ready"');
  });

  test('folds the moves of 1 status each in a narrow window', async () => {
    await page.viewport(390, 844);
    const desk = await open();
    await expect.element(testId('workflow-moves-per-status')).toBeVisible();
    expect(testId('workflow-matrix').query()).toBeNull();
    await expect.element(testId('workflow-moves-per-status')).toHaveTextContent('to Backlog, In progress and Closed');

    await button('From Closed').click();
    await box('Anywhere').click();

    await expect.element(testId('workflow-foot')).toHaveTextContent('6 new moves.');
    await box('Anywhere').click();
    await expect.element(testId('workflow-foot')).toHaveTextContent('The move from Closed to Backlog ends.');
    await expect.element(testId('workflow-foot')).toHaveTextContent('The move from Closed to Archived ends.');
    await button('From Closed').click();
    await expect.element(testId('workflow-moves-per-status')).toHaveTextContent('nowhere');
    await save();
    expect(desk.writes()).toHaveLength(1);
  });

  test('lets members move tickets anywhere with 1 tick, and back to what was saved', async () => {
    const desk = await open();

    await box('Members can move tickets anywhere').click();
    await expect.element(effects()).toHaveTextContent('Members can move tickets anywhere.');
    await box('Members can move tickets anywhere').click();
    expect(saveButton().query()).toBeNull();
    await box('Members can move tickets anywhere').click();
    await save();

    expect(JSON.stringify(sent(desk).at(-1)).match(/"from":/g)).toHaveLength(72);
  });
});

function splitWords(): string[] {
  const found: string[] = [];
  for (const cell of document.querySelectorAll('[data-testid="workflow-matrix"] th')) {
    const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      for (const match of (node.textContent ?? '').matchAll(/[^\s/-]+/g)) {
        const range = document.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        if (range.getClientRects().length > 1) found.push(match[0]);
      }
    }
  }
  return found;
}

describe('Settings › Workflow, moves where the window is narrow', () => {
  const long = () => renamed(DESK_WORKFLOW, 'in-progress', 'Waiting for verification');

  test('folds as soon as a title would not fit its column', async () => {
    await page.viewport(720, 900);
    await open({ workflow: long() });

    await expect.element(testId('workflow-moves-per-status')).toBeVisible();
    expect(testId('workflow-matrix').query()).toBeNull();
    await expect.poll(sideways).toEqual([]);
  });

  test.each([720, 820, 980, 1100, 1241, 1440, 1900])('breaks no title inside a word at %d pixels', async (width) => {
    await page.viewport(width, 900);
    await open({ workflow: long() });
    const shown = () =>
      document.querySelector('[data-testid="workflow-matrix"], [data-testid="workflow-moves-per-status"]');
    await expect.poll(shown).not.toBeNull();
    await settled();

    expect(splitWords()).toEqual([]);
  });

  test('shows the table where every title fits', async () => {
    await page.viewport(1440, 900);
    await open();

    await expect.element(testId('workflow-matrix')).toBeVisible();
    expect(splitWords()).toEqual([]);
  });
});

describe('Settings › Workflow, before saving', () => {
  test('lists every effect with its number of tickets in the panel, and above Save on a phone', async () => {
    await open();
    await openRow('ready');
    await choose('workflow-status-place', 'Only in the archive');
    await nameField().fill('Parked');
    await page.getByRole('radio', { name: 'Red' }).click();
    await box('Members can move tickets anywhere').click();
    await openRow('in-progress');
    await choose('workflow-status-meaning', 'When a pull request opens');
    await openRow('closed');
    await nameField().fill('Done');

    await expect.element(panelText()).toHaveTextContent('The workflow is not saved.');
    await expect.element(effects()).toHaveTextContent('To do becomes Parked.');
    await expect.element(effects()).toHaveTextContent('6 tickets in Parked count as closed.');
    await expect.element(effects()).not.toHaveTextContent('Members can move tickets anywhere.');
    await button('1 more').click();
    await expect.element(effects()).toHaveTextContent('Members can move tickets anywhere.');
    expect(testId('workflow-foot').query()).toBeNull();

    await page.viewport(390, 844);

    await expect.element(testId('workflow-foot')).toHaveTextContent('To do becomes Parked.');
    expect(testId('panel').element().querySelector('[data-testid="workflow-effects"]')).toBeNull();
    await expect.element(panelText()).toHaveTextContent('New tickets start in Backlog.');
    await button('4 more').click();
    await expect.element(testId('workflow-foot')).toHaveTextContent('Members can move tickets anywhere.');
  });

  test('says a deleted status comes back, also one deleted before this visit', async () => {
    const desk = await open({
      workflow: { ...DESK_WORKFLOW, deleted: [{ key: 'qa', name: 'Testing' }] },
    });

    await addIn('In work');
    await nameField().fill('testing');

    await expect.element(effects()).toHaveTextContent('testing comes back, with its history.');
    await save();
    expect(statusSent(desk, 'qa')).toMatchObject({ name: 'testing' });
  });
});

describe('Settings › Workflow, a choice that would break a rule', () => {
  test('refuses at the name a status name that another one has', async () => {
    const desk = await open();
    await openRow('ready');
    await nameField().fill('backlog');

    await saveButton().click();

    await expect.element(nameField()).toHaveAccessibleDescription('Another status has this name.');
    await expect.element(nameField()).toHaveFocus();
    expect(desk.writes()).toEqual([]);
  });

  test('saves or refuses with Enter in the name as with Save, and keeps the cursor there', async () => {
    const desk = await open();
    await openRow('ready');
    await nameField().fill('backlog');
    await userEvent.keyboard('{Enter}');
    await expect.element(nameField()).toHaveAccessibleDescription('Another status has this name.');
    expect(desk.writes()).toEqual([]);

    await nameField().fill('Queue');
    await userEvent.keyboard('{Enter}');

    await barSays('Workflow saved.');
    expect(statusSent(desk, 'ready')).toMatchObject({ name: 'Queue' });
    await expect.element(nameField()).toHaveFocus();
  });

  test('links each project whose environments use the status', async () => {
    const both = environments();
    both.KIOSK = { revision: 1, environments: [environmentOf('KIOSK', 'lab', 0, { statusKey: 'ready-on-dev' })] };
    await open({ environments: both });
    await openRow('ready-on-dev');

    await choose('workflow-status-place', 'In work');

    await expect.element(problem()).toHaveTextContent('2 environments use it. Give them another status first.');
    await expect.element(problem()).toHaveTextContent('Open environments of Kiosk and Online shop.');
    await expect.element(link('Online shop')).toHaveAttribute('href', '/settings/projects/SHOP/environments');
    await expect.element(link('Kiosk')).toHaveAttribute('href', '/settings/projects/KIOSK/environments');
  });

  test('is not made, and the reason stands at that status', async () => {
    const desk = await open({ untracked: [{ key: 'SHOP-6', status: 'in-progress' }] });

    await openRow('ready-on-dev');
    await choose('workflow-status-place', 'In work');
    await expect
      .element(problem())
      .toHaveTextContent('Dev of Online shop uses it. Give the environment another status');
    expect(placed('way')).toContain('ready-on-dev');
    await expect.element(link('Online shop')).toHaveAttribute('href', '/settings/projects/SHOP/environments');

    await openRow('backlog');
    await choose('workflow-status-place', 'Done');
    await expect.element(problem()).toHaveTextContent('New tickets start here. Choose another start first.');
    expect(row('backlog').contains(problem().element())).toBe(true);

    await openRow('closed');
    await choose('workflow-status-place', 'In work');
    await expect.element(problem()).toHaveTextContent('Closed tickets need it. First add another Done status.');

    await openRow('in-progress');
    await choose('workflow-status-place', 'On the way');
    await expect.element(problem()).toHaveTextContent('SHOP-6 is here. Its release is not followed. Close it first.');
    await expect.element(link('SHOP-6')).toHaveAttribute('href', '/tickets/SHOP-6');

    await openRow('archived');
    await choose('workflow-status-meaning', 'When the fix is live');
    await expect.element(problem()).toHaveTextContent('Only an empty status can take these. 1 ticket is here.');

    expect(saveButton().query()).toBeNull();
    expect(desk.writes()).toEqual([]);
  });

  test('is not made while dragging either: the row goes back where it was', async () => {
    await open();
    const closed = row('closed').getBoundingClientRect();

    handle('ready-on-dev').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    window.dispatchEvent(new PointerEvent('pointermove', { clientY: closed.top + 4 }));
    await expect.element(problem()).toHaveTextContent('Dev of Online shop uses it.');
    window.dispatchEvent(new PointerEvent('pointerup'));

    await expect.poll(() => placed('way')).toEqual(['fix-merged', 'ready-on-dev', 'ready-on-staging']);
    await expect.poll(() => document.activeElement).toBe(handle('ready-on-dev'));
    expect(saveButton().query()).toBeNull();
  });

  test('is a name too: on Save the first broken one opens, gets the focus and says why', async () => {
    const desk = await open();
    await openRow('ready');
    await nameField().fill('   ');
    await openRow('closed');

    await saveButton().click();

    await expect.element(nameField()).toHaveFocus();
    await expect.element(nameField()).toHaveValue('   ');
    await expect.element(nameField()).toHaveAccessibleDescription('It needs a name.');
    await nameField().fill('x'.repeat(65));
    await saveButton().click();
    await expect.element(nameField()).toHaveAccessibleDescription('At most 64 characters.');
    await addIn('Waiting');
    await nameField().fill('??');
    await openRow('ready');
    await nameField().fill('To do');
    await saveButton().click();
    await expect.element(nameField()).toHaveValue('??');
    await expect.element(nameField()).toHaveAccessibleDescription('It needs a letter or a digit.');
    expect(desk.writes()).toEqual([]);
  });

  test('asks no more than a desk can hold', async () => {
    const many = Array.from({ length: 50 }, (_, index) =>
      statusOf(`s${index}`, `Status ${index}`, index, index === 0 ? { isInitial: true, category: 'open' } : {}),
    );
    await open({ workflow: workflowFrom(many), statusTickets: {}, environments: {} });

    await testId('workflow-add').click();
    await entry('In work').click();

    await expect.element(problem()).toHaveTextContent('A desk has at most 50 statuses.');
    expect(saveButton().query()).toBeNull();
  });
});

describe('Settings › Workflow, deleting a status', () => {
  const dialog = () => page.getByRole('dialog');

  test('asks where its tickets go, says what ends, and takes effect at once', async () => {
    const desk = await open();
    await openRow('ready');

    await testId('workflow-status-remove').click();

    await expect.element(dialog()).toHaveTextContent('Delete To do?');
    await expect.element(dialog()).toHaveTextContent('Its 6 tickets go to');
    await expect.element(testId('workflow-delete-effects')).toHaveTextContent('6 tickets move to Backlog.');
    await expect.element(testId('workflow-delete-effects')).toHaveTextContent('4 moves end.');
    await choose('workflow-delete-target', 'In progress');
    await expect.element(testId('workflow-delete-effects')).toHaveTextContent('6 tickets move to In progress.');
    expect(desk.writes()).toEqual([]);
    await testId('confirm-accept').click();

    await barSays('To do is deleted. 6 tickets are in In progress.');
    await expect.element(testId('workflow-add')).toHaveFocus();
    expect(desk.writes().map((call) => [call.method, call.path])).toEqual([
      ['DELETE', '/api/workflow/statuses/ready?revision=rev-1&moveTo=in-progress'],
    ]);
    await expect.poll(() => placed('waiting')).toEqual(['backlog']);
    await expect.element(testId('workflow-statuses')).toHaveTextContent('9 tickets');
    await addIn('Waiting');
    await nameField().fill('To do');
    await expect.element(effects()).toHaveTextContent('To do comes back, with its history.');
  });

  test('keeps it on Keep it, and asks nothing about tickets when it holds none', async () => {
    const desk = await open({ statusTickets: { backlog: 1 } });
    await openRow('ready');

    await testId('workflow-status-remove').click();
    await expect.element(testId('workflow-delete-effects')).toHaveTextContent('No ticket is in it.');
    expect(testId('workflow-delete-target').query()).toBeNull();
    await button('Keep it').click();

    await expect.poll(() => page.getByRole('dialog').query()).toBeNull();
    await expect.element(testId('workflow-status-remove')).toHaveFocus();
    expect(desk.writes()).toEqual([]);
  });

  test('needs the other changes saved first, while a new status goes at once', async () => {
    const desk = await open();
    await openRow('ready');
    await nameField().fill('Queue');

    await expect.element(testId('workflow-status-remove')).toBeDisabled();
    await expect.element(testId('workflow-statuses')).toHaveTextContent('Save or discard your changes first.');

    await addIn('Waiting');
    await nameField().fill('Fresh');
    await testId('workflow-status-remove').click();

    await expect.poll(() => placed('waiting')).toEqual(['backlog', 'ready']);
    await expect.element(testId('workflow-add')).toHaveFocus();
    expect(page.getByRole('dialog').query()).toBeNull();
    expect(desk.writes()).toEqual([]);
  });

  const typedWhileCounting = async () => {
    const desk = await open();
    await openRow('ready');
    const release = desk.hold('GET /api/tickets');
    await testId('workflow-status-remove').click();
    await openRow('backlog');
    await nameField().fill('Inbox');
    release();
    await expect.element(dialog()).toHaveTextContent('Delete To do?');
    return desk;
  };

  test('keeps a name typed while it counted the tickets', async () => {
    const desk = await typedWhileCounting();

    await testId('confirm-accept').click();

    await barSays('To do is deleted.');
    await expect.element(nameField()).toHaveValue('Inbox');
    await expect.element(saveButton()).toBeVisible();
    expect(desk.writes().map((call) => call.method)).toEqual(['DELETE']);
  });

  test('keeps a typed name when somebody saved first, and says to delete again', async () => {
    const desk = await typedWhileCounting();
    theirs(desk, (workflow) => renamed(workflow, 'fix-merged', 'Merged'));

    await testId('confirm-accept').click();

    await barSays('Farah saved this first. Delete it again if you still want to.');
    await expect.element(nameField()).toHaveValue('Inbox');
    await expect.element(saveButton()).toBeVisible();
  });

  test('refuses where new tickets start, what environments use and the last closing status', async () => {
    await open();

    await openRow('backlog');
    await testId('workflow-status-remove').click();
    await expect.element(problem()).toHaveTextContent('New tickets start here. Choose another start first.');
    await openRow('ready-on-staging');
    await testId('workflow-status-remove').click();
    await expect.element(problem()).toHaveTextContent('Staging of Online shop uses it.');
    await openRow('closed');
    await testId('workflow-status-remove').click();
    await expect.element(problem()).toHaveTextContent('Closed tickets need it. First add another Done status.');
    expect(page.getByRole('dialog').query()).toBeNull();
  });

  test('shows theirs when somebody saved first, and says to delete again', async () => {
    const desk = await open();
    await openRow('ready');
    await testId('workflow-status-remove').click();
    theirs(desk, (workflow) => renamed(workflow, 'backlog', 'Inbox'));

    await testId('confirm-accept').click();

    await barSays('Farah saved this first. Delete it again if you still want to.');
    await expect.element(panelText()).toHaveTextContent('New tickets start in Inbox.');
    expect(page.getByRole('dialog').query()).toBeNull();
    expect(placed('waiting')).toEqual(['backlog', 'ready']);
  });

  test('says why the desk refused, at the status, and keeps the question when the desk is away', async () => {
    const desk = await open();
    await openRow('ready');
    await testId('workflow-status-remove').click();
    desk.down('DELETE /api/workflow/statuses/ready');
    await testId('confirm-accept').click();

    await barSays('Not deleted. The desk does not answer.');
    await expect.element(page.getByRole('dialog')).toBeVisible();

    desk.restore('DELETE /api/workflow/statuses/ready');
    desk.override('DELETE /api/workflow/statuses/ready', 409, {
      error: 'status_in_use',
      uses: [{ status: 'ready', project: 'KIOSK', environment: 'lab' }],
    });
    await testId('confirm-accept').click();

    await expect.element(problem()).toHaveTextContent('lab of KIOSK uses it.');
    expect(page.getByRole('dialog').query()).toBeNull();
  });
});

describe('Settings › Workflow, somebody else saved first', () => {
  test('puts both changes together and saves them on a second Save', async () => {
    const desk = await open();
    await openRow('backlog');
    await nameField().fill('Inbox');
    theirs(desk, (workflow) => renamed(workflow, 'ready', 'Queue'));

    await saveButton().click();

    await barSays('Farah saved this first. Save again.');
    await expect.element(testId('workflow-conflict')).toHaveTextContent('Farah saved this first.');
    await expect.element(testId('workflow-conflict')).toHaveTextContent('Your changes are on top.');
    await expect.element(panelText()).toHaveTextContent('The workflow is not saved.');
    expect([toggle('backlog').textContent, toggle('ready').textContent]).toEqual([
      expect.stringContaining('Inbox'),
      expect.stringContaining('Queue'),
    ]);
    await save();
    expect(sent(desk).at(-1)).toMatchObject({ revision: 'theirs' });
    expect(statusSent(desk, 'backlog')).toMatchObject({ name: 'Inbox' });
    expect(statusSent(desk, 'ready')).toMatchObject({ name: 'Queue' });
    expect(testId('workflow-conflict').query()).toBeNull();
  });

  test('keeps a status added on both sides once, and names it', async () => {
    const desk = await open();
    await addIn('In work');
    await nameField().fill('Testing');
    theirs(desk, (workflow) => ({
      ...workflow,
      statuses: [...workflow.statuses, statusOf('testing', 'Testing', 9, { category: 'open' })],
    }));

    await saveButton().click();

    await expect.element(testId('workflow-conflict')).toHaveTextContent('Farah added Testing too. Theirs stays.');
    await expect.element(testId('workflow-conflict')).toHaveTextContent('Nothing of yours is left.');
    await expect.poll(() => placed('waiting')).toEqual(['backlog', 'ready', 'testing']);
    expect(saveButton().query()).toBeNull();
    expect(button('Discard mine').query()).toBeNull();
    await barSays('Farah saved this first.');
  });

  test('names a status deleted over there that got a move here', async () => {
    const desk = await open();
    await box('From In progress to To do').click();
    await box('From Backlog to Closed').click();
    theirs(desk, (workflow) => ({
      ...workflow,
      statuses: workflow.statuses.filter((status) => status.key !== 'ready'),
      transitions: workflow.transitions.filter((move) => move.from !== 'ready' && move.to !== 'ready'),
    }));

    await saveButton().click();

    await expect.element(testId('workflow-conflict')).toHaveTextContent('To do is gone, and your moves to it.');
    await expect.element(effects()).toHaveTextContent('The move from Backlog to Closed is new.');
    await button('Discard mine').click();
    await expect.poll(() => saveButton().query()).toBeNull();
    expect(testId('workflow-conflict').query()).toBeNull();
    await expect.element(box('From Backlog to Closed')).not.toBeChecked();
  });
});

describe('Settings › Workflow, refused, failed, slow and signed out', () => {
  const change = async () => {
    await openRow('ready');
    await nameField().fill('Queue');
  };

  test('puts what the desk refuses at its status, with the focus', async () => {
    const desk = await open();
    await change();
    desk.override(PUT, 409, { error: 'role_on_occupied_status', keys: ['archived'] });

    await saveButton().click();

    await expect.element(problem()).toHaveTextContent('Only an empty status can take these. 1 ticket is here.');
    await expect.poll(() => document.activeElement).toBe(toggle('archived'));
    await expect.element(panelText()).toHaveTextContent('The workflow is not saved.');
  });

  test.each([
    [{ error: 'role_on_occupied_status', keys: ['gone'] }, 'Not saved. Only an empty status can take these.'],
    [{ error: 'invalid_workflow', reason: 'fix_merged_count' }, 'Not saved. Only 1 status takes merged fixes.'],
    [{ error: 'unknown_status', keys: ['qa'] }, 'Not saved. The workflow changed meanwhile. Reload the page.'],
    [{ error: 'status_removed', keys: ['qa'] }, 'Not saved. The workflow changed meanwhile. Reload the page.'],
    [{ error: 'invalid_request' }, 'Not saved. The desk refused the workflow.'],
    [{ error: 'forbidden' }, 'Not saved. Only admins change the workflow.'],
  ])('says in the bar what stands at no status: %o', async (body, said) => {
    const desk = await open();
    await change();
    desk.override(PUT, 400, body);

    await saveButton().click();

    await barSays(said);
    await expect.element(nameField()).toHaveValue('Queue');
    await expect.element(saveButton()).toBeEnabled();
  });

  test('offers to try again when the desk does not answer or fails', async () => {
    const desk = await open();
    await change();
    desk.down(PUT);
    await saveButton().click();
    await barSays('Not saved. The desk does not answer.');
    desk.restore(PUT);
    desk.override(PUT, 500, { error: 'internal' });
    await barButton('Try again').click();
    await barSays('Not saved. The desk made a mistake.');
    expect(barText()).not.toContain('Try again.');
    desk.restore(PUT);

    await barButton('Try again').click();

    await barSays('Workflow saved.');
    expect(statusSent(desk, 'ready')).toMatchObject({ name: 'Queue' });
  });

  test('shows that it saves and takes no change meanwhile', async () => {
    const desk = await open();
    await change();
    desk.hang(PUT);

    await saveButton().click();

    await barSays('Saving');
    await expect.element(saveButton()).toHaveAttribute('aria-busy', 'true');
    expect(testId('workflow-editor').element().hasAttribute('inert')).toBe(true);
  });

  test('keeps what was typed when the session has ended', async () => {
    const desk = await open();
    await change();
    desk.override(PUT, 401, { error: 'unauthenticated' });

    await saveButton().click();

    await expect.element(testId('session-ended-dialog')).toHaveTextContent('Nothing was sent');
    await page.getByRole('button', { name: 'Back to the page' }).click();
    await expect.element(nameField()).toHaveValue('Queue');
    expect(barText()).toBe('');
  });

  test('loads with waiting lines, says when it cannot, and tries again', async () => {
    const desk = await openSettings('/settings/projects', { workflow: DESK_WORKFLOW });
    desk.hang('GET /api/workflow');
    await desk.go(PATH);
    await expect.element(testId('workflow-loading')).toBeVisible();
    desk.override('GET /api/workflow', 500, { error: 'internal' });
    await desk.go('/settings/projects');
    await expect.element(testId('projects-list')).toBeVisible();
    await desk.go(PATH);
    await expect.element(testId('workflow-error')).toHaveTextContent('Workflow could not be loaded.');
    desk.restore('GET /api/workflow');

    await button('Try again').click();

    await expect.element(testId('workflow-editor')).toBeVisible();
  });

  test('says that the environments could not be loaded, and names none', async () => {
    const desk = await openSettings('/settings/projects', { workflow: DESK_WORKFLOW });
    desk.override('GET /api/release-environments', 500, { error: 'internal' });

    await desk.go(PATH);

    await expect.element(testId('settings-warning')).toHaveTextContent('The environments could not be loaded.');
    expect(toggle('ready-on-dev').textContent).toBe('Ready on dev');
  });

  test('is for admins only', async () => {
    await openSettings(PATH, { role: 'member' });

    await expect.element(testId('settings-forbidden')).toHaveTextContent('Settings are for admins.');
    expect(testId('workflow-editor').query()).toBeNull();
  });
});

describe('Settings › Workflow, leaving', () => {
  test('asks before leaving with changes: a link, Back and closing the tab', async () => {
    const desk = await openSettings('/settings/projects', { workflow: DESK_WORKFLOW });
    await desk.go(PATH);
    await expect.element(testId('workflow-editor')).toBeVisible();
    await openRow('ready');
    await nameField().fill('Queue');

    const closing = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(closing);
    expect(closing.defaultPrevented).toBe(true);
    await link('Release tracking').click();
    await question().getByRole('button', { name: 'Stay' }).click();
    await desk.back();
    await question().getByRole('button', { name: 'Stay' }).click();
    await expect.element(nameField()).toHaveValue('Queue');

    await link('Release tracking').click();
    await question().getByRole('button', { name: 'Leave' }).click();

    await expect.poll(desk.path).toBe('/settings/desk/release-tracking');
  });

  test('asks nothing after Discard or a save', async () => {
    const desk = await open();
    await openRow('ready');
    await nameField().fill('Queue');
    await button('Discard').click();
    await nameField().fill('Queue');
    await save();

    await link('Release tracking').click();

    await expect.poll(desk.path).toBe('/settings/desk/release-tracking');
    expect(question().query()).toBeNull();
  });

  test('offers nothing that would save changes left behind', async () => {
    const desk = await open();
    await openRow('ready');
    await nameField().fill('Queue');
    const release = desk.hold(PUT);
    await saveButton().click();
    await link('Release tracking').click();
    await question().getByRole('button', { name: 'Leave' }).click();
    await expect.element(testId('settings-tracking')).toBeVisible();
    desk.down(PUT);

    release();

    await barSays('Not saved. The desk does not answer.');
    expect(barButton('Try again').query()).toBeNull();
  });
});

function categoryAt(index: number): 'open' | 'active' | 'done' {
  if (index < 8) return 'open';
  return index < 20 ? 'active' : 'done';
}

describe('Settings › Workflow, other workflows', () => {
  test('holds 25 statuses, folds the moves and does not scroll sideways', async () => {
    const statuses = Array.from({ length: 25 }, (_, index) =>
      statusOf(`s${index}`, `A status with a long name ${index}`, index, {
        isInitial: index === 0,
        category: categoryAt(index),
      }),
    );
    await open({ workflow: workflowFrom(statuses, ['s0>s1']), statusTickets: {} });

    await expect.element(panelText()).toHaveTextContent('25 statuses.');
    await expect.element(testId('workflow-moves-per-status')).toBeVisible();
    await settled();
    expect(sideways()).toEqual([]);
  });

  test('has 1 status in every place and walks a status through them', async () => {
    const one = workflowFrom(
      [
        statusOf('waiting', 'Waiting', 0, { category: 'open', isInitial: true }),
        statusOf('work', 'Work', 1),
        statusOf('way', 'Way', 2, { lifecycleRole: 'fix_merged' }),
        statusOf('done', 'Done', 3, { category: 'done' }),
        statusOf('archive', 'Archive', 4, { category: 'done', boardVisibility: 'archive' }),
      ],
      ['waiting>work'],
    );
    await open({ workflow: one, statusTickets: {}, environments: {} });
    expect([placed('waiting'), placed('work'), placed('way'), placed('done'), placed('archive')]).toEqual([
      ['waiting'],
      ['work'],
      ['way'],
      ['done'],
      ['archive'],
    ]);

    handle('work').focus();
    await userEvent.keyboard('{ArrowUp}');
    await expect.poll(() => placed('waiting')).toEqual(['waiting', 'work']);
    await expect.element(testId('workflow-statuses')).toHaveTextContent('No status');
    await userEvent.keyboard('{ArrowDown}');
    await expect.poll(() => placed('work')).toEqual(['work']);
    expect(saveButton().query()).toBeNull();
  });

  test('works without any release role', async () => {
    const bare = workflowFrom(
      [
        statusOf('todo', 'To do', 0, { category: 'open', isInitial: true }),
        statusOf('doing', 'Doing', 1),
        statusOf('done', 'Done', 2, { category: 'done' }),
      ],
      ['todo>doing', 'doing>done'],
    );
    const desk = await open({ workflow: bare, statusTickets: {}, environments: {} });
    await openRow('done');
    await expect.element(testId('workflow-closes')).toHaveTextContent('its fix is merged');

    await choose('workflow-status-place', 'In work');
    await expect.poll(() => placed('work')).toEqual(['doing', 'done']);
    await save();

    expect(statusSent(desk, 'done')).toMatchObject({ category: 'active', lifecycleRole: null });
  });
});

describe('Settings › Workflow, what a move or a key does', () => {
  test('a meaning a status cannot keep in its new place is dropped, and said before saving', async () => {
    const desk = await open({ statusTickets: {} });
    await openRow('archived');
    await choose('workflow-status-meaning', 'When the fix is live');
    await expect.element(effects()).toHaveTextContent('A live fix brings tickets to Archived.');
    await choose('workflow-status-place', 'Done');
    await expect.element(effects()).not.toHaveTextContent('live fix');

    await openRow('in-review');
    await choose('workflow-status-place', 'Done');

    await expect.element(effects()).toHaveTextContent('An open pull request moves no ticket any more.');
    await save();
    expect(statusSent(desk, 'in-review')).toMatchObject({ category: 'done', lifecycleRole: null });
  });

  test('numbers the key of a name whose key another status has', async () => {
    const desk = await open({ workflow: renamed(DESK_WORKFLOW, 'backlog', 'Inbox') });
    await addIn('Waiting');

    await nameField().fill('Backlog');
    await save();

    expect(statusSent(desk, 'backlog-2')).toMatchObject({ name: 'Backlog' });
  });

  test('asks before the keyboard leads away from changes', async () => {
    const desk = await open();
    await openRow('ready');
    await nameField().fill('Queue');
    toggle('ready').focus();

    await userEvent.keyboard('gb');

    await question().getByRole('button', { name: 'Stay' }).click();
    expect(desk.path()).toBe(PATH);
  });
});

describe('Settings › Workflow, keyboard only', () => {
  test('adds, names, moves and saves a status without a mouse', async () => {
    const desk = await open();
    testId('workflow-add').element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(entry('Waiting')).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(entry('In work')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.element(nameField()).toHaveFocus();
    await userEvent.keyboard('Testing');

    const added = document.querySelector<HTMLElement>('[data-status^="new:"] [data-testid="workflow-status-handle"]');
    added?.focus();
    await userEvent.keyboard('{ArrowUp}');
    await expect.element(testId('workflow-order-announcement')).toHaveTextContent('Testing is 2 of 3 in In work.');
    saveButton().element().focus();
    await userEvent.keyboard('{Enter}');

    await barSays('Workflow saved.');
    expect(statusSent(desk, 'testing')).toMatchObject({ category: 'active' });
  });
});

describe('Settings › Workflow, at every width', () => {
  test('shows the table at 1024 px without sideways scroll', async () => {
    await page.viewport(1024, 768);
    await open();

    await expect.element(testId('workflow-matrix')).toBeVisible();
    await settled();
    expect(sideways()).toEqual([]);
  });

  test.each([390, 820, 1440])('has no finding and no sideways scroll at %d pixels, in both themes', async (width) => {
    await page.viewport(width, 2400);
    const desk = await open();
    const check = async () => {
      await settled();
      await expect.poll(sideways).toEqual([]);
      window.scrollTo(0, 0);
      await inBothModes();
    };
    await openRow('closed');
    await check();
    await nameField().fill('Done');
    await choose('workflow-status-place', 'In work');
    await check();
    theirs(desk, (workflow) => renamed(workflow, 'ready', 'Queue'));
    await saveButton().click();
    await expect.element(testId('workflow-conflict')).toBeVisible();
    await check();
    await button('Discard mine').click();
    await openRow('ready');
    await testId('workflow-status-remove').click();
    await expect.element(page.getByRole('dialog')).toBeVisible();
    await check();
  });
});
