import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, sideways } from './axe-checks.ts';
import { type BoardDesk, openBoard } from './board-desk.tsx';
import { BROKEN, breakCall } from './dialog-parts.ts';
import { barSays } from './settings-desk-parts.ts';
import { acmeTickets, type FakeTicket, hoursAgo, type TicketFields, ticketOf } from './today-desk.tsx';

const testId = (id: string) => page.getByTestId(id);
const field = () => page.getByRole('combobox', { name: 'Find' });
const answers = () => page.getByRole('listbox', { name: 'Answers' });
const options = () => [...document.querySelectorAll('[role="listbox"] [role="option"]')];
const texts = () => options().map((option) => option.textContent ?? '');
const ticketsListed = () => texts().flatMap((text) => /(SHOP|KIOSK)-\d+(?=, )/.exec(text)?.[0] ?? []);
const option = (name: string | RegExp) => page.getByRole('option', { name, exact: typeof name === 'string' });
const groups = () =>
  [...document.querySelectorAll('[role="listbox"] [role="group"]')].map(
    (group) => group.querySelector('[role="presentation"]')?.textContent,
  );
const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });

const rule = {
  id: 'r-1',
  project: 'SHOP',
  field: 'message' as const,
  pattern: '*reset by peer*',
  reason: 'The mail provider does this.',
  enabled: true,
  droppedCount: 0,
  lastDroppedAt: null,
};

const view = {
  id: 'v-1',
  name: 'Loud voucher',
  filters: {
    text: '',
    submitted: false,
    origin: { source: null, project: null },
    assignee: { kind: 'all' as const },
    label: null,
    severity: 'S2' as const,
    priority: null,
    environment: null,
  },
};

async function open(path = '/board?project=all', fields: Parameters<typeof openBoard>[1] = {}) {
  const desk = await openBoard(path, fields);
  await expect.element(testId('card-title').first()).toBeVisible();
  return desk;
}

async function openFind(typed?: string): Promise<void> {
  await userEvent.keyboard('{Control>}k{/Control}');
  await expect.element(field()).toHaveFocus();
  if (typed !== undefined) await field().fill(typed);
}

const asked = (desk: BoardDesk, shelf: 'board' | 'archive') =>
  desk.calls
    .filter((call) => call.path.startsWith('/api/tickets?') && call.path.includes('text='))
    .filter((call) => call.path.includes('boardVisibility=archive') === (shelf === 'archive'))
    .map((call) => new URLSearchParams(call.path.split('?')[1]));

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

describe('opening Find', () => {
  test('by Command or Control K, the slash and the button, and Escape gives the focus back', async () => {
    await open();
    const filter = button('Filter the board');
    filter.element().focus();

    await openFind();
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => field().query()).toBeNull();
    await expect.element(filter).toHaveFocus();

    await userEvent.keyboard('{Meta>}k{/Meta}');
    await expect.element(field()).toHaveFocus();
    await userEvent.keyboard('{Escape}');

    await userEvent.keyboard('/');
    await expect.element(field()).toHaveValue('');
    await userEvent.keyboard('{Escape}');

    await testId('find-button').click();
    await expect.element(field()).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.element(testId('find-button')).toHaveFocus();
  });

  test('opens anew after it broke once', async () => {
    await open();
    const repair = breakCall(window, 'matchMedia', (query) => query === '(prefers-color-scheme: dark)');
    try {
      await userEvent.keyboard('{Control>}k{/Control}');
      await barSays(BROKEN);
    } finally {
      repair();
    }
    await expect.poll(() => field().query()).toBeNull();

    await openFind('voucher');

    await expect.element(answers()).toBeVisible();
  });

  test('above a form keeps what was typed there', async () => {
    await open();
    await testId('new-ticket-button').click();
    const title = page.getByRole('textbox', { name: 'Title' });
    await title.fill('A thing I will not lose');

    await openFind('voucher');
    await userEvent.keyboard('{Escape}');

    await expect.poll(() => field().query()).toBeNull();
    await expect.element(title).toHaveValue('A thing I will not lose');
    await expect.element(title).toHaveFocus();
  });
});

