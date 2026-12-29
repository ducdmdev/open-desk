import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { regionOf, statusRegions } from './settings-desk-parts.ts';
import {
  acmeDesk,
  acmeFeed,
  acmeOverview,
  acmeTickets,
  asksOf,
  changeBy,
  errorFields,
  feedTicket,
  hoursAgo,
  officeLogsDown,
  openToday,
  pullOf,
  SETUP,
  ticketOf,
} from './today-desk.tsx';

const testId = (id: string) => page.getByTestId(id);
const button = (name: string) => page.getByRole('button', { name, exact: true });
const link = (name: string) => page.getByRole('link', { name, exact: true });
const menuItem = (name: string) => page.getByRole('menuitem', { name, exact: true });
const choice = (name: string) => page.getByRole('menuitemradio', { name, exact: true });
const heading = (name: string) => page.getByRole('heading', { name, exact: true });
const press = (keys: string) => userEvent.keyboard(keys);
const headline = () => testId('today-headline');

function keysIn(id: string): () => string[] {
  return () =>
    [...document.querySelectorAll(`[data-testid="${id}"] [data-ticket]`)].map(
      (row) => row.getAttribute('data-ticket') ?? '',
    );
}

const line = (name: string) => testId('today-lines').getByRole('button', { name, exact: true });

const written: string[] = [];

beforeEach(async () => {
  window.localStorage.clear();
  written.length = 0;
  Object.defineProperty(navigator.clipboard, 'writeText', {
    configurable: true,
    value: async (value: string) => {
      written.push(value);
    },
  });
  await page.viewport(1440, 900);
});

afterEach(async () => {
  await page.viewport(1440, 900);
});

describe('Today at a glance', () => {
  test('says how things stand, what only a person can do and what happened since the last visit', async () => {
    const desk = await openToday('/');

    await expect.poll(desk.path).toBe('/today?project=all');
    await expect.element(headline()).toHaveTextContent('GET /checkout failed 138 times in 24 hours.');
    await expect.element(testId('today-sub')).toHaveTextContent('Nobody is on it. 1 more S1 is open.');
    for (const name of [
      '2 open tickets are yours',
      '1 needs a review',
      '2 are unassigned',
      '1 is with others',
      '1 fix is on the way',
      '4 changes since yesterday',
    ]) {
      await expect.element(line(name)).toBeVisible();
    }
    await expect.element(link('1 at S1')).toHaveAttribute('href', '/board?project=all&severity=S1&who=nobody');
    await expect.element(link('1 is muted')).toHaveAttribute('href', '/board?project=all&muted=1');
    await expect.poll(keysIn('today-needs')).toEqual(['SHOP-1', 'SHOP-2']);
    await expect.element(heading('Since yesterday')).toBeVisible();
    await expect.poll(keysIn('today-since')).toEqual(['SHOP-7', 'SHOP-4', 'SHOP-2']);
    await expect.element(button('2 through AI clients')).toBeVisible();
    await expect.poll(keysIn('today-yours')).toEqual(['SHOP-3', 'KIOSK-5']);
    await expect.element(page.getByRole('link', { name: 'Online shop' })).toBeVisible();
    await expect
      .element(testId('project-stand').first())
      .toHaveTextContent('2 S1 tickets. 142 errors in 24 h, rising.');
    await expect.element(testId('project-stand').nth(1)).toHaveTextContent('No error in 24 h.');
  });

  test('shows one project alone, with its own sentence and without the projects', async () => {
    await openToday('/today?project=KIOSK');

    await expect.element(headline()).toHaveTextContent('No S1 errors in 24 hours.');
    await expect.element(line('1 open ticket is yours')).toBeVisible();
    await expect.element(line('1 is unassigned')).toBeVisible();
    await expect.poll(keysIn('today-needs')).toEqual([]);
    await expect.poll(keysIn('today-yours')).toEqual(['KIOSK-5']);
    expect(testId('project-stand').query()).toBeNull();
  });

  test('says that nothing has changed, and keeps the changes out of the lines', async () => {
    await openToday('/today', { feed: [] });

    await expect.element(testId('today-since')).toHaveTextContent('Nothing has changed.');
    expect(testId('today-lines').getByText('changes since').query()).toBeNull();
  });

  test('keeps the page when what happened could not be loaded, and loads it again on request', async () => {
    const desk = await openToday('/today', { feedFails: true });

    await expect.element(testId('today-feed-failed')).toHaveTextContent('This could not be loaded.');
    await expect.poll(keysIn('today-yours')).toEqual(['SHOP-3', 'KIOSK-5']);
    desk.state.feedFails = false;
    await testId('today-feed-failed').getByRole('button', { name: 'Try again' }).click();

    await expect.poll(keysIn('today-since')).toEqual(['SHOP-7', 'SHOP-4', 'SHOP-2']);
  });

  test('names a source that cannot be read to an admin, with a link to it', async () => {
    const overview = acmeOverview();
    overview[0]?.sources.push(officeLogsDown());
    await openToday('/today', { overview });

    await expect.element(testId('today-trouble')).toHaveTextContent('Office logs could not be read for 2 h.');
    await expect.element(link('Office logs')).toHaveAttribute('href', '/settings/projects/SHOP/sources');
  });

  test('tells a member whom to tell about a source that cannot be read', async () => {
    const overview = acmeOverview();
    overview[0]?.sources.push(officeLogsDown());
    await openToday('/today', { overview, me: { role: 'member' } });

    await expect
      .element(testId('today-trouble'))
      .toHaveTextContent('Office logs could not be read for 2 h. Tell Alice or Farah.');
    expect(link('Office logs').query()).toBeNull();
  });

  test('says what is wrong with the sources in the headline where no S1 errs', async () => {
    const overview = acmeOverview();
    overview[0]?.sources.push(officeLogsDown());
    await openToday('/today', { overview, tickets: acmeTickets().slice(1) });

    await expect.element(headline()).toHaveTextContent('Office logs could not be read for 2 h.');
    await expect.element(testId('today-sub')).toHaveTextContent('1 S1 ticket is open.');
  });

  test('says that it counted only the latest tickets', async () => {
    await openToday('/today', { total: 2431, tickets: acmeTickets().slice(1) });

    await expect.element(testId('today-counted')).toHaveTextContent('Counted in the latest 7 of 2,431 tickets.');
    await expect.element(headline()).toHaveTextContent('1 S1 ticket is open.');
  });

  test('says that the latest tickets have no S1 where the list holds only some', async () => {
    await openToday('/today', { total: 2431, tickets: acmeTickets().slice(5) });

    await expect.element(headline()).toHaveTextContent('No S1 errors in 24 hours.');
  });

  test('asks a person without an AI client to connect one, and says so after a copy', async () => {
    const desk = await openToday('/today', { me: { aiClientUsed: false } });

    await expect.element(testId('today-client')).toHaveTextContent('Connect your AI client to work on tickets.');
    await button('Copy the prompt for SHOP-3').click();
    await expect.element(page.getByText('Copied. No AI client is connected yet.')).toBeVisible();
    await button('Connect one').click();

    await expect.poll(desk.path).toBe('/connect');
  });

  test('copies the prompt of a ticket', async () => {
    await openToday('/today');

    await button('Copy the prompt for SHOP-3').click();

    await expect.element(page.getByText('Copied. Paste it into your AI client.')).toBeVisible();
    expect(written).toHaveLength(1);
    expect(written[0]).toContain('SHOP-3');
    expect(written[0]).toContain(`${window.location.origin}/tickets/SHOP-3`);
  });

  test('names no pull request to somebody who may not see GitHub', async () => {
    await openToday('/today', { me: { githubVisible: false } });

    await expect.poll(keysIn('today-needs')).toEqual(['SHOP-1']);
    expect(document.body.textContent).not.toContain('#12');
  });
});

