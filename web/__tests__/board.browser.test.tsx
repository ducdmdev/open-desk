import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { type BoardDesk, openBoard } from './board-desk.tsx';
import { regionOf, statusRegions } from './settings-desk-parts.ts';
import { acmeOverview, acmeTickets, hoursAgo, ticketOf } from './today-desk.tsx';

const testId = (id: string) => page.getByTestId(id);
const cards = () =>
  [...document.querySelectorAll('[data-testid="ticket-card"]')].map((card) => card.getAttribute('data-ticket'));
const sorted = () => cards().sort();
const cardsOf = (status: string) =>
  [...document.querySelectorAll(`[data-status="${status}"] [data-testid="ticket-card"]`)].map((card) =>
    card.getAttribute('data-ticket'),
  );
const sentence = () => page.getByRole('heading', { level: 1 });
const panel = () => testId('panel');
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
const word = (name: string) => panel().getByRole('button', { name: new RegExp(`^${name}, change`) });
const filterButton = () => button('Filter the board');
const entry = (name: string | RegExp) => page.getByRole('menuitem', { name, exact: typeof name === 'string' });
const choice = (name: string | RegExp) => page.getByRole('menuitemradio', { name, exact: typeof name === 'string' });
const choices = () =>
  [...([...document.querySelectorAll('[role="menu"]')].at(-1)?.querySelectorAll('[role="menuitemradio"]') ?? [])].map(
    (item) => item.textContent,
  );
const searches = (desk: BoardDesk) =>
  desk.calls
    .filter((call) => call.path.startsWith('/api/tickets?') && call.path.includes('text='))
    .map((call) => new URLSearchParams(call.path.split('?')[1]).get('text'));

async function openPart(name: string): Promise<void> {
  await filterButton().click();
  await entry(name).click();
}

async function said(text: string | RegExp): Promise<void> {
  await expect.element(sentence()).toHaveTextContent(text);
}

const EVERY = ['KIOSK-5', 'KIOSK-6', 'SHOP-1', 'SHOP-2', 'SHOP-3', 'SHOP-4', 'SHOP-7', 'SHOP-8'];

async function open(path = '/board?project=all', fields: Parameters<typeof openBoard>[1] = {}) {
  const desk = await openBoard(path, fields);
  await expect.element(testId('card-title').first()).toBeVisible();
  return desk;
}

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

describe('the sentence of the band', () => {
  test('counts the tickets and says in which projects and in which order', async () => {
    await open();

    await said(/^8 tickets\.$/);
    await expect.element(panel()).toHaveTextContent('In all projects, most urgent first.');
    expect(button('Keep view').query()).toBeNull();
    expect(button('Show all').query()).toBeNull();
    expect(sorted()).toEqual(EVERY);
  });

  test('says one project without asking which', async () => {
    await openBoard('/board', {
      projects: [{ key: 'SHOP', name: 'Online shop' }],
      tickets: acmeTickets().filter((ticket) => ticket.project.key === 'SHOP'),
    });

    await said(/^6 tickets\.$/);
    await expect.element(panel()).toHaveTextContent('Most urgent first.');
    expect(word('all projects').query()).toBeNull();
  });

  test('says each filter as a word and takes one out, leaving the others and the project', async () => {
    const desk = await open('/board?project=all&who=u-alice&severity=S1');
    await said('1 of 8 tickets at S1, with you.');
    expect(cards()).toEqual(['SHOP-3']);

    await word('at S1').click();
    await expect.element(choice(/^S1/)).toHaveAttribute('aria-checked', 'true');
    expect(choices()).toEqual(['S11', 'S21']);
    await entry('Remove this filter').click();

    await said('2 of 8 tickets with you.');
    await expect.poll(sorted).toEqual(['KIOSK-5', 'SHOP-3']);
    expect(desk.path()).toBe('/board?project=all&who=u-alice');
    await expect.element(filterButton()).toHaveFocus();
  });

  test('changes a filter through its word', async () => {
    const desk = await open('/board?project=all&severity=S1');

    await word('at S1').click();
    await choice(/^S2/).click();

    await said('2 of 8 tickets at S2.');
    expect(desk.path()).toBe('/board?project=all&severity=S2');
  });

  test('takes every filter away with Show all, keeping the project', async () => {
    const desk = await open('/board?project=SHOP&severity=S1&order=changed&words=cart');
    await said(/^1 of 6 tickets at S1, about “cart”\.$/);

    await button('Show all').click();

    await said(/^6 tickets\.$/);
    expect(desk.path()).toBe('/board?project=SHOP');
    await expect.element(filterButton()).toHaveFocus();
  });

  test('orders by the word of the sentence', async () => {
    const tickets = acmeTickets().map((ticket) =>
      ticket.key === 'SHOP-8' ? { ...ticket, updatedAt: hoursAgo(0.01) } : ticket,
    );
    const desk = await open('/board?project=all', { tickets });
    expect(cardsOf('ready')).toEqual(['SHOP-1', 'KIOSK-6', 'SHOP-8']);

    await word('most urgent').click();
    await choice('last changed first').click();

    await expect.poll(() => cardsOf('ready')[0]).toBe('SHOP-8');
    expect(desk.path()).toBe('/board?project=all&order=changed');
    await word('last changed').click();
    await choice('most errors in 24 h first').click();
    await expect.poll(() => cardsOf('ready')).toEqual(['SHOP-1', 'SHOP-8', 'KIOSK-6']);
  });

  test('chooses the project through its word', async () => {
    const desk = await open('/board?project=all&severity=S2');

    await word('all projects').click();
    await testId('project-entry-KIOSK').click();

    await said('1 of 2 tickets at S2.');
    expect(desk.path()).toBe('/board?project=KIOSK&severity=S2');
    await expect.element(word('Store kiosk')).toBeVisible();
  });

  test('says that only the tickets changed last are here', async () => {
    await open('/board?project=all', { total: 2431 });

    await expect.element(testId('board-truncated')).toHaveTextContent('Only the 8 changed last, of 2,431.');
  });
});

