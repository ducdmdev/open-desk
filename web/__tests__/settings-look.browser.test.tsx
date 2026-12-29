import { deriveAccent } from '@web/theme/accent.ts';
import { parseHex } from '@web/theme/color.ts';
import { applyAccent, applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { openSettings, type SettingsState } from './settings-desk.tsx';
import { barButton, barSays, barText, panelText, testId } from './settings-desk-parts.ts';

const PATH = '/settings/desk';
const SAVED = '#4f46e5';

const name = () => testId('installation-name');
const code = () => testId('installation-accent');
const swatch = (label: string) => page.getByRole('radio', { name: label, exact: true });
const swatches = () => page.getByRole('radio').elements();
const legend = (colour: string) => page.getByRole('group', { name: `Accent ${colour}`.trim(), exact: true });
const picker = () => page.getByLabelText('Pick your own colour');
const sample = (mode: 'light' | 'dark') => testId(`accent-preview-${mode}`);
const save = () => page.getByRole('button', { name: 'Save for everybody', exact: true });
const question = () => page.getByRole('alertdialog', { name: 'Leave without saving?' });
const brand = (text: string) => testId('panel').getByRole('link', { name: text, exact: true });
const rgb = (hex: string) => `rgb(${parseHex(hex).join(', ')})`;
const solidOf = (accent: string) => deriveAccent(accent).light.colors.solid;
const documentAccent = () => document.documentElement.style.getPropertyValue('--accent-solid-light');
const bodies = (desk: Awaited<ReturnType<typeof openSettings>>) => desk.writes().map((call) => call.body);

function paintedButton(mode: 'light' | 'dark'): string {
  const button = sample(mode).getByText('Copy prompt').element();
  return getComputedStyle(button).backgroundColor;
}

async function open(overrides: Partial<SettingsState> = {}) {
  const desk = await openSettings(PATH, overrides);
  await expect.element(testId('installation-form')).toBeVisible();
  return desk;
}

beforeEach(async () => {
  window.localStorage.clear();
  document.documentElement.lang = 'en';
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
  applyAccent(SAVED);
});

describe('Settings › Name and accent', () => {
  test('says what the desk is called and holds its name and colour', async () => {
    await open();

    await expect.element(panelText()).toHaveTextContent('This desk is called Acme Desk.');
    await expect.element(panelText()).toHaveTextContent('Everybody sees the same name and accent.');
    await expect.element(name()).toHaveValue('Acme Desk');
    await expect.element(name()).toHaveAccessibleDescription('Also on the sign-in page and in AI clients.');
    await expect.element(code()).toHaveValue(SAVED);
    await expect.element(code()).toHaveAccessibleName('Code of the colour');
    await expect.element(code()).toHaveAccessibleDescription('Paste the code of your company colour.');
    expect(swatches()).toHaveLength(9);
    expect(swatches().filter((radio) => radio instanceof HTMLInputElement && radio.checked)).toEqual([]);
    await expect.element(legend('Your own')).toBeVisible();
    await expect.element(picker()).toHaveValue(SAVED);
    await expect.element(sample('light')).toHaveTextContent('Light');
    await expect.element(sample('light')).not.toHaveTextContent('to stay readable');
    await expect.element(sample('dark')).toHaveTextContent('Dark, made lighter to stay readable');
    await expect.element(sample('light')).toHaveTextContent('Acme Desk');
    expect(save().query()).toBeNull();
    await expect.poll(() => document.title).toBe('Name and accent · Settings · Acme Desk');
  });

  test('changes only the 2 samples while a colour is chosen', async () => {
    const desk = await open();
    const before = documentAccent();

    await swatch('Red').click();

    await expect.element(swatch('Red')).toBeChecked();
    await expect.element(legend('Red')).toBeVisible();
    await expect.element(code()).toHaveValue('#e03131');
    expect(paintedButton('light')).toBe(rgb(solidOf('#e03131')));
    expect(paintedButton('dark')).toBe(rgb(deriveAccent('#e03131').dark.colors.solid));
    expect(documentAccent()).toBe(before);
    await expect.element(save()).toBeVisible();
    expect(desk.writes()).toEqual([]);
  });

  test('takes a colour from the window of the browser', async () => {
    await open();

    await picker().fill('#123456');

    await expect.element(code()).toHaveValue('#123456');
    await expect.element(legend('Your own')).toBeVisible();
    expect(paintedButton('light')).toBe(rgb(solidOf('#123456')));
  });

  test('takes the code of the company with or without #, and spaces around it', async () => {
    const desk = await open();

    await code().fill(' 0B7285 ');
    await expect.element(swatch('Petrol')).toBeChecked();
    await save().click();

    await barSays('Accent saved.');
    expect(bodies(desk)).toEqual([{ name: 'Acme Desk', accent: '#0b7285' }]);
    await expect.element(code()).toHaveValue('#0b7285');
    expect(documentAccent()).toBe(solidOf('#0b7285'));
  });

  test('keeps the last good colour and its name while a code is not finished', async () => {
    await open();
    await swatch('Green').click();

    await code().fill('#ff');

    await expect.element(legend('Green')).toBeVisible();
    await expect.element(swatch('Green')).toBeChecked();
    expect(paintedButton('light')).toBe(rgb(solidOf('#2b8a3e')));
    await expect.element(code()).not.toHaveAttribute('aria-invalid', 'true');
  });

  test('says why a code is wrong once the field is left, and takes it back while it is typed', async () => {
    await open();
    await code().fill('#f00');

    await userEvent.tab();

    await expect.element(code()).toHaveAttribute('aria-invalid', 'true');
    await expect
      .element(code())
      .toHaveAccessibleDescription('Paste the code of your company colour. Write it like #0b7285.');
    await expect.element(legend('Your own')).toBeVisible();
    await code().fill('#ff0000');
    await expect.element(code()).not.toHaveAttribute('aria-invalid', 'true');
    await userEvent.tab();
    await expect.element(code()).not.toHaveAttribute('aria-invalid', 'true');
  });

  test.each([
    { accent: '#ffffff', light: 'Light, made darker to stay readable', dark: 'Dark' },
    { accent: '#000000', light: 'Light', dark: 'Dark, made lighter to stay readable' },
    { accent: '#ffff00', light: 'Light, made darker to stay readable', dark: 'Dark' },
  ])('says under each sample what became of $accent, and keeps it readable', async ({ accent, light, dark }) => {
    await open();

    await code().fill(accent);

    await expect.element(sample('light')).toHaveTextContent(light);
    await expect.element(sample('dark')).toHaveTextContent(dark);
    await expect.element(sample('light')).toHaveAttribute('data-corrected', String(light !== 'Light'));
    await expect.element(sample('dark')).toHaveAttribute('data-corrected', String(dark !== 'Dark'));
    await inBothModes();
  });

  test('changes name and colour for everybody on Save for everybody, and takes both back with Undo', async () => {
    const desk = await open();

    await name().fill(' Desk of Acme ');
    await swatch('Red').click();
    await expect.element(sample('light')).toHaveTextContent('Desk of Acme');
    await save().click();

    await barSays('Name and accent saved.');
    await expect.element(panelText()).toHaveTextContent('This desk is called Desk of Acme.');
    await expect.element(brand('Desk of Acme')).toBeVisible();
    await expect.poll(() => document.title).toBe('Name and accent · Settings · Desk of Acme');
    expect(documentAccent()).toBe(solidOf('#e03131'));
    await expect.element(name()).toHaveValue('Desk of Acme');
    expect(save().query()).toBeNull();

    await barButton('Undo').click();

    await barSays('Undone.');
    await expect.element(brand('Acme Desk')).toBeVisible();
    await expect.element(name()).toHaveValue('Acme Desk');
    expect(documentAccent()).toBe(solidOf(SAVED));
    expect(bodies(desk)).toEqual([
      { name: 'Desk of Acme', accent: '#e03131' },
      { name: 'Acme Desk', accent: SAVED },
    ]);
  });

  test('sends the other value as the desk holds it', async () => {
    const desk = await open({ installation: { name: 'Acme Desk', accent: '#AA3300' } });

    await name().fill('Desk of Acme');
    await save().click();

    await barSays('Name saved.');
    expect(bodies(desk)).toEqual([{ name: 'Desk of Acme', accent: '#AA3300' }]);
  });

  test('keeps the typed value when Discard takes everything back', async () => {
    const desk = await open();

    await name().fill('Desk of Acme');
    await swatch('Red').click();
    await page.getByRole('button', { name: 'Discard' }).click();

    await expect.element(name()).toHaveValue('Acme Desk');
    await expect.element(code()).toHaveValue(SAVED);
    expect(save().query()).toBeNull();
    expect(desk.writes()).toEqual([]);
  });
});

describe('Settings › Name and accent, refused', () => {
  test('says at the field what cannot be saved, and puts the cursor there', async () => {
    const desk = await open();

    await code().fill('teal');
    await name().fill('  ');
    await save().click();

    await expect.element(name()).toHaveFocus();
    await expect.element(name()).toHaveAttribute('aria-invalid', 'true');
    await expect.element(name()).toHaveAccessibleDescription(expect.stringContaining('The desk needs a name.'));
    await expect.element(code()).toHaveAttribute('aria-invalid', 'true');
    await expect.element(code()).toHaveAccessibleDescription(expect.stringContaining('Write it like #0b7285.'));
    expect(desk.writes()).toEqual([]);
    await name().fill('a'.repeat(41));
    await expect.element(name()).not.toHaveAttribute('aria-invalid', 'true');
    await code().fill(SAVED);
    await save().click();
    await expect.element(name()).toHaveAccessibleDescription(expect.stringContaining('At most 40 characters.'));
    expect(desk.writes()).toEqual([]);
  });

  test('puts a refusal of the desk under its field', async () => {
    const desk = await open();
    desk.override('PUT /api/installation', 400, {
      error: 'invalid_request',
      issues: [{ path: ['name'], code: 'invalid_format' }],
    });

    await name().fill('Desk of Acme');
    await save().click();

    await expect.element(name()).toHaveAccessibleDescription(expect.stringContaining('The desk cannot use this name.'));
    await expect.element(name()).toHaveFocus();
    await expect.element(name()).toHaveValue('Desk of Acme');
  });

  test('says in the bar that only admins change this', async () => {
    const desk = await open();
    desk.override('PUT /api/installation', 403, { error: 'forbidden' });

    await name().fill('Desk of Acme');
    await save().click();

    await barSays('Not saved. Only admins change this.');
    await expect.element(name()).toHaveValue('Desk of Acme');
  });

  test.each(['PUT /api/installation', 'GET /api/installation'])(
    'says that the desk does not answer %s, and sends it again when told to',
    async (request) => {
      const desk = await open();
      desk.down(request);

      await name().fill('Desk of Acme');
      await save().click();

      await barSays('Not saved. The desk does not answer.');
      await expect.element(name()).toHaveValue('Desk of Acme');
      desk.restore(request);
      await barButton('Try again').click();
      await barSays('Name saved.');
    },
  );

  test('says what a failing desk did, keeps what was typed and sends it again when told to', async () => {
    const desk = await open();
    desk.override('PUT /api/installation', 500, { error: 'internal' });

    await name().fill('Desk of Acme');
    await save().click();

    await barSays('Not saved. The desk made a mistake.');
    expect(barText()).not.toContain('Try again.');
    await expect.element(name()).toHaveValue('Desk of Acme');
    await expect.element(save()).toBeEnabled();
    desk.restore('PUT /api/installation');
    await barButton('Try again').click();
    await barSays('Name saved.');
  });

  test('says Saving until the desk has answered, and sends nothing twice', async () => {
    const desk = await open();
    desk.hang('PUT /api/installation');

    await name().fill('Desk of Acme');
    await save().click();

    await barSays('Saving');
    await expect.element(save()).toHaveAttribute('aria-busy', 'true');
    await expect.element(name()).toHaveAttribute('readonly');
    await expect.element(code()).toHaveAttribute('readonly');
    await swatch('Red').click();
    await expect.element(code()).toHaveValue(SAVED);
    await name().click();
    await userEvent.keyboard('{Enter}');
    expect(desk.writes()).toHaveLength(1);
  });

  test('keeps what was typed when the session has ended', async () => {
    const desk = await open();
    desk.override('PUT /api/installation', 401, { error: 'unauthenticated' });

    await name().fill('Desk of Acme');
    await save().click();

    await expect.element(testId('session-ended-notice')).toHaveTextContent('You are signed out.');
    await expect.element(name()).toHaveValue('Desk of Acme');
  });
});

describe('Settings › Name and accent, when somebody else saved first', () => {
  test('says so, keeps what was typed, shows theirs and saves mine only when told to', async () => {
    const desk = await open();
    await name().fill('Mine');
    desk.state.installation = { ...desk.state.installation, name: 'Theirs', accent: '#aa3300' };

    await save().click();

    await barSays('Somebody else saved this first.');
    await expect.element(name()).toHaveValue('Mine');
    await expect.element(name()).toHaveAccessibleDescription('Somebody else saved “Theirs”.');
    await expect.element(code()).toHaveValue('#aa3300');
    await expect.element(panelText()).toHaveTextContent('This desk is called Theirs.');
    await expect.element(brand('Theirs')).toBeVisible();
    expect(documentAccent()).toBe(solidOf('#aa3300'));
    expect(desk.writes()).toEqual([]);

    await barButton('Save mine').click();

    await barSays('Name saved.');
    expect(bodies(desk)).toEqual([{ name: 'Mine', accent: '#aa3300' }]);
    await expect.element(brand('Mine')).toBeVisible();
  });

  test('takes theirs when told to', async () => {
    const desk = await open();
    await name().fill('Mine');
    desk.state.installation = { ...desk.state.installation, name: 'Theirs' };
    await save().click();

    await barButton('Take theirs').click();

    await expect.element(name()).toHaveValue('Theirs');
    expect(save().query()).toBeNull();
    expect(desk.writes()).toEqual([]);
  });
});

describe('Settings › Name and accent, leaving', () => {
  test('asks first, and keeps the old colour for everybody', async () => {
    const desk = await open();
    const before = documentAccent();
    await swatch('Red').click();

    await page.getByRole('link', { name: 'People', exact: true }).click();
    await expect.element(question()).toBeVisible();
    await page.getByRole('button', { name: 'Stay' }).click();
    await expect.element(code()).toHaveValue('#e03131');
    const unload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unload);
    expect(unload.defaultPrevented).toBe(true);

    await page.getByRole('link', { name: 'People', exact: true }).click();
    await page.getByRole('button', { name: 'Leave' }).click();

    await expect.poll(desk.path).toBe('/settings/people');
    expect(documentAccent()).toBe(before);
    expect(desk.writes()).toEqual([]);
    expect(desk.state.installation.accent).toBe(SAVED);
  });

  test('lets go of an untouched page without a question', async () => {
    const desk = await open();

    await page.getByRole('link', { name: 'People', exact: true }).click();

    await expect.poll(desk.path).toBe('/settings/people');
  });

  test('works with the keyboard alone', async () => {
    const desk = await open();
    const tabTo = async (target: Locator) => {
      for (let step = 0; step < 60; step += 1) {
        await userEvent.tab();
        if (document.activeElement === target.element()) return;
      }
      throw new Error('the keyboard never reaches it');
    };

    await tabTo(swatch('Petrol'));
    await userEvent.keyboard('{ArrowRight}');
    await expect.element(swatch('Blue')).toBeChecked();
    await expect.element(swatch('Blue')).toHaveFocus();
    await tabTo(save());
    await userEvent.keyboard('{Enter}');

    await barSays('Accent saved.');
    expect(bodies(desk)).toEqual([{ name: 'Acme Desk', accent: '#1c7ed6' }]);
  });
});

