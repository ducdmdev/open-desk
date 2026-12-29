import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import desk from './fixtures/desk.json';
import { openPages, type PagesDesk, projectOf } from './pages-desk.tsx';
import { KIOSK, openSettings, SHOP } from './settings-desk.tsx';
import { barButton, barSays } from './settings-desk-parts.ts';
import { moveRows } from './settings-releases-desk.ts';

const testId = (id: string) => page.getByTestId(id);
const button = (name: string) => page.getByRole('button', { name, exact: true });
const comment = () => page.getByRole('textbox', { name: 'Write a comment', exact: true });
const field = (label: string) => page.getByRole('textbox', { name: label, exact: true });
const question = () => page.getByRole('alertdialog');
const ring = () => {
  const bar = document.querySelector('[data-bar-body]');
  return bar === null ? null : getComputedStyle(bar).outlineStyle;
};

const CLINIC = [projectOf('DESK', 'Default', 'healthcare-de')];
const kiosk = { ...KIOSK, repos: [{ repo: 'acme/shop', issues: 'labelled' as const }], issueLabels: ['kiosk'] };
const shop = { ...SHOP, repos: [{ repo: 'acme/shop', issues: 'all' as const }] };
const MOVE = 'POST /api/projects/KIOSK/move-matching';
const recorded = desk.signedIn['/api/ticket-templates'].body;

const shot = () => new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' });

function pasteInto(element: Element, file: File): void {
  const data = new DataTransfer();
  data.items.add(file);
  element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
}

const sentFiles = (fake: PagesDesk) => [...fake.uploads, ...fake.written('POST', '/api/tickets')];

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

