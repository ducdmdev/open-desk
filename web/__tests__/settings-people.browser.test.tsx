import type { DeskUser } from '@web/api.ts';
import { MODES } from '@web/theme/neutrals.ts';
import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { type Locator, page, userEvent } from 'vitest/browser';
import { findingsWithin, inBothModes, settled, sideways } from './axe-checks.ts';
import { openSettings, type SettingsState } from './settings-desk.tsx';
import { barButton, barSays, barText, panelText, testId } from './settings-desk-parts.ts';
import { personOf } from './settings-people-desk.ts';

const PATH = '/settings/people';
const DAY = 24 * 60;
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const alice = (fields: Partial<DeskUser> = {}) =>
  personOf('alice', {
    id: 'u-alice',
    displayName: 'Alice Admin',
    role: 'admin',
    cameBy: 'first_admin',
    lastClientAt: ago(3 * DAY),
    lastClientName: 'Claude Code',
    lastBrowserAt: ago(DAY),
    ...fields,
  });
const bob = (fields: Partial<DeskUser> = {}) =>
  personOf('bobmeyer', { displayName: 'Bob Meyer', lastBrowserAt: ago(3 * DAY), ...fields });
const carol = (fields: Partial<DeskUser> = {}) =>
  personOf('carol', {
    invitedAt: ago(5 * DAY + 60),
    signedIn: false,
    cameBy: 'invitation',
    internalTeam: false,
    ...fields,
  });
const dana = (fields: Partial<DeskUser> = {}) =>
  personOf('dana', { displayName: 'Dana Cruz', disabled: true, lastBrowserAt: ago(9 * DAY), ...fields });
const emil = () => personOf('emil', { signedIn: false, cameBy: 'setup' });
const farah = (fields: Partial<DeskUser> = {}) =>
  personOf('farah', { displayName: 'Farah Khan', role: 'admin', ...fields });
const gina = () => personOf('gina', { displayName: 'Gina Park', cameBy: 'invitation', invitedAt: ago(30 * DAY) });

const everybody = (): DeskUser[] => [dana(), carol(), bob(), emil(), alice(), farah()];

const row = (name: string) => testId('person').filter({ hasText: name });
const more = (name: string) => page.getByRole('button', { name: `More for ${name}` });
const item = (name: string) => page.getByRole('menuitem', { name, exact: true });
const choice = (name: string) => page.getByRole('menuitemradio', { name, exact: true });
const question = (name: string) => page.getByRole('alertdialog', { name });
const answer = (name: string) => page.getByRole('alertdialog').getByRole('button', { name, exact: true });
const login = () => testId('invite-login');
const send = () => testId('invite-send');
const roleWord = () => page.getByRole('button', { name: /, change the role$/ });
const linksWord = () => page.getByRole('button', { name: /, change who sees GitHub links$/ });
const writes = (desk: Awaited<ReturnType<typeof openSettings>>) =>
  desk.writes().map((call) => [call.method, call.path, call.body]);
const order = () =>
  testId('person')
    .elements()
    .map((element) => element.getAttribute('data-id'));

async function open(overrides: Partial<SettingsState> = {}) {
  const desk = await openSettings(PATH, { people: everybody(), ...overrides });
  await expect.element(testId('people-list')).toBeVisible();
  return desk;
}

async function choose(name: string, entry: string) {
  await more(name).click();
  await item(entry).click();
}

async function invite(text: string) {
  await testId('invite-open').click();
  await login().fill(text);
  await send().click();
}

