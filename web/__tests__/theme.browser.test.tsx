import '@web/styles.css';
import { StatusDot } from '@web/components/status-dot.tsx';
import { DEFAULT_ACCENT } from '@web/theme/accent.ts';
import { THEME_STORAGE_KEY } from '@web/theme/choice.ts';
import { parseHex } from '@web/theme/color.ts';
import { faviconSvg } from '@web/theme/mark.ts';
import { deriveNeutrals } from '@web/theme/neutrals.ts';
import { applyAccent, applyTheme, chooseTheme } from '@web/theme/theme.ts';
import { Button } from '@web/ui/button.tsx';
import { Checkbox } from '@web/ui/checkbox.tsx';
import { Field } from '@web/ui/field.tsx';
import { Input } from '@web/ui/input.tsx';
import { RadioGroup, RadioGroupItem } from '@web/ui/radio-group.tsx';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { openDesk } from './recorded-desk.tsx';

const root = () => document.documentElement;
const background = () => getComputedStyle(root()).backgroundColor;
const preview = (mode: 'light' | 'dark') => page.getByTestId(`accent-preview-${mode}`);
const styleOf = (selector: string) => {
  const element = document.querySelector(selector);
  if (element === null) throw new Error(`nothing matches ${selector}`);
  return getComputedStyle(element);
};

beforeEach(async () => {
  await page.viewport(1440, 900);
});

afterEach(() => {
  chooseTheme('system');
});

describe('Settings', () => {
  test('shows the accent in both modes and says when it was corrected', async () => {
    await openDesk('/settings/desk');
    const field = page.getByTestId('installation-accent');
    await expect.element(preview('light')).toHaveTextContent('Light');
    await expect.element(preview('light')).toHaveAttribute('data-corrected', 'false');
    await expect.element(preview('dark')).toHaveTextContent('Dark, made lighter to stay readable');

    await field.fill('#ffff00');

    await expect.element(preview('light')).toHaveTextContent('Light, made darker to stay readable');
    await expect.element(preview('light')).toHaveAttribute('data-corrected', 'true');
    await expect.element(preview('dark')).toHaveTextContent('Dark');
    await expect.element(preview('dark')).toHaveAttribute('data-corrected', 'false');
  });
});

describe('the theme in the account menu', () => {
  test('switches between system, light and dark, stays open and remembers the choice', async () => {
    await openDesk('/board');
    await page.getByTestId('user-menu').click();
    const option = (name: string) => page.getByTestId('theme-switch').getByRole('radio', { name });
    await expect.element(option('System')).toHaveAttribute('aria-checked', 'true');

    await option('Dark').click();

    expect(root().getAttribute('data-theme')).toBe('dark');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');
    expect(background()).toBe('rgb(12, 18, 20)');

    await option('Light').click();

    expect(background()).toBe('rgb(250, 253, 254)');

    await option('System').click();

    expect(root().getAttribute('data-theme')).toBeNull();
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBeNull();
    await expect.element(page.getByTestId('account-panel')).toBeVisible();
  });
});

test('the neutrals, the browser bar and the tab icon take the tone of the installation accent', async () => {
  const metas = (['light', 'dark'] as const).map((mode) => {
    const meta = document.createElement('meta');
    meta.name = 'theme-color';
    meta.dataset.mode = mode;
    document.head.append(meta);
    return meta;
  });
  const icon = document.createElement('link');
  icon.rel = 'icon';
  icon.href = '/favicon.svg';
  document.head.prepend(icon);
  const rgb = (hex: string) => `rgb(${parseHex(hex).join(', ')})`;
  const toned = deriveNeutrals('#ff0000');
  try {
    chooseTheme('light');
    const plain = background();

    applyAccent('#ff0000');

    expect(background()).toBe(rgb(toned.light['surface-page']));
    expect(background()).not.toBe(plain);
    expect(metas.map((meta) => meta.dataset.color)).toEqual([toned.light.deep, toned.dark.deep]);
    expect(metas.map((meta) => meta.content)).toEqual([toned.light.deep, toned.light.deep]);
    chooseTheme('dark');
    expect(metas.map((meta) => meta.content)).toEqual([toned.dark.deep, toned.dark.deep]);
    expect(decodeURIComponent(icon.href)).toBe(`data:image/svg+xml,${faviconSvg(toned)}`);
  } finally {
    for (const meta of metas) meta.remove();
    icon.remove();
    applyAccent(DEFAULT_ACCENT);
  }
});

test('a stored status colour is shown differently in light and in dark', async () => {
  await render(<StatusDot color="#000000" />);
  const shown = () => styleOf('.status-dot').backgroundColor;

  applyTheme('light');
  const byDay = shown();
  applyTheme('dark');

  expect(byDay).toBe('rgb(0, 0, 0)');
  expect(shown()).not.toBe(byDay);
});

describe('the parts', () => {
  test('a field names its control and ties hint and error to it', async () => {
    await render(
      <Field label="Repository" hint="Where the code is." error="Write it as owner/name.">
        {(control) => <Input {...control} />}
      </Field>,
    );
    const input = page.getByRole('textbox', { name: 'Repository' });

    await expect.element(input).toHaveAttribute('aria-invalid', 'true');
    await expect.element(input).toHaveAccessibleDescription('Where the code is. Write it as owner/name.');
  });

  test('a checkbox is square and a radio button is round', async () => {
    await render(
      <>
        <Checkbox aria-label="Box" />
        <RadioGroup aria-label="Choice">
          <RadioGroupItem value="a" aria-label="Dot" />
        </RadioGroup>
      </>,
    );

    expect(Number.parseFloat(styleOf('[role="checkbox"]').borderTopLeftRadius)).toBeLessThanOrEqual(3);
    expect(Number.parseFloat(styleOf('[role="radio"]').borderTopLeftRadius)).toBeGreaterThanOrEqual(8);
  });

  test('a loading button is busy, cannot be pressed and shows one icon, the spinner', async () => {
    await render(
      <Button loading>
        <svg aria-hidden="true" data-testid="own-icon" />
        Save
      </Button>,
    );
    const button = page.getByRole('button', { name: 'Save' });

    await expect.element(button).toHaveAttribute('aria-busy', 'true');
    await expect.element(button).toBeDisabled();
    await expect.element(page.getByTestId('own-icon')).not.toBeVisible();
    expect(button.element().querySelector('[data-spinner]')).not.toBeNull();
  });

  test('a disabled main button loses the accent, a loading one keeps it', async () => {
    await render(
      <>
        <Button>Save</Button>
        <Button disabled>Attach</Button>
        <Button loading>Send</Button>
      </>,
    );
    const fill = (name: string) => getComputedStyle(page.getByRole('button', { name }).element()).backgroundColor;

    expect(fill('Attach')).not.toBe(fill('Save'));
    expect(fill('Send')).toBe(fill('Save'));
  });

  test('a token keeps its whole name on a narrow screen', async () => {
    await page.viewport(375, 812);
    await openDesk('/connect');
    const name = page.getByTestId('connected-row').getByText('claude-code laptop', { exact: true });

    await expect.element(name).toBeVisible();

    expect(name.element().scrollWidth).toBeLessThanOrEqual(name.element().clientWidth);
  });
});
