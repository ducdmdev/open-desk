import '@web/styles.css';
import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { openAuthorize, REDIRECT } from './authorize-desk.tsx';
import { openDesk, RECORDED } from './recorded-desk.tsx';
import { openSettings, sourceOf, stateOf } from './settings-desk.tsx';

const testId = (id: string) => page.getByTestId(id);
const AT = '2026-11-13T08:00:00.000Z';

beforeEach(async () => {
  window.localStorage.clear();
  document.documentElement.lang = 'en';
  await page.viewport(1440, 900);
});

const statusNames = () =>
  [...document.querySelectorAll('[data-testid="workflow-status-open"]')].map((row) => row.textContent);

async function openWorkflow(total = 0) {
  const desk = await openSettings('/settings/desk/workflow');
  desk.override('GET /api/tickets', 200, { tickets: [], total, limit: 1, offset: 0 });
  await expect.element(testId('workflow-editor')).toHaveAttribute('data-tickets', 'known');
  return desk;
}

describe('workflow', () => {
  test('statuses are ordered with the arrow keys on their handle', async () => {
    await openWorkflow();
    const before = statusNames();

    const handle = testId('workflow-status-handle').first().element();
    if (handle instanceof HTMLElement) handle.focus();
    await userEvent.keyboard('{ArrowDown}');

    await expect.poll(statusNames).toEqual([before[1], before[0], ...before.slice(2)]);
    await expect.element(testId('workflow-order-announcement')).toHaveTextContent('2');
    await expect.element(testId('workflow-effects')).toBeVisible();
  });

  test('statuses are dragged by their handle', async () => {
    await openWorkflow();
    const before = statusNames();
    const handle = testId('workflow-status-handle').first().element();
    const rows = document.querySelectorAll('[data-testid="workflow-status-row"]');
    const third = rows[2]?.getBoundingClientRect().bottom ?? 0;

    handle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    window.dispatchEvent(new PointerEvent('pointermove', { clientY: third - 2 }));
    window.dispatchEvent(new PointerEvent('pointerup'));

    await expect.poll(statusNames).toEqual([before[1], before[2], before[0], ...before.slice(3)]);
  });

  test('the details of one status open on demand', async () => {
    await openWorkflow();
    expect(testId('workflow-status-name').query()).toBeNull();

    await testId('workflow-status-open').first().click();

    await expect.element(testId('workflow-status-name')).toBeVisible();
    await expect.element(testId('workflow-status-color')).toBeVisible();
  });

  test('moves are a matrix on a wide screen and a list per status on a phone', async () => {
    await openWorkflow();
    await expect.element(testId('workflow-matrix')).toBeVisible();

    await page.viewport(375, 812);

    await expect.element(testId('workflow-moves-per-status')).toBeVisible();
    expect(testId('workflow-matrix').query()).toBeNull();
  });

  test('removing a status says what happens to its tickets before anything is saved', async () => {
    const desk = await openWorkflow(3);
    await testId('workflow-status-open').nth(1).click();

    await testId('workflow-status-remove').click();

    await expect.element(testId('workflow-delete-effects')).toHaveTextContent('3 tickets');
    expect(desk.writes()).toEqual([]);
  });
});

describe('connect an AI client', () => {
  test('one sentence says what a client may do, and each client gets its own lines', async () => {
    await openDesk('/connect');
    await expect.element(testId('connect-rights')).toBeVisible();

    await page.getByRole('radio', { name: 'Claude Code' }).click();
    await expect.element(testId('client-lines')).toBeVisible();
    await page.getByRole('radio', { name: 'Claude Desktop' }).click();

    await expect.element(testId('token-form')).toBeVisible();
    expect(testId('client-lines').query()).toBeNull();
    await page.getByRole('radio', { name: 'Claude Code' }).click();
  });

  test('says when nothing is connected', async () => {
    await openDesk('/connect', { ...RECORDED.signedIn, '/api/tokens': { status: 200, body: { tokens: [] } } });

    await expect.element(page.getByRole('heading', { name: 'No AI client acts as you yet.' })).toBeVisible();
    expect(testId('connected').query()).toBeNull();
  });

  test('says when the tokens cannot be read', async () => {
    await openDesk('/connect', { ...RECORDED.signedIn, '/api/tokens': { status: 500, body: { error: 'boom' } } });

    await expect.element(testId('tokens-error')).toBeVisible();
  });

  test('tokens are listed with their end and can be ended after a question', async () => {
    await openDesk('/connect');
    await expect.element(testId('connected')).toHaveTextContent('claude-code laptop');

    await page
      .getByRole('button', { name: /^End it/ })
      .first()
      .click();

    await expect
      .element(page.getByRole('alertdialog', { name: 'End claude-code laptop? It cannot come back.' }))
      .toBeVisible();
  });
});

