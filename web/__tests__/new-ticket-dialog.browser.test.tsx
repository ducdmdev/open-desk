import { TICKET_TYPES } from '@web/api.ts';
import { MODES } from '@web/theme/neutrals.ts';
import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { cleanup } from 'vitest-browser-react';
import { findings, settled, sideways } from './axe-checks.ts';
import { BROKEN, breakCall } from './dialog-parts.ts';
import desk from './fixtures/desk.json';
import { openPages, type PagesDesk, projectOf } from './pages-desk.tsx';
import { barSays } from './settings-desk-parts.ts';

const testId = (id: string) => page.getByTestId(id);
const dialog = () => testId('new-ticket-dialog');
const title = () => page.getByRole('textbox', { name: 'Title' });
const answer = (label: string) => page.getByRole('textbox', { name: label, exact: true });
const word = (text: string, what: string) => page.getByRole('button', { name: `${text}, change ${what}` });
const typeWord = () => page.getByRole('button', { name: /, change the type$/ });
const submit = () => testId('new-ticket-submit');
const button = (name: string) => page.getByRole('button', { name, exact: true });
const question = (name: string) => page.getByRole('alertdialog', { name });
const bar = () => document.querySelector('[data-bar-region]')?.textContent ?? '';
const chips = () => testId('new-ticket-files');
const DRAFT = 'desk.draft.u-alice.new';

const recorded = desk.signedIn['/api/ticket-templates'].body;
const PROJECTS = [projectOf('DESK', 'Default'), projectOf('SHOP', 'Storefront')];
const CLINIC = [projectOf('DESK', 'Default', 'healthcare-de')];

async function openDialog(options: Parameters<typeof openPages>[1] = {}, path = '/board') {
  const fake = await openPages(path, options);
  await testId('new-ticket-button').click();
  await expect.element(title()).toBeVisible();
  return fake;
}

async function reopen(): Promise<void> {
  await testId('new-ticket-button').click();
  await expect.element(title()).toBeVisible();
}

async function closeDialog(): Promise<void> {
  await userEvent.keyboard('{Escape}');
  await expect.poll(() => dialog().query()).toBeNull();
}

async function chooseType(label: string): Promise<void> {
  await typeWord().click();
  await page.getByRole('menuitemradio', { name: label }).click();
  await expect.element(word(label, 'the type')).toBeVisible();
}

async function fillTask(name: string): Promise<void> {
  await chooseType('Task');
  await title().fill(name);
  await answer('What to do').fill('Write what changed.');
  await answer('Definition of done').fill('Each change is named.');
}

async function fillBug(name: string): Promise<void> {
  await title().fill(name);
  await answer('Current situation').fill('The button stays grey.');
  await answer('Steps to reproduce').fill('1. open the page');
  await answer('Expected result').fill('The page opens.');
}

function note(name: string, size = 7): File {
  return new File(['#'.repeat(size)], name, { type: 'text/markdown' });
}

async function attach(files: File[]): Promise<void> {
  await userEvent.upload(testId('new-ticket-file'), files);
}

function drop(target: Element, file: File): void {
  const data = new DataTransfer();
  data.items.add(file);
  target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: data }));
  target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data }));
}

