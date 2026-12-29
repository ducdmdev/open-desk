import { Temporal } from 'temporal-polyfill';
import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { settled } from './axe-checks.ts';
import { changeOf, commentOf, errorTicket, openPages, ticketOf } from './pages-desk.tsx';
import { barSays } from './settings-desk-parts.ts';
import { openToday, PERSONS } from './today-desk.tsx';

const testId = (id: string) => page.getByTestId(id);
const button = (name: string) => page.getByRole('button', { name, exact: true });
const comment = () => page.getByRole('textbox', { name: 'Write a comment', exact: true });
const lines = () => testId('upload-line');
const line = (name: string) => lines().filter({ hasText: name });

const AT = '2026-11-25T07:00:00.000Z';

const attachment = (id: string, fileName: string, contentType: string) => ({
  id,
  fileName,
  contentType,
  sizeBytes: 400,
  createdAt: AT,
  uploadedBy: { userId: 'u-bob', handle: 'bob' },
});

const PDF = new TextEncoder().encode(
  [
    '%PDF-1.4',
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >> endobj',
    'trailer << /Root 1 0 R >>',
    '%%EOF',
  ].join('\n'),
);

const named = (name: string, type = 'text/markdown', body = '# note') => new File([body], name, { type });

async function choose(files: File[]): Promise<void> {
  await expect.element(testId('attachment-file')).toBeInTheDocument();
  await userEvent.upload(testId('attachment-file'), files);
}

function linesBreakAfter(element: Element): string[] {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  const breaks: string[] = [];
  let before = '';
  let top: number | null = null;
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node.textContent ?? '';
    for (let at = 0; at < text.length; at += 1) {
      range.setStart(node, at);
      range.setEnd(node, at + 1);
      const [box] = range.getClientRects();
      if (box === undefined) continue;
      if (top !== null && box.top > top + box.height / 2) breaks.push(before);
      top = box.top;
      before = text[at] ?? '';
    }
  }
  return breaks;
}

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

describe('files that were refused or did not make it', () => {
  test('stand each on its line with why, offer another try only where it helps, and the bar counts', async () => {
    const desk = await openPages('/tickets/DESK-1', {
      refusedUploads: { 'damaged.pdf': 'attachment_malformed' },
      failUploads: new Set(['slow.md']),
    });
    await choose([
      named('a.md'),
      named('b.md'),
      named('archive.zip', 'application/zip'),
      named('empty.png', 'image/png', ''),
      named('huge.md', 'text/markdown', 'x'.repeat(1_000_001)),
      named('lying.png', 'image/png', 'just words'),
      named('damaged.pdf', 'application/pdf', '%PDF-1.4 broken'),
      named('slow.md'),
    ]);

    await barSays('2 files added, 5 refused, 1 not added.');
    await expect.poll(() => lines().elements()).toHaveLength(6);
    for (const name of ['archive.zip', 'empty.png', 'huge.md', 'lying.png', 'damaged.pdf']) {
      await expect.element(line(name)).toHaveTextContent(`${name} was not added.`);
      expect(line(name).getByRole('button', { name: 'Try again' }).query()).toBeNull();
      await expect.element(line(name).getByRole('button', { name: `Remove ${name}` })).toBeVisible();
    }
    await expect.element(line('lying.png')).toHaveTextContent('The content does not match the file name.');
    await expect.element(line('slow.md')).toHaveTextContent('The desk made a mistake.');
    await expect.element(line('slow.md')).not.toHaveTextContent('Try again.');
    await button('Remove archive.zip').click();
    await expect.poll(() => lines().elements()).toHaveLength(5);
    desk.state.failUploads.clear();
    await line('slow.md').getByRole('button', { name: 'Try again' }).click();

    await barSays('slow.md added.');
    expect(desk.uploads.map((file) => file.name)).toEqual(['a.md', 'b.md', 'slow.md']);
  });

  test('the refused stand at once while the others wait for the patient question', async () => {
    const desk = await openPages('/tickets/DESK-1', { confirmationRequired: true });
    await choose([named('a.md'), named('archive.zip', 'application/zip')]);

    await barSays('Does a.md show patient data?');
    await expect.element(line('archive.zip')).toHaveTextContent('archive.zip was not added.');
    await button('Leave it out').click();

    await barSays('1 file refused.');
    await expect.element(line('archive.zip')).toBeVisible();
    expect(desk.uploads).toEqual([]);
  });

  test('a desk that says its limits says them beside the paperclip', async () => {
    await openPages('/tickets/DESK-1');

    await expect.element(testId('attach-files')).toHaveAttribute('title', 'Up to 977 KB each, 20 on a ticket.');
  });

  test('a pasted picture is named after the time of the reader', async () => {
    const desk = await openPages('/tickets/DESK-1');
    await expect.element(testId('attachment-file')).toBeInTheDocument();
    const data = new DataTransfer();
    data.items.add(new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' }));
    const before = Temporal.Now.plainDateTimeISO().subtract({ seconds: 2 });

    document.body.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));

    await expect.poll(() => desk.uploads).toHaveLength(1);
    const name = desk.uploads[0]?.name ?? '';
    const found = /^screenshot (\d{4}-\d{2}-\d{2}) (\d{2})\.(\d{2})\.(\d{2})\.png$/.exec(name);
    const at = Temporal.PlainDateTime.from(`${found?.[1]}T${found?.[2]}:${found?.[3]}:${found?.[4]}`);
    expect(Temporal.PlainDateTime.compare(at, before)).toBeGreaterThanOrEqual(0);
    expect(Temporal.PlainDateTime.compare(at, Temporal.Now.plainDateTimeISO())).toBeLessThanOrEqual(0);
  });
});

