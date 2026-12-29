import { shellRoute } from '@web/app.tsx';
import { BoardPage } from '@web/routes/board.tsx';
import { LoginPage } from '@web/routes/login.tsx';
import { SHORTCUTS } from '@web/shortcuts-model.ts';
import { THEME_STORAGE_KEY } from '@web/theme/choice.ts';
import { chooseTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BROKEN, breakCall } from './dialog-parts.ts';
import { barSays } from './settings-desk-parts.ts';
import { openShell, project, SHOP, viewOf } from './shell-desk.tsx';

const testId = (id: string) => page.getByTestId(id);
const button = (name: string) => page.getByRole('button', { name, exact: true });
const link = (name: string) => page.getByRole('link', { name, exact: true });
const heading = (name: string) => page.getByRole('heading', { level: 1, name, exact: true });
const workflowSays = () => page.getByRole('heading', { level: 1, name: /statuses\./ });
const press = (keys: string) => userEvent.keyboard(keys);
const scope = () => testId('project-switcher');
const scopeNamed = (name: string) => button(`${name}, change the project`);
const account = () => button('Your account');
const place = (name: string) => page.getByRole('navigation', { name: 'Pages' }).getByRole('link', { name });
const rect = (id: string) => testId(id).element().getBoundingClientRect();
const main = () => {
  const found = document.querySelector('main');
  if (found === null) throw new Error('no main');
  return found;
};

function cards(): (string | null)[] {
  return Array.from(document.querySelectorAll('[data-testid="ticket-card"]'), (card) =>
    card.getAttribute('data-key'),
  ).sort();
}

async function tabTo(target: ReturnType<typeof page.getByTestId>, limit = 30): Promise<void> {
  await expect.element(target).toBeVisible();
  for (let step = 0; step < limit && document.activeElement !== target.element(); step += 1) await userEvent.tab();
  expect(document.activeElement).toBe(target.element());
}

const MEMBER = {
  id: 'u-alice',
  handle: 'alice',
  role: 'member' as const,
  disabled: false,
  createdAt: '2026-11-13T08:00:00.000Z',
  via: 'session' as const,
  expiresAt: '2026-11-13T08:00:00.000Z',
};

const COMMENTED = {
  id: 'n-1',
  kind: 'commented' as const,
  ticketKey: 'SHOP-12',
  ticketTitle: 'Cart total wrong',
  actorName: 'Bob Miller',
  statusName: null,
  createdAt: '2026-11-13T08:00:00.000Z',
};

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

afterEach(() => {
  chooseTheme('system');
});