describe('the piles', () => {
  test.each([
    { name: '2 open tickets are yours', show: 'you', title: 'Your tickets', keys: ['SHOP-3', 'KIOSK-5'] },
    { name: '1 needs a review', show: 'review', title: 'Needs a review', keys: ['SHOP-2'] },
    { name: '2 are unassigned', show: 'nobody', title: 'Unassigned', keys: ['SHOP-1', 'KIOSK-6'] },
    { name: '1 is with others', show: 'others', title: 'With others', keys: ['SHOP-4'] },
    { name: '1 fix is on the way', show: 'way', title: 'On the way to production', keys: ['KIOSK-5'] },
  ])('$title opens from its line, stands in the address and closes again', async ({ name, show, title, keys }) => {
    const desk = await openToday('/today?project=all');

    await line(name).click();

    await expect.poll(desk.path).toBe(`/today?project=all&show=${show}`);
    await expect.element(heading(title)).toBeVisible();
    await expect.poll(keysIn('today-pile')).toEqual(keys);
    await expect.element(line(name)).toHaveAttribute('aria-pressed', 'true');
    await button('Back to the overview').click();
    await expect.poll(desk.path).toBe('/today?project=all');
  });

  test('a pile in the address is open after loading, and an unknown value is the overview', async () => {
    const desk = await openToday('/today?show=others');
    await expect.poll(keysIn('today-pile')).toEqual(['SHOP-4']);

    await desk.go('/today?show=everything');

    await expect.poll(keysIn('today-needs')).toEqual(['SHOP-1', 'SHOP-2']);
  });

  test('a pile says when it is empty', async () => {
    await openToday('/today?show=way', { tickets: acmeTickets().slice(0, 4) });

    await expect.element(testId('today-pile')).toHaveTextContent('No fix is on the way.');
  });
});