describe('files that wait for the patient question', () => {
  const asked = () => openPages('/tickets/DESK-1', { confirmationRequired: true });
  const question = () => page.getByRole('alertdialog');

  function asksBeforeClosing(): boolean {
    const event = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  }

  test('stay with the question while the desk has something else to say', async () => {
    const desk = await asked();
    desk.state.hang.add('upload');
    await choose([named('first.md')]);
    await button('No, add it').click();
    await choose([named('second.md')]);
    await barSays('Does second.md show patient data?');

    desk.release();
    await expect.poll(() => desk.uploads.map((file) => file.name)).toEqual(['first.md']);
    await expect.poll(() => lines().elements()).toHaveLength(0);
    await expect.element(question()).toHaveTextContent('Does second.md show patient data?');
    await button('No, add it').click();

    await barSays('second.md added.');
    expect(desk.uploads.map((file) => file.name)).toEqual(['first.md', 'second.md']);
  });

  test.each([
    ['Escape', () => userEvent.keyboard('{Escape}')],
    ['the close button', () => button('Close').click()],
  ])('stand as lines after %s, and Try again asks again', async (_way, close) => {
    const desk = await asked();
    await choose([named('scan.md'), named('note.md')]);
    await barSays('Do these files show patient data?');

    await close();

    await expect.poll(() => lines().elements()).toHaveLength(2);
    await expect.element(line('scan.md')).toHaveTextContent('scan.md was not added. Not confirmed.');
    await line('scan.md').getByRole('button', { name: 'Try again' }).click();
    await barSays('Does scan.md show patient data?');
    await expect.element(button('No, add it')).toHaveFocus();
    await button('No, add it').click();
    await barSays('scan.md added.');
    await expect.element(testId('attach-files')).toHaveFocus();
    await line('note.md').getByRole('button', { name: 'Try again' }).click();
    await button('Leave it out').click();

    await expect.poll(() => lines().elements()).toHaveLength(0);
    expect(desk.uploads.map((file) => file.name)).toEqual(['scan.md']);
  });

  test('leave the focus at the paperclip when the question is closed once more', async () => {
    await asked();
    await choose([named('scan.md')]);
    await barSays('Does scan.md show patient data?');
    await userEvent.keyboard('{Escape}');
    await line('scan.md').getByRole('button', { name: 'Try again' }).click();
    await expect.element(button('No, add it')).toHaveFocus();

    await userEvent.keyboard('{Escape}');

    await expect.element(line('scan.md')).toHaveTextContent('Not confirmed.');
    await expect.element(testId('attach-files')).toHaveFocus();
  });

  test('keep the reader on the page until they say so', async () => {
    const desk = await asked();
    await choose([named('scan.md')]);
    await barSays('Does scan.md show patient data?');
    expect(asksBeforeClosing()).toBe(true);

    await desk.go('/board');

    await expect.element(question()).toHaveTextContent('1 file is not added. Leave?');
    expect(desk.path()).toBe('/tickets/DESK-1');
    await button('Stay').click();
    await expect.element(line('scan.md')).toHaveTextContent('Not confirmed.');
    await line('scan.md').getByRole('button', { name: 'Try again' }).click();
    await barSays('Does scan.md show patient data?');
    await desk.go('/board');
    await expect.element(question()).toHaveTextContent('1 file is not added. Leave?');
    await button('Leave').click();

    await expect.element(testId('board')).toBeVisible();
    expect(desk.uploads).toEqual([]);
    expect(asksBeforeClosing()).toBe(false);
  });

  test('make signing out ask, also where nothing else is typed', async () => {
    const desk = await asked();
    await choose([named('scan.md')]);
    await barSays('Does scan.md show patient data?');

    await testId('user-menu').click();
    await testId('sign-out').click();

    await expect.element(question()).toHaveTextContent('1 file is not added. Leave?');
    await button('Stay').click();
    expect(desk.written('POST', '/api/auth/logout')).toEqual([]);
    await expect.element(line('scan.md')).toHaveTextContent('Not confirmed.');
    expect(asksBeforeClosing()).toBe(false);
  });
});