describe('the filter menu', () => {
  test('offers each filter with the tickets the board would then show, and sets it', async () => {
    const desk = await open();

    await openPart('Severity');
    await expect.element(choice(/^S1/)).toBeVisible();
    expect(choices()).toEqual(['S12', 'S22', 'S32']);
    await choice(/^S1/).click();

    await said('2 of 8 tickets at S1.');
    await expect.poll(sorted).toEqual(['SHOP-1', 'SHOP-3']);
    expect(desk.path()).toBe('/board?project=all&severity=S1');
  });

  test('leaves out what would show nothing, and offers who has it, nobody first and you', async () => {
    await open('/board?project=all&severity=S3');

    await openPart('Who has it');

    await expect.element(choice(/^Nobody/)).toBeVisible();
    expect(choices()).toEqual(['Nobody1', 'Dana1']);
  });

  test('keeps the parts that filter, with their names, and muted last', async () => {
    const tickets = acmeTickets().map((ticket) =>
      ticket.key === 'SHOP-4'
        ? { ...ticket, author: { kind: 'user', userId: 'u-bob', handle: 'bob' }, priority: 'P2', labels: ['ui'] }
        : ticket,
    );
    await open('/board?project=all', { tickets });

    await filterButton().click();

    await expect.element(entry('Severity')).toBeVisible();
    expect(
      page
        .getByRole('menuitem')
        .elements()
        .map((item) => item.textContent),
    ).toEqual([
      'Severity',
      'Who has it',
      'What it is',
      'New, failing or blocked',
      'Label',
      'Environment',
      'Priority',
      'Filed by',
    ]);
    await expect.element(choice(/^Muted/)).toHaveTextContent('Muted1');
    await choice(/^Muted/).click();
    await said('1 of 8 tickets, muted.');
    expect(cards()).toEqual(['SHOP-8']);
  });

  test('offers no failed checks to a reader without GitHub rights', async () => {
    const desk = await open('/board?project=all&is=failing', { me: { githubVisible: false } });
    await said(/^8 tickets\.$/);

    await openPart('New or blocked');

    await expect.element(choice(/^New in 24 h/)).toBeVisible();
    expect(choices().join()).not.toContain('failed checks');
    expect(desk.path()).toBe('/board?project=all&is=failing');
  });

  test('works by keyboard', async () => {
    await open();
    filterButton().element().focus();

    await userEvent.keyboard('{Enter}');
    await expect.element(entry('Severity')).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}');
    await expect.element(choice(/^S1/)).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await said('2 of 8 tickets at S1.');
    await expect.element(filterButton()).toHaveFocus();
  });
});