describe('what happened', () => {
  test('lists every change since the last visit and narrows it by who and since when', async () => {
    const desk = await openToday('/today?project=all');

    await line('4 changes since yesterday').click();

    await expect.poll(desk.path).toBe('/today?project=all&show=news');
    await expect.element(testId('today-news')).toHaveTextContent('What everybody did since yesterday evening');
    await expect.poll(keysIn('today-news')).toEqual(['SHOP-2', 'SHOP-7', 'SHOP-4']);
    await expect.element(testId('today-news')).toHaveTextContent("Bob's AI moved it to In review");
    await button('everybody, change whose changes you see').click();
    await choice('AI clients').click();

    await expect.poll(desk.path).toBe('/today?project=all&show=news&by=clients');
    await expect.poll(keysIn('today-news')).toEqual(['SHOP-2']);
    await button('yesterday evening, change since when').click();
    await choice('midnight').click();

    await expect.poll(desk.path).toBe('/today?project=all&show=news&by=clients&since=today');
    await expect
      .poll(() => desk.calls.some((call) => /^\/api\/activity\?since=[^&]+&by=clients$/.test(call.path)))
      .toBe(true);
  });

  test('opens the changes through AI clients from their count', async () => {
    const desk = await openToday('/today?project=all');

    await button('2 through AI clients').click();

    await expect.poll(desk.path).toBe('/today?project=all&show=news&by=clients');
    await expect.element(testId('today-news')).toHaveTextContent('What AI clients did since');
  });

  test('opens all tickets that changed where the overview holds six', async () => {
    const tickets = acmeTickets();
    const many = tickets.map((ticket, index) =>
      feedTicket(ticket, [changeBy(`c-${index}`, 'bob', 'title', { at: hoursAgo(index + 1) })]),
    );
    const desk = await openToday('/today?project=all', { tickets, feed: many });

    await expect.poll(() => keysIn('today-since')().length).toBe(6);
    await button('Show all 8 tickets').click();

    await expect.poll(desk.path).toBe('/today?project=all&show=news');
    await expect.poll(() => keysIn('today-news')().length).toBe(8);
  });
});

describe('actions on a row', () => {
  test('take a ticket, say so with one step back, and show it at once', async () => {
    const desk = await openToday('/today?show=nobody');

    await button('More for SHOP-1').click();
    await menuItem('Take it').click();

    await expect.element(page.getByText('You have SHOP-1.')).toBeVisible();
    await expect
      .poll(() => desk.written('PUT', '/api/tickets/SHOP-1/assignees'))
      .toEqual([{ add: ['id:u-alice'], remove: [] }]);
    await button('Undo').click();

    await expect.element(page.getByText('SHOP-1 is not yours.')).toBeVisible();
    await expect.poll(keysIn('today-pile')).toEqual(['SHOP-1', 'KIOSK-6']);
  });

  test('move a ticket the way the workflow allows, and ask before going against it', async () => {
    const desk = await openToday('/today?show=others');

    await button('More for SHOP-4').click();
    await menuItem('To do').click();
    await expect.element(page.getByText('SHOP-4 moved to To do.')).toBeVisible();
    await button('More for SHOP-4').click();
    await menuItem('Closed').click();

    await expect.element(page.getByText('SHOP-4 moved to Closed.')).toBeVisible();
    await expect
      .poll(() => desk.written('POST', '/api/tickets/SHOP-4/status'))
      .toEqual([
        { status: 'ready', force: false },
        { status: 'closed', force: false },
      ]);
  });

  test('mute an error and take it back', async () => {
    const desk = await openToday('/today?show=nobody');

    await button('More for SHOP-1').click();
    await menuItem('Mute').click();

    await expect.element(page.getByText('Muted. Once closed, it stays closed.').first()).toBeVisible();
    await button('Undo').click();
    await expect
      .poll(() => desk.written('PUT', '/api/tickets/SHOP-1/mute'))
      .toEqual([{ muted: true }, { muted: false }]);
  });
});

describe('a refresh while somebody reads', () => {
  test('says that it is old in a place that a screen reader hears', async () => {
    const desk = await openToday();
    await expect.element(headline()).toBeVisible();
    const before = statusRegions();

    desk.state.listFails = true;
    window.dispatchEvent(new Event('focus'));

    await expect.element(testId('today-refresh-error')).toBeVisible();
    expect(before.has(regionOf('today-refresh-error'))).toBe(true);
  });

  test('keeps the rows and offers the changes of others above them', async () => {
    const desk = await openToday('/today?show=others');
    await expect.poll(keysIn('today-pile')).toEqual(['SHOP-4']);

    desk.state.tickets = [
      ...desk.state.tickets,
      ticketOf('SHOP', 9, 'A second voucher breaks the total', { in: 'in-progress', with: ['bob'], severity: 'S2' }),
    ];

    await expect.element(button('1 ticket changed. Show it'), { timeout: 30_000 }).toBeVisible();
    expect(keysIn('today-pile')()).toEqual(['SHOP-4']);
    await button('1 ticket changed. Show it').click();

    await expect.poll(keysIn('today-pile')).toEqual(['SHOP-9', 'SHOP-4']);
    expect(button('1 ticket changed. Show it').query()).toBeNull();
  });
});

