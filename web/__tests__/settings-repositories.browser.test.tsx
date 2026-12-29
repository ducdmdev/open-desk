import type { ProjectView, RepoStatus } from '@web/api.ts';
import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { environmentOf, KIOSK, openSettings, projectView, type SettingsState, SHOP } from './settings-desk.tsx';
import { barButton, barSays, barText, panelText, testId } from './settings-desk-parts.ts';

const PATH = '/settings/projects/SHOP/repositories';

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const shop = (fields: Partial<ProjectView> = {}): ProjectView => ({
  ...SHOP,
  repos: [{ repo: 'acme/shop', issues: 'all' }],
  ...fields,
});

const kiosk = (fields: Partial<ProjectView> = {}): ProjectView => ({
  ...KIOSK,
  repos: [{ repo: 'acme/kiosk', issues: 'all' }],
  issueLabels: ['kiosk', 'mobile'],
  ...fields,
});

const byLabel = () => shop({ issueLabels: ['web'], repos: [{ repo: 'acme/shop', issues: 'labelled' }] });

const button = (name: string) => page.getByRole('button', { name, exact: true });
const rows = () => testId('repository');
const row = (repo: string) => rows().filter({ has: page.getByText(repo, { exact: true }) });
const issuesWord = (repo: string, choice: string) => button(`${choice}, change which issues of ${repo} become tickets`);
const choice = (name: string) => page.getByRole('menuitemradio', { name, exact: true });
const menuItem = (name: string) => page.getByRole('menuitem', { name, exact: true });
const addButton = () => testId('repository-open');
const input = () => testId('repository-input');
const addForm = () => testId('repository-form');
const labelsInput = () => testId('issue-labels-input');
const question = () => page.getByRole('alertdialog', { name: 'Leave without saving?' });
const writesTo = (desk: Awaited<ReturnType<typeof openSettings>>) => desk.writes().map((call) => call.body);

async function open(overrides: Partial<SettingsState> = {}) {
  const desk = await openSettings(PATH, { projects: [shop(), kiosk()], ...overrides });
  await expect.element(testId('settings-repositories')).toBeVisible();
  return desk;
}

