import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { type BoardDesk, openBoard } from './board-desk.tsx';
import { acmeOverview, hoursAgo, ticketOf } from './today-desk.tsx';

const testId = (id: string) => page.getByTestId(id);
const sentence = () => page.getByRole('heading', { level: 1 });
const button = (name: string) => page.getByRole('button', { name, exact: true });
const entry = (name: string) => page.getByRole('menuitem', { name, exact: true });
const choice = (name: RegExp) => page.getByRole('menuitemradio', { name });
const word = (name: string) => testId('panel').getByRole('button', { name: new RegExp(`^${name}, change`) });
const choices = () =>
  [...([...document.querySelectorAll('[role="menu"]')].at(-1)?.querySelectorAll('[role="menuitemradio"]') ?? [])].map(
    (item) => item.textContent,
  );
const cards = () =>
  [...document.querySelectorAll('[data-testid="ticket-card"]')].map((card) => card.getAttribute('data-ticket')).sort();
const older = () => [...document.querySelectorAll('[data-testid="status-older"]')].map((line) => line.textContent);
const asked = (desk: BoardDesk, part: string) => desk.calls.filter((call) => call.path.includes(part));

const RECENT = 2_090;

const recent = () =>
  Array.from({ length: RECENT }, (_, index) =>
    ticketOf('SHOP', 1_000 + index, `Recent work ${index}`, { in: 'ready', with: ['alice'], severity: 'S3' }),
  );

const old = () => [
  ...[1, 2, 3, 4, 5].map((at) => ticketOf('SHOP', at, `Old outage ${at}`, { in: 'backlog', severity: 'S1' })),
  ticketOf('SHOP', 6, 'Old bug of Bob', { in: 'backlog', severity: 'S2', with: ['bob'], type: 'bug' }),
  ticketOf('SHOP', 7, 'Old error', { in: 'backlog', severity: 'S2', source: 'error', labels: ['ui'] }),
  ticketOf('SHOP', 8, 'Old error on production', {
    in: 'backlog',
    severity: 'S4',
    source: 'error',
    environments: ['prod'],
  }),
];

const PRODUCTION = { key: 'production', name: 'Production', tags: ['prod'], closing: true, enabled: true };

async function open(path: string) {
  const tickets = [...recent(), ...old()];
  const totals: Record<string, number> = {};
  for (const ticket of tickets) totals[ticket.status.key] = (totals[ticket.status.key] ?? 0) + 1;
  const overview = acmeOverview().map((project) =>
    project.key === 'SHOP'
      ? { ...project, environments: [{ ...PRODUCTION, version: '1.0.0', runningSince: hoursAgo(1), pollError: null }] }
      : project,
  );
  const desk = await openBoard(path, { tickets, statusTotals: totals, overview });
  await expect.element(sentence()).toBeVisible();
  return desk;
}

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

describe('a filtered board with more tickets than it loads', () => {
  test('counts and shows every ticket the filter takes, also the old ones', async () => {
    const desk = await open('/board?project=all&severity=S1');

    await expect.element(sentence()).toHaveTextContent('5 of 2,098 tickets at S1.');
    await expect.poll(cards).toEqual(['SHOP-1', 'SHOP-2', 'SHOP-3', 'SHOP-4', 'SHOP-5']);
    expect(older()).toEqual([]);
    expect(testId('board-truncated').query()).toBeNull();
    expect(asked(desk, 'severity=S1').length).toBeGreaterThan(0);
  });

  test('takes a person, nobody and an environment by its name from the server', async () => {
    await open('/board?project=all&who=u-bob&kind=bug');
    await expect.element(sentence()).toHaveTextContent('1 of 2,098 tickets, only bugs, with Bob.');
    await expect.poll(cards).toEqual(['SHOP-6']);
  });

  test('takes an environment by every name a project gives it', async () => {
    const desk = await open('/board?project=all&environment=Production');

    await expect.element(sentence()).toHaveTextContent('1 of 2,098 tickets seen on Production.');
    await expect.poll(cards).toEqual(['SHOP-8']);
    expect(asked(desk, 'place=SHOP%3Aprod').length).toBeGreaterThan(0);
  });

  test('says at a status only how many older ones the filter takes, and how many of all', async () => {
    await open('/board?project=all&who=u-alice');

    await expect.element(sentence()).toHaveTextContent('2,090 of 2,098 tickets with you.');
    await expect.element(testId('board-truncated')).toHaveTextContent('Only the 2,000 changed last, of 2,090.');
    await expect.poll(older).toEqual(['90 older ones are not loaded.']);
  });

  test('says what was looked at where the server cannot take a part', async () => {
    await open('/board?project=all&is=new');

    await expect.element(sentence()).toHaveTextContent('0 of 2,098 tickets, new in 24 h.');
    await expect.element(testId('board-truncated')).toHaveTextContent('Only the 2,000 changed last were looked at.');
    await expect.element(testId('board-no-match')).toHaveTextContent('None of the loaded tickets fits.');
    expect(older()).toEqual([]);
  });

  test('offers who and what exists by the word of the server', async () => {
    await open('/board?project=all');
    await expect.element(sentence()).toHaveTextContent('2,098 tickets.');

    await button('Filter the board').click();
    await entry('Who has it').click();
    await expect.element(choice(/^Nobody/)).toHaveTextContent('Nobody7');
    expect(choices()).toEqual(['Nobody7', 'You2,090', 'Bob1']);
    await page.getByRole('menuitem', { name: 'Who has it', exact: true }).click();

    await entry('What it is').click();
    await expect.element(choice(/^Errors/)).toHaveTextContent('Errors2');
    expect(choices()).toEqual(['Errors2', 'Bugs1', 'Filed by people2,096']);
  });

  test('offers in a word of the sentence what the server counts under the rest of the filter', async () => {
    await open('/board?project=all&severity=S1');
    await expect.element(sentence()).toHaveTextContent('5 of 2,098 tickets at S1.');

    await word('at S1').click();

    await expect.element(choice(/^S2/)).toHaveTextContent('S22');
    expect(choices()).toEqual(['S15', 'S22', 'S32,090', 'S41']);
  });

  test('asks the server nothing more on a board it loads whole', async () => {
    const tickets = old();
    const desk = await openBoard('/board?project=all&severity=S1', { tickets });
    await expect.element(sentence()).toHaveTextContent('5 of 8 tickets at S1.');

    await button('Filter the board').click();
    await entry('Severity').click();
    await expect.element(choice(/^S1/)).toBeVisible();

    expect(asked(desk, '/choices')).toEqual([]);
    expect(asked(desk, 'severity=')).toEqual([]);
  });

  test('counts anew after a move of the reader', async () => {
    const desk = await open('/board?project=all&severity=S1');
    await expect.element(sentence()).toHaveTextContent('5 of 2,098 tickets at S1.');
    const before = asked(desk, '/choices').length;

    await page.elementLocator(document.querySelector('[data-ticket="SHOP-1"]') ?? document.body).hover();
    await testId('move-menu-SHOP-1').click();
    await entry('To do').click();

    await expect.poll(() => asked(desk, '/choices').length).toBeGreaterThan(before);
    await expect.element(sentence()).toHaveTextContent('5 of 2,098 tickets at S1.');
  });
});

