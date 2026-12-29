import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BOARD_WORKFLOW, type BoardDesk, openBoard } from './board-desk.tsx';
import { barButton, barSays, barText, regionOf, statusRegions } from './settings-desk-parts.ts';
import { hoursAgo, type TicketFields, ticketOf } from './today-desk.tsx';

const testId = (id: string) => page.getByTestId(id);
const panel = () => testId('panel');
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const sentence = () => testId('archive-total');
const rows = () =>
  [...document.querySelectorAll('[data-testid="archive-row"]')].map((row) => row.getAttribute('data-ticket'));
const rowOf = (key: string) => testId('archive-row').filter({ has: page.getByText(key, { exact: true }) });

const SHELF = { key: 'archived', name: 'Archived', category: 'done', color: '#64748b' };

const WORKFLOW = {
  ...BOARD_WORKFLOW,
  transitions: [...BOARD_WORKFLOW.transitions, { id: 'archived-closed', from: 'archived', to: 'closed', name: 'Back' }],
};

function closed(number: number, title: string, fields: TicketFields = {}) {
  return ticketOf('SHOP', number, title, { in: 'closed', closedAt: hoursAgo(72), ...fields });
}

function archived(number: number, title: string, fields: TicketFields = {}) {
  return { ...closed(number, title, { updatedAt: hoursAgo(number), ...fields }), status: SHELF };
}

const live = (fixedAt: string) => ({
  lifecycle: {
    environments: [
      { key: 'production', name: 'Production', isClosing: true, fixed: true, fixedAt, fixedVersion: '2.14.0' },
    ],
  },
});

const ENDED = [
  closed(1, 'The export drops an order', {
    closedBy: { kind: 'user', handle: 'bob', via: 'mcp', withoutComment: true },
    updatedAt: hoursAgo(1),
  }),
  closed(2, 'The basket stays empty', {
    ...live(hoursAgo(50)),
    source: 'error',
    severity: 'S2',
    occurrences: { count: 26, firstSeenAt: hoursAgo(90), lastSeenAt: hoursAgo(60) },
    updatedAt: hoursAgo(2),
  }),
  archived(3, 'The login loops', { closedBy: { kind: 'user', handle: 'alice', via: 'ui' } }),
  archived(4, 'The kiosk screen freezes', { closedBy: { kind: 'github', handle: null, via: 'github' } }),
  archived(5, 'The invoice is wrong'),
];

async function open(path = '/archive?project=all', fields: Parameters<typeof openBoard>[1] = {}) {
  const desk = await openBoard(path, { tickets: ENDED, workflow: WORKFLOW, ...fields });
  await expect.element(testId('archive-total')).toBeVisible();
  return desk;
}

const asked = (desk: BoardDesk) =>
  desk.calls
    .filter((call) => call.path.startsWith('/api/tickets?') && call.path.includes('boardVisibility=archive'))
    .map((call) => new URLSearchParams(call.path.split('?')[1]));

const FRAME = ['/api/installation', '/api/me', '/api/me/notifications', '/api/projects', '/api/ticket-templates'];
const listsAsked = (desk: BoardDesk) =>
  desk.calls.map((call) => call.path).filter((path) => path.startsWith('/api/tickets?'));
const drawnClosed = () =>
  [...document.querySelectorAll('[data-testid="archive-closed"] [data-testid="archive-row"]')].map((row) =>
    row.getAttribute('data-ticket'),
  );
const closedMany = (count: number) =>
  Array.from({ length: count }, (_, index) =>
    closed(index + 1, `Done ${index + 1}`, { updatedAt: hoursAgo(index + 1) }),
  );
const changedNotice = () => page.getByRole('button', { name: /changed. Show/ });
const titleIn = (section: string, index: number) =>
  document.querySelectorAll(`[data-testid="${section}"] [data-row]`)[index];

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