describe('a link to a filtered board', () => {
  test('of Today keeps its filters in the address', async () => {
    const desk = await open('/board?project=all&severity=S1&who=nobody');

    await said('1 of 8 tickets at S1, unassigned.');
    expect(cards()).toEqual(['SHOP-1']);
    expect(desk.path()).toBe('/board?project=all&severity=S1&who=nobody');
  });

  test('to the muted tickets', async () => {
    await open('/board?project=all&muted=1');

    await said('1 of 8 tickets, muted.');
    expect(cards()).toEqual(['SHOP-8']);
  });

  test('leaves out what it does not know, without a word about it', async () => {
    await open('/board?project=all&severity=S9&who=u-ghost&kind=nothing&order=never');

    await said(/^8 tickets\.$/);
    expect(sorted()).toEqual(EVERY);
  });

  test('shows a filter that nothing matches, and the way back to all', async () => {
    const desk = await openBoard('/board?project=all&label=gone');

    await expect.element(testId('board-no-match')).toHaveTextContent('No ticket fits.');
    await said('0 of 8 tickets labelled gone.');
    button('Show all 8').element().focus();
    await userEvent.keyboard('{Enter}');

    await expect.poll(sorted).toEqual(EVERY);
    expect(desk.path()).toBe('/board?project=all');
    await expect.poll(() => document.activeElement?.tagName).toBe('H2');
  });
});

describe('saved views', () => {
  const view = (name: string, filters: Record<string, unknown>) => ({
    id: `v-${name}`,
    name,
    filters: {
      text: '',
      submitted: false,
      origin: { source: null, project: null },
      assignee: { kind: 'all' as const },
      label: null,
      severity: null,
      priority: null,
      environment: null,
      ...filters,
    },
  });

  test('keeps what the board shows under a name, and says that it is kept', async () => {
    const desk = await open('/board?project=SHOP&severity=S1&who=u-alice&order=changed');

    await button('Keep view').click();
    await expect.element(page.getByRole('dialog', { name: 'Keep this view' })).toBeVisible();
    await button('Keep view').last().click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('It needs a name.');
    await page.getByRole('textbox', { name: 'Name' }).fill('My S1');
    await button('Keep view').last().click();

    await expect.element(page.getByText('View kept as “My S1”')).toBeVisible();
    await expect.element(panel().getByText('Kept as “My S1”')).toBeVisible();
    await expect.element(panel().getByText('Kept as “My S1”')).toHaveFocus();
    expect(desk.written('POST', '/api/me/board-views')).toEqual([
      {
        name: 'My S1',
        filters: {
          text: '',
          submitted: false,
          origin: { source: null, project: 'SHOP' },
          assignee: { kind: 'me' },
          label: null,
          severity: 'S1',
          priority: null,
          environment: null,
          order: 'changed',
        },
      },
    ]);
  });

  test('says under the name why a view is not kept, and keeps the name', async () => {
    const desk = await open('/board?project=all&severity=S1', { views: [view('Mine', { severity: 'S2' })] });

    await button('Keep view').click();
    const name = page.getByRole('textbox', { name: 'Name' });
    await name.fill('mine');
    await button('Keep view').last().click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('You have a view with this name.');
    desk.state.refuseView = true;
    await name.fill('dana@acme.test');
    await button('Keep view').last().click();

    await expect.element(page.getByRole('alert')).toHaveTextContent('Not kept. Check the name.');
    await expect.element(name).toHaveValue('dana@acme.test');
    await expect.element(name).toHaveAttribute('aria-invalid', 'true');
    await expect.element(name).toHaveFocus();
  });

  test('gives the focus back to Keep view when the dialog is left without keeping', async () => {
    await open('/board?project=all&severity=S1');

    for (const leave of [() => userEvent.keyboard('{Escape}'), () => button('Close').click()]) {
      await button('Keep view').click();
      await expect.element(page.getByRole('textbox', { name: 'Name' })).toHaveFocus();
      await leave();
      await expect.element(button('Keep view')).toHaveFocus();
    }
  });

  test('opens a view with its project, its filters and its order', async () => {
    const stored = view('Kiosk only', { origin: { source: null, project: 'KIOSK' }, order: 'changed' });
    const desk = await open('/board?project=all', { views: [stored] });

    await filterButton().click();
    await entry('Kiosk only').click();

    await said(/^2 tickets\.$/);
    expect(desk.path()).toBe('/board?project=KIOSK&order=changed');
    expect(window.localStorage.getItem('desk.project')).toBe('KIOSK');
  });

  test('opens a view saved before the new board as the same tickets, and names it', async () => {
    const stored = view('Unassigned', { assignee: { kind: 'none' } });
    const desk = await open('/board?project=all', { views: [stored] });

    await filterButton().click();
    await entry('Unassigned').click();

    await said('3 of 8 tickets, unassigned, closed ones too.');
    await expect.poll(sorted).toEqual(['KIOSK-6', 'SHOP-1', 'SHOP-8']);
    expect(desk.path()).toBe('/board?project=all&who=unassigned');
    await expect.element(panel().getByText('Kept as “Unassigned”')).toBeVisible();
  });

  test('lists 5 and folds all of them under their number', async () => {
    const views = Array.from({ length: 7 }, (_, index) => ({
      ...view(`View ${index + 1}`, { severity: 'S1' }),
      id: `v-${index}`,
    }));
    await open('/board?project=all', { views });

    await filterButton().click();

    await expect.element(entry('View 5')).toBeVisible();
    expect(entry('View 6').query()).toBeNull();
    await entry('All 7 views').click();
    await expect.element(entry('View 7')).toBeVisible();
  });

  test('removes a view at once and brings it back with Undo', async () => {
    const desk = await open('/board?project=all', { views: [view('Loud', { severity: 'S1' })] });

    await openPart('Remove a view');
    await entry('Loud').last().click();
    await expect.element(page.getByText('“Loud” is removed.')).toBeVisible();
    expect(desk.state.views).toEqual([]);
    await button('Undo').click();

    await expect.poll(() => desk.state.views.map((one) => one.name)).toEqual(['Loud']);
    await filterButton().click();
    await expect.element(entry('Loud')).toBeVisible();
  });

  test('says that the views could not be loaded, and tries again; the board works without them', async () => {
    const desk = await open('/board?project=all', { fail: new Set(['views']) });

    await filterButton().click();
    await expect.element(page.getByText('Your views could not be loaded.')).toBeVisible();
    desk.state.fail.clear();
    desk.state.views = [view('Loud', { severity: 'S1' })];
    await entry('Try again').click();

    await expect.element(entry('Loud')).toBeVisible();
    await expect.element(entry('Severity')).toBeVisible();
  });
});

