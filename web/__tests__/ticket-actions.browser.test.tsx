import { MODES } from '@web/theme/neutrals.ts';
import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { cleanup } from 'vitest-browser-react';
import { findingsWithin, inBothModes, settled, sideways } from './axe-checks.ts';
import {
  changeOf,
  errorTicket,
  type FakeTicket,
  openPages,
  type PagesDesk,
  type PagesState,
  projectOf,
  ticketOf,
  workflowOf,
} from './pages-desk.tsx';
import { barSays, barText } from './settings-desk-parts.ts';

const testId = (id: string) => page.getByTestId(id);
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const word = (what: string) => button(new RegExp(`, change ${what}$`));
const item = (name: string) => page.getByRole('menuitem', { name, exact: true });
const pick = (name: string) => page.getByRole('menuitemradio', { name, exact: true });
const tick = (name: string) => page.getByRole('menuitemcheckbox', { name, exact: true });
const sent = (desk: PagesDesk, method: string, part: string) => desk.written(method, `/api/tickets/DESK-1/${part}`);
const patched = (desk: PagesDesk) => desk.written('PATCH', '/api/tickets/DESK-1');

const NAMES = [
  ['backlog', 'Backlog'],
  ['ready', 'Ready'],
  ['in-progress', 'In progress'],
  ['in-review', 'In review'],
  ['done', 'Done'],
  ['archived', 'Archived'],
] as const;

function workflow(roles: Readonly<Record<string, string>> = {}) {
  const base = workflowOf(NAMES);
  return {
    ...base,
    statuses: base.statuses.map((status) => ({
      ...status,
      category: status.key === 'done' || status.key === 'archived' ? 'done' : 'open',
      boardVisibility: status.key === 'archived' ? 'archive' : 'column',
      lifecycleRole: roles[status.key] ?? null,
    })),
    transitions: [
      ...base.transitions,
      { id: 'done-archived', from: 'done', to: 'archived', name: 'Archive' },
      { id: 'archived-done', from: 'archived', to: 'done', name: 'Bring back' },
    ],
  };
}

function at(key: string) {
  const name = NAMES.find(([found]) => found === key)?.[1] ?? key;
  const category = key === 'done' || key === 'archived' ? 'done' : 'open';
  return { key, name, category, color: '#64748b' };
}

const failure = (number: number, fields: Record<string, unknown> = {}) =>
  errorTicket(number, 'ready', { status: at('ready'), fingerprintRef: `ed-${String(number).repeat(16)}`, ...fields });

const task = (number: number, fields: Record<string, unknown> = {}) =>
  ticketOf(number, 'backlog', `Write the notes of ${number}`, { status: at('backlog'), source: 'desk', ...fields });

const PROJECTS = [projectOf('DESK', 'Default'), projectOf('KIOSK', 'Kiosk app')];

function others(): FakeTicket[] {
  return [
    failure(2, { title: 'export: TimeoutError in writeReport' }),
    failure(3, { title: 'login: token refresh fails' }),
  ];
}

function open(first: FakeTicket = failure(1), options: Partial<PagesState> = {}, rest: FakeTicket[] = others()) {
  return openPages('/tickets/DESK-1', {
    tickets: [first, ...rest],
    workflow: workflow(),
    projects: PROJECTS,
    ...options,
  });
}

function ticketNow(desk: PagesDesk, key = 'DESK-1'): FakeTicket {
  const found = desk.state.tickets.find((ticket) => ticket.key === key);
  if (found === undefined) throw new Error(`no ${key}`);
  return found;
}

function meanwhile(desk: PagesDesk, fields: Record<string, unknown>): void {
  const found = ticketNow(desk);
  desk.state.tickets[desk.state.tickets.indexOf(found)] = { ...found, ...fields };
}

async function menu(...path: string[]): Promise<void> {
  await testId('ticket-menu').click();
  for (const name of path.slice(0, -1)) await item(name).click();
  const last = path.at(-1);
  if (last !== undefined) await item(last).or(pick(last)).or(tick(last)).click();
}

async function quiet(): Promise<void> {
  await settled();
  expect(sideways()).toEqual([]);
  await inBothModes();
}

const HINTED = 'label-content-name-mismatch div[aria-labelledby';

async function quietMenu(): Promise<void> {
  await settled();
  const menu = page.getByRole('menu').last().element();
  expect(menu.scrollWidth).toBeLessThanOrEqual(menu.clientWidth);
  for (const mode of MODES) {
    applyTheme(mode);
    const found = await findingsWithin(menu);
    expect(
      found.filter((finding) => !finding.startsWith(HINTED)),
      mode,
    ).toEqual([]);
  }
}