const openFind = async (typed: string) => {
  await userEvent.keyboard('{Control>}k{/Control}');
  const field = page.getByRole('combobox', { name: 'Find' });
  await expect.element(field).toHaveFocus();
  await field.fill(typed);
};
const listed = () =>
  [...document.querySelectorAll('[role="listbox"] [role="option"]')].flatMap(
    (option) => /(SHOP|KIOSK)-\d+(?=, )/.exec(option.textContent ?? '')?.[0] ?? [],
  );
const offered = (name: RegExp) => page.getByRole('option', { name });

describe('Find on a board with more tickets than it loads', () => {
  const busy = () =>
    Array.from({ length: RECENT }, (_, index) =>
      ticketOf('SHOP', 1_000 + index, `Busy work ${index}`, { with: ['dana'], severity: 'S3' }),
    );
  const mine = () => [
    ticketOf('SHOP', 1, 'My old ticket', { in: 'in-progress', with: ['alice'], severity: 'S2' }),
    ticketOf('SHOP', 2, 'An old outage nobody has', { in: 'backlog', severity: 'S1' }),
  ];

  test('finds "my tickets" and "unassigned S1" among the old ones', async () => {
    const desk = await openBoard('/board?project=all', { tickets: [...busy(), ...mine()] });
    await expect.element(sentence()).toBeVisible();

    await openFind('my tickets');

    await expect.poll(listed).toEqual(['SHOP-1']);
    await expect.element(page.getByText('Nothing has these words.')).not.toBeInTheDocument();
    expect(desk.calls.some((call) => call.path.includes('assignee=me'))).toBe(true);
    await page.getByRole('combobox', { name: 'Find' }).fill('unassigned S1');
    await expect.poll(listed).toEqual(['SHOP-2']);
  });

  test('says how many there are on the board, counted by the server', async () => {
    const tickets = [...busy(), ...mine()];
    await openBoard('/board?project=all', { tickets });
    await expect.element(sentence()).toBeVisible();

    await openFind('S3');

    await expect.element(offered(/Show all 2,090 on the board/)).toBeVisible();
  });

  test('asks the server nothing more on a board it loads whole', async () => {
    const desk = await openBoard('/board?project=all', { tickets: mine() });
    await expect.element(sentence()).toBeVisible();

    await openFind('my tickets');

    await expect.poll(listed).toEqual(['SHOP-1']);
    expect(desk.calls.filter((call) => call.path.includes('assignee='))).toEqual([]);
  });
});

describe('a board that has just been changed by others', () => {
  test('asks again once the change is shown', { timeout: 60_000 }, async () => {
    const desk = await open('/board?project=all&severity=S1');
    await expect.element(sentence()).toHaveTextContent('5 of 2,098 tickets at S1.');
    const fresh = ticketOf('SHOP', 9_000, 'A new outage', { in: 'backlog', severity: 'S1', updatedAt: hoursAgo(0) });

    desk.state.tickets = [fresh, ...desk.state.tickets];
    const totals = desk.state.statusTotals ?? {};
    desk.state.statusTotals = { ...totals, backlog: (totals.backlog ?? 0) + 1 };

    await expect.element(button('1 ticket changed. Show it'), { timeout: 40_000 }).toBeVisible();
    await button('1 ticket changed. Show it').click();

    await expect.element(sentence()).toHaveTextContent('6 of 2,099 tickets at S1.');
    await expect.poll(cards).toContain('SHOP-9000');
  });
});