function sent(fake: PagesDesk, name: string): unknown[] {
  return fake
    .written('POST', '/api/tickets')
    .map((body) => Object.entries(body ?? {}).find(([key]) => key === name)?.[1]);
}

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('the dialog of a new ticket', () => {
  test('starts in the title, and asks the questions of a bug as the desk sends them', async () => {
    await openDialog();

    await expect.element(title()).toHaveFocus();
    await expect.element(page.getByRole('dialog', { name: 'New ticket' })).toBeVisible();
    await expect.element(word('Bug', 'the type')).toBeVisible();
    await expect.element(word('Unassigned', 'who is on it')).toBeVisible();
    await expect.element(word('no severity', 'the severity')).toBeVisible();
    expect(testId('input-project').query()).toBeNull();
    for (const [label, placeholder] of [
      ['Current situation', 'What do you see, and where?'],
      ['Steps to reproduce', '1. Open the page\n2. Press the button'],
      ['Expected result', 'What did you expect to see?'],
    ]) {
      await expect.element(answer(label ?? '')).toHaveAttribute('placeholder', placeholder ?? '');
      await expect.element(answer(label ?? '')).toHaveAttribute('aria-required', 'true');
    }
    const order = [
      typeWord(),
      title(),
      answer('Current situation'),
      answer('Expected result'),
      button('More'),
      submit(),
    ];
    const elements = order.map((locator) => locator.element());
    for (const [index, element] of elements.entries()) {
      const next = elements[index + 1];
      if (next === undefined) continue;
      expect(element.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING, `item ${index}`).toBeTruthy();
    }
    expect(page.getByRole('textbox', { name: /priority/i }).query()).toBeNull();
    expect(document.body.textContent).not.toContain('Priority');
  });

  test('takes the project of the switcher, says it as a word and lets another be chosen', async () => {
    const fake = await openPages('/board', { projects: PROJECTS });
    await testId('project-switcher').click();
    await testId('project-entry-SHOP').click();
    await reopen();

    await expect.element(word('Storefront', 'the project')).toBeVisible();
    await testId('input-project').click();
    expect(testId('project-entry-all').query()).toBeNull();
    await testId('input-project-list').getByTestId('project-entry-DESK').click();
    await expect.element(word('Default', 'the project')).toBeVisible();
    await fillTask('Write the release notes');
    await submit().click();

    await expect.poll(() => sent(fake, 'project')).toEqual(['DESK']);
  });

  test('opens anew after it broke once, with what was typed', async () => {
    await openDialog();
    await title().fill('Login');
    await closeDialog();
    const repair = breakCall(TICKET_TYPES, 'find');
    try {
      await testId('new-ticket-button').click();
      await barSays(BROKEN);
    } finally {
      repair();
    }

    await reopen();

    await expect.element(title()).toHaveValue('Login');
  });

  test('opens from the empty board too', async () => {
    await openPages('/board', { tickets: [] });

    await testId('file-ticket').click();

    await expect.element(title()).toHaveFocus();
  });

  test('keeps the button in view while the questions scroll', async () => {
    await page.viewport(1440, 560);
    await openDialog();
    const body = testId('new-ticket-body').element();

    expect(body.scrollHeight).toBeGreaterThan(body.clientHeight);
    body.scrollTop = body.scrollHeight;
    expect(submit().element().getBoundingClientRect().bottom).toBeLessThanOrEqual(560);
  });

  test('keeps the button above a keyboard that covers the page, as on an iPhone', async () => {
    await page.viewport(390, 844);
    await openDialog();
    const view = window.visualViewport;
    if (view === null) throw new Error('no visual viewport');
    const height = () => Math.round(dialog().element().getBoundingClientRect().height);
    try {
      Object.defineProperty(view, 'height', { configurable: true, get: () => 480 });
      view.dispatchEvent(new Event('resize'));

      await expect.poll(height).toBe(480);
      expect(submit().element().getBoundingClientRect().bottom).toBeLessThanOrEqual(480);
    } finally {
      Reflect.deleteProperty(view, 'height');
      view.dispatchEvent(new Event('resize'));
    }
    await expect.poll(height).toBe(844);
  });

  test('fills a phone, with the button in view', async () => {
    await page.viewport(390, 844);
    await openDialog();
    await settled();

    const box = dialog().element().getBoundingClientRect();
    expect([box.left, box.top, box.width, box.height]).toEqual([0, 0, 390, 844]);
    expect(submit().element().getBoundingClientRect().bottom).toBeLessThanOrEqual(844);
    expect(sideways()).toEqual([]);
  });
});

