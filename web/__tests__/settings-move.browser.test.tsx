import type { ProjectView } from '@web/api.ts';
import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { KIOSK, openSettings, type SettingsDesk, SHOP } from './settings-desk.tsx';
import { barButton, barSays, barText, testId } from './settings-desk-parts.ts';
import { personOf } from './settings-people-desk.ts';
import { type FakeMove, moveRow, moveRows } from './settings-releases-desk.ts';

const PATH = '/settings/projects/KIOSK/repositories';
const ROUTE = '/api/projects/KIOSK/move-matching';

const kiosk: ProjectView = {
  ...KIOSK,
  repos: [
    { repo: 'acme/kiosk', issues: 'all' },
    { repo: 'acme/shop', issues: 'labelled' },
  ],
  issueLabels: ['kiosk'],
};
const shop: ProjectView = { ...SHOP, repos: [{ repo: 'acme/shop', issues: 'all' }] };

const MIXED: FakeMove = {
  rows: [
    moveRow('SHOP-21', {
      title: 'Kiosk shows the opening hours of yesterday',
      assignees: [{ id: 'u-dana', handle: 'dana', githubLogin: null }],
    }),
    moveRow('SHOP-24', {
      title: 'Total is cut off on small kiosk screens',
      status: { key: 'fix-merged', name: 'Fix merged' },
      outcome: 'closes',
      to: { key: 'closed', name: 'Closed' },
      assignees: [
        { id: 'u-dana', handle: 'dana', githubLogin: null },
        { id: 'u-jonas', handle: 'jonas', githubLogin: null },
      ],
    }),
    moveRow('SHOP-25', {
      title: 'Kiosk asks for the language after every customer',
      status: { key: 'ready-on-staging', name: 'Ready on staging' },
      to: { key: 'fix-merged', name: 'Fix merged' },
    }),
    moveRow('SHOP-26', { title: 'Kiosk prints two receipts', outcome: 'finished' }),
    moveRow('SHOP-27', { title: 'Staff menu opens without a badge', outcome: 'finished' }),
    moveRow('SHOP-28', {
      title: 'Loyalty card is not read at the kiosk',
      outcome: 'chosen',
      chosenBy: { by: 'dana', via: 'mcp' },
    }),
  ],
  stricter: true,
};

const button = (name: string) => page.getByRole('button', { name, exact: true });
const tickets = () => testId('move-ticket');
const ticket = (key: string) => tickets().filter({ has: page.getByText(key, { exact: true }) });
const run = () => testId('move-run');

const PEOPLE = [
  personOf('alice', { id: 'u-alice', displayName: 'Alice Admin', role: 'admin' }),
  personOf('dana', { displayName: 'Dana Fischer' }),
  personOf('jonas', { displayName: 'Jonas Weber' }),
];

async function open(matching: FakeMove | null) {
  const desk = await openSettings(PATH, { projects: [shop, kiosk], matching, people: PEOPLE });
  await expect.element(testId('settings-repositories')).toBeVisible();
  return desk;
}

async function openList(matching: FakeMove, title: string) {
  const desk = await open(matching);
  await button(title).click();
  await expect.element(testId('move-matching')).toBeVisible();
  return desk;
}

const orders = (desk: SettingsDesk) =>
  desk
    .writes()
    .filter((call) => call.path === ROUTE)
    .map((call) => call.body);