describe('a board that cannot be read', () => {
  test('gives the focus to the heading of what follows Try again', async () => {
    const desk = await openBoard('/board?project=all', { fail: new Set(['board']) });
    await expect.element(testId('board-error')).toBeVisible();

    desk.state.hang.add('board');
    await button('Try again').click();
    await said('Board.');
    await expect.element(sentence()).toHaveFocus();
    desk.release();

    await said('The board could not be loaded.');
    await expect.element(sentence()).toHaveFocus();
    desk.state.fail.clear();
    await button('Try again').click();

    await said('8 tickets.');
    await expect.element(sentence()).toHaveFocus();
  });
});

describe('words on the board', () => {
  const bodyParams = (desk: BoardDesk) =>
    desk.calls
      .filter((call) => call.path.startsWith('/api/tickets?') && call.path.includes('text='))
      .map((call) => new URLSearchParams(call.path.split('?')[1]).get('bodies'));

  test('keep what the server finds by them, without reading GitHub', async () => {
    const desk = await open('/board?project=all&words=voucher', {
      search: { keys: [], coverage: 'complete', deep: ['SHOP-4'] },
    });

    await said('2 of 8 tickets about “voucher”.');
    await expect.poll(sorted).toEqual(['SHOP-2', 'SHOP-4']);
    expect(searches(desk)).toEqual(['voucher']);
    expect(bodyParams(desk)).toEqual(['false']);
    expect(desk.path()).toBe('/board?project=all&words=voucher');
  });

  test('of a link that asked GitHub read the texts of its issues again', async () => {
    const desk = await open('/board?project=all&words=voucher&search=1', {
      search: { keys: ['SHOP-4'], coverage: 'complete' },
    });

    await said('2 of 8 tickets about “voucher”.');
    expect(bodyParams(desk)).toEqual([null]);
  });

  test('keep the other filters on what the server found', async () => {
    await open('/board?project=all&severity=S3&words=voucher&search=1', {
      search: { keys: ['SHOP-4'], coverage: 'complete' },
    });

    await said('1 of 8 tickets at S3, about “voucher”.');
    expect(cards()).toEqual(['SHOP-4']);
  });

  test('says that GitHub was not searched whole', async () => {
    await open('/board?project=all&words=voucher&search=1', { search: { keys: [], coverage: 'rate_limited' } });

    await expect
      .element(testId('board-search-notice'))
      .toHaveTextContent('GitHub search is rate-limited. Showing available matches.');
  });

  test('says that it searches, and that the search failed, with another try', async () => {
    const desk = await openBoard('/board?project=all&words=voucher&search=1', { hang: new Set(['search']) });
    await expect.element(testId('board-search-pending')).toHaveTextContent('Searching the texts of GitHub issues');
    desk.state.hang.clear();
    desk.state.fail.add('search');

    await desk.go('/board?project=all&words=vouch&search=1');

    await expect.element(testId('board-search-error')).toHaveTextContent('The search did not work.');
    desk.state.fail.clear();
    await button('Try again').click();
    await expect.poll(() => testId('board-search-error').query()).toBeNull();
    expect(cards()).toEqual(['SHOP-2']);
  });

  test('are taken out with their phrase', async () => {
    const desk = await open('/board?project=all&words=voucher&search=1');
    await said('1 of 8 tickets about “voucher”.');

    await word('about “voucher”').click();
    await entry('Remove this filter').click();

    await said('8 tickets.');
    expect(desk.path()).toBe('/board?project=all');
  });
});