describe('what Find answers', () => {
  test('offers examples that fill the field, the check one only where GitHub is read', async () => {
    await open('/board?project=all', { repos: ['acme/shop'] });
    await openFind();

    await expect.element(answers()).toBeVisible();
    expect(groups()).toEqual(['For example']);
    expect(texts()).toEqual(['my tickets', 'unassigned S1', 'failed checks', 'new errors']);

    await option('unassigned S1').click();

    await expect.element(field()).toHaveValue('unassigned S1');
    await expect.element(field()).toHaveFocus();
    await expect.element(option(/SHOP-1,/)).toHaveTextContent('SHOP-1, To do.');
  });

  test('lists what the browser has at once, then what the server found, without moving a row', async () => {
    const desk = await open('/board?project=all', {
      search: { keys: [], coverage: 'complete', deep: ['SHOP-4'] },
      slow: new Map([['voucher', 600]]),
    });
    await openFind('voucher');

    await expect.poll(ticketsListed).toEqual(['SHOP-2']);
    await expect.element(option('Searching')).toBeVisible();
    await expect.poll(ticketsListed).toEqual(['SHOP-2', 'SHOP-4']);
    expect(asked(desk, 'board').map((query) => query.get('bodies'))).toEqual(['false']);
    expect(asked(desk, 'archive').map((query) => [query.get('text'), query.get('limit')])).toEqual([['voucher', '7']]);
    await expect.element(option(/SHOP-2,/)).toHaveTextContent('In review');
  });

  test('takes what is typed later, however late an earlier answer comes', async () => {
    await open('/board?project=all', { slow: new Map([['vou', 900]]) });
    await openFind('vou');
    await new Promise((resolve) => setTimeout(resolve, 350));

    await field().fill('kiosk');
    await expect.poll(ticketsListed).not.toContain('SHOP-2');
    await new Promise((resolve) => setTimeout(resolve, 800));

    expect(ticketsListed()).not.toContain('SHOP-2');
    await expect.element(field()).toHaveValue('kiosk');
  });

  test('takes words that mean a filter as that filter, and as words when that finds nothing', async () => {
    await open();
    await openFind('unassigned S1');
    await expect.poll(ticketsListed).toEqual(['SHOP-1']);

    await field().fill('unassigned S4');

    await expect.element(page.getByText('Nothing has these words.')).toBeVisible();
    await field().fill('my tickets');
    await expect.poll(() => ticketsListed().length).toBeGreaterThan(0);
  });

  test('puts an exact page or action first, then tickets, views, pages, rules and actions', async () => {
    await open('/board?project=all', { rules: [rule], views: [view] });
    await openFind('board');
    await expect.poll(groups).toContain('Pages');
    expect(groups()[0]).toBe('Pages');
    await expect.element(option('Board')).toHaveAttribute('aria-selected', 'true');

    await field().fill('voucher');
    await expect.poll(groups).toEqual(['Tickets', 'Your views']);

    await field().fill('peer');
    await expect.element(option(/reset by peer/)).toHaveTextContent('Online shop. The mail provider does this.');

    await field().fill('mcp');
    await expect.element(option('Connect an AI client')).toBeVisible();

    await field().fill('new project');
    await expect.element(option('New project')).toBeVisible();

    await field().fill('theme');
    await expect.element(option(/(Dark|Light) theme/)).toBeVisible();
  });

  test('offers a member no settings and no rules', async () => {
    await open('/board?project=all', { rules: [rule], me: { role: 'member' } });
    await openFind('peer');

    await expect.element(page.getByText('Nothing has these words.')).toBeVisible();
    await field().fill('privacy');
    await expect.element(page.getByText('Nothing has these words.')).toBeVisible();
  });

  test('lists a rule of the whole desk once, and leads to the page of a project that shows it', async () => {
    const wide = {
      id: 'r-desk',
      field: 'operation' as const,
      pattern: 'GET /health*',
      reason: 'Checks of the load balancer',
      enabled: true,
      droppedCount: 0,
      lastDroppedAt: null,
    };
    const desk = await open('/board?project=all', { rules: [rule], deskRules: [wide] });
    await openFind('health');

    const line = 'Operation GET /health*The whole desk. Checks of the load balancer';
    await expect.poll(texts).toContain(line);
    expect(texts().filter((text) => text === line)).toHaveLength(1);
    await option(/GET \/health/).click();

    await expect.poll(desk.path).toBe('/settings/projects/SHOP/ignored');
  });

  test('opens a view, a page and a theme', async () => {
    const desk = await open('/board?project=all', { views: [view] });

    await openFind('loud');
    await option('Loud voucher').click();
    await expect.poll(desk.path).toBe('/board?project=all&severity=S2');

    await openFind('archive');
    await userEvent.keyboard('{Enter}');
    await expect.poll(desk.path).toBe('/archive?project=all');

    await openFind('dark theme');
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => document.documentElement.dataset.theme).toBe('dark');
    await openFind('light theme');
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => document.documentElement.dataset.theme).toBe('light');
    window.localStorage.clear();
    document.documentElement.removeAttribute('data-theme');
  });
});