describe('the three types', () => {
  test.each(recorded.templates)('$label asks its own questions and sends their answers', async (template) => {
    const fake = await openDialog();
    await chooseType(template.label);
    await title().fill('Export the list');
    const questions = template.sections.filter((section) => section.input === 'text');
    for (const section of questions) {
      await expect.element(answer(section.label)).toHaveAttribute('placeholder', section.placeholder);
      await answer(section.label).fill(`About ${section.field}`);
    }
    await submit().click();

    await expect
      .poll(() => fake.written('POST', '/api/tickets'))
      .toEqual([
        {
          type: template.type,
          title: 'Export the list',
          project: 'DESK',
          ...Object.fromEntries(questions.map((section) => [section.field, `About ${section.field}`])),
        },
      ]);
  });

  test('a question a template adds later is asked and sent', async () => {
    const templates = recorded.templates.map((template) =>
      template.type !== 'task'
        ? template
        : {
            ...template,
            sections: [
              ...template.sections,
              {
                id: 'way_back',
                field: 'reproduction',
                label: 'Way back',
                required: true,
                input: 'text',
                help: '',
                placeholder: 'How to undo it',
              },
            ],
          },
    );
    const fake = await openDialog({ templates: { ...recorded, templates } });
    await fillTask('Move the cron job');
    await submit().click();

    await expect.element(answer('Way back')).toHaveFocus();
    await expect.element(answer('Way back')).toHaveAccessibleDescription('Fill this in.');
    await answer('Way back').fill('Revert the change.');
    await submit().click();

    await expect.poll(() => sent(fake, 'reproduction')).toEqual(['Revert the change.']);
  });

  test('a change of type keeps what was typed, and names what stays behind', async () => {
    const fake = await openDialog();
    await title().fill('Export');
    await answer('Current situation').fill('Nothing is exported.');
    await answer('Steps to reproduce').fill('1. press it');
    await word('no severity', 'the severity').click();
    await page.getByRole('menuitemradio', { name: /^S2/ }).click();
    await chooseType('Feature');

    await expect.element(answer('Problem or need')).toHaveValue('Nothing is exported.');
    await expect.element(title()).toHaveValue('Export');
    await expect
      .element(testId('kept-sections'))
      .toHaveTextContent('Steps to reproduce and Severity stay here, but do not go along.');
    expect(page.getByRole('button', { name: /, change the severity$/ }).query()).toBeNull();
    await chooseType('Bug');

    await expect.element(answer('Steps to reproduce')).toHaveValue('1. press it');
    await expect.element(word('S2', 'the severity')).toBeVisible();
    await expect.element(testId('kept-sections')).toHaveTextContent('');
    await answer('Expected result').fill('A file.');
    await submit().click();

    await expect.poll(() => sent(fake, 'severity')).toEqual(['S2']);
  });
});

describe('who and how bad', () => {
  test('nobody is assigned unless chosen, and the list stays open to choose several', async () => {
    const fake = await openDialog();
    await fillBug('Login');
    await word('Unassigned', 'who is on it').click();
    await page.getByRole('menuitemcheckbox', { name: 'Bob Miller' }).click();
    await page.getByRole('menuitemcheckbox', { name: 'You' }).click();
    await userEvent.keyboard('{Escape}');

    await expect.element(word('You and Bob', 'who is on it')).toBeVisible();
    await submit().click();

    await expect.poll(() => sent(fake, 'assignees')).toEqual([['id:u-bob', 'id:u-alice']]);
  });

  test('More holds where it happens, the component and labels, and says in short what is in it', async () => {
    const fake = await openDialog();
    await fillBug('Login');
    await button('More').click();
    await page.getByRole('checkbox', { name: 'Production' }).click();
    await page.getByRole('checkbox', { name: 'Dev' }).click();
    await answer('Component').fill('login');
    await answer('Labels').fill('ui, urgent');
    await button('More').click();

    await expect.element(page.getByText('on Dev and Production, login and ui, urgent')).toBeVisible();
    await submit().click();

    await expect
      .poll(() => fake.written('POST', '/api/tickets'))
      .toMatchObject([{ environments: ['dev', 'production'], component: 'login', labels: ['ui', 'urgent'] }]);
  });

  test('a project without environments has no ticks for them, and a task none', async () => {
    await openDialog({ projects: PROJECTS }, '/board?project=SHOP');
    await button('More').click();

    await expect.element(answer('Component')).toBeVisible();
    expect(page.getByRole('group', { name: 'Where it happens' }).query()).toBeNull();
    await testId('input-project').click();
    await testId('input-project-list').getByTestId('project-entry-DESK').click();
    await expect.element(page.getByRole('group', { name: 'Where it happens' })).toBeVisible();
    await chooseType('Task');

    expect(page.getByRole('group', { name: 'Where it happens' }).query()).toBeNull();
    await expect.element(answer('Component')).toBeVisible();
  });
});