describe('the archive', () => {
  test('says how many are archived and what can go there, and how each ticket ended', async () => {
    await open();

    await expect.element(sentence()).toHaveTextContent('3 tickets are archived.');
    await expect.element(panel()).toHaveTextContent('2 closed tickets can go here.');
    await expect.element(testId('archive-closed')).toHaveTextContent('Closed, still on the board');
    expect(rows()).toEqual(['SHOP-1', 'SHOP-2', 'SHOP-3', 'SHOP-4', 'SHOP-5']);
    await expect.element(rowOf('SHOP-1')).toHaveTextContent("Bob's AI closed it, without a comment, 3 d ago.");
    await expect
      .element(rowOf('SHOP-2'))
      .toHaveTextContent(/Fix live since \d+ \w+, \d\d:\d\d, with 2\.14\.0\. Silent since\./);
    await expect.element(rowOf('SHOP-2')).toHaveTextContent('26 errors, last 3 d ago');
    await expect.element(rowOf('SHOP-3')).toHaveTextContent('You closed it 3 d ago.');
    await expect.element(rowOf('SHOP-4')).toHaveTextContent('GitHub closed it 3 d ago.');
    await expect.element(rowOf('SHOP-5')).toHaveTextContent('Closed.');
  });

  test('archives all with one request, says which one stayed, and brings them back with Undo', async () => {
    const tickets = [...ENDED, closed(6, 'The receipt is blank', { updatedAt: hoursAgo(3) })];
    const desk = await open('/archive?project=all', { tickets, stays: new Set(['SHOP-6']) });

    await button('Archive all 3').click();

    await barSays('2 tickets archived. SHOP-6 stays: Closed does not lead to Archived.');
    expect(desk.written('POST', '/api/tickets/archive')).toEqual([{ keys: ['SHOP-1', 'SHOP-2', 'SHOP-6'] }]);
    await expect.element(sentence()).toHaveTextContent('5 tickets are archived.');
    await expect.element(panel()).toHaveTextContent('1 closed ticket can go here.');

    await barButton('Undo').click();

    await barSays('2 tickets are back.');
    expect(desk.written('POST', '/api/tickets/SHOP-1/status')).toEqual([
      { status: 'closed', force: false, takeBack: true },
    ]);
    expect(desk.written('POST', '/api/tickets/SHOP-2/status')).toEqual([
      { status: 'closed', force: false, takeBack: true },
    ]);
    await expect.element(sentence()).toHaveTextContent('3 tickets are archived.');
    await expect.element(panel()).toHaveTextContent('3 closed tickets can go here.');
  });

  test('archives one ticket with its button, and brings one back to Closed', async () => {
    const desk = await open();

    await rowOf('SHOP-2').getByRole('button', { name: 'Archive' }).click();

    await barSays('SHOP-2 archived.');
    expect(desk.written('POST', '/api/tickets/archive')).toEqual([{ keys: ['SHOP-2'] }]);
    await expect.element(sentence()).toHaveTextContent('4 tickets are archived.');

    await rowOf('SHOP-3').getByRole('button', { name: 'Bring back' }).click();

    await barSays('SHOP-3 moved to Closed.');
    expect(desk.written('POST', '/api/tickets/SHOP-3/status')).toEqual([{ status: 'closed', force: false }]);
    await expect.element(sentence()).toHaveTextContent('3 tickets are archived.');
    await expect.element(testId('archive-closed').getByText('The login loops')).toBeVisible();
  });

  test('leaves the focus on the next row after Archive and Bring back, else on the heading', async () => {
    await open();
    const focused = () => {
      const active = document.activeElement;
      const place = active?.closest('section')?.getAttribute('data-testid');
      const row = active?.matches('[data-row]') === true ? active.closest('[data-ticket]') : null;
      return `${place} ${row?.getAttribute('data-ticket') ?? active?.tagName}`;
    };
    const press = async (key: string, name: string) => {
      await expect.element(rowOf(key)).toBeVisible();
      rowOf(key).getByRole('button', { name }).element().focus();
      await userEvent.keyboard('{Enter}');
    };

    await press('SHOP-1', 'Archive');
    await barSays('SHOP-1 archived.');
    await expect.poll(focused).toBe('archive-closed SHOP-2');

    barButton('Undo').element().focus();
    await userEvent.keyboard('{Enter}');
    await barSays('SHOP-1 is back');
    await expect.poll(focused).toBe('archive-closed SHOP-1');

    await press('SHOP-2', 'Archive');
    await barSays('SHOP-2 archived.');
    await press('SHOP-1', 'Archive');
    await barSays('SHOP-1 archived.');
    await expect.poll(focused).toBe('archive-kept H2');

    const [first, second] = rows();
    await press(first ?? '', 'Bring back');
    await expect.poll(focused).toBe(`archive-kept ${second}`);
  });

  test('keeps Bring back under the text of its row on a phone', async () => {
    await page.viewport(390, 844);
    await open();
    await expect.element(rowOf('SHOP-3').getByRole('button', { name: 'Bring back' })).toBeVisible();
    const row = rowOf('SHOP-3').element();
    const title = row.querySelector('[data-row]')?.getBoundingClientRect().left ?? 0;
    const bringBack = row.querySelector('button')?.getBoundingClientRect();

    expect(bringBack?.left).toBe(title);
  });

  test('shows only one kind through the word of the sentence', async () => {
    const desk = await open();

    await panel()
      .getByRole('button', { name: /^tickets, change what you see/ })
      .click();
    await page.getByRole('menuitemradio', { name: 'errors' }).click();

    await expect.poll(desk.path).toBe('/archive?project=all&kind=error');
    await expect.element(sentence()).toHaveTextContent('No error is archived.');
    expect(rows()).toEqual(['SHOP-2']);
    expect(asked(desk).at(-1)?.get('source')).toBe('error');
  });

  test('says alone that no GitHub issue is archived', async () => {
    await open('/archive?project=all&kind=issue');

    await expect.element(sentence()).toHaveTextContent('No GitHub issue is archived.');
    await expect.element(panel()).not.toHaveTextContent('can go here');
  });

  test('has a field from 9 archived tickets on, and finds by words', async () => {
    const many = Array.from({ length: 9 }, (_, index) =>
      archived(10 + index, index < 2 ? `Voucher ${index}` : `Parcel ${index}`),
    );
    const desk = await open('/archive?project=all', { tickets: many });

    await testId('archive-words').fill('voucher');

    await expect.poll(desk.path).toBe('/archive?project=all&words=voucher');
    await expect.poll(rows).toEqual(['SHOP-10', 'SHOP-11']);
    expect(asked(desk).some((query) => query.get('text') === 'voucher' && query.get('bodies') === 'false')).toBe(true);
    await expect.element(sentence()).toHaveTextContent('9 tickets are archived.');

    await testId('archive-words').fill('nothing at all');

    await expect.element(testId('archive-none')).toHaveTextContent('Nothing has these words.');
    expect(rows()).toEqual([]);
  });

  test('has no field below 9', async () => {
    await open('/archive?project=all', { tickets: Array.from({ length: 8 }, (_, index) => archived(index + 1, 'x')) });

    await expect.element(testId('archive-kept')).toBeVisible();
    expect(testId('archive-words').query()).toBeNull();
  });

  test('opens old links on the same list', async () => {
    const desk = await open('/archive?text=voucher&source=desk&page=2');

    await expect.element(testId('archive-words')).toHaveValue('voucher');
    const first = asked(desk).at(0);
    expect([first?.get('text'), first?.get('source'), first?.get('bodies'), first?.get('limit')]).toEqual([
      'voucher',
      'desk',
      null,
      '100',
    ]);
  });

  test('counts an own change at once beyond the first page, and calls it no news', async () => {
    const many = Array.from({ length: 25 }, (_, index) => archived(index + 1, `Ticket ${index + 1}`));
    await open('/archive?project=all', { tickets: many });
    await expect.element(sentence()).toHaveTextContent('25 tickets are archived.');

    await rowOf('SHOP-3').getByRole('button', { name: 'Bring back' }).click();

    await expect.element(sentence()).toHaveTextContent('24 tickets are archived.');
    await expect.element(rowOf('SHOP-3').getByRole('button', { name: 'Archive' })).toBeVisible();
    expect(page.getByRole('button', { name: /changed. Show it/ }).query()).toBeNull();
  });

  test('shows 20, then 20 more', async () => {
    const many = Array.from({ length: 45 }, (_, index) => archived(index + 1, `Ticket ${index + 1}`));
    await open('/archive?project=all', { tickets: many });
    await expect.poll(() => rows().length).toBe(20);

    button('Show 20 more').element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => rows().length).toBe(40);
    await expect.element(button('Show 5 more')).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => rows().length).toBe(45);
    expect(button(/^Show /).query()).toBeNull();
    const first = document.querySelectorAll('[data-testid="archive-kept"] [data-row]')[40];
    await expect.poll(() => document.activeElement).toBe(first);
  });

  test('keeps the way back and lets j and k walk the rows', async () => {
    const desk = await open();

    await rowOf('SHOP-2').getByRole('link').first().click();
    await expect.poll(desk.path).toBe('/tickets/SHOP-2');
    await userEvent.keyboard('j');
    await expect.poll(desk.path).toBe('/tickets/SHOP-3');
    await userEvent.keyboard('k');
    await expect.poll(desk.path).toBe('/tickets/SHOP-2');
    await testId('ticket-back').click();

    await expect.poll(desk.path).toBe('/archive?project=all');
  });
});