const connected = (repo: string, minutes: number): RepoStatus => ({
  repo,
  state: 'connected',
  lastReadAt: ago(minutes),
  installUrl: null,
});

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('Settings › Repositories', () => {
  test('says when each repository was read, and what the panel makes of it', async () => {
    await open({
      projects: [
        shop({
          repos: [
            { repo: 'acme/shop', issues: 'all' },
            { repo: 'acme/web', issues: 'off' },
          ],
        }),
      ],
      repoStates: [connected('acme/shop', 3), connected('acme/web', 120)],
    });

    await expect.element(panelText()).toHaveTextContent('2 repositories. The desk reads both.');
    await expect.element(row('acme/shop')).toHaveTextContent('Every issue becomes a ticket.');
    await expect.element(row('acme/shop')).toHaveTextContent('Read 3 min ago');
    await expect.element(row('acme/web')).toHaveTextContent('No issue becomes a ticket.');
    await expect.element(row('acme/web')).toHaveTextContent('Read 2 h ago');
    await expect.poll(() => document.title).toBe('Repositories · Online shop · Settings · Acme Desk');
  });

  test('says for a repository it cannot read what is wrong, what to do and when it was last read', async () => {
    const installUrl = 'https://github.com/organizations/initech/settings/installations';
    await open({
      projects: [
        shop({
          repos: [
            { repo: 'initech/legacy', issues: 'off' },
            { repo: 'acme/web', issues: 'all' },
            { repo: 'acme/shop', issues: 'all' },
          ],
        }),
      ],
      repoStates: [
        { repo: 'initech/legacy', state: 'app_not_installed', lastReadAt: null, installUrl },
        {
          repo: 'acme/web',
          state: 'permission_missing',
          permissions: ['checks'],
          lastReadAt: ago(5),
          installUrl: null,
        },
        { repo: 'acme/shop', state: 'rate_limited', until: ago(-20), lastReadAt: ago(9), installUrl: null },
      ],
    });

    await expect.element(panelText()).toHaveTextContent('3 repositories. 2 cannot be read.');
    await expect.element(testId('settings-warning')).toHaveTextContent('The GitHub App does not see initech/legacy.');
    await expect.element(row('initech/legacy')).toHaveTextContent('Install it there, or add this repository to it.');
    await expect
      .element(row('initech/legacy').getByRole('link', { name: 'Open GitHub', exact: true }))
      .toHaveAttribute('href', installUrl);
    await expect.element(row('acme/web')).toHaveTextContent('The GitHub App may not read checks.');
    await expect.element(row('acme/web')).toHaveTextContent('Last read 5 min ago');
    await expect.element(row('acme/shop')).toHaveTextContent(/GitHub lets the desk wait until \d\d:\d\d\./);
    await expect.element(row('acme/shop')).toHaveTextContent('Then it reads on.');
  });

  test('opens the repository on GitHub from its menu', async () => {
    await open();

    await button('More for acme/shop').click();

    await expect
      .element(page.getByRole('menuitem', { name: 'Open on GitHub' }))
      .toHaveAttribute('href', 'https://github.com/acme/shop');
  });

  test('reads the states again by itself', async () => {
    const desk = await open({ repoStates: [connected('acme/shop', 3)] });
    await expect.element(row('acme/shop')).toHaveTextContent('Read 3 min ago');

    desk.state.repoStates = [{ repo: 'acme/shop', state: 'not_found', lastReadAt: null, installUrl: null }];
    window.dispatchEvent(new Event('focus'));

    await expect.element(row('acme/shop')).toHaveTextContent('Not found on GitHub.');
  });

  test('offers the 3 choices behind the first words, saves at once and takes it back with Undo', async () => {
    const desk = await open();

    await issuesWord('acme/shop', 'Every issue').click();
    await expect.element(choice('Every issue')).toHaveAttribute('aria-checked', 'true');
    await expect
      .element(choice('Every issue'))
      .toHaveAccessibleDescription('Unless a label sends it to another project.');
    await expect.element(choice('No issue')).toHaveAccessibleDescription('Pull requests and fixes still work.');
    await choice('Issues with a label').click();

    await barSays('Issues with a label become tickets.');
    await expect.element(row('acme/shop')).toHaveTextContent('Issues with a label become tickets.');
    expect(writesTo(desk)).toEqual([{ revision: 1, repos: [{ repo: 'acme/shop', issues: 'labelled' }] }]);
    await barButton('Undo').click();

    await barSays('Undone.');
    await expect.element(row('acme/shop')).toHaveTextContent('Every issue becomes a ticket.');
    expect(writesTo(desk).at(-1)).toEqual({ revision: 2, repos: [{ repo: 'acme/shop', issues: 'all' }] });
  });

  test('says that the open issues come in once it takes more of them', async () => {
    await open({ projects: [shop({ repos: [{ repo: 'acme/shop', issues: 'labelled' }] }), kiosk()] });

    await issuesWord('acme/shop', 'Issues with a label').click();
    await choice('Every issue').click();

    await barSays('Every issue becomes a ticket. Open ones come in with the next read.');
  });

  test('says which other project takes which issues of the same repository', async () => {
    await open({
      projects: [shop(), kiosk({ repos: [{ repo: 'acme/shop', issues: 'labelled' }] })],
    });

    await expect
      .element(row('acme/shop'))
      .toHaveTextContent('Every issue becomes a ticket. Issues with kiosk or mobile go to Kiosk.');
  });

  test('cannot take every issue of a repository another project takes, and says who has them', async () => {
    const desk = await open({
      projects: [shop({ repos: [] }), kiosk({ repos: [{ repo: 'acme/shop', issues: 'all' }] })],
    });

    await expect.element(panelText()).toHaveTextContent('This project has no repository.');
    await expect.element(input()).not.toHaveFocus();
    await input().fill('acme/shop');
    await expect.element(addForm()).toHaveTextContent('Issues with a label become tickets.');
    await expect.element(addForm()).toHaveTextContent('Kiosk takes every issue.');
    await button('Issues with a label, change which of its issues become tickets').click();

    await expect.element(choice('Every issue')).toHaveAttribute('aria-disabled', 'true');
    await expect.element(choice('Every issue')).toHaveAccessibleDescription('Kiosk has them.');
    await userEvent.keyboard('{Escape}');
    await testId('repository-add').click();

    await barSays('acme/shop is added.');
    expect(writesTo(desk)).toEqual([{ revision: 1, repos: [{ repo: 'acme/shop', issues: 'labelled' }] }]);
    await expect.element(row('acme/shop')).toHaveTextContent('Issues with a label become tickets.');
    await expect.element(row('acme/shop')).toHaveTextContent('Kiosk takes every issue.');
  });

  test('adds a repository with 1 field, refused there in a wrong form or a second time', async () => {
    const desk = await open();
    await expect.element(input()).not.toBeInTheDocument();

    await addButton().click();
    await expect.element(input()).toHaveFocus();
    await input().fill('not a repository');
    await testId('repository-add').click();
    await expect.element(input()).toHaveAccessibleDescription('Write it as owner/name, such as acme/shop.');
    await expect.element(input()).toHaveFocus();
    await input().fill('Acme/Shop');
    await testId('repository-add').click();
    await expect.element(input()).toHaveAccessibleDescription('acme/shop is already here.');
    expect(desk.writes()).toEqual([]);

    await input().fill('https://github.com/Acme/Web.git');
    await expect.element(input()).not.toHaveAttribute('aria-invalid', 'true');
    await testId('repository-add').click();

    await barSays('acme/web is added.');
    await expect.element(row('acme/web')).toBeVisible();
    await expect.element(input()).not.toBeInTheDocument();
    await expect.element(addButton()).toHaveFocus();
    await barButton('Undo').click();

    await barSays('Undone.');
    await expect.element(row('acme/web')).not.toBeInTheDocument();
    expect(desk.state.projects[0]?.repos).toEqual([{ repo: 'acme/shop', issues: 'all' }]);
  });

  test('refuses a 101st repository', async () => {
    const full = Array.from({ length: 100 }, (_, index) => ({ repo: `acme/r${index}`, issues: 'off' as const }));
    await open({ projects: [shop({ repos: full })] });

    await addButton().click();
    await input().fill('acme/web');
    await testId('repository-add').click();

    await expect.element(input()).toHaveAccessibleDescription('A project has at most 100 repositories.');
  });

  test('closes the field again with Cancel and returns to the button', async () => {
    await open();
    await addButton().click();
    await input().fill('acme/web');

    await button('Cancel').click();

    await expect.element(input()).not.toBeInTheDocument();
    await expect.element(addButton()).toHaveFocus();
  });

  test('saves with Enter from the field', async () => {
    const desk = await open();
    await addButton().click();

    await input().fill('acme/web');
    await userEvent.keyboard('{Enter}');

    await barSays('acme/web is added.');
    expect(desk.writes()).toHaveLength(1);
  });

  test('names the labels that bring issues here in one sentence, and opens a field from them', async () => {
    const labelled = kiosk({ issueLabels: ['kiosk'], repos: [{ repo: 'acme/kiosk', issues: 'labelled' }] });
    const desk = await open({ projects: [shop(), labelled] });
    await desk.go('/settings/projects/KIOSK/repositories');
    await expect.element(testId('issue-labels')).toHaveTextContent('Issues with kiosk come here.');

    await button('kiosk, change the labels').click();
    await expect.element(labelsInput()).toHaveFocus();
    await expect
      .element(labelsInput())
      .toHaveAccessibleDescription('Labels on GitHub, separated by commas. Each belongs to 1 project.');
    await labelsInput().fill(' Till, kiosk ,till');
    await testId('issue-labels-save').click();

    await barSays('Issue labels saved.');
    await expect.element(testId('issue-labels')).toHaveTextContent('Issues with kiosk or till come here.');
    expect(writesTo(desk)).toEqual([{ revision: 1, issueLabels: ['kiosk', 'till'] }]);
    await barButton('Undo').click();
    await barSays('Undone.');
    await expect.element(testId('issue-labels')).toHaveTextContent('Issues with kiosk come here.');
  });

  test('refuses a label another project holds, and keeps what was typed', async () => {
    const desk = await open({ projects: [byLabel(), kiosk()] });

    await button('web, change the labels').click();
    await labelsInput().fill('web, kiosk');
    await testId('issue-labels-save').click();

    await expect
      .element(labelsInput())
      .toHaveAccessibleDescription(expect.stringContaining('kiosk belongs to Kiosk. A label belongs to 1 project.'));
    await expect.element(labelsInput()).toHaveFocus();
    await expect.element(labelsInput()).toHaveValue('web, kiosk');
    expect(desk.writes()).toEqual([]);
  });

  test('says when nothing is changed in the labels and closes without a save', async () => {
    const desk = await open({ projects: [byLabel(), kiosk()] });

    await button('web, change the labels').click();
    await testId('issue-labels-save').click();

    await expect.element(labelsInput()).not.toBeInTheDocument();
    expect(desk.writes()).toEqual([]);
  });

  test('warns that no issue comes in before a label is named, and names one from there', async () => {
    const desk = await open({ projects: [shop({ repos: [{ repo: 'acme/shop', issues: 'labelled' }] })] });

    await expect.element(row('acme/shop')).toHaveTextContent('No issue comes in before you name a label.');
    await button('a label').click();
    await expect.element(labelsInput()).toHaveFocus();
    await labelsInput().fill('shop');
    await testId('issue-labels-save').click();

    await barSays('Issue labels saved.');
    await expect.element(row('acme/shop')).not.toHaveTextContent('No issue comes in');
    expect(writesTo(desk)).toEqual([{ revision: 1, issueLabels: ['shop'] }]);
  });

  test('can name labels for a repository that takes every issue', async () => {
    await open();

    await button('More for acme/shop').click();
    await menuItem('Name issue labels').click();

    await expect.element(labelsInput()).toHaveFocus();
  });

  test('says nothing about labels while no repository takes issues with a label', async () => {
    const desk = await open({ projects: [shop({ issueLabels: ['web'] }), kiosk()] });
    await expect.element(row('acme/shop')).toHaveTextContent('Every issue becomes a ticket.');
    await expect.element(testId('issue-labels')).not.toBeInTheDocument();

    await button('More for acme/shop').click();
    await menuItem('Change issue labels').click();
    await expect.element(labelsInput()).toHaveValue('web');
    await button('Cancel').click();
    await expect.element(labelsInput()).not.toBeInTheDocument();

    await issuesWord('acme/shop', 'Every issue').click();
    await choice('Issues with a label').click();

    await expect.element(testId('issue-labels')).toHaveTextContent('Issues with web come here.');
    expect(writesTo(desk)).toEqual([{ revision: 1, repos: [{ repo: 'acme/shop', issues: 'labelled' }] }]);
  });

  test('asks before nobody reads the issues any more', async () => {
    const desk = await open({ projects: [shop()] });

    await issuesWord('acme/shop', 'Every issue').click();
    await choice('No issue').click();
    await expect
      .element(page.getByRole('alertdialog'))
      .toHaveTextContent('No project you see takes these issues then. Their tickets no longer follow them.');
    await expect.element(barButton('Read on')).toHaveFocus();
    await barButton('Read on').click();
    expect(desk.writes()).toEqual([]);
    await expect.element(issuesWord('acme/shop', 'Every issue')).toHaveFocus();

    await issuesWord('acme/shop', 'Every issue').click();
    await choice('No issue').click();
    await barButton('Stop reading them').click();

    await barSays('No issue becomes a ticket.');
    expect(writesTo(desk)).toEqual([{ revision: 1, repos: [{ repo: 'acme/shop', issues: 'off' }] }]);
  });

  const refreshed = () => window.dispatchEvent(new Event('focus'));

  test('takes the question about reading back when Farah chooses meanwhile', async () => {
    const desk = await open({ projects: [shop()] });
    await issuesWord('acme/shop', 'Every issue').click();
    await choice('No issue').click();
    await expect.element(barButton('Stop reading them')).toBeVisible();

    desk.change('SHOP', { repos: [{ repo: 'acme/shop', issues: 'labelled' }] });
    refreshed();

    await expect.element(row('acme/shop')).toHaveTextContent('Issues with a label become tickets.');
    await expect.poll(barText).toBe('');
    expect(desk.writes()).toEqual([]);
  });

  test('takes the question about removing back when Farah chooses meanwhile', async () => {
    const desk = await open({ projects: [shop()] });
    await button('More for acme/shop').click();
    await menuItem('Remove').click();
    await expect.element(barButton('Remove it')).toBeVisible();

    desk.change('SHOP', { repos: [{ repo: 'acme/shop', issues: 'off' }] });
    refreshed();

    await expect.element(row('acme/shop')).toHaveTextContent('No issue becomes a ticket.');
    await expect.poll(barText).toBe('');
    expect(desk.writes()).toEqual([]);
  });

  test('asks too while the only other project takes labelled issues and has no label', async () => {
    const desk = await open({
      projects: [shop(), kiosk({ repos: [{ repo: 'acme/shop', issues: 'labelled' }], issueLabels: [] })],
    });

    await issuesWord('acme/shop', 'Every issue').click();
    await choice('No issue').click();

    await expect
      .element(page.getByRole('alertdialog'))
      .toHaveTextContent('No project you see takes new issues then. Their tickets still follow them.');
    await expect.element(barButton('Keep taking them')).toHaveFocus();
    await barButton('Keep taking them').click();
    expect(desk.writes()).toEqual([]);
    await issuesWord('acme/shop', 'Every issue').click();
    await choice('No issue').click();
    await barButton('Stop taking them').click();
    await barSays('No issue becomes a ticket.');
    await expect.element(row('acme/shop')).toHaveTextContent('Kiosk uses it too.');
  });

  test('switches issues off without asking while another project still takes them', async () => {
    const desk = await open({
      projects: [shop(), kiosk({ repos: [{ repo: 'acme/shop', issues: 'labelled' }] })],
    });

    await issuesWord('acme/shop', 'Every issue').click();
    await choice('No issue').click();

    await barSays('No issue becomes a ticket.');
    expect(page.getByRole('alertdialog').query()).toBeNull();
    expect(desk.writes()).toHaveLength(1);
  });

  test('asks before it removes a repository, and says what stays', async () => {
    const desk = await open({ projects: [shop()] });

    await button('More for acme/shop').click();
    await menuItem('Remove').click();
    await expect
      .element(page.getByRole('alertdialog'))
      .toHaveTextContent('Remove acme/shop? Its tickets stay, but no longer follow their issue.');
    await expect.element(barButton('Keep it')).toHaveFocus();
    await barButton('Keep it').click();
    expect(desk.writes()).toEqual([]);
    await expect.element(button('More for acme/shop')).toHaveFocus();

    await button('More for acme/shop').click();
    await menuItem('Remove').click();
    await barButton('Remove it').click();

    await barSays('acme/shop is removed.');
    await expect.element(panelText()).toHaveTextContent('This project has no repository.');
    await expect.element(page.getByRole('heading', { name: 'Repositories', level: 2 })).toHaveFocus();
    expect(writesTo(desk)).toEqual([{ revision: 1, repos: [] }]);
  });

  test('puts the cursor on the repository that follows a removed one', async () => {
    await open({
      projects: [
        shop({
          repos: [
            { repo: 'acme/shop', issues: 'all' },
            { repo: 'acme/web', issues: 'off' },
          ],
        }),
        kiosk(),
      ],
    });

    await button('More for acme/shop').click();
    await menuItem('Remove').click();
    await barButton('Remove it').click();

    await barSays('acme/shop is removed.');
    await expect.element(issuesWord('acme/web', 'No issue')).toHaveFocus();
  });

  test('keeps a repository that environments run, and leads to them', async () => {
    const environments = {
      SHOP: {
        revision: 1,
        environments: [
          environmentOf('SHOP', 'staging', 0),
          environmentOf('SHOP', 'production', 1, { isClosing: true }),
        ],
      },
    };
    const desk = await open({ environments });

    await button('More for acme/shop').click();
    await menuItem('Remove').click();

    await barSays('Staging and Production run acme/shop. Give them another repository first.');
    expect(desk.writes()).toEqual([]);
    await barButton('Open environments').click();
    await expect.poll(desk.path).toBe('/settings/projects/SHOP/environments');
  });

  test('names the environments when the desk refuses to remove it', async () => {
    const desk = await open();
    await button('More for acme/shop').click();
    await menuItem('Remove').click();
    await expect.element(barButton('Remove it')).toBeVisible();
    desk.state.environments.SHOP = { revision: 1, environments: [environmentOf('SHOP', 'staging', 0)] };

    await barButton('Remove it').click();

    await barSays('Not saved. staging runs acme/shop. Give it another repository first.');
  });

  test('leads to the environments once, while a repository runs nowhere', async () => {
    const desk = await open();

    await page.getByRole('link', { name: 'where its fixes run' }).click();

    await expect.poll(desk.path).toBe('/settings/projects/SHOP/environments');
  });

  test('says that the desk reads nothing from GitHub, and who sets that up', async () => {
    await open({ githubApp: false });

    await expect.element(panelText()).toHaveTextContent('This desk reads nothing from GitHub.');
    await expect
      .element(panelText())
      .toHaveTextContent(
        'No issue becomes a ticket. No pull request or release moves a ticket. Whoever runs the desk sets up a GitHub App.',
      );
    await expect.element(row('acme/shop')).toHaveTextContent('Every issue is chosen.');
    await expect.element(testId('repository-read')).not.toBeInTheDocument();
    expect(page.getByText('where its fixes run').query()).toBeNull();
  });

  test('promises nothing about issues, pull requests or fixes without a GitHub App', async () => {
    await open({
      githubApp: false,
      projects: [
        shop({
          issueLabels: ['web'],
          repos: [
            { repo: 'acme/shop', issues: 'labelled' },
            { repo: 'acme/web', issues: 'off' },
          ],
        }),
        kiosk({ repos: [{ repo: 'acme/web', issues: 'all' }] }),
      ],
    });

    await expect.element(row('acme/shop')).toHaveTextContent('Issues with a label are chosen.');
    await expect.element(row('acme/web')).toHaveTextContent('No issue becomes a ticket. Kiosk uses it too.');
    await expect.element(testId('issue-labels')).toHaveTextContent('Its issue labels are web.');

    await issuesWord('acme/shop', 'Issues with a label').click();
    await choice('Every issue').click();

    await barSays('Every issue is chosen.');
    expect(panelText().element().textContent).not.toMatch(/comes? (here|in)|reads on|still work/);
  });

  test('is for admins only', async () => {
    await openSettings(PATH, { role: 'member', projects: [shop()] });

    await expect.element(testId('settings-forbidden')).toBeVisible();
    await expect.element(testId('settings-repositories')).not.toBeInTheDocument();
  });

  const mainButtons = () =>
    [...document.querySelectorAll<HTMLElement>('button[data-variant="default"]')]
      .filter((found) => found.offsetParent !== null)
      .map((found) => found.textContent);
  const openLabels = () => button('web, change the labels').click();

  test.each([
    { last: 'Save labels', first: () => addButton().click(), second: openLabels, other: 'Add repository' },
    { last: 'Add repository', first: openLabels, second: () => addButton().click(), other: 'Save labels' },
  ])('has 1 main button with both forms open, that of the last one: $last', async ({ last, first, second, other }) => {
    await open({ projects: [byLabel(), kiosk()] });
    await first();
    await second();
    await expect.element(testId('issue-labels-form')).toBeVisible();
    await expect.element(testId('repository-form')).toBeVisible();

    expect(mainButtons()).toEqual([last]);
    const form = last === 'Save labels' ? testId('issue-labels-form') : testId('repository-form');
    await form.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect.poll(mainButtons).toEqual([other]);
  });
});