beforeEach(async () => {
  window.localStorage.clear();
  document.documentElement.lang = 'en';
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('the status word', () => {
  test('moves at once, says so, and takes the move back', async () => {
    const desk = await open();

    await word('the status').click();
    expect(item('Done').query()).not.toBeNull();
    await item('In progress').click();

    await expect.element(testId('ticket-facts')).toHaveTextContent('In progress, S1, P1.');
    await barSays('DESK-1 moved to In progress.');
    await expect.element(word('the status')).toHaveFocus();
    expect(sent(desk, 'POST', 'status')).toEqual([{ status: 'in-progress', force: false }]);
    await button('Undo').click();

    await barSays('DESK-1 is back in Ready.');
    await expect.element(testId('ticket-facts')).toHaveTextContent('Ready, S1, P1.');
    expect(sent(desk, 'POST', 'status').at(-1)).toEqual({ status: 'ready', force: true, takeBack: true });
  });

  test('keeps the move of somebody else when its own is taken back too late', async () => {
    const desk = await open();
    await word('the status').click();
    await item('In progress').click();
    await barSays('DESK-1 moved to In progress.');

    meanwhile(desk, {
      status: at('in-review'),
      history: [changeOf('h-bob', 'status', 'in-progress', 'in-review', 'u-bob')],
    });
    await button('Undo').click();

    await barSays('Bob was faster. It stays as it is.');
    expect(sent(desk, 'POST', 'status')).toHaveLength(1);
  });

  test('says who moved it first, and Undo goes back to the status it really came from', async () => {
    const desk = await open();
    await expect.element(testId('ticket-facts')).toHaveTextContent('Ready');
    desk.state.workflow = {
      ...desk.state.workflow,
      transitions: [
        ...desk.state.workflow.transitions,
        { id: 'backlog-in-progress', from: 'backlog', to: 'in-progress', name: 'Start' },
      ],
    };
    await word('the status').click();
    await expect.element(item('In progress')).toBeVisible();
    meanwhile(desk, {
      status: at('backlog'),
      history: [changeOf('h-bob', 'status', 'ready', 'backlog', 'u-bob')],
    });
    await item('In progress').click();

    await barSays('Bob was faster. DESK-1 moved to In progress.');
    await button('Undo').click();

    await barSays('DESK-1 is back in Backlog.');
    expect(sent(desk, 'POST', 'status').at(-1)).toMatchObject({ status: 'backlog' });
  });

  const ownMove = (via: 'ui' | 'mcp') => ({
    status: at('backlog'),
    history: [
      {
        ...changeOf('h-dana', 'status', 'in-progress', 'ready', 'u-dana'),
        via: 'mcp',
        createdAt: '2026-11-24T08:00:00Z',
      },
      { ...changeOf('h-me', 'status', 'ready', 'backlog', 'u-alice'), via },
    ],
  });
  const fromBacklog = (desk: PagesDesk) => {
    desk.state.workflow = {
      ...desk.state.workflow,
      transitions: [
        ...desk.state.workflow.transitions,
        { id: 'backlog-in-progress', from: 'backlog', to: 'in-progress', name: 'Start' },
      ],
    };
  };

  test('says nothing of a faster one where the reader moved it in another tab', async () => {
    const desk = await open();
    await expect.element(testId('ticket-facts')).toHaveTextContent('Ready');
    fromBacklog(desk);
    await word('the status').click();
    await expect.element(item('In progress')).toBeVisible();
    meanwhile(desk, ownMove('ui'));

    await item('In progress').click();

    await barSays('DESK-1 moved to In progress.');
    expect(barText()).not.toContain('faster');
  });

  test('says that the reader’s own AI client was faster', async () => {
    const desk = await open();
    await expect.element(testId('ticket-facts')).toHaveTextContent('Ready');
    fromBacklog(desk);
    await word('the status').click();
    await expect.element(item('In progress')).toBeVisible();
    meanwhile(desk, ownMove('mcp'));

    await item('In progress').click();

    await barSays('Your AI was faster. DESK-1 moved to In progress.');
  });

  test('says somebody where nobody knows who was faster', async () => {
    const desk = await open();
    await expect.element(testId('ticket-facts')).toHaveTextContent('Ready');
    fromBacklog(desk);
    await word('the status').click();
    await expect.element(item('In progress')).toBeVisible();
    meanwhile(desk, { status: at('backlog') });

    await item('In progress').click();

    await barSays('Somebody was faster. DESK-1 moved to In progress.');
  });

  test('refuses a move after the reader’s own one elsewhere without naming anybody', async () => {
    const desk = await open();
    await word('the status').click();
    await expect.element(item('In progress')).toBeVisible();
    meanwhile(desk, ownMove('ui'));

    await item('In progress').click();

    await barSays('Backlog does not lead to In progress.');
    expect(barText()).not.toContain('faster');
  });

  test('refuses a move after the reader’s AI client moved it, and says so', async () => {
    const desk = await open();
    await word('the status').click();
    await expect.element(item('In progress')).toBeVisible();
    meanwhile(desk, ownMove('mcp'));

    await item('In progress').click();

    await barSays('Your AI was faster. Backlog does not lead to In progress.');
  });

  test('keeps a move of the reader from another tab when Undo comes too late, naming nobody', async () => {
    const desk = await open();
    await word('the status').click();
    await item('In progress').click();
    await barSays('DESK-1 moved to In progress.');
    meanwhile(desk, {
      status: at('in-review'),
      history: [changeOf('h-me', 'status', 'in-progress', 'in-review', 'u-alice')],
    });

    await button('Undo').click();

    await barSays('It stays as it is.');
    expect(barText()).not.toContain('faster');
    expect(sent(desk, 'POST', 'status')).toHaveLength(1);
  });

  test('says why a refused move failed and offers what works', async () => {
    const desk = await open();
    await word('the status').click();
    await expect.element(item('In progress')).toBeVisible();
    desk.state.workflow = {
      ...desk.state.workflow,
      transitions: desk.state.workflow.transitions.map((move) =>
        move.from === 'ready' ? { ...move, to: 'backlog' } : move,
      ),
    };
    await item('In progress').click();

    await barSays('Ready does not lead to In progress.');
    await expect.element(testId('ticket-facts')).toHaveTextContent('Ready, S1, P1.');
    await expect.element(button('Backlog')).toBeVisible();
    await button('Move anyway').click();

    await barSays('DESK-1 moved to In progress.');
    expect(sent(desk, 'POST', 'status').at(-1)).toEqual({ status: 'in-progress', force: true });
  });

  test('takes a question away with the ticket it is about', async () => {
    const desk = await open();
    await word('the status').click();
    await item('Done').click();
    await expect.element(button('Move anyway')).toBeVisible();

    await page.getByRole('link', { name: 'Board', exact: true }).click();

    await expect.poll(desk.path).toBe('/board?project=all');
    await expect.poll(() => page.getByRole('alertdialog').query()).toBeNull();
    expect(sent(desk, 'POST', 'status')).toEqual([]);
  });

  test('goes back and offers to try again when the desk fails', async () => {
    const desk = await open(failure(1), { fail: new Set(['move']) });
    await word('the status').click();
    await item('In progress').click();

    await expect.element(testId('ticket-facts')).toHaveTextContent('Ready, S1, P1.');
    await expect.element(page.getByRole('alertdialog')).toHaveTextContent('DESK-1 is not moved.');
    desk.state.fail.clear();
    await button('Try again').click();

    await barSays('DESK-1 moved to In progress.');
    expect(sent(desk, 'POST', 'status')).toHaveLength(2);
  });

  test('lets only an admin go against the workflow', async () => {
    await open(failure(1), { role: 'member' });

    await word('the status').click();

    await expect.element(item('In progress')).toBeVisible();
    expect(page.getByRole('group', { name: 'Against the workflow' }).query()).toBeNull();
    expect(item('Done').query()).toBeNull();
  });

  test('keeps Released for a fix that runs, and says so without asking the desk', async () => {
    const closing = { key: 'production', name: 'Production', statusKey: 'done', isClosing: true, fixed: false };
    const desk = await open(failure(1, { lifecycle: { environments: [closing] } }), {
      workflow: workflow({ done: 'released' }),
    });

    await word('the status').click();
    await item('Done').click();

    await barSays('Production does not run the fix yet.');
    expect(sent(desk, 'POST', 'status')).toEqual([]);
  });

  test('has no list where nothing can be done with it', async () => {
    await open(failure(1, { status: at('archived') }), { role: 'member' });
    await expect.element(testId('ticket-facts')).toHaveTextContent('Archived');
    await expect.element(word('the status')).toBeVisible();

    await button('Bring back').click();

    await barSays('DESK-1 moved to Done.');
  });
});

describe('the buttons beside the prompt', () => {
  test('Archive puts a finished ticket away, and Bring back fetches it', async () => {
    const desk = await open(failure(1, { status: at('done') }));

    await button('Archive').click();

    await barSays('DESK-1 moved to Archived.');
    await expect.element(button('Bring back')).toBeVisible();
    await button('Bring back').click();
    await barSays('DESK-1 moved to Done.');
    expect(sent(desk, 'POST', 'status')).toEqual([
      { status: 'archived', force: false },
      { status: 'done', force: false },
    ]);
  });

  test('Take it puts you on a ticket nobody has, and Step back takes you off', async () => {
    const desk = await open();

    await button('Take it').click();

    await barSays('You have DESK-1.');
    await expect.element(testId('ticket-facts')).toHaveTextContent('You are on it.');
    expect(sent(desk, 'PUT', 'assignees')).toEqual([{ add: ['id:u-alice'], remove: [] }]);
    await expect.element(testId('ticket-menu')).toHaveFocus();
    await menu('Step back');

    await barSays('DESK-1 is not yours.');
    await expect.element(testId('ticket-facts')).toHaveTextContent('Nobody is on it.');
    expect(sent(desk, 'PUT', 'assignees').at(-1)).toEqual({ add: [], remove: ['u-alice'] });
  });

  test('Take it adds the reader and leaves who came in at the same moment', async () => {
    const desk = await open();
    await expect.element(button('Take it')).toBeVisible();
    desk.state.hang.add('people');
    await button('Take it').click();
    await expect.poll(() => sent(desk, 'PUT', 'assignees')).toHaveLength(1);

    meanwhile(desk, { assignees: [{ id: 'u-bob', handle: 'bob' }] });
    desk.release();

    await barSays('You have DESK-1.');
    expect(
      ticketNow(desk)
        .assignees.map((person) => person.id)
        .sort(),
    ).toEqual(['u-alice', 'u-bob']);
    meanwhile(desk, {
      assignees: [...ticketNow(desk).assignees, { id: 'u-dana', handle: 'dana' }],
    });
    await button('Undo').click();

    await barSays('DESK-1 is not yours.');
    expect(
      ticketNow(desk)
        .assignees.map((person) => person.id)
        .sort(),
    ).toEqual(['u-bob', 'u-dana']);
    expect(sent(desk, 'PUT', 'assignees').at(-1)).toEqual({ add: [], remove: ['u-alice'] });
  });

  test('what was done stands in the story at once', async () => {
    const desk = await open();
    await expect.element(button('Take it')).toBeVisible();
    meanwhile(desk, { history: [changeOf('h-me', 'assignees', null, 'alice', 'u-alice')] });

    await button('Take it').click();

    await expect.element(testId('story')).toHaveTextContent('You changed who leads it');
  });

  test('Take it is not offered on a blocked ticket', async () => {
    const blocker = failure(2);
    const blocked = failure(1, {
      blockedBy: [blocker.key],
      relations: {
        parent: null,
        subTickets: [],
        openSubTicketCount: 0,
        blockedBy: [{ key: blocker.key, title: blocker.title, status: blocker.status }],
        blocks: [],
      },
    });
    await open(blocked, {}, [blocker]);

    await expect.element(testId('next-step')).toHaveTextContent('Blocked by DESK-2');
    expect(button('Take it').query()).toBeNull();
  });
});

describe('severity and priority', () => {
  test('an error says its severity, and a choice can be taken back', async () => {
    const desk = await open();

    await word('the severity').click();
    await expect.element(pick('S2')).toHaveAccessibleDescription('An important part fails');
    await pick('S2').click();

    await barSays('DESK-1 is S2.');
    await expect.element(testId('ticket-facts')).toHaveTextContent('Ready, S2, P1.');
    await expect.element(word('the severity')).toHaveFocus();
    expect(patched(desk)).toEqual([{ severity: 'S2' }]);
    await button('Undo').click();

    await expect.element(testId('ticket-facts')).toHaveTextContent('Ready, S1, P1.');
    expect(patched(desk)).toEqual([{ severity: 'S2' }, { severity: 'S1' }]);
  });

  test('taking a level back keeps what somebody else changed meanwhile', async () => {
    const desk = await open();
    await word('the severity').click();
    await pick('S3').click();
    await barSays('DESK-1 is S3.');

    meanwhile(desk, { priority: 'P4' });
    await button('Undo').click();

    await expect.element(testId('ticket-facts')).toHaveTextContent('Ready, S1, P4.');
  });

  test('taking a level back says who changed it meanwhile', async () => {
    const desk = await open();
    await word('the severity').click();
    await pick('S3').click();
    await barSays('DESK-1 is S3.');

    meanwhile(desk, { severity: 'S4', history: [changeOf('h-bob', 'severity', 'S3', 'S4', 'u-bob')] });
    await button('Undo').click();

    await barSays('Bob was faster. It stays as it is.');
    expect(patched(desk)).toEqual([{ severity: 'S3' }]);
  });

  test('a task shows neither until set, and the menu sets and clears them', async () => {
    const desk = await open(task(1));
    await expect.element(testId('ticket-facts')).toHaveTextContent('Backlog.');
    expect(word('the severity').query()).toBeNull();

    await menu('Severity', 'S3');
    await barSays('DESK-1 is S3.');
    await expect.element(word('the severity')).toBeVisible();
    await menu('Priority', 'P2');
    await barSays('DESK-1 is P2.');
    await word('the priority').click();
    await pick('No priority').click();

    await barSays('DESK-1 has no priority.');
    expect(patched(desk)).toEqual([{ severity: 'S3' }, { priority: 'P2' }, { priority: null }]);
    await menu();
    expect(item('Severity').query()).toBeNull();
  });
});

describe('the people on a ticket', () => {
  test('are ticked in a list that stays open, saved once when it closes', async () => {
    const desk = await open();

    await word('who is on it').click();
    await tick('Bob Miller').click();
    await tick('You').click();
    expect(sent(desk, 'PUT', 'assignees')).toEqual([]);
    await userEvent.keyboard('{Escape}');

    await barSays('DESK-1 is with Bob and you.');
    await expect.element(testId('ticket-facts')).toHaveTextContent('You and Bob are on it.');
    expect(sent(desk, 'PUT', 'assignees')).toEqual([{ add: ['id:u-bob', 'id:u-alice'], remove: [] }]);
    await expect.element(word('who is on it')).toHaveFocus();
    await button('Undo').click();

    await expect.element(testId('ticket-facts')).toHaveTextContent('Nobody is on it.');
    expect(sent(desk, 'PUT', 'assignees').at(-1)).toEqual({ add: [], remove: ['u-bob', 'u-alice'] });
  });

  test('keep what somebody else added while the list was open', async () => {
    const desk = await open();
    await word('who is on it').click();
    await tick('You').click();

    meanwhile(desk, { assignees: [{ id: 'u-bob', handle: 'bob' }] });
    await userEvent.keyboard('{Escape}');

    await expect.element(testId('ticket-facts')).toHaveTextContent('You and Bob are on it.');
    expect(sent(desk, 'PUT', 'assignees')).toEqual([{ add: ['id:u-alice'], remove: [] }]);
  });

  test('can take off somebody removed from the desk', async () => {
    const desk = await open(failure(1, { assignees: [{ id: 'u-gone', handle: 'gone' }] }));

    await word('who is on it').click();
    await expect.element(tick('gone')).toHaveAccessibleDescription('Removed from the desk');
    await tick('gone').click();
    await userEvent.keyboard('{Escape}');

    await expect.element(testId('ticket-facts')).toHaveTextContent('Nobody is on it.');
    expect(sent(desk, 'PUT', 'assignees')).toEqual([{ add: [], remove: ['u-gone'] }]);
  });

  test('send nothing when the list closes unchanged', async () => {
    const desk = await open();

    await word('who is on it').click();
    await tick('You').click();
    await tick('You').click();
    await userEvent.keyboard('{Escape}');

    expect(sent(desk, 'PUT', 'assignees')).toEqual([]);
  });
});

describe('parent and blockers', () => {
  const related = (fields: Record<string, unknown>) =>
    failure(1, {
      relations: { parent: null, subTickets: [], openSubTicketCount: 0, blockedBy: [], blocks: [], ...fields },
    });
  const peer = (ticket: FakeTicket) => ({ key: ticket.key, title: ticket.title, status: ticket.status });

  test('a parent is opened or taken out from its word, and put back', async () => {
    const parent = task(4);
    const desk = await open(related({ parent: peer(parent) }), {}, [parent]);

    await word('the parent').click();
    await expect.element(item('Open DESK-4')).toBeVisible();
    await item('Take it out').click();

    await barSays('DESK-1 stands alone.');
    expect(sent(desk, 'DELETE', 'relations/parent/DESK-4')).toHaveLength(1);
    await button('Undo').click();

    await expect.element(testId('ticket-facts')).toHaveTextContent('Part of DESK-4.');
    expect(sent(desk, 'PUT', 'relations/parent/DESK-4')).toEqual([{ replace: true }]);
  });

  test('a blocker stops blocking from its word', async () => {
    const blocker = task(4);
    const desk = await open(related({ blockedBy: [peer(blocker)] }), {}, [blocker]);

    await word('the blocker').click();
    await item('Take it out').click();

    await barSays('DESK-4 does not block it any more.');
    expect(sent(desk, 'DELETE', 'relations/blocked_by/DESK-4')).toHaveLength(1);
    desk.state.hang.add('relation');
    await button('Undo').click();

    await expect.element(testId('ticket-facts')).toHaveTextContent('Blocked by DESK-4.');
    desk.release();
    await barSays('DESK-1 is blocked by DESK-4.');
  });

  test('a new parent from the search replaces the old one in one step', async () => {
    const [old, next] = [task(4), task(5)];
    const desk = await open(related({ parent: peer(old) }), {}, [old, task(6), next]);
    const searches = () => desk.calls.filter((call) => call.path.endsWith('/link-candidates'));

    await menu('Link to a ticket', 'Part of…');
    await expect.element(testId('link-search')).toHaveFocus();
    await expect.element(testId('link-search')).toHaveAttribute('placeholder', 'Which ticket is this a part of?');
    await expect.element(testId('link-search')).toHaveAccessibleName('Which ticket is this a part of?');
    expect(getComputedStyle(testId('link-search').element()).fontSize).toBe('23px');
    await expect.element(page.getByRole('listbox', { name: 'Answers' })).toBeVisible();
    await expect.element(page.getByRole('group', { name: 'Tickets' })).toBeVisible();
    await expect.element(testId('link-candidate-DESK-6')).toBeVisible();
    expect(testId('link-candidate-DESK-4').query()).toBeNull();
    desk.state.hang.add('candidates');
    await testId('link-search').fill('notes of 5');
    await userEvent.keyboard('{Enter}');
    await expect.poll(searches).toHaveLength(2);
    await userEvent.keyboard('{Enter}');
    expect(desk.calls.filter((call) => call.method === 'PUT')).toEqual([]);
    desk.release();
    await expect.element(testId('link-candidate-DESK-5')).toHaveTextContent('DESK-5, Backlog');
    await userEvent.keyboard('{Enter}');

    await barSays('DESK-1 is a part of DESK-5.');
    await expect.element(testId('ticket-facts')).toHaveTextContent('Part of DESK-5.');
    expect(sent(desk, 'PUT', 'relations/parent/DESK-5')).toEqual([{ replace: true }]);
    await expect.element(testId('ticket-menu')).toHaveFocus();
    await button('Undo').click();
    await expect.element(testId('ticket-facts')).toHaveTextContent('Part of DESK-4.');
  });

  test('a refused relation says why and changes nothing', async () => {
    const desk = await open(related({}), { refusal: { status: 409, error: 'relation_cycle' } });

    await menu('Link to a ticket', 'Blocked by…');
    await testId('link-candidate-DESK-2').click();

    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent('DESK-1 is not changed. That would make a circle. Nothing was added.');
    expect(testId('ticket-facts').element().textContent).not.toContain('Blocked by');
    expect(sent(desk, 'PUT', 'relations/blocked_by/DESK-2')).toHaveLength(1);
  });

  test('says so when the search finds nothing or fails', async () => {
    const desk = await open(related({}), { fail: new Set(['candidates']) });

    await menu('Link to a ticket', 'Blocked by…');
    await expect.element(testId('link-search-error')).toBeVisible();
    desk.state.fail.clear();
    await testId('link-search').fill('nothing like it');

    await expect.element(testId('link-nothing')).toHaveTextContent('Nothing has these words.');
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => testId('link-dialog').query()).toBeNull();
    await expect.element(testId('ticket-menu')).toHaveFocus();
  });
});

describe('the same failure', () => {
  test('names what will happen, groups on a yes, and is taken back', async () => {
    const desk = await open(failure(1), {}, [failure(2), failure(3, { canonicalKey: 'DESK-1' })]);

    await menu('Link to a ticket', 'Same failure as…');
    await testId('link-candidate-DESK-2').click();

    await barSays('DESK-1 goes under DESK-2, and DESK-3 with it.');
    expect(sent(desk, 'PUT', 'group')).toEqual([]);
    await button('Group them').click();

    await barSays('DESK-1 is grouped under DESK-2.');
    await expect.element(testId('next-step')).toHaveTextContent('Same failure as DESK-2.');
    expect(sent(desk, 'PUT', 'group')).toEqual([{ under: 'DESK-2' }]);
    await button('Undo').click();

    await barSays('DESK-1 stands alone again.');
    expect(sent(desk, 'DELETE', 'group')).toHaveLength(1);
  });

  test('a grouped ticket offers to open the other and to leave the group', async () => {
    const desk = await open(failure(1, { canonicalKey: 'DESK-2' }));

    await expect.element(page.getByRole('link', { name: 'Open DESK-2' })).toBeVisible();
    await button('Take it out').click();

    await barSays('DESK-1 stands alone again.');
    expect(sent(desk, 'DELETE', 'group')).toHaveLength(1);
    await expect.element(testId('ticket-menu')).toHaveFocus();
  });

  test('a ticket under this one is taken out from its list', async () => {
    const desk = await open(failure(1), {}, [failure(2, { canonicalKey: 'DESK-1' })]);

    await button('1 ticket has the same failure').click();
    await button('Take it out: DESK-2').click();

    await barSays('DESK-2 stands alone again.');
    expect(desk.written('DELETE', '/api/tickets/DESK-2/group')).toHaveLength(1);
    await button('Undo').click();

    await barSays('DESK-2 is grouped under DESK-1.');
    expect(desk.written('PUT', '/api/tickets/DESK-2/group')).toEqual([{ under: 'DESK-1' }]);
  });

  test('says who was faster when somebody else took it out first', async () => {
    await open(failure(1, { canonicalKey: 'DESK-2' }), { refusal: { status: 409, error: 'not_grouped' } });

    await button('Take it out').click();

    await barSays('Somebody was faster. DESK-1 stands alone again.');
  });

  test('says who was faster when somebody else grouped it first', async () => {
    await open(failure(1), { refusal: { status: 409, error: 'already_grouped', under: 'DESK-3' } });

    await menu('Link to a ticket', 'Same failure as…');
    await testId('link-candidate-DESK-2').click();
    await button('Group them').click();

    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent('Somebody was faster. DESK-1 is under DESK-3 already.');
  });
});

describe('muting', () => {
  test('happens in one step, says what it does, and is taken back', async () => {
    const desk = await open();

    await testId('ticket-menu').click();
    await expect.element(item('Mute')).toHaveAccessibleDescription('It still counts, but stays quiet');
    await item('Mute').click();

    await barSays('Muted. Once closed, it stays closed.');
    await expect.element(testId('next-step')).toHaveTextContent('Muted.');
    expect(sent(desk, 'PUT', 'mute')).toEqual([{ muted: true }]);
    await expect.element(testId('ticket-menu')).toHaveFocus();
    await button('Undo').click();

    await barSays('DESK-1 is not muted.');
    expect(sent(desk, 'PUT', 'mute')).toEqual([{ muted: true }, { muted: false }]);
  });

  test('a muted ticket offers Unmute as a button and in the menu', async () => {
    const desk = await open(failure(1, { muted: true }));

    await expect.element(button('Unmute')).toBeVisible();
    await menu('Unmute');

    await barSays('DESK-1 is not muted.');
    expect(sent(desk, 'PUT', 'mute')).toEqual([{ muted: false }]);
  });

  test('a refused mute goes back and says why', async () => {
    await open(failure(1), { refusal: { status: 409, error: 'ticket_has_no_fingerprint' } });

    await menu('Mute');

    await expect
      .element(page.getByRole('alert'))
      .toHaveTextContent('DESK-1 is not muted. There is no error behind it.');
    expect(testId('next-step').query()?.textContent ?? '').not.toContain('Muted');
  });
});

describe('the menu', () => {
  const entries = async () => {
    await testId('ticket-menu').click();
    await expect.element(item('Rename')).toBeVisible();
    return [...document.querySelectorAll('[role="menu"] [role^="menuitem"]')].map((entry) =>
      (entry.querySelector('[id$="-name"]') ?? entry).textContent?.trim(),
    );
  };

  test('holds each entry only where it works', async () => {
    await open();

    await expect
      .poll(entries)
      .toEqual([
        'Take it',
        'Rename',
        'Priority',
        'Labels',
        'Link to a ticket',
        'Follow its release',
        'Move to another project',
        'Ask the AI agent again',
        'Mute',
        'Ignore errors like this…',
      ]);
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => page.getByRole('menu').query()).toBeNull();
    await expect.element(testId('ticket-menu')).toHaveFocus();
  });

  test('offers a member no ignore rule, and a task nothing of errors', async () => {
    await open(task(1), { role: 'member' });

    await expect
      .poll(entries)
      .toEqual([
        'Take it',
        'Rename',
        'Severity',
        'Priority',
        'Labels',
        'Link to a ticket',
        'Follow its release',
        'Move to another project',
      ]);
    await item('Link to a ticket').click();
    expect(item('Same failure as…').query()).toBeNull();
  });

  test('offers a finished ticket no blocker and no AI agent', async () => {
    await open(failure(1, { status: at('done'), assignees: [{ id: 'u-alice', handle: 'alice' }] }));

    await expect.poll(entries).toContain('Step back');
    expect(item('Ask the AI agent again').query()).toBeNull();
    await item('Link to a ticket').click();
    await expect.element(item('Part of…')).toBeVisible();
    expect(item('Blocked by…').query()).toBeNull();
  });

  test('leads an admin to the ignore rule filled in from this error', async () => {
    const desk = await open();

    await menu('Ignore errors like this…');

    await expect.poll(desk.path).toContain('?ticket=DESK-1');
    await expect.poll(desk.path).toContain('/settings/projects/DESK/ignored');
  });
});