describe('a question that comes while somebody types', () => {
  test('leaves the focus in the comment box, so space and Enter are typed and nothing is sent', async () => {
    const fake = await openPages('/tickets/DESK-1', { confirmationRequired: true });
    await comment().fill('Here is the screen');
    await expect.element(testId('attachment-file')).toBeInTheDocument();
    pasteInto(comment().element(), shot());
    await barSays('show patient data?');

    await userEvent.keyboard(' look at it{Enter}');

    await expect.element(comment()).toHaveFocus();
    await expect.element(comment()).toHaveValue('Here is the screen look at it\n');
    await expect.element(question()).toBeVisible();
    expect(fake.uploads).toEqual([]);
    await userEvent.tab();
    await expect.element(question()).toHaveFocus();
    await userEvent.tab();
    await expect.element(barButton('No, add it')).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.element(testId('upload-line')).toHaveTextContent('Not confirmed.');
    expect(fake.uploads).toEqual([]);
  });

  test('keeps a pasted file unsent when Tab goes on from the title and the next sentence is typed', async () => {
    const fake = await openPages('/board', { projects: CLINIC, templates: recorded });
    await testId('new-ticket-button').click();
    await field('Title').fill('Login');
    pasteInto(field('Title').element(), shot());
    await barSays('show patient data?');
    expect(ring()).toBe('none');

    await userEvent.tab();
    await userEvent.keyboard('The page is white{Enter}');

    await expect.element(question()).toHaveFocus();
    await expect.element(question()).toHaveAccessibleName(/^Does screenshot .+ show patient data\?$/);
    expect(ring()).toBe('solid');
    await expect.element(field('Title')).toHaveValue('Login');
    expect(sentFiles(fake)).toEqual([]);
    await userEvent.tab();
    await expect.element(barButton('No, add it')).toHaveFocus();
    expect(sentFiles(fake)).toEqual([]);
  });

  test('goes back to the field with Shift+Tab, where typing goes on', async () => {
    const fake = await openPages('/board', { projects: CLINIC, templates: recorded });
    await testId('new-ticket-button').click();
    await field('Title').fill('Login');
    pasteInto(field('Title').element(), shot());
    await barSays('show patient data?');
    await userEvent.tab();
    await expect.element(question()).toHaveFocus();

    await userEvent.tab({ shift: true });

    await expect.element(field('Title')).toHaveFocus();
    await userEvent.keyboard('{End} page');
    await expect.element(field('Title')).toHaveValue('Login page');
    await userEvent.tab();
    await expect.element(question()).toHaveFocus();
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => question().query()).toBeNull();
    await expect.element(field('Title')).toHaveFocus();
    expect(sentFiles(fake)).toEqual([]);
  });

  test('keeps its answers out of reach when another file comes while it has the focus', async () => {
    const fake = await openPages('/tickets/DESK-1', { confirmationRequired: true });
    await comment().fill('Here');
    await expect.element(testId('attachment-file')).toBeInTheDocument();
    pasteInto(comment().element(), shot());
    await barSays('show patient data?');
    await userEvent.tab();
    await expect.element(question()).toHaveFocus();

    pasteInto(document.body, shot());
    await expect.element(testId('upload-line')).toHaveTextContent('Not confirmed.');
    await userEvent.keyboard(' {Enter}');

    await expect.element(question()).toBeVisible();
    expect(document.activeElement?.closest('[data-bar-region] button') ?? null).toBeNull();
    expect(fake.uploads).toEqual([]);
  });

  test.each([
    ['the title', 'Title', ' space{Enter}'],
    ['a text of the bug', 'Current situation', ' space{Enter}'],
    ['the steps', 'Steps to reproduce', ' space{Enter}'],
    ['what was expected', 'Expected result', ' space{Enter}'],
    ['the component under More', 'Component', ' space{Enter}'],
    ['the labels under More', 'Labels', ' space{Enter}'],
  ])('leaves the focus in %s of a new ticket, and files and sends nothing', async (_what, label, keys) => {
    const fake = await openPages('/board', { projects: CLINIC, templates: recorded });
    await testId('new-ticket-button').click();
    await field('Title').fill('Login');
    await field('Current situation').fill('The button stays grey.');
    await field('Steps to reproduce').fill('1. open the page');
    await field('Expected result').fill('The page opens.');
    await button('More').click();
    await field(label).fill('Here');
    pasteInto(field(label).element(), shot());
    await barSays('show patient data?');

    await userEvent.keyboard(keys);

    await expect.element(field(label)).toHaveFocus();
    expect((field(label).element() as HTMLInputElement).value.startsWith('Here space')).toBe(true);
    await expect.element(question()).toBeVisible();
    expect(sentFiles(fake)).toEqual([]);
    await userEvent.tab();
    await userEvent.keyboard('The page is white{Enter}');
    await expect.element(question()).toHaveFocus();
    expect(sentFiles(fake)).toEqual([]);
    await userEvent.tab();
    await expect.element(barButton('No, add it')).toHaveFocus();
    expect(sentFiles(fake)).toEqual([]);
  });

  test('that would close tickets leaves the reader in the next field, and moves nothing', async () => {
    const settings = await openSettings('/settings/projects/KIOSK/repositories', {
      projects: [shop, kiosk],
      matching: { rows: moveRows(2) },
    });
    await button('2 tickets of Online shop belong here').click();
    const answer = settings.hold(MOVE);
    await testId('move-run').click();
    await testId('repository-open').click();
    await testId('repository-input').fill('acme/web');
    settings.override(MOVE, 409, { error: 'closes_tickets', count: 1, tickets: ['SHOP-1'] });
    answer();
    await expect.element(question()).toHaveTextContent('closes on arrival');

    await userEvent.keyboard('-app ');

    await expect.element(testId('repository-input')).toHaveFocus();
    await expect.element(testId('repository-input')).toHaveValue('acme/web-app ');
    await userEvent.tab();
    await userEvent.keyboard('The page is white {Enter}');
    await expect.element(question()).toHaveFocus();
    await userEvent.tab();
    await expect.element(barButton('Move and close')).toHaveFocus();
    expect(settings.writes().map((call) => call.body)).not.toContainEqual(
      expect.objectContaining({ closeTickets: true }),
    );
  });
});