describe('a board without tickets', () => {
  const sourceless = acmeOverview().map((project) => (project.key === 'KIOSK' ? { ...project, sources: [] } : project));
  const tickets = acmeTickets().filter((ticket) => ticket.project.key === 'SHOP');

  test('says what is missing and leads an admin to the sources of the project', async () => {
    await openBoard('/board?project=KIOSK', { tickets, overview: sourceless });

    await expect.element(testId('board-empty')).toHaveTextContent('No tickets here yet. No error source is connected.');
    await expect.element(testId('connect-source')).toHaveAttribute('href', '/settings/projects/KIOSK/sources');
    await expect.element(testId('file-ticket')).toHaveTextContent('New ticket');
  });

  test('tells a member who can connect one', async () => {
    await openBoard('/board?project=KIOSK', { tickets, overview: sourceless, me: { role: 'member' } });

    await expect.element(testId('board-empty')).toHaveTextContent('Alice and Farah can do that.');
    expect(testId('connect-source').query()).toBeNull();
    await expect.element(testId('file-ticket')).toBeVisible();
  });

  test('offers a new ticket where a source is connected, and says no more', async () => {
    await openBoard('/board?project=all', { tickets: [] });

    await expect.element(testId('board-empty')).toHaveTextContent(/^No tickets here yet\.New ticket$/);
    await said(/^0 tickets\.$/);
  });
});

describe('a board with more tickets than it loads', () => {
  test('says at each status how many older ones are not loaded, and the total of the desk', async () => {
    await open('/board?project=all', {
      total: 2040,
      statusTotals: { backlog: 2038, ready: 2 },
      tickets: [
        ticketOf('SHOP', 1, 'Waits', { in: 'backlog' }),
        ticketOf('SHOP', 2, 'Also waits', { in: 'backlog' }),
        ticketOf('SHOP', 3, 'Next', { in: 'ready' }),
        ticketOf('SHOP', 4, 'Next but one', { in: 'ready' }),
      ],
    });

    await said(/^2,040 tickets\./);
    await expect.element(testId('status-older')).toHaveTextContent('2,036 older ones are not loaded.');
    expect(document.querySelectorAll('[data-testid="status-older"]')).toHaveLength(1);
    await expect.element(page.getByRole('heading', { name: /^Backlog/ })).toHaveTextContent('Backlog2,038');
  });
});

describe('the board on a phone', () => {
  test('keeps the 4 buttons of its groups in one line', async () => {
    await page.viewport(390, 844);
    await open('/board?project=all', {
      tickets: [
        ticketOf('SHOP', 1, 'Waits', { in: 'backlog' }),
        ticketOf('SHOP', 2, 'Worked on', { in: 'in-progress', with: ['alice'] }),
        ticketOf('SHOP', 3, 'Merged', { in: 'fix-merged' }),
        ticketOf('SHOP', 4, 'Done', { in: 'closed', closedAt: hoursAgo(1) }),
      ],
    });
    const nav = page.getByRole('navigation', { name: 'Groups' });
    await expect.element(nav.getByRole('button', { name: 'Done 1' })).toBeVisible();
    const buttons = [...nav.element().querySelectorAll('button')].map((one) => one.getBoundingClientRect());

    expect(buttons.map((box) => box.top)).toEqual(buttons.map(() => buttons[0]?.top));
    expect(buttons.at(-1)?.right).toBeLessThanOrEqual(nav.element().getBoundingClientRect().right);
  });
});