const lookups = (desk: SettingsDesk) => desk.calls.filter((call) => call.path.startsWith(`${ROUTE}?`)).length;

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('Settings › Repositories › tickets that belong here', () => {
  test('says nothing while no ticket of another project matches', async () => {
    const desk = await open({ rows: moveRows(1, { outcome: 'chosen', chosenBy: { by: 'dana', via: 'ui' } }) });

    await expect.poll(() => lookups(desk)).toBeGreaterThan(0);
    await expect.element(testId('settings-repositories')).not.toHaveTextContent('belong');
  });

  test.each([
    [1, '1 ticket of Online shop belongs here', 'Move 1 ticket', null],
    [10, '10 tickets of Online shop belong here', 'Move 10 tickets', null],
    [11, '11 tickets of Online shop belong here', 'Move 11 tickets', 'Show all 11'],
  ])('lists %i of them, and more only when asked', async (total, title, move, more) => {
    const desk = await openList({ rows: moveRows(total) }, title);

    await expect.element(run()).toHaveTextContent(move);
    await expect.poll(() => tickets().elements().length).toBe(Math.min(total, 10));
    if (more === null) {
      expect(page.getByRole('button', { name: /^Show all/ }).query()).toBeNull();
    } else {
      await button(more).click();
      await expect.poll(() => tickets().elements().length).toBe(total);
      await expect.element(page.getByRole('link', { name: 'Issue 11', exact: true })).toHaveFocus();
    }
    expect(orders(desk)).toEqual([]);
  });

  test('brings 250 of them in pages of 200', async () => {
    const desk = await openList({ rows: moveRows(250) }, '250 tickets of Online shop belong here');
    await expect.poll(() => tickets().elements().length).toBe(10);

    await button('Show all 250').click();

    await expect.poll(() => tickets().elements().length, { timeout: 20_000 }).toBe(250);
    expect(
      desk.calls.map((call) => call.path).filter((path) => path.startsWith(`${ROUTE}?`) && path.includes('limit=')),
    ).toEqual([
      `${ROUTE}?includeFinished=false&offset=0&limit=200`,
      `${ROUTE}?includeFinished=false&offset=200&limit=50`,
    ]);
  });

  test('shows for each its key, status and people, and what happens to it', async () => {
    await openList(MIXED, '3 tickets of Online shop belong here');

    await expect.element(ticket('SHOP-21')).toHaveTextContent('Backlog');
    await expect.element(ticket('SHOP-21')).toHaveTextContent('Dana');
    await expect.element(ticket('SHOP-21')).not.toHaveTextContent('dana');
    await expect.element(ticket('SHOP-21')).not.toHaveTextContent('closes');
    await expect.element(ticket('SHOP-24')).toHaveTextContent('It closes here. No environment waits for its fix.');
    await expect.element(ticket('SHOP-24')).toHaveTextContent('Dana, Jonas');
    await expect.element(ticket('SHOP-25')).toHaveTextContent('It arrives in Fix merged.');
    await expect
      .element(page.getByRole('link', { name: 'Total is cut off on small kiosk screens' }))
      .toHaveAttribute('href', '/tickets/SHOP-24');
  });

  test('says that text from GitHub is cleaned again when the project hides more', async () => {
    await openList(MIXED, '3 tickets of Online shop belong here');

    await expect
      .element(testId('move-stricter'))
      .toHaveTextContent('Kiosk hides more. Text from GitHub is cleaned again. What people wrote stays.');
  });

  test('takes the finished ones along from a word', async () => {
    const desk = await openList(MIXED, '3 tickets of Online shop belong here');
    await expect.element(testId('move-matching')).toHaveTextContent('Without 2 finished tickets. All keep their keys.');

    await button('Without 2 finished tickets, change whether finished tickets move').click();
    await page.getByRole('menuitemradio', { name: 'With finished tickets', exact: true }).click();

    await expect.element(run()).toHaveTextContent('Move 5 tickets');
    await expect.element(button('5 tickets of Online shop belong here')).toBeVisible();
    await expect.element(ticket('SHOP-26')).toBeVisible();
    await run().click();
    await barButton('Move and close').click();
    await barSays('5 tickets moved to Kiosk. 1 closed.');
    expect(orders(desk)).toEqual([{ digest: 'digest-one:true', includeFinished: true, closeTickets: true }]);
  });

  test('offers only finished ones, and then takes them', async () => {
    const finished = moveRows(2, { outcome: 'finished' });
    const desk = await openList({ rows: finished }, '2 finished tickets of Online shop belong here');

    await expect.element(run()).toHaveTextContent('Move 2 tickets');
    await expect.element(testId('move-matching')).toHaveTextContent('With 2 finished tickets.');
    await run().click();

    await barSays('2 tickets moved to Kiosk.');
    expect(orders(desk)).toEqual([{ digest: 'digest-one:true', includeFinished: true, closeTickets: false }]);
  });

  test('moves nothing the reader left out, also after the open ones went', async () => {
    const desk = await openList(MIXED, '3 tickets of Online shop belong here');
    await run().click();
    await barButton('Move and close').click();
    await barSays('3 tickets moved to Kiosk. 1 closed.');

    await expect.element(button('2 finished tickets of Online shop belong here')).toBeVisible();
    const word = button('Without 2 finished tickets, change whether finished tickets move');
    await expect.element(word).toBeVisible();
    await expect.element(run()).not.toBeInTheDocument();
    expect(orders(desk)).toHaveLength(1);
    await word.click();
    await page.getByRole('menuitemradio', { name: 'With finished tickets', exact: true }).click();
    await expect.element(run()).toHaveTextContent('Move 2 tickets');
  });

  test('counts those that stay, and says who chose their project and how', async () => {
    await openList(MIXED, '3 tickets of Online shop belong here');

    await button('1 ticket stays').click();

    await expect.element(testId('move-stay')).toHaveTextContent('Loyalty card is not read at the kiosk');
    await expect.element(testId('move-stay')).toHaveTextContent('Dana chose Online shop through an AI client.');
  });

  test('names the reader as You where the reader chose or holds a ticket', async () => {
    const mine = moveRow('SHOP-30', {
      title: 'Kiosk screen stays dark',
      outcome: 'chosen',
      chosenBy: { by: 'alice', via: 'ui' },
    });
    const held = moveRow('SHOP-31', {
      title: 'Kiosk keeps the last basket',
      assignees: [{ id: 'u-alice', handle: 'alice', githubLogin: null }],
    });
    await openList({ rows: [mine, held] }, '1 ticket of Online shop belongs here');

    await expect.element(ticket('SHOP-31')).toHaveTextContent('You');
    await expect.element(testId('move-matching')).toHaveTextContent('It keeps its key.');
    await button('1 ticket stays').click();
    await expect.element(testId('move-stay')).toHaveTextContent('You chose Online shop.');
  });

  test('asks before it moves tickets that close, and names them', async () => {
    const desk = await openList(MIXED, '3 tickets of Online shop belong here');

    await run().click();

    await expect
      .element(page.getByRole('alertdialog'))
      .toHaveTextContent('SHOP-24 closes on arrival. No environment here waits for its fix.');
    await expect.element(barButton('Go back')).toHaveFocus();
    await barButton('Go back').click();
    await expect.element(run()).toHaveFocus();
    expect(orders(desk)).toEqual([]);

    await run().click();
    await barButton('Move and close').click();

    await barSays('3 tickets moved to Kiosk. 1 closed.');
    expect(orders(desk)).toEqual([{ digest: 'digest-one:false', includeFinished: false, closeTickets: true }]);
    await expect
      .element(testId('settings-repositories'))
      .toHaveTextContent('2 finished tickets of Online shop belong here');
    await expect.element(testId('move-matching')).toHaveFocus();
  });

  const finishedWord = (words: string) => button(`${words}, change whether finished tickets move`);
  const choose = async (words: string, choice: string) => {
    await finishedWord(words).click();
    await page.getByRole('menuitemradio', { name: choice, exact: true }).click();
  };

  test('moves what the list shows when the yes comes, not what it showed before', async () => {
    const desk = await openList(MIXED, '3 tickets of Online shop belong here');
    await choose('Without 2 finished tickets', 'With finished tickets');
    await expect.element(run()).toHaveTextContent('Move 5 tickets');
    await run().click();
    await expect.element(barButton('Move and close')).toBeVisible();

    await choose('With 2 finished tickets', 'Without finished tickets');

    await expect.element(run()).toHaveTextContent('Move 3 tickets');
    await expect.poll(barText).toBe('');
    expect(orders(desk)).toEqual([]);
    await run().click();
    await barButton('Move and close').click();
    await barSays('3 tickets moved to Kiosk. 1 closed.');
    expect(orders(desk)).toEqual([{ digest: 'digest-one:false', includeFinished: false, closeTickets: true }]);
  });

  test('takes the question back as soon as the reader chooses another list', async () => {
    const desk = await openList(MIXED, '3 tickets of Online shop belong here');
    await run().click();
    await expect.element(barButton('Move and close')).toBeVisible();
    desk.hang(`GET ${ROUTE}`);

    await choose('Without 2 finished tickets', 'With finished tickets');

    await expect.poll(barText).toBe('');
    expect(orders(desk)).toEqual([]);
  });

  test('asks nothing about a list that is not shown any more when the answer comes', async () => {
    const rows = [...moveRows(2), moveRow('SHOP-90', { title: 'Old receipt', outcome: 'finished' })];
    const desk = await openList({ rows }, '2 tickets of Online shop belong here');
    const release = desk.hold(`POST ${ROUTE}`);
    await run().click();
    await choose('Without 1 finished ticket', 'With finished tickets');
    await expect.element(finishedWord('With 1 finished ticket')).toBeVisible();
    desk.override(`POST ${ROUTE}`, 409, { error: 'closes_tickets', count: 1, tickets: ['SHOP-1'] });

    release();

    await expect.element(run()).toHaveTextContent('Move 3 tickets');
    expect(barText()).toBe('');
    expect(orders(desk)).toHaveLength(1);
  });

  test('moves at once when nothing closes, and the line goes', async () => {
    const desk = await openList({ rows: moveRows(2) }, '2 tickets of Online shop belong here');

    await run().click();

    await barSays('2 tickets moved to Kiosk.');
    await expect.element(testId('settings-repositories')).not.toHaveTextContent('belong here');
    await expect.element(testId('repository-open')).toHaveFocus();
    expect(orders(desk)).toEqual([{ digest: 'digest-one:false', includeFinished: false, closeTickets: false }]);
  });

  test('moves nothing when something changed since, and shows the new list', async () => {
    const desk = await openList({ rows: moveRows(2) }, '2 tickets of Online shop belong here');
    desk.state.matching = { rows: moveRows(3), digest: 'newer' };

    await run().click();

    await expect.element(testId('move-note')).toHaveTextContent('Something changed since, so nothing moved.');
    await expect.element(run()).toHaveTextContent('Move 3 tickets');
    await expect.element(testId('move-matching')).toHaveFocus();
    expect(desk.state.matching.rows).toHaveLength(3);
  });

  test('shows the new list when the rest of it changed since, without saying that a move was tried', async () => {
    const desk = await openList({ rows: moveRows(11) }, '11 tickets of Online shop belong here');
    desk.state.matching = { rows: moveRows(12), digest: 'newer' };

    await button('Show all 11').click();

    await expect.element(testId('move-note')).toHaveTextContent('Something changed since. This is the new list.');
    await expect.element(run()).toHaveTextContent('Move 12 tickets');
    expect(orders(desk)).toEqual([]);
  });

  test('says that another move is running', async () => {
    const desk = await openList({ rows: moveRows(2) }, '2 tickets of Online shop belong here');
    desk.override(`POST ${ROUTE}`, 409, { error: 'move_in_progress' });

    await run().click();

    await expect.element(testId('move-note')).toHaveTextContent('Another move is running, so nothing moved.');
    desk.state.matching = { rows: moveRows(1), digest: 'newer' };
    await run().click();
    await expect.element(run()).toHaveTextContent('Move 1 ticket');
  });

  test('says when the move did not finish, and looks again', async () => {
    const desk = await openList({ rows: moveRows(2) }, '2 tickets of Online shop belong here');
    desk.down(`POST ${ROUTE}`);
    const before = lookups(desk);

    await run().click();

    await barSays('The desk does not answer. The move may be unfinished.');
    await expect.poll(() => lookups(desk)).toBeGreaterThan(before);
  });

  test('shows the move running until the desk answers', async () => {
    const desk = await openList({ rows: moveRows(2) }, '2 tickets of Online shop belong here');
    desk.hang(`POST ${ROUTE}`);

    await run().click();

    await expect.element(run()).toHaveTextContent('Moving');
    await expect.element(run()).toHaveAttribute('aria-busy', 'true');
  });

  test('says nothing went through when the session has ended', async () => {
    const desk = await openList({ rows: moveRows(2) }, '2 tickets of Online shop belong here');
    desk.override(`POST ${ROUTE}`, 401, { error: 'unauthenticated' });

    await run().click();

    await expect.element(testId('session-ended-dialog')).toHaveTextContent('Nothing was sent');
    await page.getByRole('button', { name: 'Back to the page' }).click();
    await expect.element(run()).toHaveTextContent('Move 2 tickets');
    expect(barText()).toBe('');
  });

  test('says when it could not look, and looks again when told to', async () => {
    const desk = await openSettings('/settings/projects/KIOSK', {
      projects: [shop, kiosk],
      matching: { rows: moveRows(2) },
    });
    await expect.element(testId('project-form')).toBeVisible();
    desk.down(`GET ${ROUTE}`);
    await page.getByRole('link', { name: 'Repositories', exact: true }).click();

    await expect.element(testId('move-unknown')).toHaveTextContent('The desk did not look for matching tickets.');
    desk.restore(`GET ${ROUTE}`);
    await testId('move-unknown').getByRole('button', { name: 'Try again' }).click();
    await expect.element(button('2 tickets of Online shop belong here')).toBeVisible();
  });

  test('looks again after a save, since other tickets may match now', async () => {
    const desk = await open(null);
    await button('kiosk, change the labels').click();
    desk.state.matching = { rows: moveRows(4) };
    await testId('issue-labels-input').fill('kiosk, till');
    await testId('issue-labels-save').click();

    await expect.element(button('4 tickets of Online shop belong here')).toBeVisible();
  });

  test('works with the keyboard only', async () => {
    const desk = await openList({ rows: moveRows(2) }, '2 tickets of Online shop belong here');

    run().element().focus();
    await userEvent.keyboard('{Enter}');

    await barSays('2 tickets moved to Kiosk.');
    expect(orders(desk)).toHaveLength(1);
  });

  test.each([390, 820, 1440])('has no finding and no sideways scroll at %d pixels, in both themes', async (width) => {
    await page.viewport(width, 2400);
    await openList(MIXED, '3 tickets of Online shop belong here');
    await button('1 ticket stays').click();
    await expect.element(testId('move-stay')).toBeVisible();

    await settled();
    await expect.poll(sideways).toEqual([]);
    window.scrollTo(0, 0);
    await inBothModes();
    await run().click();
    await expect.element(barButton('Move and close')).toBeVisible();
    await settled();
    await inBothModes();
  });
});