describe('labels', () => {
  test('are ticked from those of the project, and a new one is written', async () => {
    const desk = await open(failure(1, { labels: ['cart'], projectLabels: ['cart', 'release'] }));

    await menu('Labels', 'release');

    await barSays('Labels changed.');
    expect(sent(desk, 'PUT', 'labels')).toEqual([{ add: ['release'], remove: [] }]);
    await expect.element(tick('release')).toHaveAttribute('aria-checked', 'true');
    await userEvent.keyboard('{Escape}{Escape}');
    await menu('Labels', 'New label…');
    await testId('label-input').fill('voucher');
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => sent(desk, 'PUT', 'labels').at(-1)).toEqual({ add: ['voucher'], remove: [] });
    await button('Undo').click();
    await expect.poll(() => sent(desk, 'PUT', 'labels').at(-1)).toEqual({ add: [], remove: ['voucher'] });
    expect(patched(desk)).toEqual([]);
  });

  test('keep a label that somebody else added at the same moment', async () => {
    const desk = await open(failure(1, { labels: ['cart'], projectLabels: ['cart', 'release'] }));
    await expect.element(testId('ticket-menu')).toBeVisible();
    desk.state.hang.add('patch');
    await menu('Labels', 'release');
    await expect.poll(() => sent(desk, 'PUT', 'labels')).toHaveLength(1);

    meanwhile(desk, { labels: ['cart', 'urgent'] });
    desk.release();

    await barSays('Labels changed.');
    expect(ticketNow(desk).labels).toEqual(['cart', 'release', 'urgent']);
  });
});