describe('Settings › Repositories when saving does not go through', () => {
  test('keeps what Farah saved meanwhile, and applies the change only when told to', async () => {
    const desk = await open({ projects: [shop(), kiosk()] });
    desk.change('SHOP', {
      repos: [
        { repo: 'acme/shop', issues: 'all' },
        { repo: 'acme/web', issues: 'off' },
      ],
    });

    await issuesWord('acme/shop', 'Every issue').click();
    await choice('Issues with a label').click();

    await barSays('Farah saved this first.');
    await expect.element(row('acme/web')).toBeVisible();
    await barButton('Save mine').click();

    await barSays('Issues with a label become tickets.');
    expect(desk.state.projects[0]?.repos).toEqual([
      { repo: 'acme/shop', issues: 'labelled' },
      { repo: 'acme/web', issues: 'off' },
    ]);
  });

  const labelled = async () => {
    const desk = await open({ projects: [shop(), kiosk()] });
    await issuesWord('acme/shop', 'Every issue').click();
    await choice('Issues with a label').click();
    await barSays('Issues with a label become tickets.');
    return desk;
  };
  const stored = (desk: Awaited<ReturnType<typeof open>>) => desk.state.projects[0]?.repos;

  test('does not put the old choice back over what Farah chose since', async () => {
    const desk = await labelled();
    desk.change('SHOP', { repos: [{ repo: 'acme/shop', issues: 'off' }] });
    window.dispatchEvent(new Event('focus'));
    await expect.element(row('acme/shop')).toHaveTextContent('No issue becomes a ticket.');

    await barButton('Undo').click();

    await barSays('Farah saved this first.');
    expect(stored(desk)).toEqual([{ repo: 'acme/shop', issues: 'off' }]);
    await barButton('Take theirs').click();
    expect(stored(desk)).toEqual([{ repo: 'acme/shop', issues: 'off' }]);
  });

  test('asks again when Farah chooses once more before the yes to save mine', async () => {
    const desk = await labelled();
    desk.change('SHOP', { repos: [{ repo: 'acme/shop', issues: 'off' }] });
    await barButton('Undo').click();
    await barSays('Farah saved this first.');

    desk.change('SHOP', { repos: [{ repo: 'acme/shop', issues: 'labelled' }] });
    window.dispatchEvent(new Event('focus'));
    await expect.element(row('acme/shop')).toHaveTextContent('Issues with a label become tickets.');
    await barButton('Save mine').click();

    await barSays('Farah saved this first.');
    expect(stored(desk)).toEqual([{ repo: 'acme/shop', issues: 'labelled' }]);
    await barButton('Save mine').click();
    await barSays('Undone.');
    expect(stored(desk)).toEqual([{ repo: 'acme/shop', issues: 'all' }]);
  });

  test('takes the choice back after Farah changed something else', async () => {
    const desk = await labelled();
    desk.change('SHOP', { name: 'Web shop' });

    await barButton('Undo').click();

    await barSays('Undone.');
    expect(stored(desk)).toEqual([{ repo: 'acme/shop', issues: 'all' }]);
  });

  test('does not remove an added repository that Farah has set up since', async () => {
    const desk = await open({ projects: [shop(), kiosk()] });
    await addButton().click();
    await input().fill('acme/web');
    await testId('repository-add').click();
    await barSays('acme/web is added.');
    const chosen = [
      { repo: 'acme/shop', issues: 'all' as const },
      { repo: 'acme/web', issues: 'off' as const },
    ];
    desk.change('SHOP', { repos: chosen });

    await barButton('Undo').click();

    await barSays('Farah saved this first.');
    expect(stored(desk)).toEqual(chosen);
  });

  test('keeps the first repository typed when somebody else adds one, and says so', async () => {
    const desk = await open({ projects: [shop({ repos: [] }), kiosk({ repos: [] })] });
    await input().fill('acme/web');

    desk.change('SHOP', { repos: [{ repo: 'acme/theirs', issues: 'all' }] });
    window.dispatchEvent(new Event('focus'));

    await expect.element(row('acme/theirs')).toBeVisible();
    await expect.element(input()).toHaveValue('acme/web');
    await expect.element(panelText()).toHaveTextContent('Somebody else saved this first.');
    await testId('repository-add').click();
    await barSays('acme/web is added.');
    expect(stored(desk)).toEqual([
      { repo: 'acme/theirs', issues: 'all' },
      { repo: 'acme/web', issues: 'all' },
    ]);
    await expect.element(panelText()).not.toHaveTextContent('saved this first');
  });

  test('takes what Farah saved when told to', async () => {
    const desk = await open();
    desk.change('SHOP', { repos: [{ repo: 'acme/shop', issues: 'off' }] });

    await issuesWord('acme/shop', 'Every issue').click();
    await choice('Issues with a label').click();
    await barButton('Take theirs').click();

    await expect.element(issuesWord('acme/shop', 'No issue')).toBeVisible();
    expect(desk.writes()).toHaveLength(1);
  });

  test('keeps the typed labels when Farah saved first, names theirs, and saves mine', async () => {
    const desk = await open({ projects: [byLabel(), kiosk()] });
    await button('web, change the labels').click();
    await labelsInput().fill('web, mine');
    desk.change('SHOP', { issueLabels: ['theirs'] });

    await testId('issue-labels-save').click();

    await barSays('Farah saved this first.');
    await expect.element(labelsInput()).toHaveValue('web, mine');
    await expect.element(labelsInput()).toHaveAccessibleDescription('Farah saved “theirs”.');
    await barButton('Save mine').click();

    await barSays('Issue labels saved.');
    expect(writesTo(desk).at(-1)).toEqual({ revision: 2, issueLabels: ['mine', 'web'] });
  });

  test('keeps the typed repository when Farah saved first, adds it to theirs or drops it', async () => {
    const desk = await open({ projects: [shop({ repos: [] }), kiosk({ repos: [] })] });
    await input().fill('acme/web');
    desk.change('SHOP', { repos: [{ repo: 'acme/theirs', issues: 'all' }] });

    await testId('repository-add').click();

    await barSays('Farah saved this first.');
    await expect.element(row('acme/theirs')).toBeVisible();
    await expect.element(input()).toHaveValue('acme/web');
    await barButton('Take theirs').click();
    await expect.element(input()).not.toBeInTheDocument();

    desk.change('SHOP', { repos: [] });
    await addButton().click();
    await input().fill('acme/web');
    desk.change('SHOP', { repos: [{ repo: 'acme/other', issues: 'all' }] });
    await testId('repository-add').click();
    await barButton('Save mine').click();

    await barSays('acme/web is added.');
    expect(desk.state.projects[0]?.repos).toEqual([
      { repo: 'acme/other', issues: 'all' },
      { repo: 'acme/web', issues: 'all' },
    ]);
  });

  test('puts a refusal of the desk at the field of the new repository', async () => {
    const desk = await open({ projects: [shop(), kiosk({ repos: [] })] });
    await addButton().click();
    await input().fill('acme/web');
    desk.state.projects = [desk.state.projects[0] ?? shop(), kiosk({ repos: [{ repo: 'acme/web', issues: 'all' }] })];

    await testId('repository-add').click();

    await expect.element(input()).toHaveAccessibleDescription('Kiosk takes every issue of acme/web.');
    await expect.element(input()).toHaveFocus();
    await expect.element(input()).toHaveValue('acme/web');
  });

  test('says that nothing was saved while the desk is away, and sends it again when told to', async () => {
    const desk = await open();
    desk.down('PATCH /api/projects/SHOP');

    await issuesWord('acme/shop', 'Every issue').click();
    await choice('Issues with a label').click();

    await barSays('Not saved. The desk does not answer.');
    desk.restore('PATCH /api/projects/SHOP');
    await barButton('Try again').click();
    await barSays('Issues with a label become tickets.');
  });

  test('does not send it again over what Farah chose meanwhile', async () => {
    const desk = await open();
    desk.down('PATCH /api/projects/SHOP');
    await issuesWord('acme/shop', 'Every issue').click();
    await choice('Issues with a label').click();
    await barSays('Not saved. The desk does not answer.');
    desk.restore('PATCH /api/projects/SHOP');
    desk.change('SHOP', { repos: [{ repo: 'acme/shop', issues: 'off' }] });
    window.dispatchEvent(new Event('focus'));
    await expect.element(row('acme/shop')).toHaveTextContent('No issue becomes a ticket.');

    await barButton('Try again').click();

    await barSays('Farah saved this first.');
    expect(desk.state.projects[0]?.repos).toEqual([{ repo: 'acme/shop', issues: 'off' }]);
  });

  test('says Saving until the desk has answered, and adds nothing twice', async () => {
    const desk = await open();
    await addButton().click();
    await input().fill('acme/web');
    desk.hang('PATCH /api/projects/SHOP');

    await testId('repository-add').click();

    await barSays('Saving');
    await expect.element(testId('repository-add')).toHaveAttribute('aria-busy', 'true');
    await input().click();
    await userEvent.keyboard('{Enter}');
    expect(desk.writes()).toHaveLength(1);
  });

  test('keeps what was typed when the session has ended', async () => {
    const desk = await open();
    await addButton().click();
    await input().fill('acme/web');
    desk.override('PATCH /api/projects/SHOP', 401, { error: 'unauthenticated' });

    await testId('repository-add').click();

    await expect.element(testId('session-ended-dialog')).toHaveTextContent('Nothing was sent');
    await page.getByRole('button', { name: 'Back to the page' }).click();
    await expect.element(input()).toHaveValue('acme/web');
    expect(barText()).toBe('');
  });

  test('keeps a typed repository when the labels are opened, and both forms stand open', async () => {
    await open({ projects: [byLabel(), kiosk()] });
    await addButton().click();
    await input().fill('acme/web');

    await button('web, change the labels').click();

    await expect.element(labelsInput()).toHaveFocus();
    await expect.element(input()).toHaveValue('acme/web');
    await labelsInput().fill('web, more');
    await addForm().getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect.element(addButton()).toHaveFocus();
    await expect.element(labelsInput()).toHaveValue('web, more');
    await testId('issue-labels-form').getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect.element(button('web, change the labels')).toHaveFocus();
  });

  test('keeps typed labels when a repository is added beside them, and saves both without a quarrel', async () => {
    const desk = await open({ projects: [byLabel(), kiosk()] });
    await button('web, change the labels').click();
    await labelsInput().fill('web, more');

    await addButton().click();

    await expect.element(input()).toHaveFocus();
    await expect.element(labelsInput()).toHaveValue('web, more');
    await input().fill('acme/web');
    await testId('repository-add').click();
    await barSays('acme/web is added.');
    await expect.element(labelsInput()).toHaveValue('web, more');

    await testId('issue-labels-save').click();

    await barSays('Issue labels saved.');
    expect(writesTo(desk).at(-1)).toEqual({ revision: 2, issueLabels: ['more', 'web'] });
    expect(desk.state.projects[0]?.repos.map((setting) => setting.repo)).toEqual(['acme/shop', 'acme/web']);
  });

  const labelsAndAdd = async (labels: string) => {
    const desk = await open({ projects: [byLabel(), kiosk()] });
    await button('web, change the labels').click();
    await labelsInput().fill(labels);
    await addButton().click();
    await input().fill('acme/web');
    return desk;
  };
  const kept = (desk: Awaited<ReturnType<typeof open>>) => ({
    repos: desk.state.projects[0]?.repos.map((setting) => setting.repo),
    issueLabels: desk.state.projects[0]?.issueLabels,
  });
  const both = { repos: ['acme/shop', 'acme/web'], issueLabels: ['checkout', 'web'] };

  test('saves labels sent while the added repository is on its way, without a question', async () => {
    const desk = await labelsAndAdd('web, checkout');
    const release = desk.hold('PATCH /api/projects/SHOP');
    await testId('repository-add').click();
    await expect.poll(() => desk.writes().length).toBe(1);

    await testId('issue-labels-save').click();
    release();

    await barSays('Issue labels saved.');
    expect(writesTo(desk).at(-1)).toEqual({ revision: 2, issueLabels: ['checkout', 'web'] });
    expect(kept(desk)).toEqual(both);
    await expect.element(testId('issue-labels-form')).not.toBeInTheDocument();
  });

  test('saves the labels without a question when Farah changed only something else', async () => {
    const desk = await open({ projects: [byLabel(), kiosk()] });
    await button('web, change the labels').click();
    await labelsInput().fill('web, checkout');
    desk.change('SHOP', { name: 'Web shop' });

    await testId('issue-labels-save').click();

    await barSays('Issue labels saved.');
    expect(writesTo(desk).at(-1)).toEqual({ revision: 2, issueLabels: ['checkout', 'web'] });
    expect(desk.state.projects[0]?.name).toBe('Web shop');
  });

  test('takes the labels back without a question after Farah changed only something else', async () => {
    const desk = await open({ projects: [byLabel(), kiosk()] });
    await button('web, change the labels').click();
    await labelsInput().fill('web, checkout');
    await testId('issue-labels-save').click();
    await barSays('Issue labels saved.');
    desk.change('SHOP', { name: 'Web shop' });

    await barButton('Undo').click();

    await barSays('Undone.');
    expect(desk.state.projects[0]?.issueLabels).toEqual(['web']);
  });

  test('asks once, and no more, when the desk answers stale without a newer state', async () => {
    const desk = await open({ projects: [byLabel(), kiosk()] });
    await button('web, change the labels').click();
    await labelsInput().fill('web, checkout');
    desk.override('PATCH /api/projects/SHOP', 409, {
      error: 'project_changed',
      project: { ...byLabel(), repoStates: null },
      changedBy: 'farah',
    });

    await testId('issue-labels-save').click();

    await barSays('saved this first.');
    expect(desk.writes()).toHaveLength(1);
  });

  test.each([
    [
      'left the page',
      async () => {
        await page.getByRole('link', { name: 'Privacy', exact: true }).click();
        await barButton('Leave').click();
        await expect.element(testId('settings-privacy')).toBeVisible();
      },
    ],
    [
      'closed the form',
      async () => {
        await addForm().getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect.poll(() => input().query()).toBeNull();
      },
    ],
  ])('says in the bar that the repository was not added, once the reader %s', async (_how, leave) => {
    const desk = await open();
    await addButton().click();
    await input().fill('acme/api');
    const release = desk.hold('PATCH /api/projects/SHOP');
    await testId('repository-add').click();
    await expect.poll(() => desk.writes().length).toBe(1);
    await leave();
    desk.override('PATCH /api/projects/SHOP', 409, {
      error: 'repo_issues_taken',
      conflicts: [{ value: 'acme/api', key: 'KIOSK' }],
    });

    release();

    await barSays('Repository not saved on Repositories. Kiosk takes every issue of acme/api.');
  });

  test('asks before leaving a typed repository or typed labels behind', async () => {
    const desk = await open({ projects: [byLabel()] });
    await addButton().click();
    await input().fill('acme/web');

    await page.getByRole('link', { name: 'Privacy', exact: true }).click();
    await question().getByRole('button', { name: 'Stay' }).click();
    await expect.element(input()).toHaveValue('acme/web');

    await button('Cancel').click();
    await button('web, change the labels').click();
    await labelsInput().fill('web, more');
    await page.getByRole('link', { name: 'Privacy', exact: true }).click();
    await question().getByRole('button', { name: 'Leave' }).click();

    await expect.poll(desk.path).toBe('/settings/projects/SHOP/privacy');
  });
});