describe('the frame by keyboard alone', () => {
  test('goes in order: skip link, home, places, notices, account, the words of the page, new ticket', async () => {
    await openShell('/board');
    await expect.element(scope()).toBeVisible();

    const order = [
      link('Skip to the page'),
      link('open-desk'),
      link('Today'),
      link('Board'),
      link('Archive'),
      link('Settings'),
      button('2 new notices'),
      account(),
      scopeNamed('all projects'),
      button('most urgent, change the order'),
      button('Filter the board'),
      button('Find'),
      button('New ticket'),
    ];
    for (const stop of order) {
      await userEvent.tab();
      await expect.element(stop).toHaveFocus();
    }
    await expect.element(link('Board')).toHaveAttribute('aria-current', 'page');
    expect(link('Archive').element().getAttribute('aria-current')).toBeNull();
  });

  test('skips to the page', async () => {
    await openShell('/board');
    await expect.element(scope()).toBeVisible();

    await userEvent.tab();
    await press('{Enter}');

    await expect.poll(() => document.activeElement?.id).toBe('main');
  });

  test('chooses a project, closes with Escape and gets the focus back', async () => {
    const desk = await openShell('/board');
    await expect.poll(cards).toEqual(['BACK-4', 'KIOSK-3', 'SHOP-12']);
    await tabTo(scope());

    await press('{Enter}');
    await expect.element(testId('project-entry-all')).toHaveFocus();
    await press('{Escape}');
    await expect.element(scopeNamed('all projects')).toHaveFocus();

    await press('{Enter}');
    await expect.element(testId('project-entry-all')).toHaveFocus();
    await press('{ArrowDown}{ArrowDown}{ArrowDown}');
    await expect.element(testId('project-entry-SHOP')).toHaveFocus();
    await press('{Enter}');

    await expect.poll(desk.path).toBe('/board?project=SHOP');
    await expect.poll(cards).toEqual(['SHOP-12']);
    await expect.element(scopeNamed('Storefront')).toHaveFocus();
    expect(testId('project-chip').query()).toBeNull();
  });

  test('switches the theme in the account menu without closing it, and leaves it with Escape', async () => {
    await openShell('/board');
    await tabTo(account());
    await press('{Enter}');
    await expect.element(testId('account-panel')).toHaveTextContent('Alice Admin');
    await expect.element(testId('account-role')).toHaveTextContent('Admin');
    await expect.element(testId('desk-version')).toHaveTextContent('Version 1.4.0');
    const option = (name: string) => testId('theme-switch').getByRole('radio', { name });

    const step = async (to: string) => {
      await press('{ArrowRight>}');
      await expect.element(option(to)).toHaveFocus();
      await press('{/ArrowRight}');
    };

    await tabTo(option('System'));
    await step('Light');
    await step('Dark');
    await expect.element(option('Dark')).toHaveAttribute('aria-checked', 'true');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');

    await expect.element(testId('account-panel')).toBeVisible();
    await tabTo(link('Connect an AI client'));
    await press('{Escape}');
    await expect.element(account()).toHaveFocus();
  });

  test('shows a member no settings and no role', async () => {
    await openShell('/board', { me: MEMBER });
    await expect.element(place('Archive')).toBeVisible();
    expect(place('Settings').query()).toBeNull();

    await account().click();

    await expect.element(testId('account-panel')).toBeVisible();
    expect(testId('account-role').query()).toBeNull();
  });

  test('connects an AI client from the account menu and focuses the heading of that page', async () => {
    const desk = await openShell('/board');
    await tabTo(account());
    await press('{Enter}');
    await tabTo(link('Connect an AI client'));

    await press('{Enter}');

    await expect.poll(desk.path).toBe('/connect');
    await expect.element(heading('No AI client acts as you yet.')).toHaveFocus();
    await expect.poll(() => document.title).toBe('Connect an AI client · open-desk');
    expect(testId('panel-text').element().contains(heading('No AI client acts as you yet.').element())).toBe(true);
  });

  test('signs out', async () => {
    const desk = await openShell('/board');
    await tabTo(account());
    await press('{Enter}');
    await tabTo(button('Sign out'));

    await press('{Enter}');

    await expect.element(testId('login-signed-out')).toBeVisible();
    expect(desk.path()).toBe('/login?signedOut=1');
    await expect.poll(() => document.title).toBe('Sign in · open-desk');
    expect(testId('session-ended-notice').query()).toBeNull();
  });

  test('forgets the chosen project when somebody signs out, and keeps the theme of the browser', async () => {
    window.localStorage.setItem('desk.project', 'KIOSK');
    window.localStorage.setItem('desk.shortcuts', 'off');
    const desk = await openShell('/board');
    await expect.poll(desk.path).toBe('/board?project=KIOSK');

    await account().click();
    await button('Sign out').click();

    await expect.element(testId('login-signed-out')).toBeVisible();
    expect(window.localStorage.getItem('desk.project')).toBeNull();
    expect(window.localStorage.getItem('desk.shortcuts')).toBe('off');
  });

  test('says that a sign-out did not work, offers to try again and gives the focus back', async () => {
    const desk = await openShell('/board', { logout: 'offline' });
    window.localStorage.setItem('desk.draft.u-alice.SHOP-12', 'not sent yet');
    const leave = async () => {
      await expect.element(button('Stay')).toHaveFocus();
      await press('{Shift>}{Tab}{/Shift}');
      await expect.element(button('Leave')).toHaveFocus();
      await press('{Enter}');
    };
    await tabTo(account());
    await press('{Enter}');
    await tabTo(button('Sign out'));
    await press('{Enter}');
    await leave();

    const question = page.getByRole('alertdialog', { name: 'You are still signed in. The desk does not answer.' });
    await expect.element(question).toBeVisible();
    await expect.element(question.getByRole('button', { name: 'Try again' })).toHaveFocus();
    await press('{Escape}');
    await expect.poll(() => question.query()).toBeNull();
    await expect.element(account()).toHaveFocus();
    expect(desk.path()).toBe('/board?project=all');
    expect(window.localStorage.getItem('desk.draft.u-alice.SHOP-12')).toBe('not sent yet');

    await press('{Enter}');
    await tabTo(button('Sign out'));
    await press('{Enter}');
    await leave();
    await expect.element(question).toBeVisible();
    desk.state.logout = 'answers';
    await question.getByRole('button', { name: 'Try again' }).click();

    await expect.element(testId('login-signed-out')).toBeVisible();
    expect(window.localStorage.getItem('desk.draft.u-alice.SHOP-12')).toBeNull();
  });

  test('asks before a sign-out while a comment is not sent', async () => {
    const desk = await openShell('/tickets/SHOP-12');
    const comment = page.getByRole('textbox', { name: 'Write a comment', exact: true });
    await comment.fill('The total ignores the voucher.');
    const question = page.getByRole('alertdialog', { name: 'What you typed is not sent. Leave?' });

    await account().click();
    await button('Sign out').click();
    await question.getByRole('button', { name: 'Stay', exact: true }).click();

    await expect.element(comment).toHaveValue('The total ignores the voucher.');
    await account().click();
    await button('Sign out').click();
    await question.getByRole('button', { name: 'Leave', exact: true }).click();

    await expect.element(testId('login-signed-out')).toBeVisible();
    expect(desk.path()).toBe('/login?signedOut=1');
  });

  test('says why a sign-out the desk refused did not work', async () => {
    await openShell('/board', { logout: 'fails' });
    await account().click();

    await button('Sign out').click();

    await expect.element(page.getByRole('alertdialog')).toHaveTextContent('You are still signed in.');
    await expect.element(page.getByRole('alertdialog')).not.toHaveTextContent('does not answer');
  });
});