describe('Find by keyboard alone', () => {
  test('moves with the arrows, opens with Enter, and j and k walk the answers', async () => {
    const desk = await open();
    await userEvent.keyboard('/');
    await field().fill('voucher');
    await expect.poll(() => ticketsListed().length).toBeGreaterThan(0);
    await userEvent.keyboard('{ArrowUp}');
    await expect
      .element(page.elementLocator(options().at(-1) ?? document.body))
      .toHaveAttribute('aria-selected', 'true');
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(page.elementLocator(options()[0] ?? document.body)).toHaveAttribute('aria-selected', 'true');
    expect(field().element().getAttribute('aria-activedescendant')).toBe(options()[0]?.id);

    await userEvent.keyboard('{Enter}');

    await expect.poll(desk.path).toBe('/tickets/SHOP-2');
    await expect.element(testId('ticket-position')).toHaveTextContent(/^1 of \d+$/);
  });

  test('walks the answers from a ticket opened from them', async () => {
    const desk = await open('/board?project=all', { search: { keys: [], coverage: 'complete', deep: ['SHOP-4'] } });
    await openFind('voucher');
    await expect.poll(ticketsListed).toEqual(['SHOP-2', 'SHOP-4']);
    await option(/SHOP-2,/).click();
    await expect.poll(desk.path).toBe('/tickets/SHOP-2');
    await expect.element(testId('ticket-back')).toHaveTextContent('Board');

    await userEvent.keyboard('j');
    await expect.poll(desk.path).toBe('/tickets/SHOP-4');
    await userEvent.keyboard('k');
    await expect.poll(desk.path).toBe('/tickets/SHOP-2');
  });
});

const PARCEL: TicketFields = { in: 'closed', muted: true, severity: 'S3' };

const POOL: FakeTicket[] = [
  ...Array.from({ length: 10 }, (_, index) =>
    ticketOf('SHOP', 100 + index, 'Checkout breaks', {
      severity: 'S1',
      source: 'error',
      createdAt: hoursAgo(1),
      in: 'backlog',
    }),
  ),
  ...Array.from({ length: 9 }, (_, index) =>
    ticketOf('KIOSK', 120 + index, 'Voucher twice', { severity: 'S2', with: ['alice'] }),
  ),
  ...Array.from({ length: 8 }, (_, index) => ticketOf('SHOP', 140 + index, 'Parcel is late', PARCEL)),
];

describe('showing all', () => {
  test.each([
    { typed: 'checkout', count: 10 },
    { typed: 'my tickets', count: 9 },
    { typed: 'unassigned S1', count: 10 },
    { typed: 'new errors', count: 10 },
    { typed: 'muted', count: 8 },
    { typed: 'S2 voucher', count: 9 },
  ])('"$typed" shows on the board the $count that Find counted', async ({ typed, count }) => {
    const desk = await open('/board?project=all', { tickets: POOL });
    await openFind(typed);

    await option(`Show all ${count} on the board`).click();

    await expect.poll(desk.path).toMatch(/^\/board\?project=all&/);
    await expect.element(page.getByRole('heading', { level: 1 })).toHaveTextContent(`${count} of 27 tickets`);
  });

  test('leads to the archive with the words, which lists those', async () => {
    const shelved = Array.from({ length: 12 }, (_, index) => ({
      ...ticketOf('SHOP', 200 + index, 'Parcel got lost', { in: 'closed' }),
      status: { key: 'archived', name: 'Archived', category: 'done', color: '#64748b' },
    }));
    const desk = await open('/board?project=all', { tickets: [...acmeTickets(), ...shelved] });
    await openFind('parcel');

    await option('Show all 12 in the archive').click();

    await expect.poll(desk.path).toBe('/archive?project=all&words=parcel');
    await expect
      .poll(() => document.querySelectorAll('[data-testid="archive-kept"] [data-testid="archive-row"]').length)
      .toBe(12);
  });
});