describe('what the archive asks for', () => {
  test('the workflow, the closed, the archived and the people, never the list of the board', async () => {
    const desk = await open();
    await expect.element(rowOf('SHOP-1')).toHaveTextContent("Bob's AI");

    expect(listsAsked(desk)).toEqual([
      '/api/tickets?closedOnBoard=true&sort=updated&direction=desc&limit=200',
      '/api/tickets?boardVisibility=archive&sort=updated&direction=desc&limit=20&offset=0&bodies=false',
    ]);
    const own = desk.calls.map((call) => call.path.split('?')[0] ?? '').filter((path) => !FRAME.includes(path));
    expect(own.sort()).toEqual(['/api/people', '/api/tickets', '/api/tickets', '/api/workflow']);
  });

  test('closed tickets of the chosen kind and project', async () => {
    const desk = await open('/archive?project=SHOP&kind=error');

    await expect.poll(drawnClosed).toEqual(['SHOP-2']);
    expect(listsAsked(desk)).toContain(
      '/api/tickets?closedOnBoard=true&sort=updated&direction=desc&limit=200&source=error&project=SHOP',
    );
    await expect.element(panel()).toHaveTextContent('1 closed ticket can go here.');
  });
});

describe('many closed tickets', () => {
  test('are drawn 20 at first, and the other 10 on demand, with the focus on the first of them', async () => {
    await open('/archive?project=all', { tickets: closedMany(30) });
    await expect.poll(() => drawnClosed().length).toBe(20);
    await expect.element(panel()).toHaveTextContent('30 closed tickets can go here.');
    await expect.element(button('Archive all 30')).toBeVisible();

    button('Show 10 more').element().focus();
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => drawnClosed().length).toBe(30);
    expect(button(/^Show /).query()).toBeNull();
    await expect.poll(() => document.activeElement).toBe(titleIn('archive-closed', 20));
  });

  test('take the focus to the row that slides in when the last drawn one is archived', async () => {
    await open('/archive?project=all', { tickets: closedMany(25) });
    await expect.poll(() => drawnClosed().length).toBe(20);

    rowOf('SHOP-20').getByRole('button', { name: 'Archive' }).element().focus();
    await userEvent.keyboard('{Enter}');

    await barSays('SHOP-20 archived.');
    await expect.poll(() => drawnClosed().at(-1)).toBe('SHOP-21');
    await expect.poll(() => document.activeElement).toBe(titleIn('archive-closed', 19));
  });

  test('are counted beyond the 200 that are held, and the next ones come in without being news', async () => {
    const desk = await open('/archive?project=all', { tickets: closedMany(205) });
    await expect.element(panel()).toHaveTextContent('205 closed tickets can go here.');

    await button('Archive all 200').click();

    await barSays('200 tickets archived.');
    await expect.element(panel()).toHaveTextContent('5 closed tickets can go here.');
    await expect.poll(drawnClosed).toEqual(['SHOP-201', 'SHOP-202', 'SHOP-203', 'SHOP-204', 'SHOP-205']);
    expect(changedNotice().query()).toBeNull();
    expect(desk.written('POST', '/api/tickets/archive')).toMatchObject([{ keys: { length: 200 } }]);
  });

  test('call one that somebody else closed one change, though the oldest leaves the 200', async () => {
    const desk = await open('/archive?project=all', { tickets: closedMany(200) });
    await expect.element(panel()).toHaveTextContent('200 closed tickets can go here.');

    desk.state.tickets = [closed(900, 'New', { updatedAt: hoursAgo(0) }), ...desk.state.tickets];
    window.dispatchEvent(new Event('focus'));

    await expect.element(page.getByRole('button', { name: '1 ticket changed. Show it' })).toBeVisible();
  });

  test('bring the focus to one of those drawn when Undo brings back more than are drawn', async () => {
    const desk = await open('/archive?project=all', { tickets: closedMany(25) });
    await button('Archive all 25').click();
    await barSays('25 tickets archived.');
    desk.state.tickets = desk.state.tickets.map((ticket) =>
      ticket.key === 'SHOP-1' ? { ...ticket, updatedAt: hoursAgo(1000) } : ticket,
    );

    barButton('Undo').element().focus();
    await userEvent.keyboard('{Enter}');

    await barSays('25 tickets are back.');
    await expect.poll(() => titleIn('archive-closed', 0) === document.activeElement).toBe(true);
  });

  test('keep their place and what was shown, when the address gains ?project=all', async () => {
    await page.viewport(1440, 320);
    const kept = Array.from({ length: 45 }, (_, index) => archived(100 + index, `Kept ${index}`));
    const desk = await open('/archive', {
      tickets: [...closedMany(30), ...kept],
      projects: [{ key: 'SHOP', name: 'Online shop' }],
    });
    const main = () => document.querySelector<HTMLElement>('#main');
    const drawnKept = () =>
      document.querySelectorAll('[data-testid="archive-kept"] [data-testid="archive-row"]').length;
    await button('Show 10 more').click();
    await button('Show 20 more').click();
    await expect.poll(drawnKept).toBe(40);
    main()?.scrollTo(0, 40);
    main()?.dispatchEvent(new Event('scroll'));
    expect(desk.path()).toBe('/archive');

    desk.state.projects = [...desk.state.projects, { key: 'KIOSK', name: 'Store kiosk' }];
    window.dispatchEvent(new Event('focus'));
    await expect.poll(desk.path).toBe('/archive?project=all');
    document.querySelector<HTMLElement>('[data-testid="archive-row"] [data-row]')?.click();
    await expect.element(testId('ticket-detail')).toBeVisible();
    await testId('ticket-back').click();

    await expect.poll(desk.path).toBe('/archive?project=all');
    await expect.poll(() => [drawnClosed().length, drawnKept()]).toEqual([30, 40]);
    await expect.poll(() => main()?.scrollTop).toBe(40);
  });
});