describe('notices', () => {
  test('open, mark all as read and give the focus back', async () => {
    const desk = await openShell('/board');
    const bell = testId('notification-bell');
    await tabTo(bell);

    await press('{Enter}');
    const popover = page.getByRole('dialog', { name: 'Notices' });
    await expect.element(popover).toBeVisible();
    await expect.element(popover.getByRole('heading', { level: 2, name: 'For you' })).toBeVisible();
    await expect.element(popover.getByText('SHOP-12')).toBeVisible();
    await expect.element(popover.getByTestId('notification-open').first()).toHaveFocus();
    await press('{Escape}');
    await expect.element(bell).toHaveFocus();

    await press('{Enter}');
    await tabTo(testId('notifications-read-all'));
    await press('{Enter}');

    await expect.element(testId('notifications-empty')).toHaveTextContent('Nothing new');
    await expect.element(popover.getByRole('heading', { level: 2, name: 'Nothing new' })).toHaveFocus();
    await expect.element(bell).toHaveAttribute('aria-label', 'Notices');
    expect(desk.calls.filter((call) => call.method === 'POST').map((call) => call.path)).toEqual([
      '/api/me/notifications/read-all',
    ]);
  });

  test('say who did what, and name the AI client that did it for them', async () => {
    const through = { ...COMMENTED, via: 'mcp' as const };
    const byHand = { ...COMMENTED, id: 'n-2', ticketKey: 'KIOSK-3', via: 'ui' as const };
    await openShell('/board', { feed: { notifications: [through, byHand], unreadCount: 2, nextCursor: null } });

    await testId('notification-bell').click();

    const rows = testId('notifications-list').getByRole('listitem');
    await expect.element(rows.first()).toHaveTextContent("Bob's AI wrote a comment");
    await expect.element(rows.nth(1)).toHaveTextContent('Bob Miller wrote a comment');
  });

  test('give a long title 2 lines', async () => {
    const long = 'The voucher field accepts a code that ran out last week and charges the full price';
    const notice = { ...COMMENTED, ticketTitle: long };
    await openShell('/board', { feed: { notifications: [notice], unreadCount: 1, nextCursor: null } });

    await testId('notification-bell').click();

    const title = page.getByTitle(long);
    await expect.element(title).toBeVisible();
    const line = Number.parseFloat(getComputedStyle(title.element()).lineHeight);
    expect(title.element().getBoundingClientRect().height).toBeGreaterThan(line * 1.5);
  });

  test('word questions, answers and what the desk did itself', async () => {
    const notices = [
      { ...COMMENTED, id: 'n-1', kind: 'asked' as const, actorName: 'Alice Novak', byYou: true, via: 'mcp' as const },
      { ...COMMENTED, id: 'n-2', kind: 'answered' as const, actorName: 'Dana Fischer', byYou: false },
      { ...COMMENTED, id: 'n-3', kind: 'reopened' as const, actorName: null, byYou: false },
      { ...COMMENTED, id: 'n-4', kind: 'released' as const, actorName: null, environmentName: 'Production' },
    ];
    await openShell('/board', { feed: { notifications: notices, unreadCount: 4, nextCursor: null } });

    await testId('notification-bell').click();

    const rows = testId('notifications-list').getByRole('listitem');
    await expect.element(rows.nth(0)).toHaveTextContent('Your AI has a question');
    await expect.element(rows.nth(1)).toHaveTextContent('Dana Fischer answered your AI');
    await expect.element(rows.nth(2)).toHaveTextContent('The desk opened it again: the error is back');
    await expect.element(rows.nth(3)).toHaveTextContent('The desk closed it, the fix is live in Production');
  });

  test('open the ticket of a row and mark it as read', async () => {
    const desk = await openShell('/board');
    await testId('notification-bell').click();

    await testId('notification-open').first().click();

    await expect.poll(desk.path).toBe('/tickets/SHOP-12');
    expect(desk.calls.some((call) => call.method === 'POST' && call.path === '/api/me/notifications/n-1/read')).toBe(
      true,
    );
  });

  test('are read once their ticket is opened another way', async () => {
    const desk = await openShell('/board');
    await expect.element(testId('notification-count')).toHaveTextContent('2');

    await desk.go('/tickets/KIOSK-3');

    await expect
      .poll(() => desk.calls.filter((call) => call.method === 'POST').map((call) => call.path))
      .toEqual(['/api/me/notifications/n-2/read']);
  });

  test('bring the read ones on request, and open one without marking anything', async () => {
    const answered = {
      ...COMMENTED,
      id: 'r-1',
      kind: 'answered' as const,
      actorName: 'Dana Fischer',
      byYou: false,
      via: 'ui' as const,
    };
    const unread = { ...COMMENTED, ticketKey: 'KIOSK-3' };
    const desk = await openShell('/board', {
      feed: { notifications: [unread], unreadCount: 1, nextCursor: null },
      earlier: { notifications: [answered], unreadCount: 1, nextCursor: null },
    });
    await testId('notification-bell').click();
    await expect.element(testId('notifications-list')).toBeVisible();

    await testId('notifications-older').click();

    await expect.element(testId('notifications-earlier')).toHaveTextContent('Dana Fischer answered your AI');
    expect(testId('notifications-older').query()).toBeNull();
    expect(desk.calls.map((call) => call.path)).toContain('/api/me/notifications?read=true');
    await testId('notifications-earlier').getByTestId('notification-open').click();
    await expect.poll(desk.path).toBe('/tickets/SHOP-12');
    expect(desk.calls.filter((call) => call.method === 'POST')).toEqual([]);
  });

  test('give the focus to the first notice that Show earlier ones brought', async () => {
    const earlier = { ...COMMENTED, id: 'r-1', ticketKey: 'KIOSK-3' };
    await openShell('/board', {
      feed: { notifications: [COMMENTED], unreadCount: 1, nextCursor: null },
      earlier: { notifications: [earlier], unreadCount: 1, nextCursor: null },
    });
    await testId('notification-bell').click();
    await expect.element(testId('notifications-list')).toBeVisible();

    testId('notifications-older').element().focus();
    await press('{Enter}');

    await expect.element(testId('notifications-earlier').getByTestId('notification-open')).toHaveFocus();
  });

  test('give the focus to the heading when Show earlier ones brought nothing', async () => {
    await openShell('/board', { feed: { notifications: [], unreadCount: 0, nextCursor: null } });
    await testId('notification-bell').click();
    await expect.element(testId('notifications-empty')).toBeVisible();

    testId('notifications-older').element().focus();
    await press('{Enter}');

    await expect.element(testId('notifications-no-earlier')).toBeVisible();
    await expect.element(testId('notifications-empty')).toHaveFocus();
  });

  test('say that there are no earlier ones, also with nothing new', async () => {
    await openShell('/board', { feed: { notifications: [], unreadCount: 0, nextCursor: null } });
    await testId('notification-bell').click();
    await expect.element(testId('notifications-empty')).toHaveTextContent('Nothing new');

    await testId('notifications-older').click();

    await expect.element(testId('notifications-no-earlier')).toHaveTextContent('No earlier ones.');
    expect(testId('notifications-older').query()).toBeNull();
  });

  test('say that they are loading', async () => {
    await openShell('/board', { bell: 'hangs' });
    await tabTo(testId('notification-bell'));

    await press('{Enter}');

    await expect.element(testId('notifications-loading')).toBeVisible();
    await expect.element(testId('notifications-loading').getByText('Loading')).toBeInTheDocument();
  });

  test('say that they could not be loaded and load on request', async () => {
    const desk = await openShell('/board', { bell: 'fails' });
    await tabTo(testId('notification-bell'));
    await press('{Enter}');
    await expect.element(testId('notifications-error')).toHaveTextContent('Notices could not be loaded.');
    desk.state.bell = 'answers';

    await tabTo(testId('notifications-error').getByRole('button', { name: 'Try again' }));
    await press('{Enter}');

    await expect.element(testId('notifications-list')).toBeVisible();
    await expect.element(testId('notification-open').first()).toHaveFocus();
  });

  test.each([
    { bell: 'offline' as const, says: /^As of \d\d:\d\d\. The desk does not answer\./ },
    { bell: 'fails' as const, says: /^As of \d\d:\d\d\. / },
  ])('keep what they had and say why it is old ($bell)', async ({ bell: broken, says }) => {
    const desk = await openShell('/board');
    const bell = testId('notification-bell');
    await tabTo(bell);
    await press('{Enter}');
    await expect.element(testId('notifications-list')).toBeVisible();
    await press('{Escape}');
    await expect.element(bell).toHaveFocus();
    desk.state.bell = broken;

    await press('{Enter}');

    await expect.element(testId('notifications-refresh-error')).toHaveTextContent(says);
    await expect.element(testId('notifications-list')).toBeVisible();
    desk.state.bell = 'answers';
    await testId('notifications-refresh-error').getByRole('button', { name: 'Try again' }).click();
    await expect.poll(() => testId('notifications-refresh-error').query()).toBeNull();
  });
});