describe('following the release', () => {
  test('asks before never following a ticket that waits for its release', async () => {
    const waiting = failure(1, { status: at('in-review'), releaseTracked: { tracked: true, by: 'default' } });
    const desk = await open(waiting, { workflow: workflow({ 'in-review': 'fix_merged' }) });

    await menu('Follow its release', 'Never');
    await barSays('The desk then closes DESK-1.');
    await button('Leave it').click();
    expect(patched(desk)).toEqual([]);
    await menu('Follow its release', 'Never');
    await button('Close it').click();

    await expect.poll(() => patched(desk)).toEqual([{ releaseTracking: 'untracked' }]);
  });

  test('changes at once where nothing closes', async () => {
    const desk = await open();

    await menu('Follow its release', 'Always');

    await barSays('Its release is followed.');
    expect(patched(desk)).toEqual([{ releaseTracking: 'tracked' }]);
    await button('Undo').click();
    await expect.poll(() => patched(desk).at(-1)).toEqual({ releaseTracking: 'auto' });
  });
});

describe('moving to another project', () => {
  test('moves at once where nothing else changes, and moves back', async () => {
    const desk = await open();

    await menu('Move to another project', 'Kiosk app');

    await barSays('DESK-1 is in Kiosk app now. The key stays.');
    expect(patched(desk)).toEqual([{ project: 'KIOSK' }]);
    await button('Undo').click();
    await expect.poll(() => patched(desk).at(-1)).toEqual({ project: 'DESK' });
  });

  test('asks first when the move changes something else', async () => {
    const desk = await open(failure(1), {
      projectMove: { to: { key: 'done', name: 'Done' }, reason: 'none_deploys', recorded: [] },
    });

    await menu('Move to another project', 'Kiosk app');
    await barSays('In Kiosk app it closes. Nothing there runs its fix.');
    await button('Leave it').click();
    expect(patched(desk)).toEqual([]);
    await menu('Move to another project', 'Kiosk app');
    await button('Move it').click();

    await barSays('DESK-1 is in Kiosk app now. The key stays.');
    expect(button('Undo').query()).toBeNull();
  });
});

