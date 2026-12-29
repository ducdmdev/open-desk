import '@web/styles.css';
import { MODES, type Mode } from '@web/theme/neutrals.ts';
import { applyAccent, applyTheme } from '@web/theme/theme.ts';
import axe from 'axe-core';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { contrastOfClipped, settled, inBothModes as withoutAnyFinding } from './axe-checks.ts';
import { RECORDED as desk, openDesk as open } from './recorded-desk.tsx';

async function contrastFindings(): Promise<{ findings: string[]; checked: number }> {
  await settled();
  const result = await axe.run(document.body, {
    runOnly: { type: 'rule', values: ['color-contrast'] },
    elementRef: true,
  });
  const { clipped, found } = await contrastOfClipped(result.incomplete);
  const findings = [...result.violations, ...result.incomplete].flatMap((rule) =>
    rule.nodes
      .filter((node) => node.element === undefined || !clipped.has(node.element))
      .map((node) => `${node.target.join(' ')}: ${node.any.map((check) => check.message).join(' ')}`),
  );
  return { findings: [...findings, ...found], checked: result.passes.flatMap((pass) => pass.nodes).length };
}

async function inBothModes(expectAtLeast: number): Promise<void> {
  for (const mode of MODES) {
    applyTheme(mode);
    const { findings, checked } = await contrastFindings();
    expect(findings, mode).toEqual([]);
    expect(checked, `${mode}: texts checked`).toBeGreaterThanOrEqual(expectAtLeast);
  }
}

const testId = (id: string) => page.getByTestId(id);

const PAGES: readonly { name: string; path: string; ready: () => Promise<unknown>; texts: number }[] = [
  {
    name: 'board',
    path: '/board',
    ready: () => expect.element(testId('ticket-card').first()).toBeVisible(),
    texts: 40,
  },
  {
    name: 'ticket with pull requests',
    path: '/tickets/DESK-11',
    ready: () => expect.element(testId('release-none')).toBeVisible(),
    texts: 30,
  },
  {
    name: 'ticket with evidence',
    path: '/tickets/DESK-12',
    ready: () => expect.element(testId('evidence-block')).toBeVisible(),
    texts: 30,
  },
  {
    name: 'settings of the desk',
    path: '/settings/desk',
    ready: () => expect.element(testId('accent-preview')).toBeVisible(),
    texts: 20,
  },
  {
    name: 'people',
    path: '/settings/people',
    ready: () => expect.element(testId('people-list')).toBeVisible(),
    texts: 20,
  },
  {
    name: 'connect',
    path: '/connect',
    ready: () => expect.element(testId('connected-row').first()).toBeVisible(),
    texts: 20,
  },
  {
    name: 'archive',
    path: '/archive',
    ready: async () => {
      await expect.element(page.getByText('mail-send', { exact: false })).toBeVisible();
      await expect.element(testId('archive-total')).toBeVisible();
      await expect.element(testId('archive-kept')).toBeVisible();
    },
    texts: 10,
  },
  {
    name: 'gallery',
    path: '/ui',
    ready: () => expect.element(testId('gallery-floating')).toBeVisible(),
    texts: 80,
  },
];

beforeEach(async () => {
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
  applyAccent(desk.signedIn['/api/installation'].body.accent);
});

test('axe reports a pair of tokens that is too faint, in both modes', async () => {
  await render(
    <p style={{ color: 'var(--line)', background: 'var(--surface)' }}>A separator colour is not a text colour.</p>,
  );

  for (const mode of MODES) {
    applyTheme(mode);
    expect((await contrastFindings()).findings, mode).toHaveLength(1);
  }
});

describe('no contrast finding in light and in dark', () => {
  test.each(PAGES)('$name', async ({ path, ready, texts }) => {
    await open(path);
    await ready();

    await inBothModes(texts);
  });

  test('login', async () => {
    await open('/login', desk.signedOut);
    await expect.element(testId('sign-in-github')).toBeVisible();

    await inBothModes(2);
  });

  test.each([
    { name: 'menu', trigger: 'Menu', shown: 'menu' },
    { name: 'menu of entries', trigger: 'Entries', shown: 'menu' },
    { name: 'popover', trigger: 'Popover', shown: 'dialog' },
    { name: 'dialog', trigger: 'Dialog', shown: 'dialog' },
  ] as const)('gallery with its $name open', async ({ trigger, shown }) => {
    await open('/ui');
    await page.getByRole('button', { name: trigger, exact: true }).click();
    await expect.element(page.getByRole(shown)).toBeVisible();

    await inBothModes(1);
  });

  test.each(['#ffffff', '#000000', '#ffff00', '#ff0000'])('gallery with the accent %s', async (accent) => {
    document.documentElement.lang = 'en';
    await open('/ui');
    await expect.element(testId('gallery-floating')).toBeVisible();
    applyAccent(accent);

    await inBothModes(80);
    await withoutAnyFinding();
  });
});

test('the browser shows the tokens of the chosen mode', async () => {
  await open('/ui');
  await expect.element(testId('gallery-floating')).toBeVisible();
  const background = (mode: Mode) => {
    applyTheme(mode);
    return getComputedStyle(document.documentElement).backgroundColor;
  };

  expect(background('light')).toBe('rgb(250, 253, 254)');
  expect(background('dark')).toBe('rgb(12, 18, 20)');
});