describe('keeping what was typed', () => {
  test.each([
    ['Escape', () => userEvent.keyboard('{Escape}')],
    ['the cross', () => button('Close, your text stays').click()],
    ['a click outside', () => userEvent.click(document.body, { position: { x: 5, y: 5 } })],
  ])('closing with %s asks nothing and has it again', async (_how, leave) => {
    await openDialog();
    await title().fill('Half a title');
    await answer('Current situation').fill('Half a sentence');

    await leave();

    await expect.poll(() => dialog().query()).toBeNull();
    expect(page.getByRole('alertdialog').query()).toBeNull();
    await reopen();
    await expect.element(title()).toHaveValue('Half a title');
    await expect.element(answer('Current situation')).toHaveValue('Half a sentence');
  });

  test('starts over, and brings it back', async () => {
    await openDialog();
    expect(button('Start over').query()).toBeNull();
    await title().fill('Half a title');
    await attach([note('a.md')]);
    await button('Start over').click();

    await expect.element(title()).toHaveValue('');
    expect(chips().query()).toBeNull();
    await closeDialog();
    await reopen();
    await button('Bring it back').click();

    await expect.element(title()).toHaveValue('Half a title');
    await expect.element(chips()).toHaveTextContent('a.md');
    await expect.element(button('Start over')).toBeVisible();
  });

  test('is there again after a reload, for its own project', async () => {
    await openPages('/board', { projects: PROJECTS });
    await testId('project-switcher').click();
    await testId('project-entry-SHOP').click();
    await reopen();
    await title().fill('Cart total');
    await chooseType('Task');
    await cleanup();

    await openPages('/board?project=DESK', { projects: PROJECTS });
    await reopen();

    await expect.element(title()).toHaveValue('Cart total');
    await expect.element(word('Task', 'the type')).toBeVisible();
    await expect.element(word('Storefront', 'the project')).toBeVisible();
  });

  test('follows the project of the page while nothing is written', async () => {
    const fake = await openDialog({ projects: PROJECTS }, '/board?project=SHOP');
    await expect.element(word('Storefront', 'the project')).toBeVisible();
    await closeDialog();
    await fake.go('/board?project=DESK');
    await reopen();

    await expect.element(word('Default', 'the project')).toBeVisible();
  });

  test('is one for the browser, and a tab that only looks does not overwrite it', async () => {
    const other = (name: string) =>
      window.localStorage.setItem(
        DRAFT,
        JSON.stringify({
          type: 'bug',
          project: 'DESK',
          title: name,
          texts: {},
          environments: [],
          severity: null,
          labels: '',
          assignees: [],
        }),
      );
    other('Written in another tab');
    await openDialog();
    await expect.element(title()).toHaveValue('Written in another tab');
    other('Written there since');
    await closeDialog();

    expect(window.localStorage.getItem(DRAFT)).toContain('Written there since');
    await reopen();
    await expect.element(title()).toHaveValue('Written there since');
  });

  test('is gone once the ticket is filed', async () => {
    const fake = await openDialog();
    await fillBug('Login');
    await submit().click();
    await expect.poll(fake.path).toBe('/tickets/DESK-902');

    await reopen();

    await expect.element(title()).toHaveValue('');
    await expect.element(word('Bug', 'the type')).toBeVisible();
    expect(button('Start over').query()).toBeNull();
    expect(window.localStorage.getItem(DRAFT)).toBeNull();
  });

  test('signing out asks while it is kept, and then forgets it', async () => {
    const fake = await openDialog();
    await title().fill('Half a title');
    await closeDialog();
    const asked = question('What you typed is not sent. Leave?');

    await button('Your account').click();
    await button('Sign out').click();
    await asked.getByRole('button', { name: 'Stay', exact: true }).click();
    expect(window.localStorage.getItem(DRAFT)).toContain('Half a title');
    expect(fake.written('POST', '/api/auth/logout')).toEqual([]);

    await button('Your account').click();
    await button('Sign out').click();
    await asked.getByRole('button', { name: 'Leave', exact: true }).click();

    await expect.element(testId('login-signed-out')).toBeVisible();
    expect(window.localStorage.getItem(DRAFT)).toBeNull();
  });
});