describe('asking the AI agent', () => {
  test('says the cost first, and the story says that it reads', async () => {
    const desk = await open();

    await menu('Ask the AI agent again');
    await barSays("A run costs money and uses today's limit.");
    expect(sent(desk, 'POST', 'retriage')).toEqual([]);
    await button('Ask the AI agent').click();

    await expect.element(testId('story-reading')).toBeVisible();
    expect(sent(desk, 'POST', 'retriage')).toHaveLength(1);
    await testId('ticket-menu').click();
    expect(item('Ask the AI agent again').query()).toBeNull();
  });

  test('a run that goes on when the page opens stands in the story, and none is offered', async () => {
    await open(failure(1), { analysis: { running: true, cannotStart: null, lastProblem: null } });

    await expect.element(testId('story-reading')).toBeVisible();
    await testId('ticket-menu').click();
    await expect.element(item('Mute')).toBeVisible();
    expect(item('Ask the AI agent again').query()).toBeNull();
  });

  test('says when no run was added, and when the desk refused', async () => {
    const desk = await open();
    await menu('Ask the AI agent again');
    desk.state.analysis = { running: true, cannotStart: null, lastProblem: null };
    await button('Ask the AI agent').click();
    await barSays('The AI agent reads it already.');

    desk.state.analysis = { running: false, cannotStart: null, lastProblem: null };
    await desk.go('/tickets/DESK-2');
    await desk.go('/tickets/DESK-1');
    await menu('Ask the AI agent again');
    desk.state.refusal = { status: 409, error: 'agent_disabled' };
    await button('Ask the AI agent').click();

    await barSays('The AI agent did not start.');
    expect(testId('story-reading').query()).toBeNull();
  });

  test('says why it cannot start, with the settings for an admin', async () => {
    const desk = await open(failure(1), {
      analysis: { running: false, cannotStart: { reason: 'agent_off', message: 'off' }, lastProblem: null },
    });

    await menu('Ask the AI agent again');
    await barSays('The AI agent is off for Default.');
    await button('Open its settings').click();

    await expect.poll(desk.path).toContain('/settings/projects/DESK/agent');
    expect(sent(desk, 'POST', 'retriage')).toEqual([]);
  });
});

