import { shellRoute } from '@web/app.tsx';
import { ask, busy, done, failed } from '@web/bar.ts';
import { LoginPage } from '@web/routes/login.tsx';
import { DEFAULT_ACCENT } from '@web/theme/accent.ts';
import { applyAccent, applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { expectFocusHeld, findings, inBothModes } from './axe-checks.ts';
import { openShell, project } from './shell-desk.tsx';

const testId = (id: string) => page.getByTestId(id);
const heading = (name: string) => page.getByRole('heading', { level: 1, name, exact: true });

const ACCENTS = [DEFAULT_ACCENT, '#ffffff', '#000000', '#ff0000'];

const MEMBER = {
  id: 'u-alice',
  handle: 'alice',
  role: 'member' as const,
  disabled: false,
  createdAt: '2026-11-13T08:00:00.000Z',
  via: 'session' as const,
  expiresAt: '2026-11-13T08:00:00.000Z',
};

beforeEach(async () => {
  window.localStorage.clear();
  document.documentElement.lang = 'en';
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
  applyAccent(DEFAULT_ACCENT);
});

test('the run finds a control without a name, a wrong role and a focus stop that is none', async () => {
  await openShell('/nowhere');
  await expect.element(heading('There is no such page.')).toBeVisible();
  const broken = document.createElement('div');
  broken.innerHTML = '<button type="button"></button><p tabindex="0">text</p><ul role="menu"><li>x</li></ul>';
  document.querySelector('main')?.append(broken);

  const found = (await findings()).map((finding) => finding.split(' ')[0]);
  broken.remove();

  expect(found).toEqual(expect.arrayContaining(['button-name', 'focus-order-semantics', 'aria-required-children']));
});

describe('no finding for the frame', () => {
  test('the panel with the board', async () => {
    await openShell('/board');
    await expect.element(testId('card-title').first()).toBeVisible();

    await inBothModes();
  });

  test.each([
    { name: 'the project choices', opener: 'project-switcher', shown: 'project-switcher-list' },
    { name: 'the account menu', opener: 'user-menu', shown: 'account-panel' },
    { name: 'the notices', opener: 'notification-bell', shown: 'notifications-list' },
  ])('$name open', async ({ opener, shown }) => {
    await openShell('/board');
    await testId(opener).click();
    await expect.element(testId(shown)).toBeVisible();

    await inBothModes();
  });

  test('the project choices with a filter and thirty projects', async () => {
    await page.viewport(1440, 1600);
    const many = Array.from({ length: 30 }, (_, index) =>
      project(`P${index + 10}`, `Product ${index + 10}`, index === 0),
    );
    await openShell('/board', { projects: many });
    await testId('project-switcher').click();
    await expect.element(testId('project-switcher-filter')).toBeVisible();
    const list = testId('project-switcher-list').element().querySelector('ul');
    if (list !== null) list.style.maxHeight = 'none';

    await inBothModes();
  });

  test.each([
    { name: 'the account menu', opener: 'user-menu', shown: 'account-panel' },
    { name: 'the notices', opener: 'notification-bell', shown: 'notifications-list' },
    { name: 'the project choices', opener: 'project-switcher', shown: 'project-switcher-list' },
  ])('$name on a phone', async ({ opener, shown }) => {
    await page.viewport(390, 844);
    await openShell('/board');
    await testId(opener).click();
    await expect.element(testId(shown)).toBeVisible();

    await inBothModes();
  });

  test('the list of shortcuts', async () => {
    await openShell('/board');
    await expect.element(testId('board')).toBeVisible();
    await userEvent.keyboard('?');
    await expect.element(testId('shortcut-list')).toBeVisible();

    await inBothModes();
    await expectFocusHeld();
  });

  test.each(ACCENTS)('the board, a ticket and the settings with the accent %s', async (accent) => {
    const desk = await openShell('/board');
    await expect.element(testId('card-title').first()).toBeVisible();
    applyAccent(accent);
    await inBothModes();

    await desk.go('/tickets/SHOP-12');
    await expect.element(testId('ticket-detail')).toBeVisible();
    await inBothModes();

    await desk.go('/settings/desk/workflow');
    await expect.element(page.getByRole('heading', { level: 1, name: /statuses\./ })).toBeVisible();
    await expect.element(testId('settings-nav')).toBeVisible();
    await inBothModes();
  });
});

describe('no finding for the bar', () => {
  const press = () => undefined;

  test.each([
    { name: 'done with Undo', says: 'SHOP-12 is in review now.', show: (text: string) => done(text, press) },
    { name: 'busy', says: 'Signing out', show: (text: string) => busy(text) },
    {
      name: 'failed with a way on',
      says: 'Not saved.',
      show: (text: string) => failed(text, { name: 'Try again', run: press, main: true }),
    },
    { name: 'failed without one', says: 'Not copied.', show: (text: string) => failed(text) },
    {
      name: 'a question',
      says: 'Leave without saving?',
      show: (text: string) => void ask(text, { name: 'Leave', run: press }, { name: 'Stay', run: press }),
    },
  ])('$name', async ({ says, show }) => {
    await openShell('/board');
    await expect.element(testId('card-title').first()).toBeVisible();

    show(says);
    await expect.element(page.getByText(says)).toBeVisible();

    await inBothModes();
  });
});

describe('no finding for sign-in', () => {
  test.each(['/login', '/login?signedOut=1', '/login?error=not-allowed'])('%s', async (path) => {
    await openShell(path, { signedIn: false });
    await expect.element(testId('sign-in-github')).toBeVisible();

    await inBothModes();
  });

  test('the notice and the dialog of a session that ended', async () => {
    const desk = await openShell('/tickets/SHOP-12');
    const comment = page.getByRole('textbox', { name: /comment/i }).first();
    await comment.fill('Draft');
    desk.state.signedIn = false;
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect.element(testId('session-ended-dialog')).toBeVisible();

    await inBothModes();
    await expectFocusHeld();

    await page.getByRole('button', { name: 'Back to the page' }).click();
    await expect.element(testId('session-ended-notice')).toBeVisible();
    expect((await findings()).filter((finding) => finding.includes('session-ended'))).toEqual([]);
  });
});

describe('no finding for a dead end', () => {
  test.each([
    { path: '/nowhere', title: 'There is no such page.', options: {} },
    { path: '/tickets/SHOP-99', title: 'You can see no ticket SHOP-99.', options: {} },
    { path: '/settings', title: 'Settings are for admins.', options: { me: MEMBER, admins: ['Farah Khan'] } },
    { path: '/signed-in', title: 'You are signed in again. Close this tab.', options: {} },
    { path: '/board', title: 'The desk does not answer.', options: { reachable: false } },
  ])('$title', async ({ path, title, options }) => {
    await openShell(path, options);
    await expect.element(heading(title)).toBeVisible();

    await inBothModes();
  });

  test('a page that failed', async () => {
    function Broken(): never {
      throw new Error('broken on purpose');
    }
    await openShell('/broken', {}, [
      { path: '/login', element: <LoginPage /> },
      shellRoute([{ path: '/broken', element: <Broken /> }]),
    ]);
    await expect.element(heading('This page stopped working.')).toBeVisible();

    await inBothModes();
  });
});
