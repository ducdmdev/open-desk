import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { KIOSK, openSettings, type SettingsState, SHOP } from './settings-desk.tsx';
import { barButton, barSays, barText, panelText, testId } from './settings-desk-parts.ts';

const PATH = '/settings/projects/SHOP/privacy';
const MAIL = 'e-\u2060mail';
const FROM_STANDARD = `New errors keep ${MAIL} addresses, phone numbers, card numbers and IBANs.`;
const FROM_PATIENTS = 'New errors keep names, addresses, dates, insurance numbers, long numbers and quoted text.';

const radio = (name: string) => page.getByRole('radio', { name, exact: true });
const standard = () => radio('Standard');
const healthcare = () => radio('Healthcare (Germany)');
const off = () => radio('Off');
const saveButton = () => page.getByRole('button', { name: 'Save', exact: true });
const question = (text: string) => page.getByRole('alertdialog', { name: text });
const leaving = () => question('Leave without saving?');

const marks = () =>
  Array.from(
    document.querySelectorAll('[data-testid="privacy-example"] mark'),
    (mark) => `${mark.getAttribute('data-mark')} ${mark.firstChild?.textContent}`,
  );

async function open(overrides: Partial<SettingsState> = {}) {
  const desk = await openSettings(PATH, overrides);
  await expect.element(testId('privacy-form')).toBeVisible();
  return desk;
}

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('Settings › Privacy', () => {
  test('says what is hidden now, and shows 1 error as it is stored, hidden parts marked', async () => {
    await open();

    await expect.element(panelText()).toHaveTextContent(`The desk hides ${MAIL} addresses, phone and card numbers.`);
    await expect.element(panelText()).toHaveTextContent('Names, addresses, dates and insurance numbers stay readable.');
    await expect.poll(() => document.title).toBe('Privacy · Online shop · Settings · Acme Desk');
    await expect.element(standard()).toBeChecked();
    expect(page.getByTestId('privacy-example').elements()).toHaveLength(1);
    expect(marks()).toEqual([
      'hidden <email>',
      'readable Anna Kunde',
      'readable 12.03.1984',
      'readable Hauptstraße 12',
      'readable A123456789',
      'hidden <iban>',
      'hidden <phone>',
      'hidden <secret>',
    ]);
    await expect.element(testId('privacy-legend')).toHaveTextContent('hiddenstill readable');
    await expect
      .element(testId('privacy-consequences'))
      .toHaveTextContent('What people writeRefused with an IBAN, card number, password or key.');
    await expect
      .element(testId('privacy-consequences'))
      .toHaveTextContent('Older errorsWhat is stored already stays as it is.');
    expect(saveButton().query()).toBeNull();
  });

  test('changes the example in place while another profile is chosen, and saves nothing by itself', async () => {
    const desk = await open();

    await healthcare().click();

    expect(marks()).toEqual([
      'hidden <email>',
      'hidden <name>',
      'hidden <dob>',
      'hidden <address>',
      'hidden <kvnr>',
      'hidden <iban>',
      'hidden <phone>',
      'hidden <secret>',
    ]);
    await expect.element(testId('privacy-legend')).toHaveTextContent(/^hidden$/);
    await expect.element(testId('privacy-consequences')).toHaveTextContent('Every file asks for a confirmation.');
    await expect.element(testId('privacy-consequences')).toHaveTextContent('Never reads the message of an error.');
    await expect.element(panelText()).toHaveTextContent('Names, addresses, dates and insurance numbers stay readable.');

    await off().click();

    expect(marks().filter((mark) => mark.startsWith('readable'))).toHaveLength(7);
    await page.getByRole('button', { name: 'Discard' }).click();
    await expect.element(standard()).toBeChecked();
    expect(desk.writes()).toEqual([]);
  });

  test('saves a stricter profile without a question, and says what is hidden from then on', async () => {
    const desk = await open();

    await healthcare().click();
    await saveButton().click();

    await barSays('Privacy saved.');
    await expect.element(panelText()).toHaveTextContent('The desk hides what looks like patient data.');
    await expect.element(panelText()).toHaveTextContent('Some names can still appear.');
    expect(saveButton().query()).toBeNull();
    expect(desk.writes().map((write) => write.body)).toEqual([{ revision: 1, privacy: 'healthcare-de' }]);
  });

  test('asks before a weaker profile what gets through, and saves only after the yes', async () => {
    const desk = await open();
    const asked = () => question(FROM_STANDARD);

    await off().click();
    await saveButton().click();

    await expect.element(asked()).toBeVisible();
    await expect.element(barButton('Keep hiding')).toHaveFocus();
    await barButton('Keep hiding').click();
    expect(desk.writes()).toEqual([]);
    await expect.element(off()).toBeChecked();
    await expect.element(saveButton()).toBeEnabled();

    await saveButton().click();
    await userEvent.keyboard('{Escape}');
    await expect.element(saveButton()).toBeEnabled();
    expect(desk.writes()).toEqual([]);

    await saveButton().click();
    await barButton('Hide less').click();

    await barSays('Privacy saved.');
    await expect.element(panelText()).toHaveTextContent('The desk hides only passwords and keys.');
    expect(desk.writes().map((write) => write.body)).toEqual([{ revision: 1, privacy: 'off', weakenPrivacy: true }]);
  });

  test('takes the question back when Farah saves meanwhile, and saves nothing', async () => {
    const desk = await open();
    await off().click();
    await saveButton().click();
    await expect.element(question(FROM_STANDARD)).toBeVisible();

    desk.change('SHOP', { privacy: 'healthcare-de' });
    window.dispatchEvent(new Event('focus'));

    await expect.poll(barText).toBe('');
    await expect.element(off()).toBeChecked();
    await expect.element(saveButton()).toBeEnabled();
    expect(desk.writes()).toEqual([]);
  });

  test('asks again before Undo would hide less', async () => {
    const desk = await open();
    await healthcare().click();
    await saveButton().click();
    await barSays('Privacy saved.');

    await barButton('Undo').click();
    await expect.element(question(FROM_PATIENTS)).toBeVisible();
    await barButton('Hide less').click();

    await barSays('Undone.');
    await expect.element(standard()).toBeChecked();
    expect(desk.writes().at(-1)?.body).toEqual({ revision: 2, privacy: 'standard', weakenPrivacy: true });
  });

  test('says that Farah saved first, keeps the choice, and asks when theirs hides more', async () => {
    const desk = await open({ projects: [{ ...SHOP, privacy: 'off' }, KIOSK] });
    await standard().click();
    desk.change('SHOP', { privacy: 'healthcare-de' });

    await saveButton().click();

    await barSays('Farah saved this first.');
    await expect.element(standard()).toBeChecked();
    await expect.element(testId('privacy-theirs')).toHaveTextContent('Farah chose Healthcare (Germany).');
    await expect.element(panelText()).toHaveTextContent('The desk hides what looks like patient data.');
    await barButton('Save mine').click();
    await expect.element(question(FROM_PATIENTS)).toBeVisible();
    await barButton('Hide less').click();

    await barSays('Privacy saved.');
    expect(desk.writes().map((write) => write.body)).toEqual([
      { revision: 1, privacy: 'standard' },
      { revision: 2, privacy: 'standard', weakenPrivacy: true },
    ]);
  });

  test('takes what Farah chose when told to', async () => {
    const desk = await open();
    await off().click();
    desk.change('SHOP', { privacy: 'healthcare-de' });
    await saveButton().click();
    await barButton('Hide less').click();

    await barSays('Farah saved this first.');
    await barButton('Take theirs').click();

    await expect.element(healthcare()).toBeChecked();
    expect(saveButton().query()).toBeNull();
    expect(desk.writes()).toHaveLength(1);
  });

  test('keeps the choice while the desk is away, and sends it again when told to', async () => {
    const desk = await open();
    desk.down('PATCH /api/projects/SHOP');
    await healthcare().click();

    await saveButton().click();

    await barSays('Not saved. The desk does not answer.');
    await expect.element(healthcare()).toBeChecked();
    desk.restore('PATCH /api/projects/SHOP');
    await barButton('Try again').click();
    await barSays('Privacy saved.');
  });

  test('says Saving until the desk has answered, and takes no other choice meanwhile', async () => {
    const desk = await open();
    desk.hang('PATCH /api/projects/SHOP');
    await healthcare().click();

    await saveButton().click();

    await barSays('Saving');
    await expect.element(page.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-busy', 'true');
    await expect.element(off()).toBeDisabled();
    expect(desk.writes()).toHaveLength(1);
  });

  test.each([
    {
      name: 'a project that is gone',
      status: 404,
      body: { error: 'project_not_found' },
      said: 'This project is gone. Nothing was saved.',
    },
    {
      name: 'a choice the desk calls weaker than the page knew',
      status: 409,
      body: { error: 'privacy_weaker', from: 'healthcare-de', to: 'standard' },
      said: 'This profile hides less than the saved profile. Nothing was saved.',
    },
  ])('says why $name is not saved', async ({ status, body, said }) => {
    const desk = await open();
    desk.override('PATCH /api/projects/SHOP', status, body);
    await healthcare().click();

    await saveButton().click();

    await barSays(said);
    await expect.element(healthcare()).toBeChecked();
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  test('keeps the choice when the session has ended', async () => {
    const desk = await open();
    desk.override('PATCH /api/projects/SHOP', 401, { error: 'unauthenticated' });
    await healthcare().click();

    await saveButton().click();

    await expect.element(testId('session-ended-dialog')).toHaveTextContent('Nothing was sent');
    expect(barText()).toBe('');
    await page.getByRole('button', { name: 'Back to the page' }).click();
    await expect.element(healthcare()).toBeChecked();
  });

  test('asks before leaving with a choice that is not saved', async () => {
    const desk = await open();
    await healthcare().click();

    await page.getByRole('link', { name: 'Ignore rules', exact: true }).click();
    await leaving().getByRole('button', { name: 'Stay' }).click();

    expect(desk.path()).toBe(PATH);
    await page.getByRole('link', { name: 'Ignore rules', exact: true }).click();
    await leaving().getByRole('button', { name: 'Leave' }).click();
    await expect.poll(desk.path).toBe('/settings/projects/SHOP/ignored');
    expect(desk.writes()).toEqual([]);
  });

  test('is chosen and saved with the keyboard alone', async () => {
    const desk = await open();
    for (let step = 0; step < 80 && document.activeElement !== standard().element(); step += 1) await userEvent.tab();
    await expect.element(standard()).toHaveFocus();

    await userEvent.keyboard('{ArrowDown}');
    await expect.element(healthcare()).toHaveFocus();
    await userEvent.keyboard(' ');
    await expect.element(healthcare()).toBeChecked();
    await userEvent.tab();
    await expect.element(saveButton()).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await barSays('Privacy saved.');
    expect(desk.writes()).toHaveLength(1);

    for (let step = 0; step < 80 && document.activeElement !== healthcare().element(); step += 1) {
      await userEvent.tab();
    }
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(off()).toHaveFocus();
    await userEvent.keyboard(' ');
    await userEvent.tab();
    await userEvent.keyboard('{Enter}');
    await expect.element(barButton('Keep hiding')).toHaveFocus();
    for (let step = 0; step < 10 && document.activeElement !== barButton('Hide less').element(); step += 1) {
      await userEvent.tab({ shift: true });
    }
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => desk.writes().at(-1)?.body).toEqual({ revision: 2, privacy: 'off', weakenPrivacy: true });
  });

  test('tells a member to ask an admin, and shows nothing of the page', async () => {
    const desk = await openSettings(PATH, { role: 'member' });

    await expect.element(testId('settings-forbidden')).toHaveTextContent('Settings are for admins.');
    expect(testId('privacy-form').query()).toBeNull();
    expect(desk.writes()).toEqual([]);
  });

  test.each([390, 820, 1440])('has no finding and no sideways scroll at %d pixels, in both themes', async (width) => {
    await page.viewport(width, 2400);
    const desk = await open({ projects: [{ ...SHOP, privacy: 'healthcare-de' }, KIOSK] });
    desk.change('SHOP', { privacy: 'standard' });
    await off().click();
    await saveButton().click();
    await barButton('Hide less').click();
    await barSays('Farah saved this first.');
    await barButton('Save mine').click();
    await expect.element(barButton('Hide less')).toBeVisible();

    await settled();
    await expect.poll(sideways).toEqual([]);
    window.scrollTo(0, 0);
    await inBothModes();
  });
});