describe('renaming', () => {
  const field = () => testId('title-input');

  test('saves with Enter, leaves with Escape, and can be taken back', async () => {
    const desk = await open();

    await menu('Rename');
    await expect.element(field()).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.element(testId('ticket-title')).toHaveFocus();
    await menu('Rename');
    await field().fill('checkout: the sum fails');
    await userEvent.keyboard('{Enter}');

    await expect.element(testId('ticket-title')).toHaveTextContent('checkout: the sum fails');
    await barSays('Title changed.');
    expect(patched(desk)).toEqual([{ title: 'checkout: the sum fails' }]);
    await button('Undo').click();
    await barSays('The old title is back.');
    await expect.element(testId('ticket-title')).toHaveTextContent('checkout: TypeError in sumCart');
  });

  test('starts with the words of the page, and Enter without a change saves nothing', async () => {
    const desk = await open(failure(1, { headline: 'Cannot read the sum of the cart' }));

    await menu('Rename');
    await expect.element(field()).toHaveValue('Cannot read the sum of the cart');
    await userEvent.keyboard('{Enter}');
    await expect.element(testId('ticket-title')).toHaveFocus();
    expect(patched(desk)).toEqual([]);

    await menu('Rename');
    await field().fill('The sum fails');
    await userEvent.keyboard('{Enter}');
    await barSays('Title changed.');
    expect(patched(desk)).toEqual([{ title: 'The sum fails' }]);
  });

  test('says at the field why a title is refused', async () => {
    await open(failure(1), { refuse: new Set(['patch']) });
    await menu('Rename');
    await field().fill('');
    await testId('save-title').click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('It needs a title.');
    await field().fill('password=Tr0ub4dor');
    await testId('save-title').click();

    await expect.element(page.getByRole('alert')).toHaveTextContent('Not saved.');
    await expect.element(field()).toHaveValue('password=Tr0ub4dor');
  });

  test('says who renamed it meanwhile and lets the reader decide', async () => {
    const desk = await open();
    await menu('Rename');
    await field().fill('mine');

    meanwhile(desk, {
      title: 'theirs',
      history: [changeOf('h-bob', 'title', 'checkout: TypeError in sumCart', 'theirs', 'u-bob')],
    });
    await testId('save-title').click();

    await expect.element(testId('renamed-meanwhile')).toHaveTextContent('Bob renamed it to “theirs”.');
    expect(patched(desk)).toEqual([]);
    await button('Save mine').click();
    await expect.poll(() => patched(desk)).toEqual([{ title: 'mine' }]);
  });
});