describe('the focus after a control takes itself away', () => {
  const mine = (count: number) =>
    Array.from({ length: count }, (_, index) =>
      ticketOf('SHOP', index + 1, `Ticket number ${index + 1}`, { in: 'in-progress', with: ['alice'] }),
    );
  const rowsIn = (id: string) => document.querySelectorAll<HTMLElement>(`[data-testid="${id}"] [data-row]`);
  const focused = () => document.activeElement;

  async function pressOn(name: string): Promise<void> {
    await expect.element(button(name)).toBeVisible();
    button(name).element().focus();
    await press('{Enter}');
  }

  test('goes to the first new row after "Show more", also where the button stays', async () => {
    await openToday('/today?project=all&show=you', { tickets: mine(35), feed: [] });

    await pressOn('Show 20 more');
    await expect.poll(() => rowsIn('today-pile').length).toBe(30);
    await expect.poll(focused).toBe(rowsIn('today-pile')[10]);

    await pressOn('Show 5 more');

    await expect.poll(() => rowsIn('today-pile').length).toBe(35);
    await expect.poll(focused).toBe(rowsIn('today-pile')[30]);
  });

  test('goes to the heading of the overview after "Back to the overview"', async () => {
    await openToday('/today?project=all&show=you');

    await pressOn('Back to the overview');

    await expect.poll(() => focused()?.tagName).toBe('H2');
    expect(focused()?.textContent).toBe('Needs a person');
  });

  test('goes to the news after "Show all"', async () => {
    const many = acmeTickets().map((ticket, index) =>
      feedTicket(ticket, [changeBy(`c-${index}`, 'bob', 'title', { at: hoursAgo(index + 1) })]),
    );
    await openToday('/today?project=all', { tickets: acmeTickets(), feed: many });

    await pressOn('Show all 8 tickets');

    await expect.poll(() => focused()?.closest('[data-testid="today-news"]') !== null).toBe(true);
    expect(focused()?.tagName).toBe('H2');
  });

  test('goes to the first new project after "Show all" of the projects', async () => {
    const [shop, kiosk] = acmeOverview();
    if (shop === undefined || kiosk === undefined) throw new Error('no projects');
    const overview = [shop, kiosk, ...['A', 'B', 'C', 'D', 'E'].map((key) => ({ ...kiosk, key, name: key }))];
    await openToday('/today?project=all', { overview });

    await pressOn('Show all 7 projects');

    await expect.poll(() => focused()?.closest('[data-testid="project-stand"]') !== null).toBe(true);
    expect(focused()).toBe(document.querySelectorAll('[data-testid="project-stand"] [data-row]')[6]);
  });

  test('goes to the heading of what is shown after the changes of others come in', async () => {
    const desk = await openToday('/today?show=others');
    await expect.poll(keysIn('today-pile')).toEqual(['SHOP-4']);
    desk.state.tickets = [
      ...desk.state.tickets,
      ticketOf('SHOP', 9, 'A second voucher breaks the total', { in: 'in-progress', with: ['bob'], severity: 'S2' }),
    ];
    await expect.element(button('1 ticket changed. Show it'), { timeout: 30_000 }).toBeVisible();

    await pressOn('1 ticket changed. Show it');

    await expect.poll(() => focused()?.textContent).toBe('With others');
    expect(focused()?.tagName).toBe('H2');
  });
});

describe('the way to a ticket and back', () => {
  test('walks the list the ticket was opened from and returns to the same view', async () => {
    const desk = await openToday('/today?project=all&show=you');

    await page.getByRole('link', { name: 'The order confirmation arrives twice' }).click();

    await expect.poll(desk.path).toBe('/tickets/SHOP-3');
    await expect.element(testId('ticket-position')).toHaveTextContent('1 of 2');
    await expect.element(testId('ticket-back')).toHaveTextContent('Today');
    await press('j');
    await expect.poll(desk.path).toBe('/tickets/KIOSK-5');
    await testId('ticket-back').click();

    await expect.poll(desk.path).toBe('/today?project=all&show=you');
    await expect.poll(keysIn('today-pile')).toEqual(['SHOP-3', 'KIOSK-5']);
  });

  test('restores the place in a long list', async () => {
    const tickets = Array.from({ length: 30 }, (_, index) =>
      ticketOf('SHOP', index + 1, `Ticket number ${index + 1}`, { in: 'in-progress', with: ['alice'] }),
    );
    const desk = await openToday('/today?project=all&show=you', { tickets, feed: [] });
    await button('Show 20 more').click();
    const main = () => document.getElementById('main');
    await expect.poll(() => keysIn('today-pile')().length).toBe(30);
    main()?.scrollTo(0, 600);
    await expect.poll(() => main()?.scrollTop).toBe(600);

    await desk.go('/tickets/SHOP-1');
    await expect.element(testId('ticket-back')).toBeVisible();
    await testId('ticket-back').click();

    await expect.poll(() => keysIn('today-pile')().length).toBe(30);
    await expect.poll(() => main()?.scrollTop).toBe(600);
  });
});