describe('what Show more drew, on the way back', () => {
  const drawnKept = () => document.querySelectorAll('[data-testid="archive-kept"] [data-testid="archive-row"]').length;
  const kept = Array.from({ length: 45 }, (_, index) => archived(100 + index, `Kept ${index}`));
  const press = (element: Element | null) => {
    if (!(element instanceof HTMLElement)) throw new Error('nothing to press');
    element.click();
  };

  test.each([
    {
      list: 'closed',
      tickets: closedMany(30),
      more: 'Show 10 more',
      drawn: () => drawnClosed().length,
      after: 30,
      row: '[data-testid="archive-closed"] [data-ticket="SHOP-22"] [data-row]',
    },
    {
      list: 'archived',
      tickets: kept,
      more: 'Show 20 more',
      drawn: drawnKept,
      after: 40,
      row: '[data-testid="archive-kept"] [data-ticket="SHOP-125"] [data-row]',
    },
  ])('the $list list is still there without a scroll in between', async ({ tickets, more, drawn, after, row }) => {
    const desk = await open('/archive?project=all', { tickets });
    await expect.poll(drawn).toBe(20);

    press(button(more).element());
    await expect.poll(drawn).toBe(after);
    press(document.querySelector(row));
    await expect.element(testId('ticket-detail')).toBeVisible();
    await testId('ticket-back').click();

    await expect.poll(desk.path).toBe('/archive?project=all');
    await expect.element(testId('archive-total')).toBeVisible();
    await expect.poll(drawn).toBe(after);
    expect(document.querySelector(row)).not.toBeNull();
  });
});