describe('the last line', () => {
  const GITHUB = 'Search the texts of GitHub issues';

  test('asks GitHub only on a click, and adds what it found', async () => {
    const desk = await open('/board?project=all', {
      repos: ['acme/shop'],
      search: { keys: ['SHOP-4'], coverage: 'complete' },
    });
    await openFind('voucher');
    await expect.element(option(GITHUB)).toBeVisible();
    expect(asked(desk, 'board').map((query) => query.get('bodies'))).toEqual(['false']);

    await option(GITHUB).click();

    await expect.element(option('GitHub found 1 more.')).toBeVisible();
    expect(ticketsListed()).toEqual(['SHOP-2', 'SHOP-4']);
    expect(asked(desk, 'board').map((query) => query.get('bodies'))).toEqual(['false', null]);
  });

  test.each([
    { coverage: 'partial' as const, says: 'GitHub answered only in part. There may be more.' },
    { coverage: 'rate_limited' as const, says: 'GitHub answered only in part. There may be more.' },
    { coverage: 'complete' as const, says: 'Nothing more there.' },
  ])('says how GitHub answered ($coverage)', async ({ coverage, says }) => {
    await open('/board?project=all', { repos: ['acme/shop'], search: { keys: [], coverage } });
    await openFind('voucher');

    await option(GITHUB).click();

    await expect.element(option(says)).toBeVisible();
  });

  test('says that GitHub did not work, and asks again on a click', async () => {
    const desk = await open('/board?project=all', { repos: ['acme/shop'] });
    await openFind('voucher');
    await expect.element(option(GITHUB)).toBeVisible();
    desk.state.fail.add('search');

    await option(GITHUB).click();
    await expect.element(option('That did not work. Try again')).toBeVisible();
    desk.state.fail.clear();
    await option('That did not work. Try again').click();

    await expect.element(option('Nothing more there.')).toBeVisible();
  });

  test('says that the search did not work, and searches again on a click', async () => {
    const desk = await open('/board?project=all', { fail: new Set(['search']) });
    await openFind('voucher');
    await expect.element(option('That did not work. Try again')).toBeVisible();
    desk.state.fail.clear();

    await option('That did not work. Try again').click();

    await expect.poll(() => option('That did not work. Try again').query()).toBeNull();
    expect(ticketsListed()).toEqual(['SHOP-2']);
  });

  test('says when the session has ended', async () => {
    const desk = await open('/board?project=all', { repos: ['acme/shop'] });
    desk.state.signedOut = true;
    await openFind('voucher');

    await expect.element(option('You are signed out.')).toBeVisible();
  });

  test.each([
    { name: 'a desk that reads no repository', fields: {} },
    { name: 'somebody who does not see GitHub', fields: { repos: ['acme/shop'], me: { githubVisible: false } } },
  ])('is not there for $name', async ({ fields }) => {
    await open('/board?project=all', fields);
    await openFind('voucher');

    await expect.poll(ticketsListed).toContain('SHOP-2');
    await expect.poll(() => option('Searching').query()).toBeNull();
    expect(option(GITHUB).query()).toBeNull();
  });
});

describe('the tickets Find lists', () => {
  test('start their titles at the same place, also without a severity', async () => {
    await open('/board?project=all', {
      tickets: [
        ticketOf('SHOP', 1, 'Voucher with a severity', { in: 'backlog', severity: 'S1' }),
        ticketOf('SHOP', 2, 'Voucher without a severity', { in: 'backlog' }),
      ],
    });
    await openFind('voucher');
    await expect.poll(() => ticketsListed().length).toBe(2);
    const lefts = [...document.querySelectorAll('[role="listbox"] [role="option"] b')].map(
      (title) => title.getBoundingClientRect().left,
    );

    expect(lefts[1]).toBe(lefts[0]);
  });
});

describe('Find on a phone', () => {
  test('opens from the icon, can be closed with its button and does not scroll sideways', async () => {
    await page.viewport(390, 844);
    await open();
    await testId('find-button').click();
    await field().fill('voucher');
    await expect.poll(() => ticketsListed().length).toBeGreaterThan(0);

    expect(sideways()).toEqual([]);
    expect(testId('find').element().getBoundingClientRect().right).toBeLessThanOrEqual(390);
  });

  test('gives a long title and the line below it 2 lines', async () => {
    await page.viewport(390, 844);
    const title = 'The voucher field accepts a code that ran out last week and then charges the full price';
    await open('/board?project=all', { tickets: [ticketOf('SHOP', 9, title, { in: 'backlog' })] });
    await testId('find-button').click();
    await field().fill('voucher field');
    await expect.poll(ticketsListed).toEqual(['SHOP-9']);
    const line = option(new RegExp(title)).element().querySelector('b');
    const height = line?.getBoundingClientRect().height ?? 0;

    expect(height).toBeGreaterThan(Number.parseFloat(getComputedStyle(line ?? document.body).lineHeight) * 1.5);
    expect(sideways()).toEqual([]);
  });
});

test('Find has no finding in light and dark, with answers and with none', async () => {
  await open('/board?project=all', { rules: [rule], views: [view], repos: ['acme/shop'] });
  await openFind('voucher');
  await expect.poll(ticketsListed).toContain('SHOP-2');
  await inBothModes();

  await field().fill('nothing at all here');
  await expect.element(page.getByText('Nothing has these words.')).toBeVisible();
  await inBothModes();
});