describe('a page that was never loaded', () => {
  test('says in the panel that Today could not be loaded, and tries again', async () => {
    const desk = await openToday('/today', { listFails: true });
    await expect.element(testId('today-error')).toHaveTextContent('Today could not be loaded.');
    expect(testId('panel').element().contains(testId('today-error').element())).toBe(true);
    desk.state.listFails = false;

    await testId('today-error').getByRole('button', { name: 'Try again' }).click();

    await expect.element(testId('today-lines')).toBeVisible();
  });
});

describe('a desk with more tickets than it loads', () => {
  test('still names an open S1 and counts every open ticket of the reader', async () => {
    const tickets = [ticketOf('SHOP', 9, 'Loaded and calm', { in: 'backlog' })];
    const older = [
      ticketOf('SHOP', 2, 'Payments are lost', { in: 'backlog', severity: 'S1' }),
      ticketOf('SHOP', 3, 'Old and mine', { in: 'in-progress', with: ['alice'] }),
    ];
    await openToday('/today?project=all', { tickets, older, total: 2040, feed: [] });

    await expect.element(headline()).toHaveTextContent('1 S1 ticket is open.');
    await expect.element(testId('today-lines')).toHaveTextContent('1 open ticket is yours');
  });
});

describe('one column of titles', () => {
  test('starts every title of the changes at the same place, also without a severity', async () => {
    const tickets = [
      ticketOf('SHOP', 1, 'With a severity', { in: 'in-progress', severity: 'S1' }),
      ticketOf('SHOP', 2, 'Without a severity', { in: 'in-progress' }),
    ];
    const feed = tickets.map((ticket, index) =>
      feedTicket(ticket, [changeBy(`c-${index}`, 'bob', 'title', { at: hoursAgo(index + 1) })]),
    );
    await openToday('/today?project=all&show=news', { tickets, feed });
    await expect.poll(() => keysIn('today-news')().length).toBe(2);
    const lefts = [...document.querySelectorAll('[data-testid="today-news"] [data-row]')].map(
      (title) => title.getBoundingClientRect().left,
    );

    expect(lefts[1]).toBe(lefts[0]);
  });
});

describe('the list of changes', () => {
  const many = () => {
    const tickets = Array.from({ length: 30 }, (_, index) =>
      ticketOf('SHOP', index + 1, `Ticket number ${index + 1}`, { in: 'in-progress', with: ['alice'] }),
    );
    const feed = tickets.map((ticket, index) =>
      feedTicket(ticket, [changeBy(`c-${index}`, 'bob', 'title', { at: hoursAgo((index + 1) / 10), via: 'mcp' })]),
    );
    return { tickets, feed };
  };
  const main = () => document.getElementById('main');
  const rows = () => keysIn('today-news')().length;
  const scrollTo = async (top: number) => {
    main()?.scrollTo(0, top);
    await expect.poll(() => main()?.scrollTop).toBe(top);
  };

  test.each(['/today?project=all&show=news', '/today?project=all&show=news&by=clients'])(
    'is found at the place it was left, also while the changes are read again: %s',
    async (path) => {
      const desk = await openToday(path, many());
      await expect.poll(rows).toBe(20);
      await scrollTo(500);
      await desk.go('/tickets/SHOP-10');
      await expect.element(testId('ticket-back')).toBeVisible();
      let answer = () => {};
      desk.state.feedGate = new Promise<void>((resolve) => {
        answer = resolve;
      });

      await testId('ticket-back').click();

      await expect.poll(rows).toBe(20);
      await expect.poll(() => main()?.scrollTop).toBe(500);
      answer();
      await expect.poll(() => desk.reads('/api/activity')).toBeGreaterThan(1);
      await expect.poll(() => main()?.scrollTop).toBe(500);
    },
  );

  test('keeps the older changes that were loaded when it is found again', async () => {
    const desk = await openToday('/today?project=all&show=news', { ...many(), feedPage: 10 });
    const more = () => testId('today-news').getByRole('button', { name: /more/ });
    await expect.poll(rows).toBe(10);
    await more().click();
    await expect.poll(rows).toBe(20);
    await more().click();
    await expect.poll(rows).toBe(30);
    await scrollTo(900);
    await desk.go('/tickets/SHOP-10');
    await expect.element(testId('ticket-back')).toBeVisible();

    await testId('ticket-back').click();

    await expect.poll(rows).toBe(30);
    await expect.poll(() => main()?.scrollTop).toBe(900);
  });
});

describe('the keyboard', () => {
  test('g h leads to Today, j and k walk the rows and Enter opens one', async () => {
    const desk = await openToday('/board?project=all');
    await expect.element(testId('board')).toBeVisible();

    await press('gh');

    await expect.poll(desk.path).toBe('/today?project=all');
    await expect.element(headline()).toHaveFocus();
    await press('j');
    await expect.element(page.getByRole('link', { name: 'The basket could not be read' })).toHaveFocus();
    await press('j');
    await expect.element(page.getByRole('link', { name: 'Vouchers are taken off twice' }).first()).toHaveFocus();
    await press('k');
    await press('{Enter}');

    await expect.poll(desk.path).toBe('/tickets/SHOP-1');
  });
});