describe('an empty archive', () => {
  const noArchive = {
    ...BOARD_WORKFLOW,
    statuses: BOARD_WORKFLOW.statuses.filter((status) => status.boardVisibility !== 'archive'),
    transitions: BOARD_WORKFLOW.transitions.filter((move) => move.to !== 'archived'),
  };

  test('says so, and how tickets get there', async () => {
    await open('/archive', { tickets: [] });

    await expect.element(sentence()).toHaveTextContent('The archive is empty.');
    await expect.element(panel()).toHaveTextContent('Closed tickets can go here.');
    expect(testId('archive-kept').query()).toBeNull();
  });

  test('says that no status leads there, with a way to choose one for admins only', async () => {
    await open('/archive', { tickets: [closed(1, 'Done')], workflow: noArchive });

    await expect.element(panel()).toHaveTextContent('No status leads here.');
    await expect
      .element(panel().getByRole('link', { name: 'Choose one' }))
      .toHaveAttribute('href', '/settings/desk/workflow');
    expect(button('Archive').query()).toBeNull();
    await expect.element(sentence()).toHaveTextContent('The archive is empty.');
  });

  test('gives a member no link', async () => {
    await open('/archive', { tickets: [], workflow: noArchive, me: { role: 'member' } });

    await expect.element(panel()).toHaveTextContent('No status leads here.');
    expect(panel().getByRole('link', { name: 'Choose one' }).query()).toBeNull();
  });
});

