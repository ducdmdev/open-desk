import { MODES } from '@web/theme/neutrals.ts';
import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { expectFocusHeld, findingsWithin, inBothModes, settled, sideways } from './axe-checks.ts';
import { AT, changeOf, commentOf, errorTicket, openPages, ticketOf } from './pages-desk.tsx';

const testId = (id: string) => page.getByTestId(id);

const SIZES = [
  { name: 'a wide screen', width: 1440, height: 900 },
  { name: 'a phone', width: 375, height: 812 },
];

const LONG = 'PaymentProviderTimeoutException_in_checkout_confirmation_step_for_returning_customers_with_vouchers';

function fullTicket() {
  return errorTicket(1, 'ready', {
    title: LONG,
    comments: [commentOf('c1', `see ${LONG} and https://example.test/${LONG}`)],
    links: [
      { id: 'l1', kind: 'pr', url: 'https://github.com/acme/shop/pull/7', number: 7, state: 'open', createdAt: AT },
    ],
  });
}

async function quiet(): Promise<void> {
  await settled();
  expect(sideways()).toEqual([]);
  await inBothModes();
}

beforeEach(() => {
  window.localStorage.clear();
  document.documentElement.lang = 'en';
});

afterEach(() => {
  applyTheme('system');
});

describe.each(SIZES)('no finding and no sideways scroll on $name', ({ width, height }) => {
  beforeEach(async () => {
    await page.viewport(width, height);
  });

  test('the board', async () => {
    await openPages('/board', {
      tickets: [errorTicket(1, 'ready', { title: LONG }), ticketOf(2, 'backlog', 'Write the notes')],
    });
    await expect.element(testId('card-title').first()).toBeVisible();

    await quiet();
  });

  test('the empty board', async () => {
    await openPages('/board', { tickets: [] });
    await expect.element(testId('board-empty')).toBeVisible();

    await quiet();
  });

  test('an error ticket with its analysis, comments and history', async () => {
    await openPages('/tickets/DESK-1', {
      tickets: [{ ...fullTicket(), history: [changeOf('h1', 'priority', null, 'P1')] }],
    });
    await expect.element(page.getByText(/set the priority to P1/)).toBeVisible();
    await expect.element(testId('attachment-file')).toBeInTheDocument();

    await quiet();
  });

  test('an error ticket without analysis', async () => {
    const bare = { analysis: null, triageModel: null, suspectedRootCause: null, confidence: null };
    await openPages('/tickets/DESK-1', {
      tickets: [errorTicket(1, 'ready', { ...bare, reproduction: null, expectedResult: null })],
    });
    await expect.element(testId('evidence-block')).toBeVisible();

    await quiet();
  });

  test('a task', async () => {
    const task = ticketOf(1, 'ready', 'Write the release notes', {
      type: 'task',
      summary: 'Say what changed.',
      acceptanceCriteria: 'The notes name each change.',
    });
    await openPages('/tickets/DESK-1', { tickets: [task] });
    await expect.element(page.getByText('The notes name each change.')).toBeVisible();

    await quiet();
  });

  test('the dialog of a new ticket', async () => {
    await openPages('/board');
    await testId('new-ticket-button').click();
    await expect.element(testId('input-title')).toBeVisible();

    await expectFocusHeld();
    const submit = testId('new-ticket-submit').element().getBoundingClientRect();
    expect(submit.bottom).toBeLessThanOrEqual(window.innerHeight);
    await page.viewport(width, 2400);
    await quiet();
  });

  test('the dialog of a new ticket with what was typed, its mistakes and its menus', async () => {
    await openPages('/board');
    await testId('new-ticket-button').click();
    await testId('input-title').fill('Half a title');
    await testId('new-ticket-submit').click();
    await expect.element(testId('input-summary')).toHaveAttribute('aria-invalid', 'true');

    await page.viewport(width, 2400);
    await quiet();
    await page.viewport(width, height);
    await page.getByRole('button', { name: 'Bug, change the type' }).click();
    await expect.element(page.getByRole('menuitemradio', { name: 'Task' })).toBeVisible();
    await settled();
    expect(await findingsWithin(page.getByRole('menu').element())).toEqual([]);
  });
});

describe('no finding and no sideways scroll for each layer', () => {
  test.each(SIZES)('the filter menu of the board, with a choice open, on $name', async ({ width, height }) => {
    await page.viewport(width, height);
    await openPages('/board');
    await expect.element(testId('card-title').first()).toBeVisible();
    await page.getByRole('button', { name: 'Filter the board' }).click();
    await page.getByRole('menuitem', { name: 'Severity' }).click();
    await expect.element(page.getByRole('menuitemradio', { name: /^S1/ })).toBeVisible();

    await settled();
    expect(sideways()).toEqual([]);
    expect(await findingsWithin(page.getByRole('menu').last().element())).toEqual([]);
  });

  test.each(SIZES)('the name of a view to keep on $name', async ({ width, height }) => {
    await page.viewport(width, height);
    await openPages('/board?severity=S1');
    await page.getByRole('button', { name: 'Keep view' }).click();
    await expect.element(page.getByRole('dialog', { name: 'Keep this view' })).toBeVisible();

    await quiet();
    await expectFocusHeld();
  });

  test('the board with every word of its sentence', async () => {
    await page.viewport(1440, 900);
    await openPages('/board?severity=S1&priority=P1&kind=error&environment=production&words=cart&order=seen');
    await expect.element(testId('card-title').first()).toBeVisible();

    await quiet();
  });

  test('the move menu of a card', async () => {
    await page.viewport(1440, 900);
    await openPages('/board');
    await expect.element(testId('move-menu-DESK-1')).toBeInTheDocument();
    await page.elementLocator(testId('move-menu-DESK-1').element().closest('li') ?? document.body).hover();
    await testId('move-menu-DESK-1').click();
    await expect.element(page.getByRole('menu')).toBeVisible();

    expect(sideways()).toEqual([]);
    expect(await findingsWithin(page.getByRole('menu').element())).toEqual([]);
  });

  test.each(SIZES)('the choice of a status on $name', async ({ width, height }) => {
    await page.viewport(width, height);
    await openPages('/tickets/DESK-1');
    await page.getByRole('button', { name: /, change the status$/ }).click();
    await expect.element(page.getByRole('menu')).toBeVisible();

    await settled();
    expect(sideways()).toEqual([]);
    expect(await findingsWithin(page.getByRole('menu').element())).toEqual([]);
  });

  test.each(SIZES)('the choice of assignees on $name', async ({ width, height }) => {
    await page.viewport(width, height);
    await openPages('/tickets/DESK-1');
    await page.getByRole('button', { name: /, change who is on it$/ }).click();
    await expect.element(page.getByRole('menuitemcheckbox', { name: 'You', exact: true })).toBeVisible();

    await settled();
    expect(sideways()).toEqual([]);
    for (const mode of MODES) {
      applyTheme(mode);
      expect(await findingsWithin(page.getByRole('menu').element()), mode).toEqual([]);
    }
  });
});