describe('by keyboard alone', () => {
  async function tabTo(target: () => Element) {
    for (let step = 0; step < 60; step += 1) {
      if (document.activeElement === target()) return;
      await userEvent.tab();
    }
    throw new Error('not reached by Tab');
  }

  test('opens a pile from its line, takes a ticket from its menu and says so', async () => {
    const desk = await openToday('/today?project=all');
    await expect.element(line('2 are unassigned')).toBeVisible();

    await tabTo(() => line('2 are unassigned').element());
    await press('{Enter}');
    await expect.poll(desk.path).toBe('/today?project=all&show=nobody');
    await expect.element(button('More for KIOSK-6')).toBeVisible();
    await tabTo(() => button('More for KIOSK-6').element());
    await press('{Enter}');
    await expect.element(menuItem('Take it')).toHaveFocus();
    await press('{Enter}');

    await expect.element(page.getByText('You have KIOSK-6.')).toBeVisible();
    await expect.poll(() => desk.written('PUT', '/api/tickets/KIOSK-6/assignees')).toHaveLength(1);
  });
});

describe('a member', () => {
  test('gets the moves of the workflow and none against it', async () => {
    await openToday('/today?show=others', { me: { role: 'member' } });

    await button('More for SHOP-4').click();

    await expect.element(menuItem('To do')).toBeVisible();
    expect(page.getByText('Against the workflow').query()).toBeNull();
    expect(menuItem('Fix merged').query()).toBeNull();
  });
});

describe('one list for Today and the board', () => {
  test('opens the board within the refresh time without loading the tickets again', async () => {
    const desk = await openToday('/today?project=all');
    await expect.poll(keysIn('today-yours')).toEqual(['SHOP-3', 'KIOSK-5']);
    const reads = desk.reads('/api/tickets?');

    await page.getByRole('navigation', { name: 'Pages' }).getByRole('link', { name: 'Board' }).click();

    await expect.element(testId('board')).toBeVisible();
    expect(desk.reads('/api/tickets?')).toBe(reads);
  });

  test('opens the board with the filter of a link, which stays in the address', async () => {
    const desk = await openToday('/today?project=all');

    await link('1 at S1').click();

    await expect.element(testId('board-total')).toHaveTextContent('1 of 8 tickets at S1, unassigned.');
    await expect.poll(desk.path).toBe('/board?project=all&severity=S1&who=nobody');
    await expect.element(testId('card-title')).toHaveTextContent('The basket could not be read');
  });
});

describe('a desk without tickets', () => {
  test('says so for a project, with what is missing and a new ticket', async () => {
    const overview = acmeOverview().map((project) => (project.key === 'KIOSK' ? { ...project, sources: [] } : project));
    const tickets = acmeTickets().filter((ticket) => ticket.project.key === 'SHOP');
    await openToday('/today?project=KIOSK', { tickets, overview, feed: [] });

    await expect.element(testId('today-empty')).toHaveTextContent('No tickets in Store kiosk yet.');
    await expect.element(testId('connect-source')).toHaveAttribute('href', '/settings/projects/KIOSK/sources');
    await expect.element(testId('file-ticket')).toBeVisible();
  });

  test('tells a member who can connect a source', async () => {
    const overview = acmeOverview().map((project) => ({ ...project, sources: [] }));
    await openToday('/today', { tickets: [], overview, feed: [], me: { role: 'member' } });

    await expect.element(testId('today-empty')).toHaveTextContent('No tickets yet.');
    await expect
      .element(testId('panel'))
      .toHaveTextContent('No error source is connected. Alice and Farah can do that.');
    expect(testId('connect-source').query()).toBeNull();
  });
});

describe('a desk without an error source, once somebody filed a ticket', () => {
  const unconnected = () => acmeOverview().map((project) => ({ ...project, sources: [] }));
  const filed = () => acmeTickets().filter((ticket) => ticket.key === 'KIOSK-5');
  const setup = {
    ...SETUP,
    source: null,
    firstTicket: null,
    closed: false,
    have: { repositories: ['SHOP'], people: true, aiClient: true, tickets: true },
  };

  test('leads an admin from the sentence and from what is still to add', async () => {
    const tickets = [ticketOf('SHOP', 9, 'Write the release notes')];
    await openToday('/today?project=SHOP', { overview: unconnected(), tickets, feed: [], setup });

    await expect
      .element(link('No error source is connected.'))
      .toHaveAttribute('href', '/settings/projects/SHOP/sources');
    const first = testId('next-steps').getByRole('listitem').first();
    await expect.element(first).toHaveTextContent('Connect a program');
    await expect.element(first.getByRole('link')).toHaveAttribute('href', '/settings/projects/SHOP/sources?add');
  });

  test('links each project without one to its sources', async () => {
    await openToday('/today?project=all', { overview: unconnected(), tickets: filed(), feed: [], setup });

    await expect.element(headline()).toHaveTextContent('No error source is connected.');
    await expect.element(headline().getByRole('link')).toHaveAttribute('href', '/settings/projects');
    const kiosk = testId('project-stand').filter({ hasText: 'Store kiosk' });
    await expect
      .element(kiosk.getByRole('link', { name: 'No error source is connected.' }))
      .toHaveAttribute('href', '/settings/projects/KIOSK/sources');
  });

  test('says it to a member without a link', async () => {
    await openToday('/today?project=all', {
      overview: unconnected(),
      tickets: filed(),
      feed: [],
      setup,
      me: { role: 'member' },
    });

    await expect.element(headline()).toHaveTextContent('No error source is connected.');
    expect(link('No error source is connected.').query()).toBeNull();
    expect(testId('next-steps').query()).toBeNull();
  });
});