describe('the archive on a slow or broken desk', () => {
  test('shows that it is loading', async () => {
    await openBoard('/archive', { hang: new Set(['board']) });

    await expect.element(page.getByRole('heading', { name: 'Archive' })).toBeVisible();
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
  });

  test('says when it cannot be read, and tries again', async () => {
    const desk = await openBoard('/archive', { tickets: ENDED, fail: new Set(['board']) });
    await expect.element(testId('archive-error')).toHaveTextContent('The archive could not be loaded.');
    expect(panel().element().contains(testId('archive-error').element())).toBe(true);
    desk.state.fail.clear();

    await button('Try again').click();

    await expect.element(sentence()).toHaveTextContent('3 tickets are archived.');
  });

  test('gives the focus to the heading of what follows Try again', async () => {
    const desk = await openBoard('/archive', { tickets: ENDED, fail: new Set(['board']) });
    const heading = () => page.getByRole('heading', { level: 1 });
    await expect.element(testId('archive-error')).toBeVisible();

    desk.state.hang.add('board');
    await button('Try again').click();
    await expect.element(heading()).toHaveFocus();
    desk.release();

    await expect.element(heading()).toHaveTextContent('The archive could not be loaded.');
    await expect.element(heading()).toHaveFocus();
    desk.state.fail.clear();
    await button('Try again').click();

    await expect.element(sentence()).toHaveTextContent('3 tickets are archived.');
    await expect.element(heading()).toHaveFocus();
  });

  test('says that it is old in a place that a screen reader hears', async () => {
    const desk = await open();
    await expect.element(sentence()).toBeVisible();
    const before = statusRegions();

    desk.state.fail.add('board');
    window.dispatchEvent(new Event('focus'));

    await expect.element(testId('archive-refresh-error'), { timeout: 40_000 }).toBeVisible();
    expect(before.has(regionOf('archive-refresh-error'))).toBe(true);
  });

  test('forces the way back for an admin where the workflow has none', async () => {
    const desk = await open('/archive?project=all', { workflow: BOARD_WORKFLOW });

    await rowOf('SHOP-2').getByRole('button', { name: 'Archive' }).click();
    await barButton('Undo').click();

    await barSays('SHOP-2 is back in Closed.');
    expect(desk.written('POST', '/api/tickets/SHOP-2/status')).toEqual([
      { status: 'closed', force: true, takeBack: true },
    ]);
  });

  test('says when Undo could not be sent, and sends it again when told to', async () => {
    const desk = await open('/archive?project=all', {
      tickets: [closed(1, 'The export drops an order'), closed(2, 'The basket stays empty')],
    });
    await button('Archive all 2').click();
    await barSays('2 tickets archived.');
    desk.state.fail.add('move');

    await barButton('Undo').click();

    await barSays('2 tickets are not back. The desk made a mistake.');
    expect(barText()).not.toContain('changed since');
    desk.state.fail.delete('move');
    await barButton('Try again').click();
    await barSays('2 tickets are back.');
    await expect.element(panel()).toHaveTextContent('2 closed tickets can go here.');
  });

  test('says nothing about the tickets when Undo finds the session ended', async () => {
    const desk = await open('/archive?project=all', {
      tickets: [closed(1, 'The export drops an order'), closed(2, 'The basket stays empty')],
    });
    await button('Archive all 2').click();
    await barSays('2 tickets archived.');
    desk.state.signedOut = true;
    const moves = () => desk.calls.filter((call) => call.method === 'POST' && call.path.endsWith('/status'));

    await barButton('Undo').click();

    await expect.poll(moves).toHaveLength(1);
    await expect.element(rowOf('SHOP-1').getByRole('button', { name: 'Bring back' })).toBeEnabled();
    expect(barText()).toBe('');
    expect(moves()).toHaveLength(1);
  });

  test('says when nothing could be archived', async () => {
    const desk = await open('/archive?project=all', { stays: new Set(['SHOP-1', 'SHOP-2']) });

    await button('Archive all 2').click();

    await barSays('2 tickets stay on the board.');
    expect(barButton('Undo').query()).toBeNull();
    expect(desk.written('POST', '/api/tickets/archive')).toEqual([{ keys: ['SHOP-1', 'SHOP-2'] }]);
  });
});