describe('the focus after a file is taken off a list', () => {
  const shots = {
    files: {
      'DESK-1': [attachment('a-8', 'first.png', 'image/png'), attachment('a-9', 'second.png', 'image/png')],
    },
  };
  const removal = (name: string) => line(name).getByRole('button', { name: `Remove ${name}` });
  const focused = () => document.activeElement;

  test('goes to the next failed upload, and at the end to the paperclip', async () => {
    await openPages('/tickets/DESK-1', { failUploads: new Set(['a.md', 'b.md']) });
    await choose([named('a.md'), named('b.md')]);
    await expect.element(removal('b.md')).toBeVisible();
    removal('a.md').element().focus();

    await userEvent.keyboard('{Enter}');

    await expect.element(removal('b.md')).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.element(testId('attach-files')).toHaveFocus();
  });

  test('stays on the line that is tried again', async () => {
    const desk = await openPages('/tickets/DESK-1', { failUploads: new Set(['a.md']) });
    await choose([named('a.md')]);
    await expect.element(line('a.md').getByRole('button', { name: 'Try again' })).toBeVisible();
    desk.state.hang.add('upload');
    line('a.md').getByRole('button', { name: 'Try again' }).element().focus();

    await userEvent.keyboard('{Enter}');

    await expect.element(line('a.md').getByRole('button', { name: 'Cancel a.md' })).toHaveFocus();
  });

  test('goes to the next file after one is removed for good, and at the end to the paperclip', async () => {
    await openPages('/tickets/DESK-1', shots);
    const remove = async (name: string) => {
      await button(`Open ${name}`).click();
      await testId('attachment-remove').click();
      await button('Remove it').click();
    };

    await remove('first.png');

    await expect.element(button('Open second.png')).toHaveFocus();
    await remove('second.png');
    await expect.element(testId('attach-files')).toHaveFocus();
    expect(focused()).not.toBe(document.body);
  });
});

