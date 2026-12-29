import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { settled } from './axe-checks.ts';
import desk from './fixtures/desk.json';
import { openPages, type PagesDesk, projectOf, ticketOf } from './pages-desk.tsx';
import { barSays, barText } from './settings-desk-parts.ts';

const testId = (id: string) => page.getByTestId(id);
const dialog = () => testId('new-ticket-dialog');
const title = () => page.getByRole('textbox', { name: 'Title' });
const answer = (label: string) => page.getByRole('textbox', { name: label, exact: true });
const button = (name: string) => page.getByRole('button', { name, exact: true });
const chips = () => testId('new-ticket-files');

const recorded = desk.signedIn['/api/ticket-templates'].body;
const PROJECTS = [projectOf('DESK', 'Back office'), projectOf('SHOP', 'Online shop')];
const CLINIC = [projectOf('DESK', 'Default', 'healthcare-de')];
const DRAFT = 'desk.draft.u-alice.new';

async function openDialog(options: Parameters<typeof openPages>[1] = {}, path = '/board'): Promise<PagesDesk> {
  const fake = await openPages(path, options);
  await testId('new-ticket-button').click();
  await expect.element(title()).toBeVisible();
  return fake;
}

async function closeDialog(): Promise<void> {
  await userEvent.keyboard('{Escape}');
  await expect.poll(() => dialog().query()).toBeNull();
}

function note(name: string, size = 7): File {
  return new File(['#'.repeat(size)], name, { type: 'text/markdown' });
}

async function attach(files: File[]): Promise<void> {
  await userEvent.upload(testId('new-ticket-file'), files);
}

async function fillBug(): Promise<void> {
  await title().fill('Login');
  await answer('Current situation').fill('The button stays grey.');
  await answer('Steps to reproduce').fill('1. open the page');
  await answer('Expected result').fill('The page opens.');
}

function carrying(file: File): DataTransfer {
  const data = new DataTransfer();
  data.items.add(file);
  return data;
}

function drag(target: Element, type: 'dragenter' | 'dragleave' | 'drop', data: DataTransfer): void {
  target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }));
}

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

describe('New ticket when the questions cannot be loaded', () => {
  test('stays with its button and its key, says so in the dialog and offers to try again', async () => {
    const fake = await openPages('/board', { fail: new Set(['templates']) });
    await expect.element(testId('new-ticket-button')).toBeVisible();

    await userEvent.keyboard('c');

    await expect.element(dialog()).toHaveTextContent('The questions could not be loaded.');
    fake.state.fail.clear();
    await button('Try again').click();
    await expect.element(title()).toHaveFocus();
    await expect.element(answer('Current situation')).toBeVisible();
  });

  test('shows grey lines while they load, and loads them again when opened after a failure', async () => {
    const fake = await openPages('/board', { hang: new Set(['templates']) });
    await testId('new-ticket-button').click();
    await expect.element(testId('new-ticket-waiting')).toBeVisible();
    expect(testId('new-ticket-waiting').element().querySelector('[aria-busy="true"]')).not.toBeNull();
    fake.state.fail.add('templates');
    fake.release();
    await expect.element(dialog()).toHaveTextContent('The questions could not be loaded.');
    await closeDialog();
    fake.state.fail.clear();

    await testId('new-ticket-button').click();

    await expect.element(answer('Current situation')).toBeVisible();
  });
});

describe('the ticket page when the questions cannot be loaded', () => {
  test('brings the sections with its next refresh', async () => {
    const fake = await openPages('/tickets/DESK-1', {
      tickets: [ticketOf(1, 'ready', 'Login fails', { type: 'bug', summary: 'The button stays grey.' })],
      fail: new Set(['templates']),
    });
    await expect.element(testId('typed-sections-error')).toBeVisible();
    fake.state.fail.clear();

    window.dispatchEvent(new Event('focus'));

    await expect.poll(() => testId('typed-sections-error').query()).toBeNull();
    await expect.element(testId('story')).toHaveTextContent('The button stays grey.');
  });
});

describe('a refusal under More', () => {
  test('is still to be seen when the dialog opens again', async () => {
    const fake = await openDialog();
    await fillBug();
    await button('More').click();
    await answer('Labels').fill('password=Tr0ub4dor');
    await button('More').click();
    fake.state.refuse.add('patch');
    await testId('new-ticket-submit').click();
    await expect.element(answer('Labels')).toHaveAccessibleDescription(/password/);
    await closeDialog();

    await testId('new-ticket-button').click();

    await expect.element(answer('Labels')).toHaveAccessibleDescription(/password/);
  });
});

