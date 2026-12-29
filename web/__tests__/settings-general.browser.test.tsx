import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { GENERAL_RULES, KIOSK, openSettings, projectView, SHOP, sourceOf } from './settings-desk.tsx';
import { barButton, barSays, barText, panelText, standsOn, testId } from './settings-desk-parts.ts';

const SHOP_PATH = '/settings/projects/SHOP';

const name = () => testId('project-name-input');
const description = () => testId('project-description');
const rules = () => testId('project-work-rules');
const labels = () => testId('project-area-labels');
const button = (label: string) => page.getByRole('button', { name: label, exact: true });
const saveButton = () => button('Save');
const link = (label: string) => page.getByRole('link', { name: label, exact: true });
const question = () => page.getByRole('alertdialog', { name: 'Leave without saving?' });

async function open(overrides: Parameters<typeof openSettings>[1] = {}) {
  const desk = await openSettings(SHOP_PATH, overrides);
  await expect.element(testId('project-form')).toBeVisible();
  return desk;
}

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('Settings › General', () => {
  test('says the name and how many tickets there are, and what reads the fields', async () => {
    await open({ heldTickets: { SHOP: 12 } });

    await expect.element(panelText()).toHaveTextContent('Online shop.');
    await expect.element(panelText()).toHaveTextContent('12 tickets, with keys such as SHOP-1.');
    await expect.element(description()).toHaveAccessibleDescription('AI clients and the AI agent read this first.');
    await expect.element(labels()).toHaveAccessibleDescription('Lower case, without spaces. Commas between them.');
    expect(testId('project-default').query()).toBeNull();
    expect(saveButton().query()).toBeNull();
    await expect.poll(() => document.title).toBe('General · Online shop · Settings · Acme Desk');
  });

  test('shows the 5 general rules, and says what the rules of the project do to them', async () => {
    await open();

    await expect.element(rules()).toHaveAccessibleDescription('They get the 5 general rules.');
    await button('The general rules').click();
    for (const rule of GENERAL_RULES) await expect.element(testId('general-rules')).toHaveTextContent(rule);

    await rules().fill('Run the tests before a pull request.');

    await expect.element(rules()).toHaveAccessibleDescription('They replace the 5 general rules.');
  });

  test('saves only what changed, names it, and takes it back with Undo', async () => {
    const desk = await open();

    await name().fill('Web shop');
    await labels().fill('checkout, basket');
    await saveButton().click();

    await barSays('Name and labels saved.');
    await expect.element(panelText()).toHaveTextContent('Web shop.');
    await expect.element(labels()).toHaveValue('basket, checkout');
    expect(saveButton().query()).toBeNull();
    await expect.element(page.getByTestId('settings-nav')).toHaveTextContent('Web shop');

    await barButton('Undo').click();

    await barSays('Undone.');
    await expect.element(name()).toHaveValue('Online shop');
    await expect.element(labels()).toHaveValue('');
    expect(desk.writes().map((write) => write.body)).toEqual([
      { revision: 1, name: 'Web shop', areaLabels: ['checkout', 'basket'] },
      { revision: 2, name: 'Online shop', areaLabels: [] },
    ]);
  });

  test('keeps the Undo of a save for the pages it leaves for', async () => {
    const desk = await open();
    await name().fill('Web shop');
    await saveButton().click();
    await barSays('Name saved.');

    await link('Projects').click();
    await expect.element(testId('projects-list')).toBeVisible();
    await barButton('Undo').click();

    await barSays('Undone.');
    await expect.element(testId('projects-list')).toHaveTextContent('Online shop');
    expect(desk.state.projects[0]?.name).toBe('Online shop');
  });

  test('takes back with Discard everything that is not saved', async () => {
    const desk = await open();

    await name().fill('Web shop');
    await description().fill('The shop.');
    await button('Discard').click();

    await expect.element(name()).toHaveValue('Online shop');
    await expect.element(description()).toHaveValue('');
    expect(saveButton().query()).toBeNull();
    expect(desk.writes()).toEqual([]);
  });

  test('saves with Enter from a field, once', async () => {
    const desk = await open();

    await name().fill('Web shop');
    await userEvent.keyboard('{Enter}');

    await barSays('Name saved.');
    expect(desk.writes()).toHaveLength(1);
  });

  test('refuses at the field what cannot be saved, and puts the cursor there', async () => {
    const desk = await open();

    await labels().fill('Two words');
    await name().fill(' ');
    await saveButton().click();

    await expect.element(name()).toHaveFocus();
    await expect.element(name()).toHaveAttribute('aria-invalid', 'true');
    await expect.element(name()).toHaveAccessibleDescription(/A name has 1 to 64 characters\./);
    await expect
      .element(labels())
      .toHaveAccessibleDescription(
        'Lower case, without spaces. Commas between them. Write “Two words” in lower case, without spaces.',
      );
    expect(desk.writes()).toEqual([]);

    await name().fill('Web shop');
    await expect.element(name()).not.toHaveAttribute('aria-invalid', 'true');
    await expect.element(name()).toHaveFocus();
  });

  test('puts a refusal of the desk under its field and keeps what was typed', async () => {
    const desk = await open();

    await name().fill('kiosk');
    await saveButton().click();

    await expect.element(name()).toHaveAccessibleDescription(/Project KIOSK is already named “Kiosk”/);
    await expect.element(name()).toHaveFocus();
    await expect.element(name()).toHaveValue('kiosk');
    expect(desk.writes()).toHaveLength(1);
  });

  test('says Saving until the desk has answered, and sends nothing twice', async () => {
    const desk = await open();
    desk.hang('PATCH /api/projects/SHOP');

    await name().fill('Web shop');
    await saveButton().click();

    await barSays('Saving');
    await expect.element(page.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-busy', 'true');
    await expect.element(name()).toHaveAttribute('readonly');
    await name().click();
    await userEvent.keyboard('{Enter}');
    expect(desk.writes()).toHaveLength(1);
  });

  test('says that it was not saved while the desk is away, and sends it again when told to', async () => {
    const desk = await open();
    desk.down('PATCH /api/projects/SHOP');

    await name().fill('Web shop');
    await saveButton().click();

    await barSays('Not saved. The desk does not answer.');
    await expect.element(name()).toHaveValue('Web shop');
    desk.restore('PATCH /api/projects/SHOP');
    await barButton('Try again').click();

    await barSays('Name saved.');
  });

  test('keeps what was typed when Farah saved first, names theirs at the field, and saves mine', async () => {
    const desk = await open();
    desk.change('SHOP', { name: 'Web shop', description: 'Theirs.' });

    await name().fill('My shop');
    await rules().fill('Mine.');
    await saveButton().click();

    await barSays('Farah saved this first.');
    await expect.element(name()).toHaveValue('My shop');
    await expect.element(name()).toHaveAccessibleDescription('Farah saved “Web shop”.');
    await expect.element(description()).toHaveValue('Theirs.');
    await expect.element(rules()).toHaveValue('Mine.');
    expect(desk.state.projects[0]?.name).toBe('Web shop');

    await barButton('Save mine').click();

    await barSays('Name and rules saved.');
    expect(desk.writes().at(-1)?.body).toEqual({ revision: 2, name: 'My shop', workRules: 'Mine.' });
    await expect.element(name()).not.toHaveAccessibleDescription('Farah saved “Web shop”.');
  });

  test('takes Try again away with the change it would send', async () => {
    const desk = await open();
    await name().fill('Web shop');
    desk.down('PATCH /api/projects/SHOP');
    await saveButton().click();
    await barSays('Not saved. The desk does not answer.');

    await button('Discard').click();

    await expect.poll(barText).toBe('');
    await expect.element(name()).toHaveValue('Online shop');
  });

  test('offers nothing that would save changes left behind', async () => {
    const desk = await open();
    await name().fill('Web shop');
    const release = desk.hold('PATCH /api/projects/SHOP');
    await saveButton().click();
    await link('Privacy').click();
    await question().getByRole('button', { name: 'Leave', exact: true }).click();
    await expect.element(testId('settings-privacy')).toBeVisible();
    desk.change('SHOP', { description: 'Theirs' });

    release();

    await barSays('Farah saved this first.');
    expect(barButton('Save mine').query()).toBeNull();
    expect(desk.state.projects[0]?.name).toBe('Online shop');
  });

  test('says what was not saved and why when the desk refuses after the reader left', async () => {
    const desk = await open();
    await name().fill('Kiosk');
    const release = desk.hold('PATCH /api/projects/SHOP');
    await saveButton().click();
    await link('Privacy').click();
    await question().getByRole('button', { name: 'Leave', exact: true }).click();
    await expect.element(testId('settings-privacy')).toBeVisible();

    release();

    await barSays('Name not saved on General. Project KIOSK is already named “Kiosk”. Choose another name.');
    expect(desk.state.projects[0]?.name).toBe('Online shop');
  });

  test('takes what Farah saved when told to', async () => {
    const desk = await open();
    desk.change('SHOP', { name: 'Web shop' });

    await rules().fill('Mine.');
    await saveButton().click();
    await barButton('Take theirs').click();

    await expect.element(name()).toHaveValue('Web shop');
    await expect.element(rules()).toHaveValue('');
    expect(saveButton().query()).toBeNull();
    expect(desk.writes()).toHaveLength(1);
  });

  test('keeps what was typed when the session has ended, and says that nothing was sent', async () => {
    const desk = await open();
    desk.override('PATCH /api/projects/SHOP', 401, { error: 'unauthenticated' });

    await name().fill('Web shop');
    await saveButton().click();

    await expect.element(testId('session-ended-dialog')).toHaveTextContent('Nothing was sent');
    await page.getByRole('button', { name: 'Back to the page' }).click();
    await expect.element(testId('session-ended-notice')).toHaveTextContent('You are signed out.');
    await expect.element(name()).toHaveValue('Web shop');
    await expect.element(saveButton()).toBeEnabled();
    expect(barText()).toBe('');
  });

  test('says that Farah saved first when the Undo comes too late, and undoes only when told to', async () => {
    const desk = await open();
    await name().fill('Web shop');
    await saveButton().click();
    await barSays('Name saved.');
    desk.change('SHOP', { description: 'Theirs.' });

    await barButton('Undo').click();

    await barSays('Farah saved this first.');
    expect(desk.state.projects[0]?.name).toBe('Web shop');
    await barButton('Save mine').click();

    await barSays('Undone.');
    expect(desk.state.projects[0]).toMatchObject({ name: 'Online shop', description: 'Theirs.' });
    expect(desk.writes().at(-1)?.body).toEqual({ revision: 3, name: 'Online shop' });
  });

  test('keeps the form when it cannot be read again, and says since when it is old', async () => {
    const desk = await open();
    desk.down('GET /api/projects/SHOP');
    desk.change('SHOP', { description: 'Theirs.' });
    window.dispatchEvent(new Event('focus'));

    await expect.element(panelText()).toHaveTextContent(/As of \d\d:\d\d\. The desk does not answer\./);
    await expect.element(name()).toHaveValue('Online shop');
    desk.restore('GET /api/projects/SHOP');
    desk.change('SHOP', { description: 'Again.' });
    window.dispatchEvent(new Event('focus'));
    await expect.element(description()).toHaveValue('Again.');
    await expect.element(panelText()).not.toHaveTextContent('As of');
  });

  test('does not replace the fields when somebody else saves while something is typed', async () => {
    const desk = await open();
    await rules().fill('Mine.');
    desk.change('SHOP', { description: 'Theirs.' });
    window.dispatchEvent(new Event('focus'));

    await expect.poll(() => desk.calls.filter((call) => call.path === '/api/projects/SHOP').length).toBeGreaterThan(1);
    await expect.element(rules()).toHaveValue('Mine.');
    await expect.element(description()).toHaveValue('');
    await button('Discard').click();
    await expect.element(description()).toHaveValue('Theirs.');
  });

  test('asks before leaving with unsaved changes: links, the project, keys, Back and closing the tab', async () => {
    const desk = await openSettings('/settings/projects', {});
    await expect.element(testId('projects-list')).toBeVisible();
    await desk.go(SHOP_PATH);
    await name().fill('Half typed');

    const closing = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(closing);
    expect(closing.defaultPrevented).toBe(true);

    await link('Privacy').click();
    await question().getByRole('button', { name: 'Stay' }).click();
    expect(desk.path()).toBe(SHOP_PATH);

    await testId('settings-project-select').selectOptions('KIOSK');
    await question().getByRole('button', { name: 'Stay' }).click();
    expect(desk.path()).toBe(SHOP_PATH);
    expect(window.localStorage.getItem('desk.project')).toBeNull();

    page.getByRole('heading', { level: 1 }).element().focus();
    await userEvent.keyboard('gb');
    await question().getByRole('button', { name: 'Stay' }).click();
    expect(desk.path()).toBe(SHOP_PATH);

    await desk.back();
    await question().getByRole('button', { name: 'Stay' }).click();
    expect(desk.path()).toBe(SHOP_PATH);
    await expect.element(name()).toHaveValue('Half typed');

    await testId('settings-project-select').selectOptions('KIOSK');
    await question().getByRole('button', { name: 'Leave' }).click();

    await expect.poll(desk.path).toBe('/settings/projects/KIOSK');
    await expect.poll(() => window.localStorage.getItem('desk.project')).toBe('KIOSK');
    await expect.element(name()).toHaveValue('Kiosk');
  });

  test('asks before signing out with unsaved changes, and ends the session only after the yes', async () => {
    const desk = await open();
    desk.override('POST /api/auth/logout', 200, null);
    const signedOut = () => desk.calls.filter((call) => call.path === '/api/auth/logout').length;
    await name().fill('Half typed');

    await page.getByRole('button', { name: 'Your account' }).click();
    await button('Sign out').click();
    await question().getByRole('button', { name: 'Stay' }).click();

    expect(signedOut()).toBe(0);
    await expect.element(name()).toHaveValue('Half typed');

    await page.getByRole('button', { name: 'Your account' }).click();
    await button('Sign out').click();
    await question().getByRole('button', { name: 'Leave' }).click();

    await expect.poll(signedOut).toBe(1);
    await expect.poll(desk.path).toMatch(/^\/login/);
    expect(question().query()).toBeNull();
  });

  test('lets a clean page be left without a question', async () => {
    const desk = await open();

    const closing = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(closing);
    await link('Privacy').click();

    expect(closing.defaultPrevented).toBe(false);
    await expect.poll(desk.path).toBe(`${SHOP_PATH}/privacy`);
    expect(question().query()).toBeNull();
  });
});

describe('Settings › General › Remove this project', () => {
  const OLD = projectView('OLD', 'Old shop');
  const OLD_PATH = '/settings/projects/OLD';

  async function fold(overrides: Parameters<typeof openSettings>[1]) {
    const desk = await openSettings(OLD_PATH, { projects: [SHOP, KIOSK, OLD], ...overrides });
    await button('Remove this project').click();
    return desk;
  }

  test('says what is still in it, before anybody presses a button', async () => {
    await fold({ heldTickets: { OLD: 2 }, sources: [sourceOf('old-web', 'OLD', 'http')] });

    await expect.element(testId('settings-general')).toHaveTextContent('It still holds 2 tickets and 1 error source.');
    expect(testId('project-remove').query()).toBeNull();
  });

  test('asks before it removes an empty project, and says that the key is never free again', async () => {
    const desk = await fold({});

    await expect.element(testId('settings-general')).toHaveTextContent('The key OLD is never free again.');
    await testId('project-remove').click();
    await expect.element(page.getByRole('alertdialog', { name: 'Remove Old shop for good?' })).toBeVisible();
    await expect.element(barButton('Keep it')).toHaveFocus();
    await barButton('Keep it').click();
    expect(desk.writes()).toEqual([]);

    await testId('project-remove').click();
    await barButton('Remove it').click();

    await expect.poll(desk.path).toBe('/settings/projects');
    await barSays('Old shop is removed.');
    await expect.element(testId('projects-list')).not.toHaveTextContent('Old shop');
    await expect.element(page.getByRole('heading', { level: 1, name: 'Projects' })).toHaveFocus();
    expect(desk.writes()).toEqual([{ method: 'DELETE', path: '/api/projects/OLD?revision=1', body: undefined }]);
  });

  test('removes it even with something typed in the form', async () => {
    const desk = await fold({});
    await name().fill('Half typed');

    await testId('project-remove').click();
    await barButton('Remove it').click();

    await expect.poll(desk.path).toBe('/settings/projects');
    expect(question().query()).toBeNull();
  });

  test('takes the question about removing back when Farah saves meanwhile', async () => {
    const desk = await fold({});
    await testId('project-remove').click();
    await expect.element(barButton('Remove it')).toBeVisible();

    desk.change('OLD', { name: 'Older shop' });
    window.dispatchEvent(new Event('focus'));

    await expect.element(panelText()).toHaveTextContent('Older shop.');
    await expect.poll(barText).toBe('');
    expect(desk.writes()).toEqual([]);
  });

  test('takes nobody back to the projects who left while it was removed', async () => {
    const desk = await fold({});
    const release = desk.hold('DELETE /api/projects/OLD');
    await testId('project-remove').click();
    await barButton('Remove it').click();
    await link('People').click();
    await standsOn('People');

    release();

    await barSays('Old shop is removed.');
    expect(desk.path()).toBe('/settings/people');
  });

  test('says that Farah saved first, and removes only when told to again', async () => {
    const desk = await fold({});
    await expect.element(testId('project-remove')).toBeVisible();
    desk.change('OLD', { name: 'Older shop' });

    await testId('project-remove').click();
    await barButton('Remove it').click();

    await barSays('Farah saved this first.');
    await expect.element(panelText()).toHaveTextContent('Older shop.');
    await barButton('Save mine').click();

    await expect.poll(desk.path).toBe('/settings/projects');
    expect(desk.writes().at(-1)?.path).toBe('/api/projects/OLD?revision=2');
  });

  test('says why the desk would not remove it, and counts again', async () => {
    const desk = await fold({});
    await expect.element(testId('project-remove')).toBeVisible();
    desk.state.heldTickets = { OLD: 1 };

    await testId('project-remove').click();
    await barButton('Remove it').click();

    await barSays('It still holds 1 ticket. Move it to another project first.');
    await expect.element(testId('settings-general')).toHaveTextContent('It still holds 1 ticket.');
  });

  test('sends a person who wants to remove the default project to choose another one first', async () => {
    const desk = await openSettings(SHOP_PATH);
    await button('Remove this project').click();

    await expect
      .element(testId('settings-general'))
      .toHaveTextContent('Tickets without a project come here. Choose another project for them first.');
    expect(testId('project-remove').query()).toBeNull();
    await link('Choose another project').click();
    await expect.poll(desk.path).toBe('/settings/projects');
  });

  test('is gone, with the way to the projects, once somebody else removed it', async () => {
    const desk = await openSettings(OLD_PATH, { projects: [SHOP, OLD] });
    await expect.element(testId('project-form')).toBeVisible();

    desk.state.projects = [SHOP];
    window.dispatchEvent(new Event('focus'));

    await expect.element(testId('project-unknown')).toHaveTextContent('You can see no project OLD.');
    await link('to the projects').click();
    await expect.poll(desk.path).toBe('/settings/projects');
  });

  test('says when a save finds that somebody else removed it', async () => {
    const desk = await openSettings(OLD_PATH, { projects: [SHOP, OLD] });
    await name().fill('Newer');
    desk.state.projects = [SHOP];

    await saveButton().click();

    await barSays('This project is gone. Nothing was saved.');
    await expect.element(testId('project-unknown')).toHaveTextContent('You can see no project OLD.');
  });
});

describe('Settings › General in its states', () => {
  test.each([390, 820, 1440])('has no finding and no sideways scroll at %d pixels, in both themes', async (width) => {
    await page.viewport(width, 2400);
    const desk = await open({ projects: [SHOP, projectView('OLD', 'Old shop')], heldTickets: { SHOP: 2 } });
    await button('The general rules').click();
    await button('Remove this project').click();
    desk.change('SHOP', { name: 'Web shop', description: 'Theirs.' });
    await name().fill('My shop');
    await labels().fill('Two words');
    await saveButton().click();
    await expect.element(labels()).toHaveAttribute('aria-invalid', 'true');
    await labels().fill('checkout');
    await saveButton().click();
    await barSays('Farah saved this first.');

    await settled();
    await expect.poll(sideways).toEqual([]);
    window.scrollTo(0, 0);
    await inBothModes();
  });
});

describe('Try again on the count of what is in a project', () => {
  test('hands the focus to the fold it stands in', async () => {
    const desk = await openSettings('/settings/projects/KIOSK', { projects: [SHOP, KIOSK] });
    desk.override('GET /api/projects/KIOSK/error-sources', 500, { error: 'internal' });
    await expect.element(testId('project-form')).toBeVisible();
    await button('Remove this project').click();
    await expect.element(button('Try again')).toBeVisible();
    const again = button('Try again').element();
    again.focus();
    desk.restore('GET /api/projects/KIOSK/error-sources');
    again.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    await expect.element(testId('project-remove')).toBeVisible();
    await expect.element(button('Remove this project')).toHaveFocus();
  });
});