describe('a desk with a source and no ticket', () => {
  test.each(['member', 'admin'] as const)('tells a %s where new errors appear', async (role) => {
    await openToday('/today?project=all', {
      tickets: [],
      feed: [],
      me: { role },
      setup: { ...SETUP, firstTicket: null, have: { ...SETUP.have, tickets: false } },
    });

    await expect.element(testId('today-waiting-for-errors')).toHaveTextContent('New errors appear here.');
    await expect.element(testId('today-waiting-for-errors')).not.toHaveTextContent('No ticket');
    await expect.element(testId('today-empty')).toHaveTextContent('No tickets yet.');
  });
});

describe('Today on a phone', () => {
  test('writes the lines short, puts the panel above the list and never scrolls sideways', async () => {
    await page.viewport(390, 844);
    await openToday('/today?project=all');

    await expect.element(line('2 yours')).toBeVisible();
    await expect.element(line('1 to review')).toBeVisible();
    await expect.element(line('4 changes')).toBeVisible();
    await expect.poll(sideways).toEqual([]);
  });
});

describe('Today on a phone with long versions', () => {
  const BUILD = `build_${'4f9c2a7d'.repeat(10)}`;
  const COMMIT = '4f9c2a7d1e8b3c6f5a0d9e2b7c4a1f8e6d3b5c9a';
  const cameBack = (number: number, regressedIn: string) =>
    ticketOf('SHOP', number, `Login fails ${number}`, {
      in: 'ready',
      severity: 'S1',
      source: 'error',
      errorsDay: { now: 40, before: 2 },
      regressedAt: hoursAgo(48 + number),
      regressedIn,
    });
  const running = (version: string) =>
    acmeOverview().map((project) => ({
      ...project,
      environments: project.environments.map((environment) => ({ ...environment, version })),
    }));

  test.each([360, 390])('never scrolls sideways at %i px: panel, rows and projects', async (width) => {
    await page.viewport(width, 800);
    await openToday('/today?project=all', {
      tickets: [cameBack(1, BUILD), cameBack(2, BUILD)],
      overview: running(BUILD),
      feed: [],
    });

    await expect.element(testId('today-sub')).toHaveTextContent(BUILD);
    await expect.element(testId('today-row').first()).toHaveTextContent(BUILD);
    await expect.element(testId('project-stand').first()).toHaveTextContent(BUILD);
    await settled();

    expect(sideways()).toEqual([]);
  });

  test('names a whole commit by its first 7 characters in each sentence', async () => {
    await page.viewport(390, 844);
    await openToday('/today?project=all', { tickets: [cameBack(1, COMMIT)], overview: running(COMMIT), feed: [] });

    await expect.element(testId('today-sub')).toHaveTextContent('after 4f9c2a7.');
    await expect.element(testId('today-row').first()).toHaveTextContent('after 4f9c2a7.');
    await expect.element(testId('project-stand').first()).toHaveTextContent('Production 4f9c2a7,');
    expect(document.body.textContent).not.toContain(COMMIT.slice(0, 8));
  });
});

describe('the fake desk', () => {
  test('holds what the specs assume', () => {
    expect(acmeDesk().tickets.map((ticket) => ticket.key)).toEqual([
      'SHOP-1',
      'SHOP-2',
      'SHOP-3',
      'SHOP-4',
      'KIOSK-5',
      'KIOSK-6',
      'SHOP-7',
      'SHOP-8',
    ]);
    expect(errorFields(1, 1).source).toBe('error');
    expect(pullOf(1, 'octocat').author.person).toBeNull();
  });
});