describe('a question of the bar', () => {
  test('about a file takes the focus, and the focus comes back to the file', async () => {
    await openPages('/tickets/DESK-1', { files: { 'DESK-1': [attachment('a-9', 'shot.png', 'image/png')] } });
    await button('Open shot.png').click();
    await testId('attachment-remove').click();

    await expect.element(button('Keep it')).toHaveFocus();
    await userEvent.keyboard('{Enter}');

    await expect.element(button('Open shot.png')).toHaveFocus();
  });

  test('about a group takes the focus after the search closes', async () => {
    await openPages('/tickets/DESK-1', { tickets: [errorTicket(1), errorTicket(3)] });
    await testId('ticket-menu').click();
    await page.getByRole('menuitem', { name: 'Link to a ticket', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Same failure as…', exact: true }).click();
    await expect.element(testId('link-candidate-DESK-3')).toBeVisible();
    await userEvent.keyboard('{Enter}');

    await expect.element(button('Group them')).toHaveFocus();
    await button('Leave it').click();
    await expect.element(testId('ticket-menu')).toHaveFocus();
  });
});

describe('somebody who is locked out', () => {
  const people = [
    { id: 'u-alice', handle: 'alice', displayName: 'Alice Novak' },
    { id: 'u-bob', handle: 'bob', displayName: 'Bob Miller', lockedOut: true },
  ];
  const moved = { ...changeOf('h-1', 'status', 'backlog', 'ready'), via: 'mcp' };
  const tickets = () => [
    errorTicket(1, 'ready', {
      assignees: [
        { id: 'u-alice', handle: 'alice' },
        { id: 'u-bob', handle: 'bob' },
      ],
      comments: [commentOf('c-1', 'I had a look.')],
      history: [moved],
    }),
    ticketOf(2, 'backlog', 'Write the notes'),
  ];

  async function open() {
    return openPages('/tickets/DESK-1', {
      people,
      tickets: tickets(),
      beside: { 'DESK-1': { lockedOut: [{ id: 'u-bob', name: 'Bob Miller' }] } },
    });
  }

  test('keeps their name in the story, the panel and on the board', async () => {
    const desk = await open();

    await expect.element(testId('ticket-facts')).toHaveTextContent('You and Bob are on it. Bob is locked out.');
    await expect.element(testId('story')).toHaveTextContent("Bob's AI moved it to");
    await expect.element(testId('story')).toHaveTextContent('Bob Miller');
    expect(document.querySelector('[data-testid="story"] [title="Bob Miller"]')).not.toBeNull();
    await desk.go('/board');
    await expect.element(testId('board')).toHaveTextContent('Write the notes');
    await expect
      .poll(() => document.querySelector('[data-testid="card-faces"] [title]')?.getAttribute('title'))
      .toBe('You and Bob Miller');
  });

  test('is offered to nobody else, and stands marked where they are on the ticket', async () => {
    const desk = await open();
    await page.getByRole('button', { name: /, change who is on it$/ }).click();
    await expect.element(page.getByRole('menuitemcheckbox', { name: /^Bob Miller/ })).toHaveTextContent('Locked out');
    await userEvent.keyboard('{Escape}');

    await desk.go('/tickets/DESK-2');
    await page.getByRole('button', { name: /, change who is on it$/ }).click();

    await expect.element(page.getByRole('menuitemcheckbox', { name: 'You' })).toBeVisible();
    expect(page.getByRole('menuitemcheckbox', { name: /Bob/ }).query()).toBeNull();
  });

  test('is not offered to tell what they did, unless the address already names them', async () => {
    const away = [PERSONS.alice, { ...PERSONS.bob, lockedOut: true }, PERSONS.dana];
    const desk = await openToday('/today?project=all&show=news', { people: away });
    await button('everybody, change whose changes you see').click();
    await expect.element(page.getByRole('menuitemradio', { name: 'Dana' })).toBeVisible();
    expect(page.getByRole('menuitemradio', { name: 'Bob' }).query()).toBeNull();
    await userEvent.keyboard('{Escape}');

    await desk.go('/today?project=all&show=news&by=u-bob');

    await expect.element(button('Bob, change whose changes you see')).toBeVisible();
  });
});

describe('a change the desk could not save', () => {
  const rename = async () => {
    await testId('ticket-menu').click();
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    await testId('title-input').fill('Checkout fails for guests');
    await testId('save-title').click();
  };
  const write = async () => {
    await comment().fill('seen again');
    await testId('comment-submit').click();
  };
  const edit = async () => {
    await testId('comment-edit').click();
    await testId('comment-edit-input').fill('seen three times');
    await testId('comment-edit-save').click();
  };

  test.each([
    ['the desk does not answer', 'offline' as const, 'The desk does not answer.'],
    ['the desk made a mistake', 'fail' as const, 'The desk made a mistake. Try again.'],
  ])('says the same for the title and each comment when %s', async (_name, kind, said) => {
    const mine = commentOf('c-1', 'seen twice', 'u-alice');
    const desk = await openPages('/tickets/DESK-1', { tickets: [errorTicket(1, 'ready', { comments: [mine] })] });
    await expect.element(testId('comment-edit')).toBeVisible();
    desk.state[kind].add('patch');
    desk.state[kind].add('comment');

    await rename();
    await expect.element(testId('rename').getByRole('alert')).toHaveTextContent(said);
    await button('Cancel').click();
    await write();
    await expect.element(testId('comment-error')).toHaveTextContent(said);
    await edit();
    await expect.element(testId('comment-edit-error')).toHaveTextContent(said);
  });
});

describe('the ticket on a phone', () => {
  beforeEach(async () => {
    await page.viewport(390, 844);
  });

  test('keeps one left edge below the story', async () => {
    await openPages('/tickets/DESK-1');
    await expect.element(testId('story-now')).toBeVisible();
    await settled();
    const body = testId('story-title').first().element().getBoundingClientRect().left;

    await expect.poll(() => button('Details').element().getBoundingClientRect().left).toBeCloseTo(body, 0);
  });

  test('gives the title of a ticket to choose 2 lines', async () => {
    const long = 'deadlock detected while updating stock levels for the checkout of a basket';
    await openPages('/tickets/DESK-1', {
      tickets: [ticketOf(1, 'ready', 'Write the notes'), ticketOf(3, 'ready', long)],
    });
    await testId('ticket-menu').click();
    await page.getByRole('menuitem', { name: 'Link to a ticket', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Blocked by…', exact: true }).click();

    const title = page.getByText(long);
    await expect.element(title).toBeVisible();
    const lineHeight = Number.parseFloat(getComputedStyle(title.element()).lineHeight);
    expect(title.element().getBoundingClientRect().height).toBeGreaterThan(lineHeight * 1.5);
  });

  test('shows a page of a PDF twice as wide on a press, to be moved sideways', async () => {
    await openPages('/tickets/DESK-1', {
      files: { 'DESK-1': [attachment('a-7', 'invoices.pdf', 'application/pdf')] },
      contents: { 'a-7': PDF },
    });
    await page.getByRole('button', { name: 'invoices.pdf' }).click();
    const holder = () => testId('attachment-preview-sideways').element();
    const canvas = () => testId('attachment-preview-page').element();
    await expect.poll(() => canvas().getAttribute('width')).not.toBeNull();
    const narrow = canvas().getBoundingClientRect().width;
    const press = page.getByRole('button', { name: 'Enlarge page 1' });

    await press.click();

    await expect.element(press).toHaveAttribute('aria-pressed', 'true');
    await expect.poll(() => Math.round(canvas().getBoundingClientRect().width)).toBe(Math.round(narrow * 2));
    expect(holder().scrollWidth).toBeGreaterThan(holder().clientWidth);
    await press.click();
    await expect.poll(() => Math.round(canvas().getBoundingClientRect().width)).toBe(Math.round(narrow));
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
  });

  test('breaks a path after a slash only, in the error and in the guess', async () => {
    const path = 'src/checkout/basketcalculation/totalamountcomputation/voucherredemption.js';
    await openPages('/tickets/DESK-1', {
      tickets: [
        errorTicket(1, 'ready', {
          evidence: {
            excerpt: 'Error: cannot open /var/lib/shop/uploadedvouchers/yearlyarchive/guests.csv',
            traceIds: [],
          },
          suspectedRootCause: `The voucher is read before it is loaded (${path}:41).`,
        }),
      ],
    });
    const message = testId('evidence-block').getByText(/cannot open/);
    await expect.element(message).toBeVisible();
    await settled();

    for (const where of [message.element(), testId('root-cause-text').element()]) {
      const after = linesBreakAfter(where);
      expect(after.length).toBeGreaterThan(0);
      expect(after.filter((letter) => letter !== '/' && letter !== ' ')).toEqual([]);
    }
  });
});