describe('mistakes', () => {
  test('stand at their fields, and the first one gets the focus', async () => {
    const fake = await openDialog();
    await submit().click();

    await expect.element(title()).toHaveFocus();
    await expect.element(title()).toHaveAccessibleDescription('It needs a title.');
    for (const label of ['Current situation', 'Steps to reproduce', 'Expected result']) {
      await expect.element(answer(label)).toHaveAttribute('aria-invalid', 'true');
      await expect.element(answer(label)).toHaveAccessibleDescription('Fill this in.');
    }
    expect(fake.written('POST', '/api/tickets')).toEqual([]);

    await title().fill('Login');
    await expect.element(title()).not.toHaveAttribute('aria-invalid');
    await submit().click();
    await expect.element(answer('Current situation')).toHaveFocus();
  });

  test('under More open it', async () => {
    await openDialog();
    await fillBug('Login');
    await button('More').click();
    await answer('Labels').fill('x'.repeat(65));
    await button('More').click();
    await submit().click();

    await expect.element(answer('Labels')).toHaveFocus();
    await expect
      .element(answer('Labels'))
      .toHaveAccessibleDescription('A label has at most 64 characters. This has 65.');
  });

  test.each([
    ['bug', 'Title'],
    ['bug', 'Current situation'],
    ['bug', 'Steps to reproduce'],
    ['bug', 'Expected result'],
    ['bug', 'Component'],
    ['bug', 'Labels'],
    ['feature', 'Problem or need'],
    ['feature', 'Desired outcome'],
    ['feature', 'Acceptance criteria'],
    ['task', 'What to do'],
    ['task', 'Definition of done'],
  ])('a secret in a %s, field %s, is refused there, and what was typed stays', async (type, label) => {
    await openDialog({ refuse: new Set(['patch']) });
    if (type !== 'bug') await chooseType(type === 'task' ? 'Task' : 'Feature');
    const template = recorded.templates.find((found) => found.type === type);
    await title().fill('Login');
    for (const section of template?.sections ?? []) {
      if (section.input === 'text') await answer(section.label).fill('Write what changed.');
    }
    if (label === 'Component' || label === 'Labels') await button('More').click();
    await answer(label).fill('password=Tr0ub4dor');
    if (label === 'Component' || label === 'Labels') await button('More').click();
    await submit().click();

    await expect.element(answer(label)).toHaveFocus();
    await expect.element(answer(label)).toHaveAccessibleDescription(/This looks like a password or key\./);
    await expect.element(answer(label)).toHaveValue('password=Tr0ub4dor');
  });

  test.each([
    ['healthcare-de', 'email', /e-mail address/],
    ['healthcare-de', 'proper_noun', /look like names/],
    ['standard', 'iban', /This looks like a bank number\./],
    ['standard', 'card', /This looks like a card number\./],
    ['off', 'secret', /This looks like a password or key\./],
  ])(
    'a refusal for personal data under %s names what the project does not want to see',
    async (privacy, rule, says) => {
      await openDialog({
        projects: [projectOf('DESK', 'Default', privacy)],
        creation: { status: 422, body: { error: 'text_refused', fields: [{ field: 'summary', rule, hint: '' }] } },
      });
      await fillBug('Login');
      await submit().click();

      await expect.element(answer('Current situation')).toHaveAccessibleDescription(says);
      await expect.element(answer('Current situation')).toHaveFocus();
      await expect.element(answer('Current situation')).toHaveValue('The button stays grey.');
      expect(testId('new-ticket-error').query()).toBeNull();
      expect(window.localStorage.getItem(DRAFT)).toBeNull();
    },
  );

  test('a project with patient data warns in the head, others say nothing', async () => {
    await openDialog({ projects: CLINIC });

    await expect.element(testId('new-ticket-notice')).toHaveTextContent('No patient data. Use test data.');
    await expect.element(title()).toHaveAccessibleDescription(/without names/);
    await closeDialog();
    await cleanup();
    await openDialog({ projects: [projectOf('DESK', 'Default', 'standard')] });

    expect(testId('new-ticket-notice').query()).toBeNull();
    await expect.element(title()).toHaveAccessibleDescription('');
  });

  test('a server that is away is said under the button, and Try again files it', async () => {
    const fake = await openDialog({ creation: 'offline' });
    await fillBug('Login');
    await submit().click();

    await expect.element(testId('new-ticket-error')).toHaveTextContent('Not filed. The desk does not answer.');
    await expect.element(title()).toHaveValue('Login');
    fake.state.creation = null;
    await testId('new-ticket-error').getByRole('button', { name: 'Try again' }).click();

    await expect.poll(fake.path).toBe('/tickets/DESK-902');
  });

  test('a session that ended is said under the button, and nothing is lost', async () => {
    await openDialog({ ended: true, watched: true });
    await fillBug('Login');
    await submit().click();

    const over = page.getByRole('dialog', { name: 'Nothing was sent' });
    await expect.element(over).toBeVisible();
    await over.getByRole('button', { name: 'Back to the page' }).click();
    await expect.poll(() => over.query()).toBeNull();
    await expect.element(dialog()).toBeVisible();
    await expect.element(testId('new-ticket-error')).toHaveTextContent('Not filed. You are signed out.');
    await expect.element(testId('new-ticket-error').getByTestId('sign-in-again')).toHaveAttribute('target', '_blank');
    await expect.element(answer('Current situation')).toHaveValue('The button stays grey.');
    expect(window.localStorage.getItem(DRAFT)).toContain('Login');
  });

  test('what was said about the session goes once it is back, and what was typed stays', async () => {
    const fake = await openDialog({ ended: true, watched: true });
    await fillBug('Login');
    await submit().click();
    await page
      .getByRole('dialog', { name: 'Nothing was sent' })
      .getByRole('button', { name: 'Back to the page' })
      .click();
    await expect.element(testId('new-ticket-error')).toHaveTextContent('Not filed. You are signed out.');

    fake.state.ended = false;
    window.dispatchEvent(new Event('focus'));

    await expect.poll(() => testId('new-ticket-error').query()).toBeNull();
    await expect.element(title()).toHaveValue('Login');
  });

  test.each([
    [{ status: 409, body: { error: 'no_initial_status' } }, 'no first status. Ask an admin.'],
    [{ status: 503, body: { error: 'desk_tickets_unavailable' } }, 'takes no tickets by hand now.'],
    [{ status: 400, body: { error: 'unknown_project' } }, 'That project is gone.'],
    [
      { status: 400, body: { error: 'assignee_invalid', problems: [{ reason: 'unknown', index: 0 }] } },
      'Somebody you chose is gone or locked out. Choose again.',
    ],
  ])('a ticket the desk does not take says why under the button: %j', async (creation, says) => {
    await openDialog({ creation, projects: PROJECTS });
    await fillBug('Login');
    await submit().click();

    await expect.element(testId('new-ticket-error')).toHaveTextContent(says);
    await expect.element(title()).toHaveValue('Login');
  });
});