describe('a text that is too long', () => {
  test.each([
    ['desktop', 1440, 900],
    ['a phone', 390, 844],
  ])('grows its field to 2 fifths of the dialog, and the refusal comes into view on %s', async (_name, w, h) => {
    await page.viewport(w, h);
    const fake = await openDialog();
    await fillBug();
    const log = Array.from({ length: 120 }, (_, at) => `log line ${at} of the export`).join('\n');
    await answer('Steps to reproduce').fill(log + 'x'.repeat(4_200 - log.length));
    await settled();
    const room = dialog().element().getBoundingClientRect().height;
    const field = answer('Steps to reproduce').element();
    expect(field.getBoundingClientRect().height).toBeLessThanOrEqual(room * 0.4 + 1);

    await testId('new-ticket-body').element().scrollTo(0, 0);
    await testId('new-ticket-submit').click();

    await expect.element(answer('Steps to reproduce')).toHaveFocus();
    const said = page.getByText('At most 4,000 characters. This has 4,200.');
    await expect.element(said).toBeVisible();
    const view = testId('new-ticket-body').element().getBoundingClientRect();
    await expect.poll(() => said.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(view.bottom + 1);
    expect(said.element().getBoundingClientRect().top).toBeGreaterThanOrEqual(view.top);
    expect(fake.written('POST', '/api/tickets')).toEqual([]);
  });
});

describe('the bar above the foot of a dialog', () => {
  test.each([
    [800, 900],
    [1024, 768],
    [1440, 900],
  ])('leaves File ticket in reach at %i by %i while a question stands', async (width, height) => {
    await page.viewport(width, height);
    await openDialog({ projects: CLINIC });
    await fillBug();

    await attach([note('dot.png.md')]);

    await barSays('Does dot.png.md show patient data?');
    await settled();
    const bar = () => document.querySelector('[data-bar-body]')?.getBoundingClientRect();
    const submit = () => testId('new-ticket-submit').element().getBoundingClientRect();
    await expect.poll(() => bar()?.bottom ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(submit().top);
    expect(bar()?.top).toBeGreaterThanOrEqual(0);
  });

  test('stands below a dialog it does not reach, and above the foot once the dialog grows to it', async () => {
    await page.viewport(1440, 1050);
    await openDialog({ projects: CLINIC });
    await attach([note('dot.png.md')]);
    await barSays('Does dot.png.md show patient data?');
    await settled();
    const bar = () => document.querySelector('[data-bar-body]')?.getBoundingClientRect();
    const submit = () => testId('new-ticket-submit').element();
    const dialog = () => submit().closest('[role="dialog"]')?.getBoundingClientRect().bottom ?? 0;
    const foot = () => submit().getBoundingClientRect().top;
    await expect.poll(() => (bar()?.top ?? 0) - dialog()).toBeGreaterThan(0);
    const before = foot();

    await button('More').click();

    await expect.poll(foot).toBeGreaterThan(before + 20);
    await expect.poll(() => foot() - (bar()?.bottom ?? 0)).toBeGreaterThanOrEqual(0);
    await expect.poll(() => foot() - (bar()?.bottom ?? 0)).toBeLessThan(40);
  });
});

describe('the bar on a phone', () => {
  test('stands above the dialog, so that File ticket stays in reach', async () => {
    await page.viewport(390, 844);
    await openDialog();

    await attach([new File(['x'], 'b.txt', { type: 'text/plain' })]);
    await barSays('1 file refused.');
    await settled();

    const bar = document.querySelector('[data-bar-body]')?.getBoundingClientRect();
    expect(bar?.bottom).toBeLessThan(testId('new-ticket-submit').element().getBoundingClientRect().top);
  });
});

describe('files in the dialog', () => {
  test('are checked at once, stand in one list with why, and the bar only counts', async () => {
    const fake = await openDialog({ templates: { ...recorded, attachments: { maxBytes: 100, perTicket: 20 } } });
    await fillBug();
    const lying = new File(['just words'], 'lying.png', { type: 'image/png' });

    await attach([note('a.md'), note('big.md', 101), lying]);

    await expect.element(chips()).toHaveTextContent('big.md was not added. Too large: 101 B.');
    await expect
      .element(chips())
      .toHaveTextContent('lying.png was not added. The content does not match the file name.');
    await barSays('1 file added, 2 refused.');
    expect(barText()).not.toContain('big.md');
    await button('Remove lying.png').click();
    await testId('new-ticket-submit').click();
    await barSays('is filed, without big.md.');
    expect(fake.uploads.map((file) => file.name)).toEqual(['a.md']);
  });

  test('say the limits of the desk on the paperclip', async () => {
    await openDialog({ templates: { ...recorded, attachments: { maxBytes: 10_485_760, perTicket: 20 } } });

    await expect.element(button('Attach files')).toHaveAttribute('title', 'Up to 10 MB each, 20 on a ticket.');
  });

  test('are no longer offered once the desk stores none, without loading the page anew', async () => {
    const fake = await openDialog();
    await expect.element(button('Attach files')).toBeVisible();
    await closeDialog();
    fake.state.templates = { ...recorded, attachments: null };

    await testId('new-ticket-button').click();

    await expect.element(title()).toBeVisible();
    await expect.poll(() => button('Attach files').query()).toBeNull();
  });

  test('are not taken where the desk stores none: no paperclip, no paste, no drop', async () => {
    await openDialog({ templates: { ...recorded, attachments: null } });
    expect(button('Attach files').query()).toBeNull();
    const data = carrying(note('a.md'));

    drag(dialog().element(), 'dragenter', data);
    expect(testId('new-ticket-drop').query()).toBeNull();
    drag(dialog().element(), 'drop', data);
    const paste = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data });
    title().element().dispatchEvent(paste);

    await barSays('This desk stores no files.');
    expect(chips().query()).toBeNull();
  });

  test('dragged over it show where to drop them', async () => {
    await openDialog();
    const data = carrying(note('a.md'));

    drag(title().element(), 'dragenter', data);
    await expect.element(testId('new-ticket-drop')).toHaveTextContent('Drop it to add it to the new ticket');
    drag(title().element(), 'dragleave', data);
    await expect.poll(() => testId('new-ticket-drop').query()).toBeNull();
    drag(title().element(), 'dragenter', data);
    drag(title().element(), 'drop', data);

    await expect.element(chips()).toHaveTextContent('a.md');
    expect(testId('new-ticket-drop').query()).toBeNull();
  });

  test('of a project with patient data are asked about, and filing first asks again with the answer in reach', async () => {
    const fake = await openDialog({ projects: CLINIC });
    await fillBug();
    await attach([note('dot.png.md')]);
    await barSays('Does dot.png.md show patient data?');

    await testId('new-ticket-submit').click();

    await expect.element(button('No, add it')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await barSays('is filed.');
    expect(fake.uploads.map((file) => file.name)).toEqual(['dot.png.md']);
  });

  test('of several are asked about together', async () => {
    await openDialog({ projects: CLINIC });

    await attach([note('a.md'), note('b.md')]);

    await barSays('Do these files show patient data?');
  });
});

describe('a draft that no longer fits', () => {
  function keep(fields: Record<string, unknown>): void {
    const draft = { type: 'bug', title: 'Kept', texts: {}, environments: [], severity: null, labels: '' };
    window.localStorage.setItem(DRAFT, JSON.stringify({ ...draft, project: 'SHOP', assignees: [], ...fields }));
  }

  test('takes the project of the page when its own is gone, and says so', async () => {
    keep({ project: 'ZAP' });

    await openDialog({ projects: PROJECTS }, '/board?project=SHOP');

    await expect.element(testId('new-ticket-moved')).toHaveTextContent('ZAP is gone. This goes to Online shop.');
    await expect.element(page.getByRole('button', { name: 'Online shop, change the project' })).toBeVisible();
  });

  test('starts over in the project of the page', async () => {
    keep({ project: 'DESK' });

    await openDialog({ projects: PROJECTS }, '/board?project=SHOP');
    await expect.element(page.getByRole('button', { name: 'Back office, change the project' })).toBeVisible();
    await button('Start over').click();

    await expect.element(page.getByRole('button', { name: 'Online shop, change the project' })).toBeVisible();
  });

  test('takes out whoever is locked out, by name', async () => {
    keep({ project: 'DESK', assignees: ['u-bob'] });
    const people = [
      { id: 'u-alice', handle: 'alice', displayName: 'Alice Novak' },
      { id: 'u-bob', handle: 'bob', displayName: 'Bob Miller', lockedOut: true },
    ];

    await openDialog({ people });

    await expect.element(testId('new-ticket-error')).toHaveTextContent('Bob is locked out.');
    await expect.element(button('Unassigned, change who is on it')).toBeVisible();
    await button('Unassigned, change who is on it').click();
    await expect.element(page.getByRole('menuitemcheckbox', { name: 'You' })).toBeVisible();
    expect(page.getByRole('menuitemcheckbox', { name: 'Bob Miller' }).query()).toBeNull();
  });

  test('is told so when somebody is locked out while it is filed', async () => {
    const fake = await openDialog();
    await fillBug();
    await button('Unassigned, change who is on it').click();
    await page.getByRole('menuitemcheckbox', { name: 'Bob Miller' }).click();
    await userEvent.keyboard('{Escape}');
    fake.state.people = [
      { id: 'u-alice', handle: 'alice', displayName: 'Alice Novak' },
      { id: 'u-bob', handle: 'bob', displayName: 'Bob Miller', lockedOut: true },
    ];
    fake.state.creation = {
      status: 422,
      body: { error: 'assignee_invalid', problems: [{ reason: 'unknown', index: 0 }] },
    };

    await testId('new-ticket-submit').click();

    await expect.element(testId('new-ticket-error')).toHaveTextContent('Not filed. Bob is locked out.');
    await expect.element(button('Unassigned, change who is on it')).toBeVisible();
    await expect.element(title()).toHaveValue('Login');
  });
});