describe('an AI client that asks on Today', () => {
  const PLUS = 'The mail server refuses addresses with a plus sign. Should the shop refuse them too?';

  function asking(extra: Record<string, ReturnType<typeof asksOf>>) {
    return acmeTickets().map((ticket) => ({ ...ticket, ...extra[ticket.key] }));
  }

  const rowQuestion = (key: string) =>
    document.querySelector(`[data-ticket="${key}"] [data-testid="row-question"]`)?.textContent ?? null;

  test('stands first under "Needs a person", quoted, with "Answer", and leaves the changes', async () => {
    const tickets = asking({ 'SHOP-3': asksOf('q-3', PLUS, 'alice') });
    const asked = tickets.find((ticket) => ticket.key === 'SHOP-3') ?? tickets[0];
    const change = changeBy('c-9', 'alice', 'question', { via: 'mcp', text: PLUS });
    const feed = asked === undefined ? [] : [...acmeFeed(tickets), feedTicket(asked, [change])];

    await openToday('/today', { tickets, feed });

    await expect.poll(keysIn('today-needs')).toEqual(['SHOP-3', 'SHOP-1', 'SHOP-2']);
    await expect.poll(() => rowQuestion('SHOP-3')).toBe(`Your AI asks: ${PLUS}`);
    await expect.element(link('Answer SHOP-3')).toHaveAttribute('href', '/tickets/SHOP-3?answer=q-3');
    await expect.poll(keysIn('today-since')).toEqual(['SHOP-7', 'SHOP-4', 'SHOP-2']);
    await expect.poll(keysIn('today-yours')).toEqual(['KIOSK-5']);
    await expect.element(headline()).toHaveTextContent('GET /checkout failed 138 times in 24 hours.');
    await expect.element(link('1 question waits for you.')).toHaveAttribute('href', '/tickets/SHOP-3?answer=q-3');
    await expect.element(line('2 open tickets are yours')).toBeVisible();
    await settled();
    expect(sideways()).toEqual([]);
    await inBothModes();
  });

  test('is answered from there in 1 step, and leaves the list', async () => {
    const desk = await openToday('/today', { tickets: asking({ 'SHOP-3': asksOf('q-3', PLUS, 'alice') }) });

    await link('Answer SHOP-3').click();
    await expect.element(page.getByRole('textbox', { name: 'Answer your AI' })).toHaveFocus();
    await press('Change the mail server.');
    await press('{Control>}{Enter}{/Control}');
    await expect
      .poll(() => desk.written('POST', '/api/tickets/SHOP-3/comments'))
      .toEqual([{ body: 'Change the mail server.', answers: 'q-3' }]);
    await testId('ticket-back').click();

    await expect.poll(keysIn('today-needs')).toEqual(['SHOP-1', 'SHOP-2']);
    expect(testId('today-waiting').query()).toBeNull();
  });

  test('counts the other questions, ends a cut one, and leads to "Needs a person" for several', async () => {
    const cut = { ...asksOf('q-5', 'May the kiosk print the receipt twice', 'bob', 'alice') };
    const tickets = asking({
      'SHOP-3': asksOf('q-3', PLUS, 'alice', 'alice', 3),
      'KIOSK-5': { ...cut, question: { ...cut.question, textCut: true } },
    });
    const desk = await openToday('/today?show=others', { tickets });

    await expect.element(testId('today-waiting')).toHaveTextContent('2 tickets wait for your answer.');
    await button('2 tickets wait for your answer.').click();

    await expect.poll(desk.path).toBe('/today?project=all');
    await expect.poll(keysIn('today-needs')).toEqual(['SHOP-3', 'KIOSK-5', 'SHOP-1', 'SHOP-2']);
    await expect
      .poll(() => document.activeElement?.closest('[data-ticket]')?.getAttribute('data-ticket'))
      .toBe('SHOP-3');
    await expect.poll(() => rowQuestion('SHOP-3')).toBe(`Your AI asks: ${PLUS}2 more questions`);
    await expect.poll(() => rowQuestion('KIOSK-5')).toBe("Bob's AI asks: May the kiosk print the receipt twice…");
  });

  test('for somebody else stays with others, without a quote or an "Answer"', async () => {
    const tickets = asking({ 'SHOP-4': asksOf('q-4', PLUS, 'bob', 'dana') });
    await openToday('/today?show=others', { tickets });

    await expect.poll(keysIn('today-pile')).toContain('SHOP-4');
    await expect
      .poll(() => document.querySelector('[data-ticket="SHOP-4"]')?.textContent ?? '')
      .toContain("Bob's AI asks Dana.");
    expect(rowQuestion('SHOP-4')).toBeNull();
    expect(testId('today-waiting').query()).toBeNull();
  });
});

describe('Try again on what happened', () => {
  test.each([
    { at: '/today', section: 'today-since' },
    { at: '/today?show=news', section: 'today-news' },
  ])('hands the focus to the heading of its section ($section)', async ({ at, section }) => {
    const desk = await openToday(at, { feedFails: true });
    await expect.element(testId('today-feed-failed')).toBeVisible();
    const again = testId('today-feed-failed').getByRole('button', { name: 'Try again' }).element();
    again.focus();
    desk.state.feedFails = false;
    again.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    await expect.poll(() => testId('today-feed-failed').query()).toBeNull();
    await expect.element(testId(section).getByRole('heading')).toHaveFocus();
  });
});
