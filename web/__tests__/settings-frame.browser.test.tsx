import { beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { NOTHING_SET_UP, openSettings } from './settings-desk.tsx';
import { panelText, testId } from './settings-desk-parts.ts';

const link = (label: string) => page.getByRole('link', { name: label, exact: true });
const nav = () => testId('settings-nav');
const settings = () => page.getByRole('navigation', { name: 'Pages' }).getByRole('link', { name: 'Settings' });

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

describe('the frame of the settings', () => {
  test('opens the projects while no project was chosen', async () => {
    const desk = await openSettings('/connect');

    await settings().click();

    await expect.poll(desk.path).toBe('/settings/projects');
  });

  test('opens General of the project chosen last', async () => {
    window.localStorage.setItem('desk.project', 'KIOSK');
    const desk = await openSettings('/connect');

    await settings().click();

    await expect.poll(desk.path).toBe('/settings/projects/KIOSK');
  });

  test('keeps the project of the settings on the pages of the desk', async () => {
    const desk = await openSettings('/settings/projects/KIOSK/privacy');
    await expect.element(nav()).toHaveTextContent('Kiosk');

    await link('Workflow').click();
    await expect.poll(desk.path).toBe('/settings/desk/workflow');
    await expect.element(page.getByRole('list', { name: 'Pages of Kiosk' })).toBeVisible();
    await settings().click();

    await expect.poll(desk.path).toBe('/settings/projects/KIOSK');
  });

  test('keeps the page when the project changes, and remembers the choice', async () => {
    const desk = await openSettings('/settings/projects/SHOP/privacy');
    await expect.element(page.getByRole('form', { name: 'Privacy of SHOP' })).toBeVisible();
    expect(document.querySelectorAll('[data-testid="settings-project-select"]')).toHaveLength(1);
    expect(testId('project-switcher').query()).toBeNull();

    await testId('settings-project-select').selectOptions('KIOSK');

    await expect.poll(desk.path).toBe('/settings/projects/KIOSK/privacy');
    await expect.element(page.getByRole('form', { name: 'Privacy of KIOSK' })).toBeVisible();
    await expect.poll(() => window.localStorage.getItem('desk.project')).toBe('KIOSK');
  });

  test('lists the pages of the desk as the desk says them, and leads to the own AI clients', async () => {
    const desk = await openSettings('/settings/projects');
    const desks = page.getByRole('list', { name: 'This desk' });

    for (const name of ['Projects', 'Name and accent', 'Workflow', 'Release tracking', 'Model and limit', 'People']) {
      await expect.element(desks.getByRole('link', { name, exact: true })).toBeVisible();
    }
    await expect.element(link('Projects')).toHaveAttribute('aria-current', 'page');
    await link('Your AI clients').click();

    await expect.poll(desk.path).toBe('/connect');
  });

  test('says that a project nobody knows cannot be seen, and leads to the projects', async () => {
    const desk = await openSettings('/settings/projects/KIOSQ/privacy');

    await expect.element(testId('project-unknown')).toHaveTextContent('You can see no project KIOSQ.');
    await expect.element(nav()).toHaveTextContent('Online shop');
    await link('to the projects').click();

    await expect.poll(desk.path).toBe('/settings/projects');
  });

  test('leads an address with a key in small letters to the project', async () => {
    const desk = await openSettings('/settings/projects/kiosk/privacy');

    await expect.poll(desk.path).toBe('/settings/projects/KIOSK/privacy');
    await expect.element(page.getByRole('form', { name: 'Privacy of KIOSK' })).toBeVisible();
    await desk.go('/settings#project-shop');
    await expect.poll(desk.path).toBe('/settings/projects/SHOP');
    await expect.element(panelText()).toHaveTextContent('Online shop.');
    expect(testId('project-unknown').query()).toBeNull();
  });

  test('shows lines in the panel and beside it until a page is there', async () => {
    const desk = await openSettings('/connect');
    await expect.element(testId('connect-page')).toBeVisible();
    desk.hang('GET /api/projects/SHOP');
    await desk.go('/settings/projects/SHOP');

    await expect.element(testId('project-loading')).toBeVisible();
    await expect.element(testId('panel').getByText('Loading')).toBeInTheDocument();
  });

  test.each(['/settings/projects', '/settings/projects/new', '/settings/projects/SHOP'])(
    'keeps %s for admins, and says whom to ask',
    async (path) => {
      await openSettings(path, { role: 'member', setup: { ...NOTHING_SET_UP, admins: ['Farah Khan'] } });

      await expect.element(testId('settings-forbidden')).toHaveTextContent('Settings are for admins.');
      await expect.element(testId('settings-forbidden')).toHaveTextContent('Ask Farah.');
      await expect.element(link('back to Today')).toBeVisible();
      expect(nav().query()).toBeNull();
    },
  );

  test('follows every old address to the page that holds the thing now', async () => {
    const desk = await openSettings('/settings#projects');
    await expect.poll(desk.path).toBe('/settings/projects');

    for (const [from, to] of [
      ['/settings', '/settings/projects'],
      ['/settings#projects', '/settings/projects'],
      ['/settings#new-project', '/settings/projects/new'],
      ['/settings#installation', '/settings/desk'],
      ['/settings#workflow', '/settings/desk/workflow'],
      ['/settings#release-tracking', '/settings/desk/release-tracking'],
      ['/settings#ai-agent', '/settings/desk/agent'],
      ['/settings#people', '/settings/people'],
      ['/settings#error-sources', '/settings/projects/SHOP/sources'],
      ['/settings#release-environments', '/settings/projects/SHOP/environments'],
      ['/settings#project-KIOSK', '/settings/projects/KIOSK'],
      ['/settings#nothing', '/settings/projects'],
    ] as const) {
      await desk.go(from);
      await expect.poll(desk.path, { message: from }).toBe(to);
    }
  });

  test('leads on again when it is opened a second time before the page has changed', async () => {
    const desk = await openSettings('/settings/people');
    await expect.poll(desk.path).toBe('/settings/people');

    const again = desk.goOnceAt('/settings/projects', '/settings');
    await desk.go('/settings');
    await again;

    await expect.poll(desk.path).toBe('/settings/projects');
    await expect.poll(() => testId('settings-loading').query()).toBeNull();
  });

  test('leads an old address of a section to the project chosen last', async () => {
    window.localStorage.setItem('desk.project', 'KIOSK');

    const desk = await openSettings('/settings#error-sources');

    await expect.poll(desk.path).toBe('/settings/projects/KIOSK/sources');
  });

  test('offers 2 selects on a phone, the project only on its pages', async () => {
    await page.viewport(390, 844);
    const desk = await openSettings('/settings/projects');

    await expect.element(testId('settings-page-select')).toBeVisible();
    expect(testId('settings-project-select').query()).toBeNull();
    await testId('settings-page-select').selectOptions('/settings/projects/SHOP');

    await expect.poll(desk.path).toBe('/settings/projects/SHOP');
    await expect.element(testId('settings-project-select')).toBeVisible();
    await testId('settings-project-select').selectOptions('KIOSK');
    await expect.poll(desk.path).toBe('/settings/projects/KIOSK');
    await testId('settings-page-select').selectOptions('/connect');
    await expect.poll(desk.path).toBe('/connect');
  });

  test('can still be left from an unknown project on a phone', async () => {
    await page.viewport(390, 844);
    const desk = await openSettings('/settings/projects/KIOSQ');

    await expect.element(testId('project-unknown')).toBeInTheDocument();
    await expect.element(testId('settings-page-select')).toHaveDisplayValue('Choose a page');
    await testId('settings-page-select').selectOptions('/settings/projects/SHOP');

    await expect.poll(desk.path).toBe('/settings/projects/SHOP');
    await expect.element(panelText()).toHaveTextContent('Online shop.');
  });
});