describe('Settings › Repositories in its states', () => {
  test.each([390, 820, 1440])('has no finding and no sideways scroll at %d pixels, in both themes', async (width) => {
    await page.viewport(width, 2400);
    const long = `acme/${'a-very-long-name-of-a-repository-'.repeat(2)}end`;
    await open({
      projects: [
        shop({
          repos: [
            { repo: 'acme/shop', issues: 'labelled' },
            { repo: long, issues: 'all' },
          ],
        }),
        projectView('BACK', 'Back office and a very long name of a project', {
          repos: [{ repo: 'acme/shop', issues: 'all' }],
          issueLabels: ['billing'],
        }),
      ],
      repoStates: [{ repo: long, state: 'app_not_installed', lastReadAt: null, installUrl: 'https://github.com/x' }],
    });
    await addButton().click();
    await input().fill('nonsense');
    await testId('repository-add').click();
    await expect.element(input()).toHaveAttribute('aria-invalid', 'true');

    await settled();
    await expect.poll(sideways).toEqual([]);
    window.scrollTo(0, 0);
    await inBothModes();
    await button('Cancel').click();
    await button('a label').click();
    await settled();
    await expect.poll(sideways).toEqual([]);
    await inBothModes();
  });

  test('works with the keyboard only', async () => {
    const desk = await open({ projects: [shop()] });

    issuesWord('acme/shop', 'Every issue').element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(choice('Every issue')).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(choice('Issues with a label')).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await barSays('Issues with a label become tickets.');
    expect(writesTo(desk)).toEqual([{ revision: 1, repos: [{ repo: 'acme/shop', issues: 'labelled' }] }]);
  });
});