describe('an answer that arrives after the reader has moved on', () => {
  test('files the ticket, says so and leaves the reader where they went', async () => {
    const fake = await openDialog();
    await fillTask('Write the release notes');
    fake.state.hang.add('create');
    await submit().click();
    await expect.poll(() => fake.written('POST', '/api/tickets').length).toBe(1);

    await fake.go('/archive');
    await expect.element(testId('archive-total')).toBeVisible();
    fake.release();

    await expect.poll(bar).toContain('DESK-902 is filed.');
    await expect.poll(() => dialog().query()).toBeNull();
    expect(fake.path()).toContain('/archive');
  });
});

describe('files', () => {
  test('are chips that can be taken out, and go up once the ticket exists', async () => {
    const fake = await openDialog();
    await fillTask('Write the release notes');
    await attach([note('a.md'), note('b.md')]);
    await expect.element(chips()).toHaveTextContent('b.md');
    await button('Remove a.md').click();
    await submit().click();

    await expect.poll(fake.path).toBe('/tickets/DESK-902');
    expect(fake.uploads.map((file) => file.name)).toEqual(['b.md']);
    await expect.poll(bar).toContain('DESK-902 is filed.');
    expect(window.localStorage.getItem(DRAFT)).toBeNull();
  });

  test('leave the focus at the next chip when one is taken out, then at the paperclip', async () => {
    await openDialog();
    await attach([note('a.md'), note('b.md')]);
    await expect.element(chips()).toHaveTextContent('b.md');
    button('Remove a.md').element().focus();

    await userEvent.keyboard('{Enter}');

    await expect.element(button('Remove b.md')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.element(dialog().getByRole('button', { name: 'Attach files' })).toHaveFocus();
  });

  test('of a kind the desk refuses are named and left out', async () => {
    await openDialog();
    await attach([new File(['MZ'], 'setup.exe', { type: 'application/x-msdownload' }), note('a.md'), note('e.md', 0)]);

    await expect.poll(bar).toContain('1 file added, 2 refused.');
    await expect.element(chips()).toHaveTextContent('setup.exe was not added. Only PNG');
    await expect.element(chips()).toHaveTextContent('e.md was not added. The file is empty.');
    await expect.element(chips()).toHaveTextContent('a.md');
  });

  test('one of three that fails is named on the new ticket, with Try again', async () => {
    const fake = await openDialog({ failUploads: new Set(['b.md']) });
    await fillTask('Write the release notes');
    await attach([note('a.md'), note('b.md'), note('c.md')]);
    await submit().click();

    await expect.poll(fake.path).toBe('/tickets/DESK-902');
    await expect.poll(bar).toContain('DESK-902 is filed, without b.md.');
    const lines = testId('upload-line');
    await expect.element(lines).toHaveTextContent('b.md was not added.');
    expect(fake.uploads.map((file) => file.name)).toEqual(['a.md', 'c.md']);
    fake.state.failUploads.clear();
    await lines.getByRole('button', { name: 'Try again' }).click();

    await expect.poll(() => fake.uploads.map((file) => file.name)).toEqual(['a.md', 'c.md', 'b.md']);
    await expect.poll(() => lines.query()).toBeNull();
  });

  test('that are too large, or one too many, are refused when they are added', async () => {
    const fake = await openDialog({ templates: { ...recorded, attachments: { maxBytes: 1_000_000, perTicket: 2 } } });
    await fillTask('Write the release notes');
    await attach([note('big.md', 2_000_000), note('a.md')]);

    await expect.poll(bar).toContain('1 file added, 1 refused.');
    await expect.element(chips()).toHaveTextContent('big.md was not added. Too large: 1.9 MB. The limit is 977 KB');
    await expect.element(chips()).toHaveTextContent('a.md');

    await attach([note('b.md'), note('c.md')]);
    await expect.element(chips()).toHaveTextContent('c.md was not added. A ticket holds at most 2 files.');
    await expect.element(chips()).toHaveTextContent('b.md');
    await button('Remove big.md').click();
    await button('Remove c.md').click();
    await submit().click();

    await expect.poll(fake.path).toBe('/tickets/DESK-902');
    await expect.poll(() => fake.uploads.map((file) => file.name)).toEqual(['a.md', 'b.md']);
  });

  test('are not offered on a desk that stores none, and a dropped one says why it stays out', async () => {
    await openDialog({ templates: { ...recorded, attachments: null } });

    expect(button('Attach files').query()).toBeNull();
    expect(testId('new-ticket-file').query()).toBeNull();
    drop(title().element(), note('dropped.md'));

    await expect.poll(bar).toContain('This desk stores no files.');
    expect(chips().query()).toBeNull();
  });

  test('are dropped on the dialog, on the page behind it and pasted as screenshots', async () => {
    const fake = await openDialog({}, '/tickets/DESK-1');
    drop(title().element(), note('dropped.md'));
    await expect.element(chips()).toHaveTextContent('dropped.md');
    const overlay = document.querySelector('.bg-scrim');
    if (overlay === null) throw new Error('no cover behind the dialog');
    drop(overlay, note('beside.md'));
    await expect.element(chips()).toHaveTextContent('beside.md');
    drop(document.body, note('page.md'));
    await expect.element(chips()).toHaveTextContent('page.md');
    const pasted = new DataTransfer();
    pasted.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' }));
    title()
      .element()
      .dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: pasted }));

    await expect.element(chips()).toHaveTextContent(/screenshot \d{4}-/);
    expect(testId('drop-target').query()).toBeNull();
    expect(testId('upload-line').query()).toBeNull();
    expect(fake.uploads).toEqual([]);
    await closeDialog();
    drop(document.body, note('after.md'));
    await expect.poll(() => fake.uploads.map((file) => file.name)).toEqual(['after.md']);
  });

  test('of a project with patient data are asked about once for all, and again for new ones', async () => {
    const fake = await openDialog({ projects: CLINIC });
    await fillTask('Write the release notes');
    await attach([note('a.md'), note('b.md')]);
    const asked = question('Do these files show patient data?');
    await expect.element(asked).toBeVisible();
    await expect.element(answer('Definition of done')).toHaveFocus();
    await userEvent.tab();
    await expect.element(asked).toHaveFocus();
    await userEvent.tab();
    await expect.element(asked.getByRole('button', { name: 'No, add them' })).toHaveFocus();
    expect(fake.uploads).toEqual([]);
    await asked.getByRole('button', { name: 'No, add them' }).click();
    await expect.element(chips()).toHaveTextContent('b.md');

    await attach([note('c.md')]);
    await question('Does c.md show patient data?').getByRole('button', { name: 'Leave it out' }).click();
    await expect.element(chips()).not.toHaveTextContent('c.md');
    await submit().click();

    await expect.poll(() => fake.uploads).toHaveLength(2);
  });

  test('whose question was left unanswered are asked about again, not lost', async () => {
    const fake = await openDialog({ projects: CLINIC });
    await fillTask('Write the release notes');
    await attach([note('a.md')]);
    await expect.element(question('Does a.md show patient data?')).toBeVisible();
    await attach([new File(['MZ'], 'setup.exe', { type: 'application/x-msdownload' })]);
    await expect.element(chips()).toHaveTextContent('setup.exe was not added.');
    await expect.element(question('Does a.md show patient data?')).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.poll(bar).toContain('1 file refused.');
    await submit().click();

    const asked = question('Does a.md show patient data?');
    await expect.element(asked).toBeVisible();
    expect(fake.written('POST', '/api/tickets')).toEqual([]);
    await asked.getByRole('button', { name: 'No, add it' }).click();

    await expect.poll(fake.path).toBe('/tickets/DESK-902');
    expect(fake.uploads.map((file) => file.name)).toEqual(['a.md']);
  });

  test('added before the project asks are asked about when the ticket is filed', async () => {
    const fake = await openDialog(
      { projects: [projectOf('DESK', 'Default'), projectOf('CARE', 'Care', 'healthcare-de')] },
      '/board?project=DESK',
    );
    await fillTask('Write the release notes');
    await attach([note('a.md')]);
    await testId('input-project').click();
    await testId('input-project-list').getByTestId('project-entry-CARE').click();
    await submit().click();

    const asked = question('Does a.md show patient data?');
    await expect.element(asked).toBeVisible();
    expect(fake.written('POST', '/api/tickets')).toEqual([]);
    await asked.getByRole('button', { name: 'No, add it' }).click();

    await expect.poll(fake.path).toBe('/tickets/DESK-902');
    expect(fake.uploads.map((file) => file.name)).toEqual(['a.md']);
  });
});