describe('Settings › Name and accent, for members', () => {
  test('says that settings are for admins and shows no page', async () => {
    await openSettings(PATH, { role: 'member' });

    await expect.element(testId('settings-forbidden')).toHaveTextContent('Settings are for admins.');
    expect(testId('installation-form').query()).toBeNull();
  });
});

describe('Settings › Name and accent, at every width', () => {
  test.each([390, 1440])('cuts a long name to 1 line beside the tools of the panel at %i px', async (width) => {
    const long = 'Acme Commerce Operations Desk for Europe';
    await page.viewport(width, 900);
    await open({ installation: { name: long, accent: SAVED } });
    await expect.element(brand(long)).toBeVisible();

    const words = brand(long).getByText(long).element();
    const line = brand(long).element().getBoundingClientRect();
    const tools = testId('panel-tools').element().getBoundingClientRect();
    expect(words.getAttribute('title')).toBe(long);
    expect(words.scrollWidth).toBeGreaterThan(words.clientWidth);
    expect(words.getBoundingClientRect().height).toBeLessThan(32);
    expect(tools.top).toBeLessThan(line.bottom);
    expect(tools.bottom).toBeGreaterThan(line.top);
    await expect.poll(sideways).toEqual([]);
  });

  test.each([390, 820, 1440])('has no axe finding and no sideways scroll at %i px', async (width) => {
    await page.viewport(width, 2400);
    await open({ installation: { name: 'Acme Commerce Operations Desk, Europe', accent: SAVED } });
    const check = async () => {
      await settled();
      await expect.poll(sideways).toEqual([]);
      window.scrollTo(0, 0);
      await inBothModes();
    };
    await check();

    await name().fill(' ');
    await code().fill('#ffff00');
    await save().click();
    await expect.element(name()).toHaveAttribute('aria-invalid', 'true');
    await check();
  });
});