describe('by keyboard and for a screen reader', () => {
  test('puts the focus on the status word after Undo', async () => {
    await open();
    await expect.element(word('the status')).toBeVisible();
    word('the status').element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(item('In progress')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await barSays('DESK-1 moved to In progress.');
    await expect.element(word('the status')).toHaveFocus();
    await expect.poll(() => page.getByRole('menu').query()).toBeNull();

    button('Undo').element().focus();
    await userEvent.keyboard('{Enter}');

    await barSays('DESK-1 is back in Ready.');
    await expect.element(word('the status')).toHaveFocus();
  });

  test('works the word and the menu, the bar speaks as a status, and focus stays where it was', async () => {
    const desk = await open();
    await expect.element(word('the status')).toBeVisible();

    word('the status').element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(item('In progress')).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => document.querySelector('[data-bar-region] output')?.textContent).toContain('moved to');
    await expect.element(word('the status')).toHaveFocus();

    testId('ticket-menu').element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(item('Take it')).toHaveFocus();
    await userEvent.keyboard('{End}');
    await expect.element(testId('ignore-errors-like-this')).toHaveFocus();
    await userEvent.keyboard('{ArrowUp}');
    await expect.element(item('Mute')).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => document.querySelector('[data-bar-region] output')?.textContent).toContain('Muted.');
    await expect.element(testId('ticket-menu')).toHaveFocus();
    expect(sent(desk, 'PUT', 'mute')).toEqual([{ muted: true }]);
  });
});

describe('a change the desk fails to save', () => {
  const parent = () => ({
    parent: { key: 'DESK-2', title: 'export', status: at('ready') },
    subTickets: [],
    openSubTicketCount: 0,
    blockedBy: [],
    blocks: [],
  });

  test.each([
    {
      what: 'severity',
      area: 'patch' as const,
      act: async () => {
        await word('the severity').click();
        await pick('S2').click();
      },
      kept: 'Ready, S1, P1.',
    },
    { what: 'priority', area: 'patch' as const, act: () => menu('Priority', 'P2'), kept: 'Ready, S1, P1.' },
    { what: 'take', area: 'people' as const, act: () => button('Take it').click(), kept: 'Nobody is on it.' },
    {
      what: 'people',
      area: 'people' as const,
      act: async () => {
        await word('who is on it').click();
        await tick('You').click();
        await userEvent.keyboard('{Escape}');
      },
      kept: 'Nobody is on it.',
    },
    {
      what: 'parent',
      area: 'relation' as const,
      act: async () => {
        await word('the parent').click();
        await item('Take it out').click();
      },
      kept: 'Part of DESK-2.',
    },
  ])('goes back, says so and offers to try again: $what', async ({ area, act, kept }) => {
    const desk = await open(failure(1, { relations: parent() }), { fail: new Set([area]) });

    await act();

    await expect.element(page.getByRole('alertdialog')).toHaveTextContent('DESK-1 is not changed.');
    await expect.element(testId('ticket-facts')).toHaveTextContent(kept);
    desk.state.fail.clear();
    await button('Try again').click();
    await expect.poll(() => testId('ticket-facts').element().textContent).not.toContain(kept);
  });

  test('says that the desk does not answer', async () => {
    const desk = await open(failure(1), { offline: new Set(['patch']) });

    await word('the severity').click();
    await pick('S2').click();

    await expect
      .element(page.getByRole('alertdialog'))
      .toHaveTextContent('DESK-1 is not changed. The desk does not answer.');
    desk.state.offline.clear();
    await button('Try again').click();
    await barSays('DESK-1 is S2.');
  });

  test('keeps a label off and offers to try again', async () => {
    const desk = await open(failure(1, { labels: [], projectLabels: ['release'] }), { fail: new Set(['patch']) });

    await menu('Labels', 'release');

    await expect.element(page.getByRole('alertdialog')).toHaveTextContent('DESK-1 is not changed.');
    desk.state.fail.clear();
    await button('Try again').click();
    await barSays('Labels changed.');
    expect(sent(desk, 'PUT', 'labels').at(-1)).toEqual({ add: ['release'], remove: [] });
  });
});