describe('Try again on the tickets that belong here', () => {
  test('hands the focus to the heading when the desk had not looked', async () => {
    const desk = await openSettings('/settings/projects/KIOSK', { projects: [shop, kiosk], matching: MIXED });
    await expect.element(testId('project-form')).toBeVisible();
    desk.down(`GET ${ROUTE}`);
    await page.getByRole('link', { name: 'Repositories', exact: true }).click();
    await expect.element(testId('move-unknown')).toBeVisible();
    const again = testId('move-unknown').getByRole('button', { name: 'Try again' }).element();
    again.focus();
    desk.restore(`GET ${ROUTE}`);
    again.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    await expect.poll(() => testId('move-unknown').query()).toBeNull();
    await expect.element(page.getByRole('heading', { level: 1 })).toHaveFocus();
  });

  test('hands the focus to the fold of those that stay', async () => {
    const rows = [
      ...moveRows(1),
      ...moveRows(2, { outcome: 'chosen', chosenBy: { by: 'dana', via: 'ui' } }, 'SHOP', 5),
    ];
    const desk = await openList({ rows }, '1 ticket of Online shop belongs here');
    desk.override(`GET ${ROUTE}`, 500, { error: 'internal' });
    await button('2 tickets stay').click();
    await expect.element(button('Try again')).toBeVisible();
    const again = button('Try again').element();
    again.focus();
    desk.restore(`GET ${ROUTE}`);
    again.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    await expect.element(testId('move-stay').first()).toBeVisible();
    await expect.element(button('2 tickets stay')).toHaveFocus();
  });
});