beforeEach(async () => {
  window.localStorage.clear();
  document.documentElement.lang = 'en';
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('Settings › People, who may sign in', () => {
  test('says for each person who they are, what they are and when they were last here', async () => {
    await open();

    await expect.element(row('Alice Admin')).toHaveTextContent('Alice Admin alice');
    await expect
      .element(row('Alice Admin'))
      .toHaveTextContent('You, admin. Last in Claude Code 3 d ago, in the browser yesterday.');
    await expect.element(row('Farah Khan')).toHaveTextContent('Admin.');
    await expect.element(row('Bob Meyer')).toHaveTextContent('Bob Meyer bobmeyer');
    await expect.element(row('Bob Meyer')).toHaveTextContent('Last in the browser 3 d ago.');
    await expect.element(row('Bob Meyer')).not.toHaveTextContent('Admin.');
    await expect.element(row('carol')).toHaveTextContent('Sees no GitHub links. Invited 5 d ago.');
    await expect.element(row('emil')).toHaveTextContent('Never signed in.');
    await expect.element(row('Dana Cruz')).toHaveTextContent('Locked out. Last in the browser 9 d ago.');
    await expect.element(row('Alice Admin')).toHaveTextContent('Set up this desk.');
    await expect.element(row('Farah Khan')).not.toHaveTextContent('desk setup');
    await expect.element(row('emil')).not.toHaveTextContent('desk setup');
    expect(order()).toEqual(['u-alice', 'u-bobmeyer', 'u-carol', 'u-emil', 'u-farah', 'u-dana']);
  });

  test('says nothing about a signed-in person whose visits the desk did not record', async () => {
    await open({ people: [alice(), personOf('frank', { displayName: 'Frank Moe' })] });

    await expect.element(row('Frank Moe')).toBeVisible();
    expect(row('Frank Moe').element().querySelector('[data-testid="person-line"]')?.textContent).toBe('');
  });

  test('counts who can sign in and who used an AI client, and says who gets in without an invitation', async () => {
    await open({ installation: { name: 'Acme Desk', accent: '#4f46e5', signIn: 'organization-or-invitation' } });

    await expect.element(panelText()).toHaveTextContent('5 people can sign in. 1 uses an AI client.');
    await expect.element(panelText()).toHaveTextContent('Members of your GitHub organisation get in by themselves.');
    await expect.poll(() => document.title).toBe('People · Settings · Acme Desk');
  });

  test('says nothing about who gets in where only invitations count', async () => {
    await open({ installation: { name: 'Acme Desk', accent: '#4f46e5', signIn: 'invitation' } });

    await expect.element(panelText()).toHaveTextContent('5 people can sign in.');
    await expect.element(panelText()).not.toHaveTextContent('organisation');
    await expect.element(panelText()).not.toHaveTextContent('invite');
  });

  test('keeps collectors out of the list', async () => {
    await open({ people: [alice(), personOf('collector-dev', { role: 'collector', githubLogin: null })] });

    expect(order()).toEqual(['u-alice']);
  });
});

describe('Settings › People, the menu of a person', () => {
  test('says in the row how they came, and offers in the menu what an admin does', async () => {
    await open({
      installation: { name: 'Acme Desk', accent: '#4f46e5', signIn: 'organization-or-invitation' },
      people: [...everybody(), gina()],
    });

    await expect.element(row('Bob Meyer')).toHaveTextContent('Came with your GitHub organisation.');
    await expect.element(row('Gina Park')).toHaveTextContent(/Came by invitation, \d+ \w+\./);
    await expect.element(row('carol')).not.toHaveTextContent('Came');
    await more('Bob Meyer').click();

    await expect.element(page.getByRole('menu')).not.toHaveTextContent('Came');
    await expect.element(item('Make admin')).toBeVisible();
    await expect.element(item('Hide GitHub links')).toHaveAccessibleDescription('For people from outside');
    await expect.element(item('Lock out')).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await more('carol').click();
    await expect.element(item('Show GitHub links')).toBeVisible();
  });

  test('says of an admin who did not set up the desk that they were added at setup', async () => {
    await open({ people: [alice(), farah({ cameBy: 'setup' })] });

    await expect.element(row('Farah Khan')).toHaveTextContent('Added at desk setup.');
    await expect.element(row('Farah Khan')).not.toHaveTextContent('Set up this desk.');
    await expect.element(row('Alice Admin')).toHaveTextContent('Set up this desk.');
  });

  test('makes somebody an admin after saying what they can do then, and takes it back with Undo', async () => {
    const desk = await open();

    await choose('Bob Meyer', 'Make admin');
    await expect.element(question('Bob can then change every setting, and people.')).toBeVisible();
    expect(desk.writes()).toEqual([]);
    await answer('Make admin').click();

    await barSays('Bob is an admin now.');
    await expect.element(row('Bob Meyer')).toHaveTextContent('Admin. Last in the browser 3 d ago.');
    await barButton('Undo').click();
    await barSays('Undone.');
    await expect.element(row('Bob Meyer')).not.toHaveTextContent('Admin.');
    expect(writes(desk)).toEqual([
      ['PATCH', '/api/users/u-bobmeyer', { role: 'admin' }],
      ['PATCH', '/api/users/u-bobmeyer', { role: 'member' }],
    ]);
  });

  test('makes an admin a member after a question, and leaves them when told to', async () => {
    const desk = await open();

    await choose('Farah Khan', 'Make member');
    await expect.element(question('Farah can no longer change settings.')).toBeVisible();
    await answer('Leave it').click();
    expect(desk.writes()).toEqual([]);
    await choose('Farah Khan', 'Make member');
    await answer('Make member').click();

    await barSays('Farah is a member now.');
    await expect.element(row('Farah Khan')).not.toHaveTextContent('Admin.');
    expect(writes(desk)).toEqual([['PATCH', '/api/users/u-farah', { role: 'member' }]]);
  });

  test('hides and shows GitHub links at once, with Undo', async () => {
    const desk = await open();

    await choose('Bob Meyer', 'Hide GitHub links');
    await barSays('Bob sees no GitHub links now.');
    await expect.element(row('Bob Meyer')).toHaveTextContent('Sees no GitHub links.');
    await barButton('Undo').click();
    await barSays('Undone.');
    await expect.element(row('Bob Meyer')).not.toHaveTextContent('Sees no GitHub links.');
    await choose('carol', 'Show GitHub links');
    await barSays('carol sees GitHub links now.');

    expect(writes(desk).map(([, , body]) => body)).toEqual([
      { internalTeam: false },
      { internalTeam: true },
      { internalTeam: true },
    ]);
  });

  test('says that a change of the own GitHub links needs a reload', async () => {
    await open();

    await choose('Alice Admin', 'Hide GitHub links');

    await barSays('You see no GitHub links now. Reload the page.');
  });

  test('locks somebody out after saying what stops, and lets them in again at once', async () => {
    const desk = await open();

    await choose('Bob Meyer', 'Lock out');
    const asked = 'Bob’s sign-in, AI clients and tokens stop now. You can let Bob in again.';
    await expect.element(question(asked)).toBeVisible();
    await expect.element(answer('Leave it')).toHaveFocus();
    await answer('Lock out').click();

    await barSays('Bob is locked out.');
    await expect.element(row('Bob Meyer')).toHaveTextContent('Locked out.');
    expect(order()).toEqual(['u-alice', 'u-bobmeyer', 'u-carol', 'u-emil', 'u-farah', 'u-dana']);
    await choose('Bob Meyer', 'Let in again');
    await barSays('Bob can sign in again.');
    await expect.element(row('Bob Meyer')).not.toHaveTextContent('Locked out.');
    expect(writes(desk).map(([, , body]) => body)).toEqual([{ disabled: true }, { disabled: false }]);
  });

  test('moves a locked out person to the end only once the page is opened anew', async () => {
    await open();
    await choose('Bob Meyer', 'Lock out');
    await answer('Lock out').click();
    await barSays('Bob is locked out.');
    expect(order()).toEqual(['u-alice', 'u-bobmeyer', 'u-carol', 'u-emil', 'u-farah', 'u-dana']);

    await page.getByRole('link', { name: 'Name and accent', exact: true }).click();
    await expect.element(testId('settings-desk')).toBeVisible();
    await page.getByRole('link', { name: 'People', exact: true }).click();

    await expect.poll(order).toEqual(['u-alice', 'u-carol', 'u-emil', 'u-farah', 'u-bobmeyer', 'u-dana']);
  });

  test('keeps the cursor on the person whose row changed', async () => {
    const desk = await open();
    desk.slow('PATCH /api/users/u-bobmeyer');

    await choose('Bob Meyer', 'Lock out');
    await answer('Lock out').click();
    await barSays('Bob is locked out.');
    await expect.element(more('Bob Meyer')).toHaveFocus();
    await choose('Bob Meyer', 'Let in again');
    await barSays('Bob can sign in again.');

    await expect.element(more('Bob Meyer')).toHaveFocus();
  });

  test('says of somebody who never signed in only that they cannot sign in any more', async () => {
    await open();

    await choose('carol', 'Lock out');

    await expect.element(question('carol can no longer sign in.')).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => page.getByRole('alertdialog').query()).toBeNull();
    await expect.element(more('carol')).toHaveFocus();
  });

  test('changes a role with the keyboard alone', async () => {
    const desk = await open();
    const trigger = more('Bob Meyer').element();
    if (trigger instanceof HTMLElement) trigger.focus();

    await userEvent.keyboard('{Enter}');
    await expect.element(item('Make admin')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.element(answer('Leave it')).toHaveFocus();
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    await expect.element(answer('Make admin')).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await barSays('Bob is an admin now.');
    expect(writes(desk)).toEqual([['PATCH', '/api/users/u-bobmeyer', { role: 'admin' }]]);
  });

  test('keeps the own role, and says that another admin can change it', async () => {
    await open();

    await more('Alice Admin').click();

    await expect.element(item('Make member')).toHaveAttribute('aria-disabled', 'true');
    await expect.element(item('Make member')).toHaveAccessibleDescription('Another admin can change you');
    await expect.element(item('Hide GitHub links')).not.toHaveAttribute('aria-disabled', 'true');
    await expect.element(item('Lock out')).toHaveAttribute('aria-disabled', 'true');
    await expect.element(item('Lock out')).toHaveAccessibleDescription('Another admin can lock you out');
    expect(item('Let in again').query()).toBeNull();
  });
});

describe('Settings › People, when a change does not work', () => {
  test.each([
    { name: 'the last admin stays', status: 409, error: 'last_admin', says: '1 admin has to stay.' },
    { name: 'no admin any more', status: 403, error: 'forbidden', says: 'Only admins change people.' },
  ])('says that $name, and reads the list again', async ({ status, error, says }) => {
    const desk = await open();
    desk.override('PATCH /api/users/u-bobmeyer', status, { error });
    const readAfterTheWrite = () => {
      const written = desk.calls.findIndex((call) => call.method === 'PATCH');
      return desk.calls.slice(written + 1).filter((call) => call.path === '/api/users').length;
    };

    await choose('Bob Meyer', 'Hide GitHub links');

    await barSays(`Not saved. ${says}`);
    await expect.poll(readAfterTheWrite).toBeGreaterThan(0);
    await expect.element(row('Bob Meyer')).not.toHaveTextContent('Sees no GitHub links.');
  });

  test('says that somebody is gone, and takes them from the list', async () => {
    const desk = await open();
    desk.state.people = desk.state.people.filter((person) => person.id !== 'u-bobmeyer');

    await choose('Bob Meyer', 'Hide GitHub links');

    await barSays('Not saved. Bob is gone.');
    await expect.poll(() => row('Bob Meyer').query()).toBeNull();
  });

  test('says that the desk does not answer, and sends it again when told to', async () => {
    const desk = await open();
    desk.down('PATCH /api/users/u-bobmeyer');

    await choose('Bob Meyer', 'Make admin');
    await answer('Make admin').click();

    await barSays('Not saved. The desk does not answer.');
    desk.restore('PATCH /api/users/u-bobmeyer');
    await barButton('Try again').click();
    await barSays('Bob is an admin now.');
    await expect.element(row('Bob Meyer')).toHaveTextContent('Admin.');
  });

  test('keeps the list when the session has ended', async () => {
    const desk = await open();
    desk.override('PATCH /api/users/u-bobmeyer', 401, { error: 'unauthenticated' });

    await choose('Bob Meyer', 'Hide GitHub links');

    await expect.element(testId('session-ended-dialog')).toBeVisible();
    expect(barText()).not.toContain('sees');
  });

  test('keeps what another admin did meanwhile to the same person', async () => {
    const desk = await open();
    desk.state.people = desk.state.people.map((person) =>
      person.id === 'u-bobmeyer' ? { ...person, disabled: true } : person,
    );

    await choose('Bob Meyer', 'Make admin');
    await answer('Make admin').click();

    await barSays('Bob is an admin now.');
    await expect.element(row('Bob Meyer')).toHaveTextContent('Admin. Locked out.');
    expect(writes(desk)).toEqual([['PATCH', '/api/users/u-bobmeyer', { role: 'admin' }]]);
  });

  const changedElsewhere = (desk: Awaited<ReturnType<typeof open>>, id: string, fields: Partial<DeskUser>) => {
    desk.state.people = desk.state.people.map((person) => (person.id === id ? { ...person, ...fields } : person));
    window.dispatchEvent(new Event('focus'));
  };

  test.each(['Make admin', 'Lock out'])(
    'takes the question back when the person changes meanwhile (%s)',
    async (asked) => {
      const desk = await open();
      await choose('Bob Meyer', asked);
      await expect.element(page.getByRole('alertdialog')).toBeVisible();

      changedElsewhere(desk, 'u-bobmeyer', { disabled: true });

      await expect.element(row('Bob Meyer')).toHaveTextContent('Locked out.');
      await expect.poll(barText).toBe('');
      expect(desk.writes()).toEqual([]);
    },
  );

  test.each([
    { entry: 'Make admin', theirs: { role: 'admin' as const }, says: 'Bob is an admin already.' },
    { entry: 'Hide GitHub links', theirs: { internalTeam: false }, says: 'Bob sees no GitHub links already.' },
    { entry: 'Lock out', theirs: { disabled: true }, says: 'Bob is locked out already.' },
  ])('says that somebody else did it first ($entry), with nothing to undo', async ({ entry, theirs, says }) => {
    const desk = await open();
    desk.state.people = desk.state.people.map((person) =>
      person.id === 'u-bobmeyer' ? { ...person, ...theirs } : person,
    );

    await choose('Bob Meyer', entry);
    if (entry !== 'Hide GitHub links') await answer(entry).click();

    await barSays(says);
    expect(barButton('Undo').query()).toBeNull();
    expect(desk.writes()).toEqual([]);
  });

  test('takes nothing back that somebody else has taken back already', async () => {
    const desk = await open();
    await choose('Bob Meyer', 'Hide GitHub links');
    await barSays('Bob sees no GitHub links now.');
    desk.state.people = desk.state.people.map((person) =>
      person.id === 'u-bobmeyer' ? { ...person, internalTeam: true } : person,
    );

    await barButton('Undo').click();

    await barSays('Undone.');
    await expect.element(row('Bob Meyer')).not.toHaveTextContent('Sees no GitHub links.');
    expect(writes(desk)).toHaveLength(1);
  });

  test('keeps 1 admin when 2 admins take the role from each other', async () => {
    const desk = await open();
    desk.state.people = desk.state.people.map((person) =>
      person.id === 'u-alice' ? { ...person, role: 'member' } : person,
    );

    await choose('Farah Khan', 'Make member');
    await answer('Make member').click();

    await barSays('Not saved. 1 admin has to stay.');
    await expect.element(row('Farah Khan')).toHaveTextContent('Admin.');
    await expect.element(row('Alice Admin')).toHaveTextContent('You.');
  });
});

describe('Settings › People, inviting somebody', () => {
  test('opens a sentence with the login, the role and the links, ready to type', async () => {
    await open();

    await testId('invite-open').click();

    await expect.element(login()).toHaveFocus();
    await expect.element(login()).toHaveAccessibleName('GitHub login');
    await expect.element(login()).toHaveAccessibleDescription('Everybody sees every project.');
    await expect.element(testId('invite-sentence')).toHaveTextContent('can sign in as a member, with GitHub links.');
    expect(testId('invite-open').query()).toBeNull();
  });

  test('invites a member with GitHub links, and says to send them the address', async () => {
    const desk = await open();

    await invite(' @Octo-Cat ');

    await expect.element(question('Octo-Cat can sign in now, as a member. Send them the address.')).toBeVisible();
    await expect.element(answer('Copy address')).toHaveFocus();
    await expect.element(row('Octo-Cat')).toHaveTextContent('Invited');
    expect(testId('invite-form').query()).toBeNull();
    expect(writes(desk)).toEqual([
      ['POST', '/api/users', { githubLogin: 'Octo-Cat', role: 'member', internalTeam: true }],
    ]);
    await answer('Copy address').click();
    await expect.poll(barText).toMatch(/Copied\.|Not copied\./);
  });

  test('gives the focus back to Invite person when the question is left', async () => {
    await open();

    await invite('octo');
    await expect.element(answer('Copy address')).toHaveFocus();
    await userEvent.keyboard('{Escape}');

    await expect.element(testId('invite-open')).toHaveFocus();
  });

  test('invites an admin from outside, without GitHub links', async () => {
    const desk = await open();
    await testId('invite-open').click();
    await login().fill('octo');

    await roleWord().click();
    await expect.element(choice('an admin')).toHaveAccessibleDescription('Also changes settings and people');
    await choice('an admin').click();
    await linksWord().click();
    await expect.element(choice('without GitHub links')).toHaveAccessibleDescription('For people from outside');
    await choice('without GitHub links').click();

    await expect.element(testId('invite-sentence')).toHaveTextContent('can sign in as an admin, without GitHub links.');
    await send().click();
    await expect.element(question('octo can sign in now, as an admin. Send them the address.')).toBeVisible();
    expect(writes(desk)).toEqual([['POST', '/api/users', { githubLogin: 'octo', role: 'admin', internalTeam: false }]]);
    await expect.element(row('octo')).toHaveTextContent('Admin. Sees no GitHub links.');
  });

  test('asks what Make admin asks before an invitation makes a member an admin', async () => {
    const desk = await open();
    await testId('invite-open').click();
    await login().fill('bobmeyer');
    await roleWord().click();
    await choice('an admin').click();

    await send().click();

    await expect.element(question('Bob can then change every setting, and people.')).toBeVisible();
    await expect.element(answer('Leave it')).toHaveFocus();
    await answer('Leave it').click();
    expect(desk.writes()).toEqual([]);
    await expect.element(login()).toHaveValue('bobmeyer');

    await send().click();
    await answer('Make admin').click();

    await barSays('Bob is an admin now.');
    await expect.element(row('Bob Meyer')).toHaveTextContent('Admin.');
    expect(writes(desk)).toEqual([
      ['POST', '/api/users', { githubLogin: 'bobmeyer', role: 'admin', internalTeam: true }],
      ['PATCH', '/api/users/u-bobmeyer', { role: 'admin' }],
    ]);
  });

  test('makes somebody who was never here an admin with the invitation', async () => {
    const desk = await open();
    await testId('invite-open').click();
    await login().fill('emil');
    await roleWord().click();
    await choice('an admin').click();
    await send().click();
    await answer('Make admin').click();

    await expect.element(question('emil can sign in now, as an admin. Send them the address.')).toBeVisible();
    expect(writes(desk)).toEqual([['POST', '/api/users', { githubLogin: 'emil', role: 'admin', internalTeam: true }]]);
  });

  test('says of a member who has been here only that they are here, and leaves their row', async () => {
    const desk = await open();
    const before = await row('Bob Meyer').element().textContent;

    await invite('bobmeyer');

    await barSays('Bob Meyer is here already.');
    await expect.element(barButton('Copy address')).not.toBeInTheDocument();
    expect(row('Bob Meyer').element().textContent).toBe(before);
    expect(writes(desk)).toEqual([
      ['POST', '/api/users', { githubLogin: 'bobmeyer', role: 'member', internalTeam: true }],
    ]);
  });

  test('says of somebody who came by invitation and has been here only that they are here', async () => {
    const desk = await open({ people: [...everybody(), gina()] });

    await invite('gina');

    await barSays('Gina Park is here already.');
    expect(testId('invite-form').query()).toBeNull();
    expect(writes(desk)).toEqual([['POST', '/api/users', { githubLogin: 'gina', role: 'member', internalTeam: true }]]);
  });

  test('asks about the role of somebody who came by invitation and has been here, as for others', async () => {
    const desk = await open({ people: [...everybody(), gina()] });
    await testId('invite-open').click();
    await login().fill('gina');
    await roleWord().click();
    await choice('an admin').click();

    await send().click();

    await expect.element(question('Gina can then change every setting, and people.')).toBeVisible();
    expect(desk.writes()).toEqual([]);
    await answer('Make admin').click();
    await barSays('Gina is an admin now.');
    await expect.element(row('Gina Park')).toHaveTextContent('Admin.');
    expect(writes(desk)).toEqual([
      ['POST', '/api/users', { githubLogin: 'gina', role: 'admin', internalTeam: true }],
      ['PATCH', '/api/users/u-gina', { role: 'admin' }],
    ]);
  });

  test('takes the Make admin question back when another login is typed', async () => {
    const desk = await open();
    await testId('invite-open').click();
    await login().fill('bobmeyer');
    await roleWord().click();
    await choice('an admin').click();
    await send().click();
    await expect.element(question('Bob can then change every setting, and people.')).toBeVisible();

    await login().fill('newperson');

    await expect.poll(barText).toBe('');
    expect(desk.writes()).toEqual([]);
  });

  test('says when somebody was here before as an admin, and offers to make them a member', async () => {
    const desk = await open();

    await invite('farah');

    await expect.element(question('Farah Khan was here before and is still an admin.')).toBeVisible();
    await expect.element(answer('Leave it')).toHaveFocus();
    await answer('Make member').click();
    await barSays('Farah is a member now.');
    expect(writes(desk).map(([method, path]) => `${method} ${path}`)).toEqual([
      'POST /api/users',
      'PATCH /api/users/u-farah',
    ]);
  });

  test.each([
    { name: 'nothing', typed: '  ', says: 'Whom? Enter a GitHub login.', sent: 0 },
    {
      name: 'no login',
      typed: 'two--hyphens',
      says: 'Not a GitHub login. It has letters, digits and single hyphens.',
      sent: 0,
    },
    { name: 'too long', typed: 'a'.repeat(40), says: 'A GitHub login has at most 39 characters.', sent: 0 },
    { name: 'oneself', typed: 'Alice', says: 'This is you.', sent: 0 },
    { name: 'invited and not here yet', typed: 'carol', says: 'carol is invited already.', sent: 1 },
    { name: 'removed', typed: 'tomr', says: 'tomr was removed for good. The login cannot come back.', sent: 1 },
    {
      name: 'locked out',
      typed: 'dana',
      says: 'Dana Cruz is locked out. Let them in again below.',
      sent: 1,
    },
    { name: 'invited and locked out', typed: 'hugo', says: 'hugo is locked out. Let them in again below.', sent: 1 },
  ])('refuses $name at the field', async ({ typed, says, sent }) => {
    const hugo = personOf('hugo', { invitedAt: ago(9 * DAY), disabled: true });
    const desk = await open({ people: [...everybody(), gina(), hugo], removedLogins: ['tomr'] });

    await invite(typed);

    await expect.element(login()).toHaveAttribute('aria-invalid', 'true');
    await expect.element(login()).toHaveAccessibleDescription(expect.stringContaining(says));
    await expect.element(login()).toHaveFocus();
    await expect.element(login()).toHaveValue(typed);
    expect(desk.writes()).toHaveLength(sent);
    await login().fill(`${typed}x`);
    await expect.element(login()).not.toHaveAttribute('aria-invalid', 'true');
  });

  test.each([
    { name: 'a failing desk', down: false, says: 'Not invited. The desk made a mistake. Try again.' },
    { name: 'a desk that does not answer', down: true, says: 'Not invited. The desk does not answer.' },
  ])('says beside the button what $name did, and keeps the login', async ({ down, says }) => {
    const desk = await open();
    if (down) desk.down('POST /api/users');
    else desk.override('POST /api/users', 500, { error: 'internal' });

    await invite('octo');

    await expect.element(testId('invite-problem')).toHaveTextContent(says);
    await expect.element(login()).toHaveValue('octo');
    await expect.element(send()).toBeEnabled();
    expect(login().element().getAttribute('aria-invalid')).toBeNull();
  });

  test('keeps the login when the session has ended', async () => {
    const desk = await open();
    desk.override('POST /api/users', 401, { error: 'unauthenticated' });

    await invite('octo');

    await expect.element(testId('session-ended-notice')).toBeVisible();
    await expect.element(login()).toHaveValue('octo');
  });

  test('says in the bar that nobody was invited when the desk refuses after the reader left', async () => {
    const desk = await open();
    const release = desk.hold('POST /api/users');
    await invite('octo');
    await page.getByRole('link', { name: 'Projects', exact: true }).click();
    await answer('Leave').click();
    await expect.poll(desk.path).toBe('/settings/projects');
    await expect.poll(() => testId('people-list').query()).toBeNull();
    desk.override('POST /api/users', 409, { error: 'login_taken' });

    release();

    await barSays('Invitation not saved on People. octo was removed for good.');
  });

  test('cannot be sent twice while it is on its way', async () => {
    const desk = await open();
    desk.hang('POST /api/users');

    await invite('octo');
    await expect.element(send()).toHaveAttribute('aria-busy', 'true');
    await login().click();
    await userEvent.keyboard('{Enter}');

    expect(desk.writes()).toHaveLength(1);
  });

  test('is left with Cancel, and the focus goes back to Invite person', async () => {
    await open();
    await testId('invite-open').click();
    await login().fill('octo');

    await page.getByRole('button', { name: 'Cancel' }).click();

    await expect.element(testId('invite-open')).toHaveFocus();
    expect(testId('invite-form').query()).toBeNull();
  });

  test('asks before leaving a typed login behind', async () => {
    const desk = await open();
    await testId('invite-open').click();
    await login().fill('octo');

    await page.getByRole('link', { name: 'Projects', exact: true }).click();
    await expect.element(question('Leave without saving?')).toBeVisible();
    await answer('Stay').click();
    await expect.element(login()).toHaveValue('octo');
    await page.getByRole('link', { name: 'Projects', exact: true }).click();
    await answer('Leave').click();

    await expect.poll(desk.path).toBe('/settings/projects');
    expect(desk.writes()).toEqual([]);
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

    await tabTo(testId('invite-open'));
    await userEvent.keyboard('{Enter}');
    await expect.element(login()).toHaveFocus();
    await userEvent.keyboard('octo');
    await userEvent.tab();
    await expect.element(roleWord()).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.element(choice('a member')).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(choice('an admin')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.element(roleWord()).toHaveTextContent('an admin');
    await tabTo(send());
    await userEvent.keyboard('{Enter}');

    await expect.element(answer('Copy address')).toHaveFocus();
    expect(writes(desk).map(([, , body]) => body)).toEqual([
      { githubLogin: 'octo', role: 'admin', internalTeam: true },
    ]);
  });
});

describe('Settings › People, for members', () => {
  test('says that settings are for admins and shows no people', async () => {
    await openSettings(PATH, { role: 'member' });

    await expect.element(testId('settings-forbidden')).toHaveTextContent('Settings are for admins.');
    expect(testId('people-list').query()).toBeNull();
  });
});

describe('Settings › People, at every width', () => {
  const LONG = 'Alexandra-Maximiliana Featherstonehaugh-Worthington';
  const long = () => [
    alice(),
    personOf('alexandra-maximiliana-featherstonehaugh', {
      displayName: LONG,
      lastClientAt: ago(3 * DAY),
      lastClientName: 'ContinuousIntegrationTokenOfTheDeploymentPipelineForTheWholeCompany',
      lastBrowserAt: ago(3 * DAY),
      internalTeam: false,
    }),
    ...everybody().slice(0, 4),
  ];

  test.each([390, 820, 1440])('has no axe finding and no sideways scroll at %i px, open or not', async (width) => {
    await page.viewport(width, 900);
    await openSettings(PATH, { people: long() });
    await expect.element(testId('people-list')).toBeVisible();
    await inBothModes();
    await settled();
    expect(sideways()).toEqual([]);

    await testId('invite-open').click();
    await login().fill('two--hyphens');
    await send().click();
    await expect.element(login()).toHaveAttribute('aria-invalid', 'true');
    await inBothModes();
    expect(sideways()).toEqual([]);

    await more(LONG).click();
    await expect.element(page.getByRole('menu')).toBeVisible();
    for (const mode of MODES) {
      applyTheme(mode);
      expect(await findingsWithin(page.getByRole('menu').element()), mode).toEqual([]);
    }
    expect(sideways()).toEqual([]);
  });
});