describe('with the keyboard alone', () => {
  test('a ticket is filed, and the menus give the focus back', async () => {
    const fake = await openPages('/board');
    await expect.element(testId('board')).toBeVisible();
    await expect
      .poll(async () => {
        await userEvent.keyboard('c');
        return dialog().query() !== null;
      })
      .toBe(true);
    await expect.element(title()).toHaveFocus();
    await userEvent.keyboard('Login');
    await userEvent.tab({ shift: true });
    await userEvent.tab({ shift: true });
    await expect.element(word('Bug', 'the type')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard('{ArrowDown}');
    await userEvent.keyboard('{ArrowDown}');
    await userEvent.keyboard('{Enter}');

    await expect.element(word('Task', 'the type')).toHaveFocus();
    await userEvent.tab();
    await userEvent.tab();
    await userEvent.tab();
    await expect.element(answer('What to do')).toHaveFocus();
    await userEvent.keyboard('Say what changed');
    await userEvent.tab();
    await userEvent.keyboard('All named');
    await userEvent.keyboard('{Control>}{Enter}{/Control}');

    await expect.poll(fake.path).toBe('/tickets/DESK-902');
    expect(fake.written('POST', '/api/tickets')).toMatchObject([
      { type: 'task', title: 'Login', summary: 'Say what changed', acceptanceCriteria: 'All named' },
    ]);
  });
});

describe('the words with the keyboard', () => {
  test('a project is chosen, and Escape leaves its list without leaving the dialog', async () => {
    await openDialog({ projects: PROJECTS }, '/board?project=SHOP');
    await userEvent.tab({ shift: true });
    await userEvent.tab({ shift: true });
    await expect.element(word('Storefront', 'the project')).toHaveFocus();

    await userEvent.keyboard('{Enter}');
    await expect.element(testId('input-project-list')).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => testId('input-project-list').query()).toBeNull();
    await expect.element(word('Storefront', 'the project')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await userEvent.keyboard('{ArrowUp}');
    await userEvent.keyboard('{Enter}');

    await expect.element(word('Default', 'the project')).toHaveFocus();
    await expect.element(dialog()).toBeVisible();
  });
});

describe('no finding in the states of the dialog', () => {
  test.each([
    { width: 1440, height: 900 },
    { width: 390, height: 844 },
  ])('mistakes, More, chips and the warning at $width px, in both themes', async ({ width, height }) => {
    await page.viewport(width, height);
    await openDialog({ projects: [projectOf('DESK', 'Default', 'healthcare-de'), projectOf('SHOP', 'Storefront')] });
    await submit().click();
    await button('More').click();
    await attach([note('a-rather-long-name-of-a-screenshot-of-the-checkout-page.md')]);
    await question('Does a-rather-long-name-of-a-screenshot-of-the-checkout-page.md show patient data?')
      .getByRole('button', { name: 'No, add it' })
      .click();
    await expect.element(chips()).toBeVisible();
    await page.viewport(width, 2400);
    await settled();

    expect(sideways()).toEqual([]);
    for (const mode of MODES) {
      applyTheme(mode);
      expect(await findings(), mode).toEqual([]);
    }
  });
});

describe('Try again in the menu of people', () => {
  test('keeps the focus in the menu, where the people arrive', async () => {
    const fake = await openDialog({ fail: new Set(['desk-people']) });
    await word('Unassigned', 'who is on it').click();
    const again = page.getByRole('menuitem', { name: /The people could not be loaded/ });
    await expect.element(again).toBeVisible();
    fake.state.fail.clear();
    again.element().focus();

    await userEvent.keyboard('{Enter}');

    await expect.element(page.getByRole('menuitemcheckbox', { name: 'Bob Miller' })).toBeVisible();
    await expect.element(page.getByRole('menuitemcheckbox').first()).toHaveFocus();
  });
});
