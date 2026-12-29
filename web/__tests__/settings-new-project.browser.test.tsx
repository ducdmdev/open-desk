import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { KIOSK, openSettings, projectView, SHOP } from './settings-desk.tsx';
import { barSays, panelText, standsOn, testId } from './settings-desk-parts.ts';

const NEW = '/settings/projects/new';

const name = () => testId('project-name-input');
const key = () => testId('project-key');
const create = () => testId('project-save');
const question = () => page.getByRole('alertdialog', { name: 'Leave without saving?' });
const link = (label: string) => page.getByRole('link', { name: label, exact: true });
const hides = (what: string) => page.getByRole('button', { name: `${what}, change what the desk hides` });

async function open(overrides: Parameters<typeof openSettings>[1] = {}) {
  const desk = await openSettings(NEW, overrides);
  await expect.element(testId('new-project-form')).toBeVisible();
  return desk;
}

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('Settings › New project', () => {
  test('starts with the cursor in the name', async () => {
    await open();

    await expect.element(name()).toHaveFocus();
    await expect.element(panelText()).toHaveTextContent('A new project.');
    await expect.element(key()).toHaveAccessibleDescription('2 to 10 capitals and digits. It can never change.');
  });

  test('suggests the key from the name, umlauts and spaces included, until somebody types their own', async () => {
    const desk = await open();
    desk.override('GET /api/projects/key-suggestion', 200, { key: 'MEINLADEN' });

    await name().fill('Mein Laden & Söhne');

    await expect.element(key()).toHaveValue('MEINLADEN');
    await expect.element(panelText()).toHaveTextContent('Mein Laden & Söhne.');
    await expect.element(panelText()).toHaveTextContent('Its first ticket is MEINLADEN-1.');
    expect(desk.calls.at(-1)?.path).toBe('/api/projects/key-suggestion?name=Mein%20Laden%20%26%20S%C3%B6hne');

    await key().fill('shopx');
    await name().fill('Another name');
    await expect.element(key()).toHaveValue('SHOPX');
    await expect.element(panelText()).toHaveTextContent('Its first ticket is SHOPX-1.');

    desk.restore('GET /api/projects/key-suggestion');
    await key().fill('');
    await expect.element(key()).toHaveValue('ANOTHERNAM');
  });

  test('lets somebody type over a suggestion that arrives while they are in the key', async () => {
    const desk = await open();
    const release = desk.hold('GET /api/projects/key-suggestion');
    await name().fill('Online shop for firms');
    await userEvent.tab();
    await expect.element(key()).toHaveFocus();
    await expect.poll(() => desk.calls.at(-1)?.path).toContain('/key-suggestion');
    release();
    await expect.element(key()).toHaveValue('ONLINESHOP');

    await userEvent.keyboard('FIRMS');

    await expect.element(key()).toHaveValue('FIRMS');
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Backspace}');
    await expect.element(key()).toHaveValue('ONLINESHOP');
    await userEvent.keyboard('B2B{Enter}');
    await expect.poll(() => desk.writes().at(-1)?.body).toMatchObject({ key: 'B2B' });
  });

  test('sends the key that fits the name, also when Enter comes before the suggestion', async () => {
    const desk = await open();
    await name().fill('Mail');
    await expect.element(key()).toHaveValue('MAIL');

    await name().fill('Website');
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => desk.writes().at(-1)?.body).toMatchObject({ name: 'Website', key: 'WEBSITE' });
  });

  test('says who has the key, that a used key never comes back, and who has the name', async () => {
    const desk = await open({ usedKeys: ['OLD'] });

    await name().fill('Mail');
    await key().fill('SHOP');
    await expect.element(panelText()).not.toHaveTextContent('Its first ticket');
    await create().click();
    await expect.element(key()).toHaveAccessibleDescription(/Online shop has this key\./);
    await expect.element(key()).toHaveFocus();

    await key().fill('OLD');
    await create().click();
    await expect.element(key()).toHaveAccessibleDescription(/The key OLD has been used before/);

    await name().fill('Kiosk');
    await key().fill('KIO');
    await create().click();
    await expect.element(name()).toHaveAccessibleDescription(/Project KIOSK is already named “Kiosk”/);
    await expect.element(name()).toHaveFocus();
    expect(desk.state.projects).toHaveLength(2);
  });

  test('refuses an empty name and a key of the wrong form, before anything is sent', async () => {
    const desk = await open();

    await key().fill('1');
    await create().click();

    await expect.element(name()).toHaveAccessibleDescription(/A name has 1 to 64 characters\./);
    await expect
      .element(key())
      .toHaveAccessibleDescription(/A key has 2 to 10 capitals and digits\. It starts with a letter\./);
    await expect.element(name()).toHaveFocus();
    expect(desk.writes()).toEqual([]);
  });

  test('says in a sentence what the desk hides, and its word opens the 3 profiles', async () => {
    const desk = await open();

    await expect
      .element(testId('project-privacy'))
      .toHaveTextContent(/The desk hides e-.?mail addresses, phone and card numbers\./);
    await hides('e-\u2060mail addresses, phone and card numbers').click();
    for (const [profile, line] of [
      ['Standard', 'E-mail addresses, phone and card numbers, IBANs, passwords, keys.'],
      ['Healthcare (Germany)', 'Also names, addresses, dates and insurance numbers.'],
      ['Off', 'Only passwords and keys.'],
    ] as const) {
      await expect.element(page.getByRole('menuitemradio', { name: profile })).toHaveAccessibleDescription(line);
    }
    await page.getByRole('menuitemradio', { name: 'Healthcare (Germany)' }).click();
    await expect.element(testId('project-privacy')).toHaveTextContent('The desk hides what looks like patient data.');

    await name().fill('Mail');
    await create().click();

    await expect.poll(() => desk.writes().at(-1)?.body).toMatchObject({ key: 'MAIL', privacy: 'healthcare-de' });
  });

  test('creates it with Standard, goes on to its error sources and says so', async () => {
    const desk = await open();

    await name().fill('Mail');
    await expect.element(key()).toHaveValue('MAIL');
    await userEvent.keyboard('{Enter}');

    await expect.poll(desk.path).toBe('/settings/projects/MAIL/sources');
    await barSays('Mail is ready. Connect its first error source.');
    expect(desk.writes()).toEqual([
      {
        method: 'POST',
        path: '/api/projects',
        body: {
          key: 'MAIL',
          name: 'Mail',
          description: null,
          isDefault: false,
          repos: [],
          areaLabels: [],
          workRules: null,
          privacy: 'standard',
          agentEnabled: true,
          agentDailyUsdCap: null,
        },
      },
    ]);
    await expect.element(testId('settings-nav')).toHaveTextContent('Mail');
  });

  test('shows that it is creating, and sends it once', async () => {
    const desk = await open();
    desk.hang('POST /api/projects');

    await name().fill('Mail');
    await expect.element(key()).toHaveValue('MAIL');
    await create().click();

    await expect.element(create()).toHaveAttribute('aria-busy', 'true');
    await barSays('Saving');
    await name().click();
    await userEvent.keyboard('{Enter}');
    expect(desk.writes()).toHaveLength(1);
  });

  test('says why it could not be created and keeps what was typed', async () => {
    const desk = await open();
    desk.override('POST /api/projects', 500, { error: 'internal' });

    await name().fill('Mail');
    await expect.element(key()).toHaveValue('MAIL');
    await create().click();

    await expect.element(testId('project-problem')).toHaveTextContent('The desk made a mistake. Try again.');
    await expect.element(name()).toHaveValue('Mail');
    await expect.element(create()).toBeEnabled();
  });

  test('keeps what was typed when the session has ended', async () => {
    const desk = await open();
    desk.override('POST /api/projects', 401, { error: 'unauthenticated' });

    await name().fill('Mail');
    await expect.element(key()).toHaveValue('MAIL');
    await create().click();

    await expect.element(testId('session-ended-dialog')).toHaveTextContent('Nothing was sent');
    expect(testId('project-problem').query()).toBeNull();
    await page.getByRole('button', { name: 'Back to the page' }).click();
    await expect.element(name()).toHaveValue('Mail');
    await expect.element(create()).toBeEnabled();
  });

  test('takes nobody back who left while the project was made', async () => {
    const desk = await open();
    await name().fill('Website');
    await expect.element(key()).toHaveValue('WEBSITE');
    const release = desk.hold('POST /api/projects');
    await create().click();
    await link('Workflow').click();
    await question().getByRole('button', { name: 'Leave' }).click();
    await standsOn('Workflow');

    release();

    await barSays('Website is ready.');
    expect(desk.path()).toBe('/settings/desk/workflow');
  });

  test('says in the bar that it was not made when the desk refuses after the reader left', async () => {
    const desk = await open();
    await name().fill('Website');
    await expect.element(key()).toHaveValue('WEBSITE');
    const release = desk.hold('POST /api/projects');
    await create().click();
    await link('Workflow').click();
    await question().getByRole('button', { name: 'Leave' }).click();
    await standsOn('Workflow');
    desk.override('POST /api/projects', 409, { error: 'key_taken' });

    release();

    await barSays('Project not saved on New project.');
  });

  test('asks before leaving with a name typed, and only then', async () => {
    const desk = await open();

    await link('Cancel').click();
    await expect.poll(desk.path).toBe('/settings/projects');

    await testId('projects-add').click();
    await name().fill('Half');
    await link('Cancel').click();
    await question().getByRole('button', { name: 'Stay' }).click();
    expect(desk.path()).toBe(NEW);
    await expect.element(name()).toHaveValue('Half');
    await link('Workflow').click();
    await question().getByRole('button', { name: 'Leave' }).click();
    await expect.poll(desk.path).toBe('/settings/desk/workflow');
  });

  test('says on a desk of 50 projects that there is no room', async () => {
    const many = Array.from({ length: 48 }, (_, index) => projectView(`P${index + 10}`, `Product ${index + 10}`));
    await openSettings(NEW, { projects: [SHOP, KIOSK, ...many] });

    await expect
      .element(testId('settings-new-project'))
      .toHaveTextContent('A desk has at most 50 projects. Remove 1 first.');
    expect(testId('new-project-form').query()).toBeNull();
  });
});

describe('Settings › New project in its states', () => {
  test.each([390, 820, 1440])('has no finding and no sideways scroll at %d pixels, in both themes', async (width) => {
    await page.viewport(width, 1600);
    await open();
    await name().fill('PaymentProviderTimeoutException_in_checkout_confirmation_step_for_returning_customers');
    await create().click();
    await expect.element(name()).toHaveAttribute('aria-invalid', 'true');

    await settled();
    await expect.poll(sideways).toEqual([]);
    await inBothModes();
  });
});