describe('the states of the board', () => {
  test('lines in the shape of the board while it loads', async () => {
    await openBoard('/board?project=all', { hang: new Set(['board']) });

    await expect.element(testId('board-loading')).toBeVisible();
    expect(testId('board-loading').element().children.length).toBeGreaterThan(2);
  });

  test('a failed load says so and tries again', async () => {
    const desk = await openBoard('/board?project=all', { fail: new Set(['board']) });
    await expect.element(testId('board-error')).toHaveTextContent('The board could not be loaded.');
    expect(panel().element().contains(testId('board-error').element())).toBe(true);

    desk.state.fail.clear();
    await button(/try again/i).click();

    await expect.poll(sorted).toEqual(EVERY);
  });

  test('a failed refresh keeps the board and says so', { timeout: 60_000 }, async () => {
    const desk = await open();

    const before = statusRegions();
    desk.state.fail.add('board');

    await expect.element(testId('board-refresh-error'), { timeout: 40_000 }).toHaveTextContent(/^As of \d{2}:\d{2}\. /);
    expect(sorted()).toEqual(EVERY);
    expect(before.has(regionOf('board-refresh-error'))).toBe(true);
    const warning = testId('board-refresh-error').element();
    const reads = desk.reads('/api/tickets');
    window.dispatchEvent(new Event('focus'));
    await expect.poll(() => desk.reads('/api/tickets')).toBeGreaterThan(reads);
    expect(testId('board-refresh-error').element()).toBe(warning);
  });

  test('announces only changes to what a filtered board shows', { timeout: 60_000 }, async () => {
    const desk = await open('/board?project=all&severity=S1');

    desk.state.tickets = [
      ...desk.state.tickets,
      ticketOf('SHOP', 9, 'A lost order', { severity: 'S1' }),
      ticketOf('SHOP', 10, 'A small thing', { severity: 'S4' }),
    ];

    await expect.element(button(/changed\. Show/), { timeout: 40_000 }).toHaveTextContent('1 ticket changed. Show it');
  });

  test(
    'keeps the cards where they are while others change them, and offers the changes',
    { timeout: 60_000 },
    async () => {
      const desk = await open();

      desk.state.tickets = [...desk.state.tickets, ticketOf('SHOP', 9, 'A second voucher breaks the total')];

      await expect.element(button('1 ticket changed. Show it'), { timeout: 40_000 }).toBeVisible();
      expect(sorted()).toEqual(EVERY);
      button('1 ticket changed. Show it').element().focus();
      await userEvent.keyboard('{Enter}');

      await expect.poll(() => cards()).toContain('SHOP-9');
      await expect.poll(() => document.activeElement?.tagName).toBe('H2');
    },
  );
});

describe('Try again on the board hands the focus on', () => {
  test('after a search that failed, to the sentence', async () => {
    const desk = await openBoard('/board?project=all&words=voucher&search=1', { fail: new Set(['search']) });
    await expect.element(testId('board-search-error')).toBeVisible();
    const again = button('Try again').element();
    again.focus();
    desk.state.fail.clear();
    again.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    await expect.poll(() => testId('board-search-error').query()).toBeNull();
    await expect.element(sentence()).toHaveFocus();
  });

  test('after views that failed, stays in the menu', async () => {
    const desk = await open('/board?project=all', { fail: new Set(['views']) });
    await filterButton().click();
    await expect.element(page.getByText('Your views could not be loaded.')).toBeVisible();
    desk.state.fail.clear();
    desk.state.views = [
      {
        id: 'v-loud',
        name: 'Loud',
        filters: {
          text: '',
          submitted: false,
          origin: { source: null, project: null },
          assignee: { kind: 'all' as const },
          label: null,
          severity: 'S1',
          priority: null,
          environment: null,
        },
      },
    ];
    entry('Try again').element().focus();

    await userEvent.keyboard('{Enter}');

    await expect.element(entry('Loud')).toBeVisible();
    await expect.poll(() => document.activeElement?.closest('[role="menu"]')).not.toBeNull();
    expect(document.activeElement?.getAttribute('role')).toBe('menuitem');
  });
});