describe('a slow desk', () => {
  test('shows the change at once and says Saving after a moment', async () => {
    await open(failure(1), { hang: new Set(['patch']) });

    await word('the severity').click();
    await pick('S4').click();

    await expect.element(testId('ticket-facts')).toHaveTextContent('Ready, S4, P1.');
    await barSays('Saving');
  });
});

describe('what a person wrote on an analysed error', () => {
  const guess = () => testId('analysis');
  const beats = () =>
    testId('story-beat')
      .elements()
      .map((line) => line.textContent ?? '');

  test('has a line of its own under their name, and the guess no longer says it', async () => {
    await openPages('/tickets/DESK-1', {
      tickets: [errorTicket(1, 'ready', { summary: 'Only carts with two vouchers.', suspectedRootCause: 'Ours.' })],
      personFields: [
        { field: 'summary', by: 'alice' },
        { field: 'suspectedRootCause', by: 'bob' },
      ],
    });

    await expect.poll(beats).toContainEqual(expect.stringMatching(/You corrected the guess.*Only carts with two/));
    await expect.poll(beats).toContainEqual(expect.stringMatching(/Bob corrected the guess.*Ours\./));
    await page.getByRole('button', { name: 'Show the guess' }).click();
    await page.getByRole('button', { name: 'Why, and by which model' }).click();
    await expect.element(guess()).toHaveTextContent('Add a voucher to a cart');
    await expect.element(guess()).not.toHaveTextContent('two vouchers');
    await expect.element(guess()).not.toHaveTextContent('Ours.');
  });

  test('says which part came through an AI client', async () => {
    await openPages('/tickets/DESK-1', {
      tickets: [errorTicket(1, 'ready', { summary: 'Only carts with two vouchers.', suspectedRootCause: 'Ours.' })],
      personFields: [
        { field: 'summary', by: 'alice', via: 'mcp' },
        { field: 'suspectedRootCause', by: 'bob', via: 'ui' },
      ],
    });

    await expect.poll(beats).toContainEqual(expect.stringMatching(/Your AI corrected the guess.*two vouchers/));
    await expect.poll(beats).toContainEqual(expect.stringMatching(/Bob corrected the guess.*Ours\./));
  });

  test('a cause a person removed is said to be removed by them', async () => {
    await openPages('/tickets/DESK-1', {
      tickets: [errorTicket(1, 'ready', { suspectedRootCause: null })],
      personFields: [{ field: 'suspectedRootCause', by: 'bob' }],
    });

    await expect.poll(beats).toContainEqual(expect.stringContaining('Bob removed the likely cause'));
    expect(testId('root-cause-text').query()).toBeNull();
  });
});

describe('the board', () => {
  test('marks a muted card and can show the muted ones only', async () => {
    const tickets = [
      failure(1, { title: 'login: token refresh fails' }),
      errorTicket(2, 'ready', { muted: true }),
      task(4),
    ];
    await openPages('/board', { tickets });
    const steps = () => [...document.querySelectorAll('[data-testid="card-step"]')].map((step) => step.textContent);
    await expect.poll(steps).toContain('Muted');
    expect(steps().filter((step) => step === 'Muted')).toHaveLength(1);

    await page.getByRole('button', { name: 'Filter the board' }).click();
    await page.getByRole('menuitemradio', { name: /^Muted/ }).click();

    await expect
      .poll(() => [...document.querySelectorAll('[data-testid="card-title"]')].map((title) => title.textContent))
      .toEqual(['checkout: TypeError in sumCart']);
    await expect.element(page.getByRole('button', { name: 'muted, change this filter' })).toBeVisible();
  });
});

describe.each([
  { name: 'a wide screen', width: 1440, height: 900 },
  { name: 'a phone', width: 375, height: 812 },
])('no finding and no sideways scroll on $name', ({ width, height }) => {
  const long = 'PaymentProviderTimeoutException_in_checkout_confirmation_step_for_returning_customers';
  const full = () =>
    failure(1, {
      title: long,
      muted: true,
      labels: ['release'],
      projectLabels: ['release', long],
      relations: {
        parent: { key: 'DESK-2', title: long, status: at('ready') },
        subTickets: [],
        openSubTicketCount: 0,
        blockedBy: [],
        blocks: [],
      },
    });

  beforeEach(async () => {
    await page.viewport(width, height);
  });

  test('the menu with a list open under it', async () => {
    await open(full());
    await menu('Labels');
    await expect.element(tick('release')).toBeVisible();

    await quietMenu();
  });

  test('the list of people and the question in the bar', async () => {
    await open(full());
    await word('who is on it').click();
    await expect.element(tick('You')).toBeVisible();
    await quietMenu();
    await userEvent.keyboard('{Escape}');
    await menu('Ask the AI agent again');
    await expect.element(button('Leave it')).toBeVisible();

    await quiet();
  });

  test('a muted and grouped ticket with others under it, and one the AI agent reads', async () => {
    await open(failure(1, { title: long, muted: true, canonicalKey: 'DESK-2' }), {}, [
      failure(2, { title: long }),
      failure(3, { title: long, canonicalKey: 'DESK-1' }),
    ]);
    await button('1 ticket has the same failure').click();
    await expect.element(testId('grouped-DESK-3')).toBeVisible();
    await quiet();

    await cleanup();
    await open(failure(1), { analysis: { running: true, cannotStart: null, lastProblem: null } });
    await expect.element(testId('story-reading')).toBeVisible();

    await quiet();
  });

  test('the search for a ticket and the renaming', async () => {
    await open(full());
    await menu('Link to a ticket', 'Blocked by…');
    await expect.element(testId('link-candidate-DESK-3')).toBeVisible();
    await quiet();
    await userEvent.keyboard('{Escape}');
    await menu('Rename');
    await expect.element(testId('title-input')).toBeVisible();

    await quiet();
  });
});