describe('approve a sign-in', () => {
  test('shows who asks, the whole return address and the project, with nothing chosen beforehand', async () => {
    await openAuthorize();

    await expect.element(testId('authorize-heading')).toHaveTextContent('Somebody Code');
    await expect.element(testId('authorize-address')).toHaveTextContent(REDIRECT);
    await expect.element(testId('authorize-limit')).toHaveTextContent('It asks for SHOP only.');
    await expect.element(testId('authorize-expiry')).toBeVisible();
    const allow = testId('authorize-approve').element();
    const deny = testId('authorize-deny').element();
    expect(document.activeElement).not.toBe(allow);
    expect(document.activeElement).not.toBe(deny);
    expect(allow.className).toBe(deny.className);
  });

  test('a request that is unknown or has expired is explained and cannot be allowed', async () => {
    await openAuthorize({ status: 404, body: { error: 'authorization_not_found' } });

    await expect.element(testId('authorize-page')).toHaveTextContent('This request is not known in this browser.');
    expect(testId('authorize-approve').query()).toBeNull();
  });

  test.each([
    { name: 'an expired request', status: 410, error: 'authorization_expired', says: 'has ended', retry: false },
    { name: 'an answered request', status: 409, error: 'authorization_decided', says: 'already', retry: false },
    { name: 'a failing desk', status: 500, error: 'internal', says: 'could not read', retry: true },
  ])('explains $name', async ({ status, error, says, retry }) => {
    await openAuthorize({ status, body: { error } });

    await expect.element(page.getByRole('heading', { level: 1 })).toHaveTextContent(says);
    expect(testId('authorize-approve').query()).toBeNull();
    expect(page.getByRole('button', { name: /retry|try again/i }).query() !== null).toBe(retry);
  });

  test('the page without a request says how to start', async () => {
    await openDesk('/connect/authorize', RECORDED.signedIn);

    await expect.element(testId('authorize-missing')).toBeVisible();
    expect(testId('authorize-approve').query()).toBeNull();
  });
});

describe('a source of errors', () => {
  test('an address that is none stands at its field and leaves the folded settings closed', async () => {
    const desk = await openSettings('/settings/projects/SHOP/sources');
    desk.override('POST /api/projects/SHOP/error-sources', 400, {
      error: 'invalid_request',
      issues: [{ path: ['settings', 'logsUrl'], code: 'invalid_format' }],
    });

    await testId('offer-victoria').click();
    await testId('error-source-setting-logsUrl').fill('not an address');
    await testId('error-source-save').click();

    await expect.element(testId('error-source-setting-logsUrl')).toHaveAttribute('aria-invalid', 'true');
    await expect.element(testId('error-source-setting-logsUrl')).toHaveFocus();
    await expect.element(testId('error-source-setting-logsUrl')).toHaveAccessibleDescription(/address|URL/);
    expect(testId('error-source-setting-grafana.url').query()).toBeNull();
  });

  test('a token that was never used is replaced from the page of the source', async () => {
    const tokens = [
      { id: 't1', prefix: 'dsp_used', createdAt: AT, expiresAt: null, lastUsedAt: AT },
      { id: 't2', prefix: 'dsp_idle', createdAt: AT, expiresAt: null, lastUsedAt: null },
    ];
    const desk = await openSettings('/settings/projects/SHOP/sources', {
      sources: [sourceOf('shop-web', 'SHOP', 'http', { displayName: 'Shop web', tokens })],
    });

    await page.getByRole('link', { name: 'Edit Shop web' }).click();
    await testId('source-token-new').click();
    await expect.element(page.getByText('It replaces dsp_idle, which nobody used, and works')).toBeVisible();
    await page.getByRole('menuitem', { name: 'Until you revoke it' }).click();

    await expect
      .poll(() => desk.writes().map((write) => write.body))
      .toEqual([{ expiresAt: null, replaceUnused: true }]);
  });

  test('the guide replaces the unused token by itself', async () => {
    const source = sourceOf('shop-web', 'SHOP', 'http', { displayName: 'Shop web' });
    const desk = await openSettings('/today', {
      projects: stateOf().projects.slice(0, 1),
      sources: [source],
      setup: {
        ...stateOf().setup,
        source: { project: 'SHOP', key: 'shop-web', kind: 'http' },
      },
    });

    await testId('setup-new-token').click();

    await expect
      .poll(() => desk.writes().map((write) => write.body))
      .toEqual([{ expiresAt: null, replaceUnused: true }]);
  });
});

describe('a new project', () => {
  test('gets a key suggested from its name until the key is typed', async () => {
    const desk = await openSettings('/settings/projects/new');
    desk.override('GET /api/projects/key-suggestion', 200, { key: 'MEINLADEN' });

    await testId('project-name-input').fill('Mein Laden & Söhne');
    await expect.element(testId('project-key')).toHaveValue('MEINLADEN');

    await testId('project-key').fill('SHOPX');
    await testId('project-name-input').fill('Another name');

    await expect.element(testId('project-key')).toHaveValue('SHOPX');
  });
});
