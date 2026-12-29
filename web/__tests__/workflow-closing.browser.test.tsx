import { MODES } from '@web/theme/neutrals.ts';
import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { findingsWithin, settled, sideways } from './axe-checks.ts';
import { workflowOf } from './pages-desk.tsx';
import { openSettings, type SettingsDesk } from './settings-desk.tsx';
import { barButton, barSays, barText, testId } from './settings-desk-parts.ts';
import { statusOf, workflowFrom } from './settings-workflow-desk.ts';

const SAVE = 'PUT /api/workflow';
const CLOSING = { error: 'closes_tickets', count: 2, tickets: ['SHOP-7', 'SHOP-12'] };
const ASKED = 'Saving closes SHOP-7 and SHOP-12. Nothing reopens them by itself.';

const SIZES = [
  { name: 'a wide screen', width: 1440, height: 900 },
  { name: 'a phone', width: 375, height: 812 },
];

const saveButton = () => page.getByRole('button', { name: 'Save', exact: true });

const names = () =>
  [...document.querySelectorAll('[data-testid="workflow-status-open"]')].map((row) => row.textContent);

async function reordered(): Promise<SettingsDesk> {
  const desk = await openSettings('/settings/desk/workflow');
  desk.override('GET /api/tickets', 200, { tickets: [], total: 0, limit: 1, offset: 0 });
  await expect.element(testId('workflow-editor')).toHaveAttribute('data-tickets', 'known');
  const before = names();
  const handle = testId('workflow-status-handle').first().element();
  if (handle instanceof HTMLElement) handle.focus();
  await userEvent.keyboard('{ArrowDown}');
  await expect.poll(names).toEqual([before[1], before[0], ...before.slice(2)]);
  return desk;
}

const sent = (desk: SettingsDesk) => desk.writes().map((call) => call.body);

beforeEach(async () => {
  window.localStorage.clear();
  document.documentElement.lang = 'en';
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('saving a workflow that would close tickets', () => {
  test.each(SIZES)('names them and saves only after a yes, on $name', async ({ width, height }) => {
    await page.viewport(width, height);
    const desk = await reordered();
    desk.override(SAVE, 409, CLOSING);

    await saveButton().click();

    const question = page.getByRole('alertdialog', { name: ASKED });
    await expect.element(question).toBeVisible();
    expect(page.getByRole('dialog').query()).toBeNull();
    await expect.element(barButton('Keep editing')).toHaveFocus();
    await settled();
    expect(sideways()).toEqual([]);
    for (const mode of MODES) {
      applyTheme(mode);
      expect(await findingsWithin(question.element()), mode).toEqual([]);
    }
    applyTheme('light');

    desk.override(SAVE, 200, workflowOf());
    await barButton('Save and close').click();

    await barSays('Workflow saved.');
    const [asked, confirmed] = sent(desk);
    expect(confirmed).toEqual(Object.assign({}, asked, { closeTickets: true }));
    expect(desk.writes()).toHaveLength(2);
  });

  test.each(SIZES)('counts more than 4 and lists the first of them on $name', async ({ width, height }) => {
    await page.viewport(width, height);
    const desk = await reordered();
    const tickets = ['SHOP-1', 'SHOP-2', 'SHOP-3', 'SHOP-4', 'SHOP-5'];
    desk.override(SAVE, 409, { error: 'closes_tickets', count: 7, tickets });

    await saveButton().click();

    await expect.element(barButton('Save and close')).toBeVisible();
    await expect.element(page.getByRole('alertdialog')).toHaveTextContent('Saving closes 7 tickets.');
    const listed = testId('workflow-closing-tickets');
    await expect.element(listed).toHaveTextContent('Closes 7 tickets.');
    await expect.element(listed).toHaveTextContent('SHOP-1, SHOP-2, SHOP-3, SHOP-4, SHOP-5 and 2 more');
    await barButton('Keep editing').click();
    await expect.poll(barText).toBe('');
    expect(testId('workflow-closing-tickets').query()).toBeNull();
  });

  test('stands the question above the list of changes on a phone', async () => {
    await page.viewport(375, 812);
    const desk = await reordered();
    desk.override(SAVE, 409, CLOSING);

    await saveButton().click();
    await expect.element(barButton('Save and close')).toBeVisible();
    await settled();

    const question = page.getByRole('alertdialog').element().getBoundingClientRect();
    const foot = testId('workflow-foot').element().getBoundingClientRect();
    expect(foot.height).toBeGreaterThan(80);
    expect(question.bottom).toBeLessThanOrEqual(foot.top);
  });

  test('Keep editing saves nothing, keeps the change and leaves the focus on Save', async () => {
    const desk = await reordered();
    const before = names();
    desk.override(SAVE, 409, CLOSING);

    await saveButton().click();
    await barButton('Keep editing').click();

    await expect.poll(barText).toBe('');
    expect(names()).toEqual(before);
    await expect.element(saveButton()).toHaveFocus();
    expect(desk.writes()).toHaveLength(1);
  });

  test('takes the question back when the change grows, and no question stays once discarded', async () => {
    const desk = await reordered();
    desk.override(SAVE, 409, CLOSING);
    await saveButton().click();
    await expect.element(barButton('Save and close')).toBeVisible();

    await testId('workflow-status-open').first().click();
    await testId('workflow-status-name').fill('Inbox');
    await expect.poll(barText).toBe('');
    await saveButton().click();

    await expect.poll(() => sent(desk)).toHaveLength(2);
    await expect.element(barButton('Save and close')).toBeVisible();
    expect(sent(desk).map((body) => Object(body).closeTickets)).toEqual([undefined, undefined]);
    await page.getByRole('button', { name: 'Discard', exact: true }).click();
    await expect.poll(barText).toBe('');
    expect(desk.writes()).toHaveLength(2);
  });

  test('somebody who saved first is named', async () => {
    const desk = await reordered();
    const theirs = { ...workflowOf(), revision: 'theirs' };
    desk.override(SAVE, 409, { error: 'workflow_changed', workflow: theirs, changedBy: 'farah' });

    await saveButton().click();

    await expect.element(testId('workflow-conflict')).toHaveTextContent('farah saved this first.');
  });

  test('counts the waiting tickets among the effects once a status to close into comes', async () => {
    const legacy = workflowFrom([
      statusOf('backlog', 'Backlog', 0, { category: 'open', isInitial: true }),
      statusOf('fix-merged', 'Fix merged', 1, { lifecycleRole: 'fix_merged' }),
    ]);
    const desk = await openSettings('/settings/desk/workflow', {
      workflow: legacy,
      untracked: [
        { key: 'SHOP-7', status: 'fix-merged' },
        { key: 'SHOP-12', status: 'fix-merged' },
      ],
    });
    await expect.element(testId('workflow-editor')).toHaveAttribute('data-tickets', 'known');

    await testId('workflow-add').click();
    await page.getByRole('menuitem', { name: 'Done', exact: true }).click();
    await testId('workflow-status-name').fill('Closed');

    await expect.element(testId('workflow-effects')).toHaveTextContent('2 tickets waiting for a release close.');
    desk.override(SAVE, 409, CLOSING);
    await saveButton().click();
    await expect.element(page.getByRole('alertdialog', { name: ASKED })).toBeVisible();
  });
});