describe('on a phone', () => {
  beforeEach(async () => {
    await page.viewport(390, 844);
  });

  test('has the panel on top with every place and the tools, and nothing behind a menu', async () => {
    const desk = await openShell('/board');
    await expect.element(scope()).toBeVisible();

    const tools = testId('panel-tools');
    await expect.element(tools.getByRole('button', { name: 'New ticket' })).toBeVisible();
    expect(testId('new-ticket-button').elements()).toHaveLength(1);
    await expect.element(tools.getByRole('button', { name: 'Find' })).toBeVisible();
    expect(tools.element().querySelectorAll('button')).toHaveLength(4);
    expect(rect('panel').width).toBe(390);
    expect(main().getBoundingClientRect().top).toBeCloseTo(rect('panel').bottom, 0);
    for (const name of ['Board', 'Archive', 'Settings']) {
      await expect.element(place(name)).toBeVisible();
      expect(place(name).element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    }

    await place('Archive').click();

    await expect.poll(desk.path).toBe('/archive?project=all');
    await expect.element(testId('archive-total')).toHaveFocus();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  });

  test('switches the project from the panel', async () => {
    const desk = await openShell('/board');

    await scope().click();
    await testId('project-entry-KIOSK').click();

    await expect.poll(desk.path).toBe('/board?project=KIOSK');
    await expect.poll(cards).toEqual(['KIOSK-3']);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  });

  test('keeps the notices inside the window', async () => {
    await openShell('/board');

    await testId('notification-bell').click();

    await expect.element(testId('notifications-popover').getByText('KIOSK-3')).toBeVisible();
    const box = rect('notifications-popover');
    expect(box.left).toBeGreaterThanOrEqual(0);
    expect(box.right).toBeLessThanOrEqual(390);
    expect(box.bottom).toBeLessThanOrEqual(844);
  });
});

describe('the sizes of the frame', () => {
  test.each([
    { width: 1440, panel: 432 },
    { width: 1100, panel: 385 },
    { width: 1000, panel: 350 },
  ])('gives the panel its share at $width pixels', async ({ width, panel }) => {
    await page.viewport(width, 800);
    await openShell('/archive');
    await expect.element(testId('archive-total')).toBeVisible();

    expect(rect('panel').width).toBeCloseTo(panel, 0);
    expect(rect('panel').height).toBe(800);
    expect(main().getBoundingClientRect().left).toBeCloseTo(panel, 0);
  });

  test('stands the panel on top from 980 pixels down, and the page scrolls as one', async () => {
    await page.viewport(980, 500);
    await openShell('/settings/desk/workflow');
    await expect.element(workflowSays()).toBeVisible();

    expect(rect('panel').width).toBe(980);
    expect(main().getBoundingClientRect().top).toBeCloseTo(rect('panel').bottom, 0);
    await expect.poll(() => document.documentElement.scrollHeight).toBeGreaterThan(500);
  });

  test('lets both halves scroll on their own on a large window', async () => {
    await page.viewport(1440, 400);
    await openShell('/settings/desk/workflow');
    await expect.element(workflowSays()).toBeVisible();
    await expect.poll(() => main().scrollHeight).toBeGreaterThan(400);
    const panel = testId('panel').element();

    expect(document.documentElement.scrollHeight).toBeLessThanOrEqual(400);
    expect(getComputedStyle(main()).overflowY).toBe('auto');
    expect(getComputedStyle(panel).overflowY).toBe('auto');
    expect(panel.scrollHeight).toBeGreaterThan(panel.clientHeight);
  });

  test('puts the panel of the board on top as a band', async () => {
    await openShell('/board');
    await expect.element(scope()).toBeVisible();

    expect(rect('panel').width).toBe(1440);
    expect(rect('panel').height).toBeLessThan(200);
    expect(main().getBoundingClientRect().top).toBeCloseTo(rect('panel').bottom, 0);
    expect(main().getBoundingClientRect().bottom).toBe(900);
  });
});

describe('the place in a page', () => {
  test('a page opens at its top, and a list comes back as it was left', async () => {
    await page.viewport(1440, 320);
    const desk = await openShell('/archive?project=all');
    await expect.element(testId('archive-row').first()).toBeVisible();
    await expect.poll(() => main().scrollHeight).toBeGreaterThan(main().clientHeight + 40);
    main().scrollTop = 40;
    main().dispatchEvent(new Event('scroll'));

    await testId('archive-row').first().getByRole('link').first().click();
    await expect.poll(desk.path).toContain('/tickets/');
    await expect.element(testId('ticket-detail')).toBeVisible();
    expect(main().scrollTop).toBe(0);
    await testId('ticket-back').click();

    await expect.poll(desk.path).toBe('/archive?project=all');
    await expect.element(testId('archive-row').first()).toBeVisible();
    await expect.poll(() => main().scrollTop).toBe(40);
  });

  test('shows waiting lines in the panel until the page has its words', async () => {
    await openShell('/tickets/SHOP-12', { hangs: '/api/tickets/SHOP-12' });
    await expect.element(testId('ticket-loading')).toBeVisible();

    await expect.element(testId('panel').getByText('Loading')).toBeInTheDocument();
    expect(page.getByRole('heading', { level: 1 }).query()).toBeNull();
  });
});

describe('the project in the address', () => {
  test('a shared link shows its project and does not become the choice of this browser', async () => {
    window.localStorage.setItem('desk.project', 'KIOSK');

    const desk = await openShell('/board?project=SHOP');

    await expect.poll(cards).toEqual(['SHOP-12']);
    await expect.element(scopeNamed('Storefront')).toBeVisible();
    expect(desk.path()).toBe('/board?project=SHOP');
    expect(window.localStorage.getItem('desk.project')).toBe('KIOSK');
  });

  test('without one the last choice of this browser applies and is written into the address', async () => {
    window.localStorage.setItem('desk.project', 'KIOSK');

    const desk = await openShell('/board');

    await expect.poll(desk.path).toBe('/board?project=KIOSK');
    await expect.poll(cards).toEqual(['KIOSK-3']);
    expect(desk.calls.some((call) => call.path.startsWith('/api/tickets') && !call.path.includes('project='))).toBe(
      false,
    );
  });

  test('with nothing chosen says all projects in the address, so that a link shows the same', async () => {
    const desk = await openShell('/board');

    await expect.poll(desk.path).toBe('/board?project=all');
    await expect.poll(cards).toEqual(['BACK-4', 'KIOSK-3', 'SHOP-12']);
    await expect.element(testId('card-key').first()).toHaveAttribute('title');
  });

  test.each(['/board?project=GONE', '/archive?project=GONE'])(
    'an unknown key in %s falls back to all',
    async (path) => {
      window.localStorage.setItem('desk.project', 'KIOSK');

      const desk = await openShell(path);

      await expect.element(testId('unknown-project')).toHaveTextContent('You can see no project GONE.');
      await expect.element(scope()).toHaveTextContent(/^all projects$/i);
      await expect.poll(desk.path).toBe(`${path.split('?')[0]}?project=all`);
      expect(window.localStorage.getItem('desk.project')).toBe('KIOSK');
    },
  );

  test('a remembered project that was removed is forgotten, with a notice', async () => {
    window.localStorage.setItem('desk.project', 'GONE');

    const desk = await openShell('/board');

    await expect.element(testId('unknown-project')).toHaveTextContent('You can see no project GONE.');
    await expect.poll(desk.path).toBe('/board?project=all');
    expect(window.localStorage.getItem('desk.project')).toBeNull();
  });

  test('a project removed while its link is open falls back to all', async () => {
    const desk = await openShell('/board?project=SHOP');
    await expect.poll(cards).toEqual(['SHOP-12']);
    desk.state.projects = desk.state.projects.filter((entry) => entry.key !== 'SHOP');

    await scope().click();

    await expect.element(testId('unknown-project')).toHaveTextContent('You can see no project SHOP.');
    await expect.poll(desk.path).toBe('/board?project=all');
  });

  test('with one project nothing asks for it and the address stays as it is', async () => {
    const desk = await openShell('/board', { projects: [SHOP] });

    await expect.element(testId('board')).toBeVisible();
    expect(scope().query()).toBeNull();
    expect(testId('panel').getByText('Storefront').query()).toBeNull();
    expect(desk.path()).toBe('/board');
    await press('p');
    expect(testId('project-switcher-list').query()).toBeNull();
  });

  test('the places keep the project that is shown', async () => {
    const desk = await openShell('/board?project=SHOP');
    await expect.element(testId('board')).toBeVisible();

    await place('Archive').click();
    await expect.poll(desk.path).toBe('/archive?project=SHOP');
    await expect
      .poll(() => desk.calls.some((call) => /boardVisibility=archive.*project=SHOP/.test(call.path)))
      .toBe(true);

    await place('Board').click();
    await expect.poll(desk.path).toBe('/board?project=SHOP');
    await desk.go('/tickets/SHOP-12');
    await expect.element(testId('ticket-detail')).toBeVisible();
    await expect.element(place('Board')).toHaveAttribute('href', '/board?project=SHOP');
  });

  test('a ticket shows its project and leads to the board of it', async () => {
    window.localStorage.setItem('desk.project', 'KIOSK');
    const desk = await openShell('/tickets/SHOP-12');
    await page.getByRole('button', { name: 'Details' }).click();
    await expect.element(testId('project-board')).toHaveTextContent('Storefront');

    await testId('project-board').click();

    await expect.poll(desk.path).toBe('/board?project=SHOP');
    await expect.poll(cards).toEqual(['SHOP-12']);
    expect(window.localStorage.getItem('desk.project')).toBe('KIOSK');
  });

  test('the places keep the project chosen last, also from the settings', async () => {
    window.localStorage.setItem('desk.project', 'KIOSK');
    const desk = await openShell('/settings/projects/SHOP');
    await expect.element(testId('settings-nav')).toBeVisible();

    await place('Board').click();

    await expect.poll(desk.path).toBe('/board?project=KIOSK');
    await expect.poll(cards).toEqual(['KIOSK-3']);
  });

  test('p on a ticket leads to Today and opens the choices there', async () => {
    window.localStorage.setItem('desk.project', 'KIOSK');
    const desk = await openShell('/tickets/SHOP-12');
    await expect.element(testId('ticket-detail')).toBeVisible();
    await expect.element(scope()).not.toBeInTheDocument();
    await expect.poll(() => document.title).toBe('SHOP-12 Cart total wrong · open-desk');

    await press('p');
    await expect.element(testId('project-switcher-list')).toBeVisible();
    await testId('project-entry-BACK').click();

    await expect.poll(desk.path).toBe('/today?project=BACK');
  });

  test('a saved view brings its project along', async () => {
    const desk = await openShell('/board?project=SHOP');
    await expect.poll(cards).toEqual(['SHOP-12']);

    await button('Filter the board').click();
    await page.getByRole('menuitem', { name: 'Kiosk only' }).click();

    await expect.poll(desk.path).toBe('/board?project=KIOSK');
    await expect.poll(cards).toEqual(['KIOSK-3']);
    await expect.element(scopeNamed('Kiosk app')).toBeVisible();
    expect(window.localStorage.getItem('desk.project')).toBe('KIOSK');
  });

  test('a saved view of a removed project shows all with the notice', async () => {
    const desk = await openShell('/board', { views: [viewOf('GONE')] });
    await expect.poll(desk.path).toBe('/board?project=all');

    await button('Filter the board').click();
    await page.getByRole('menuitem', { name: 'Kiosk only' }).click();

    await expect.element(testId('unknown-project')).toHaveTextContent('You can see no project GONE.');
    await expect.poll(desk.path).toBe('/board?project=all');
  });

  test('a new ticket starts with the chosen project', async () => {
    await openShell('/board?project=KIOSK');

    await testId('new-ticket-button').click();

    await expect.element(testId('input-project')).toHaveTextContent('Kiosk app');
  });
});

describe('thirty projects', () => {
  const many = Array.from({ length: 30 }, (_, index) =>
    project(`P${index + 10}`, `Product number ${index + 10} with a rather long name`, index === 0),
  );

  test('are filtered by name or key and chosen with Enter', async () => {
    const desk = await openShell('/board', { projects: many });
    await tabTo(scope());
    await press('{Enter}');
    await expect.element(testId('project-switcher-filter')).toHaveFocus();

    await press('nothing like it');
    await expect.element(testId('project-switcher-none')).toHaveTextContent('No project has this name.');
    await testId('project-switcher-filter').fill('p27');
    await press('{Enter}');

    await expect.poll(desk.path).toBe('/board?project=P27');
  });
});

describe('a desk that is slow to answer at first', () => {
  test('shows its frame at once, and after a while says that the desk does not answer', async () => {
    await openShell('/board', { hangs: '/api/me' });

    await expect.element(testId('session-loading')).toBeVisible();
    await expect.element(testId('session-error')).toHaveTextContent('The desk does not answer.');
    await expect.element(testId('session-error')).toHaveTextContent('It tries again by itself.');
  });

  test('does not wait for its name before it shows anything', async () => {
    await openShell('/board', { hangs: '/api/installation' });

    await expect.element(testId('board')).toBeVisible();
  });
});

describe('keyboard shortcuts', () => {
  test('go to the archive and the board, find, open the project list and the list of shortcuts', async () => {
    const desk = await openShell('/board');
    await expect.element(testId('board')).toBeVisible();

    await press('ga');
    await expect.poll(desk.path).toBe('/archive?project=all');
    await expect.element(testId('archive-total')).toHaveFocus();

    await press('gb');
    await expect.poll(desk.path).toBe('/board?project=all');
    await expect.element(testId('board')).toBeVisible();

    await press('/');
    const field = page.getByRole('combobox', { name: 'Find' });
    await expect.element(field).toHaveFocus();
    await expect.element(field).toHaveValue('');
    await press('{Escape}');
    await expect.poll(() => field.query()).toBeNull();

    await press('p');
    await expect.element(testId('project-switcher-list')).toBeVisible();
    await press('{Escape}');
    await expect.poll(() => testId('project-switcher-list').query()).toBeNull();

    await press('?');
    await expect.element(testId('shortcut-list')).toHaveTextContent('Choose a project');
    await expect.element(testId('shortcut-list')).toHaveTextContent('Archive');
    await expect.element(testId('shortcut-list')).toHaveTextContent(/(⌘K|Ctrl K)or\/Find/);
    await press('{Escape}');
    await expect.poll(() => testId('shortcut-list').query()).toBeNull();
  });

  test('leave out choosing a project where there is only 1', async () => {
    await openShell('/board', { projects: [SHOP] });
    await expect.element(testId('board')).toBeVisible();

    await press('?');

    await expect.element(testId('shortcut-list')).toHaveTextContent('Archive');
    await expect.element(testId('shortcut-list')).not.toHaveTextContent('Choose a project');
  });

  test('open their list anew after it broke once', async () => {
    await openShell('/board');
    await expect.element(testId('board')).toBeVisible();
    const repair = breakCall(SHORTCUTS, 'filter');
    try {
      await press('?');
      await barSays(BROKEN);
    } finally {
      repair();
    }
    await press('{Escape}');

    await press('?');

    await expect.element(testId('shortcut-list')).toBeVisible();
  });

  test('p on a settings page of a project goes to its project select', async () => {
    await openShell('/settings/projects/SHOP');
    await expect.element(testId('settings-project-select')).toBeVisible();

    await expect
      .poll(async () => {
        await press('p');
        return document.activeElement === testId('settings-project-select').element();
      })
      .toBe(true);
    await press('{Escape}');
  });

  test('open a new ticket with c, and the list from the account menu gives the focus back', async () => {
    await openShell('/archive');
    await expect.element(testId('archive-total')).toBeVisible();
    await expect.element(scope()).toBeVisible();

    await expect
      .poll(async () => {
        await press('c');
        return testId('new-ticket-dialog').query() !== null;
      })
      .toBe(true);
    await press('{Escape}');
    await expect.poll(() => testId('new-ticket-dialog').query()).toBeNull();

    await tabTo(account());
    await press('{Enter}');
    await tabTo(button('Keyboard shortcuts'));
    await press('{Enter}');
    await expect.element(testId('shortcut-list')).toBeVisible();
    await press('{Escape}');
    await expect.element(account()).toHaveFocus();
  });

  test('do nothing while typing, with a modifier, or when switched off', async () => {
    const desk = await openShell('/board');
    await expect.element(testId('board')).toBeVisible();
    const field = page.getByRole('combobox', { name: 'Find' });

    await press('{Control>}k{/Control}');
    await press('ga?c');
    await expect.element(field).toHaveValue('ga?c');
    expect(desk.path()).toBe('/board?project=all');
    expect(testId('shortcut-list').query()).toBeNull();
    await press('{Escape}');
    await expect.poll(() => field.query()).toBeNull();

    await press('{Control>}ga{/Control}{Alt>}c{/Alt}{Meta>}p{/Meta}');
    expect(desk.path()).toBe('/board?project=all');
    expect(page.getByRole('dialog').query()).toBeNull();

    await account().click();
    await button('Keyboard shortcuts').click();
    await page.getByRole('checkbox', { name: 'Use single keys' }).click();
    await press('{Escape}');
    await expect.poll(() => testId('shortcut-list').query()).toBeNull();
    await press('ga?c/');

    expect(desk.path()).toBe('/board?project=all');
    expect(page.getByRole('dialog').query()).toBeNull();
    expect(window.localStorage.getItem('desk.shortcuts')).toBe('off');

    await press('{Meta>}k{/Meta}');
    await expect.element(field).toHaveFocus();
  });
});

describe('dead ends', () => {
  test.each([
    { path: '/nowhere', testId: 'not-found', say: 'There is no such page.', title: 'Page not found' },
    {
      path: '/tickets/SHOP-99',
      testId: 'ticket-not-found',
      say: 'You can see no ticket SHOP-99.',
      title: 'Ticket SHOP-99 not found',
    },
  ])('$path says what is wrong and offers one way out', async ({ path, testId: id, say, title }) => {
    const desk = await openShell(path);

    await expect.element(heading(say)).toBeVisible();
    await expect.poll(() => document.title).toBe(`${title} · open-desk`);
    expect(testId(id).element().querySelectorAll('a, button')).toHaveLength(1);
    await expect.element(place('Archive')).toBeVisible();

    await testId(id).getByRole('link', { name: 'back to Today' }).click();

    await expect.poll(desk.path).toBe('/today?project=all');
    await expect.element(testId('today-headline')).toHaveFocus();
  });

  test('a settings address tells a member whom to ask', async () => {
    const desk = await openShell('/settings', { me: MEMBER, admins: ['Farah Khan', 'Alice Novak'] });

    await expect.element(heading('Settings are for admins.')).toBeVisible();
    await expect.element(testId('settings-forbidden')).toHaveTextContent('Ask Farah or Alice.');
    expect(testId('settings-forbidden').element().querySelectorAll('a, button')).toHaveLength(1);
    expect(testId('settings-nav').query()).toBeNull();
    await expect.poll(() => document.title).toBe('Settings are for admins · open-desk');

    await link('back to Today').click();

    await expect.poll(desk.path).toBe('/today?project=all');
  });

  test('says that the desk does not answer and tries again by itself', async () => {
    const desk = await openShell('/board', { reachable: false });
    await expect.element(heading('The desk does not answer.')).toBeVisible();
    await expect.element(testId('session-error')).toHaveTextContent('It tries again by itself.');
    await expect.poll(() => document.title).toBe('The desk does not answer · open-desk');
    expect(page.getByRole('navigation').query()).toBeNull();
    expect(document.querySelector('main')?.textContent).toBe('');

    desk.state.reachable = true;

    await expect.element(testId('board'), { timeout: 15_000 }).toBeVisible();
  });

  test('tries again at once on request', async () => {
    const desk = await openShell('/board', { reachable: false });
    await expect.element(heading('The desk does not answer.')).toBeVisible();

    desk.state.reachable = true;
    await button('Try again').click();

    await expect.element(testId('board')).toBeVisible();
  });

  test('keeps the frame when one page fails', async () => {
    function Broken(): never {
      throw new Error('broken on purpose');
    }
    const desk = await openShell('/broken', {}, [
      { path: '/login', element: <LoginPage /> },
      shellRoute([
        { path: '/broken', element: <Broken /> },
        { path: '/board', element: <BoardPage /> },
      ]),
    ]);

    await expect.element(heading('This page stopped working.')).toBeVisible();
    await expect.element(button('Load it again')).toBeVisible();
    await place('Board').click();

    await expect.poll(desk.path).toBe('/board?project=all');
    await expect.element(testId('board')).toBeVisible();
  });

  test.each(['/tickets/100%', '/settings/projects/100%', '/tickets/SHOP-%E0%A4%A'])(
    'says that %s is no page, and keeps the frame',
    async (path) => {
      await openShell(path);

      await expect.element(heading('There is no such page.')).toBeVisible();
      await expect.element(testId('desk')).toBeVisible();
      await expect.element(place('Board')).toBeVisible();
    },
  );

  test('follows an old settings link with a broken percent sign to the dead end of the project', async () => {
    await openShell('/settings#project-100%');

    await expect.element(heading('You can see no project 100%.')).toBeVisible();
  });

  test('keeps the look of the desk when the frame itself fails', async () => {
    function Broken(): never {
      throw new Error('broken on purpose');
    }
    await openShell('/board', {}, [
      { ...shellRoute([{ path: '/board', element: <BoardPage /> }]), element: <Broken /> },
    ]);

    await expect.element(testId('frame-failure')).toBeVisible();
    await expect.element(heading('This page stopped working.')).toBeVisible();
    await expect.element(button('Load it again')).toBeVisible();
    expect(document.body.textContent).not.toContain('Unexpected Application Error');
  });

  test('sends someone without a session to the sign-in page and back afterwards', async () => {
    const desk = await openShell('/tickets/SHOP-12', { signedIn: false });

    await expect.element(testId('sign-in-github')).toBeVisible();

    expect(desk.path()).toBe('/login?returnTo=%2Ftickets%2FSHOP-12');
    await expect.element(testId('login-allow-hint')).toBeVisible();
  });
});

describe('a session that ends while someone is working', () => {
  const comment = () => page.getByRole('textbox', { name: /comment/i }).first();

  test('keeps the typed comment, offers to sign in in a new tab and lets it be sent afterwards', async () => {
    const desk = await openShell('/tickets/SHOP-12');
    await comment().fill('The total ignores the voucher.');
    desk.state.signedIn = false;

    await page.getByRole('button', { name: 'Send', exact: true }).click();

    const dialog = page.getByRole('dialog', { name: 'Nothing was sent' });
    await expect.element(dialog).toBeVisible();
    await expect.element(dialog).toHaveTextContent('What you typed is still here.');
    await expect.element(dialog.getByRole('link', { name: 'Sign in again' })).toHaveAttribute('target', '_blank');
    await expect
      .element(dialog.getByRole('link', { name: 'Sign in again' }))
      .toHaveAttribute('href', '/api/auth/github/start?returnTo=%2Fsigned-in');
    await dialog.getByRole('button', { name: 'Back to the page' }).click();
    await expect.element(comment()).toHaveValue('The total ignores the voucher.');
    await expect
      .element(testId('session-ended-notice'))
      .toHaveTextContent('You are signed out. What you typed is still here.');
    expect(testId('panel').element().contains(testId('session-ended-notice').element())).toBe(true);

    desk.state.signedIn = true;
    window.dispatchEvent(new Event('focus'));

    await expect.poll(() => testId('session-ended-notice').query()).toBeNull();
    await expect.element(comment()).toHaveValue('The total ignores the voucher.');
    expect(desk.path()).toBe('/tickets/SHOP-12');
  });

  test('says it once for a refused change, and takes back what it said under the comment', async () => {
    const desk = await openShell('/tickets/SHOP-12');
    await comment().fill('The total ignores the voucher.');
    desk.state.signedIn = false;
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await page
      .getByRole('dialog', { name: 'Nothing was sent' })
      .getByRole('button', { name: 'Back to the page' })
      .click();
    await expect.element(testId('comment-error')).toHaveTextContent('You are signed out.');
    await page.getByRole('button', { name: /, change the status$/ }).click();
    await page.getByRole('menuitem').first().click();
    await page
      .getByRole('dialog', { name: 'Nothing was sent' })
      .getByRole('button', { name: 'Back to the page' })
      .click();
    expect(document.querySelector('.desk-bars')?.textContent ?? '').not.toContain('signed out');

    desk.state.signedIn = true;
    window.dispatchEvent(new Event('focus'));

    await expect.poll(() => testId('session-ended-notice').query()).toBeNull();
    await expect.poll(() => testId('comment-error').query()).toBeNull();
    await expect.poll(() => document.querySelector('.desk-bars')?.textContent ?? '').not.toContain('signed out');
    await expect.element(comment()).toHaveValue('The total ignores the voucher.');
  });

  test.each([
    { path: '/board', shown: 'board', read: '/api/tickets' },
    { path: '/today', shown: 'today-headline', read: '/api/tickets' },
    { path: '/archive', shown: 'archive-total', read: '/api/tickets' },
    { path: '/tickets/SHOP-12', shown: 'ticket-title', read: '/api/tickets/SHOP-12' },
  ])('says it once on the whole of $path', { timeout: 60_000 }, async ({ path, shown, read }) => {
    const desk = await openShell(path);
    await expect.element(testId(shown)).toBeVisible();
    const reads = () => desk.calls.filter((call) => call.path === read || call.path.startsWith(`${read}?`)).length;
    const before = reads();
    desk.state.signedIn = false;

    const readAgain = () => {
      window.dispatchEvent(new Event('focus'));
      return reads();
    };
    await expect.poll(readAgain, { timeout: 40_000 }).toBeGreaterThan(before + 1);
    await expect.element(testId('session-ended-notice')).toBeVisible();

    expect(document.body.textContent?.match(/signed out|session has ended|refresh failed|As of/g)).toEqual([
      'signed out',
    ]);
  });

  test('a background read that finds it ended shows the notice and leaves the typing alone', async () => {
    const desk = await openShell('/tickets/SHOP-12');
    await comment().click();
    await press('Half a sentence');
    desk.state.signedIn = false;

    window.dispatchEvent(new Event('focus'));

    await expect.element(testId('session-ended-notice')).toBeVisible();
    expect(page.getByRole('dialog').query()).toBeNull();
    await expect.element(comment()).toHaveFocus();
    await expect.element(comment()).toHaveValue('Half a sentence');
  });
});

describe('Try again while the desk does not answer', () => {
  test('hands the focus to the heading of the page that follows', async () => {
    const desk = await openShell('/board', { reachable: false });
    await expect.element(heading('The desk does not answer.')).toBeVisible();
    const again = button('Try again').element();
    again.focus();
    desk.state.reachable = true;
    again.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    await expect.element(testId('board')).toBeVisible();
    await expect.element(page.getByRole('heading', { level: 1 })).toHaveFocus();
  });
});
