import { describeApiError } from '@web/board-model.ts';
import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { cleanup } from 'vitest-browser-react';
import { changeOf, commentOf, errorTicket, openPages, type PagesDesk, ticketOf } from './pages-desk.tsx';
import { barSays, regionOf, statusRegions } from './settings-desk-parts.ts';

const testId = (id: string) => page.getByTestId(id);
const comment = () => page.getByRole('textbox', { name: 'Write a comment', exact: true });
const button = (name: string) => page.getByRole('button', { name, exact: true });
const word = (what: string) => page.getByRole('button', { name: new RegExp(`, change ${what}$`) });
const posted = (desk: PagesDesk) => desk.written('POST', '/api/tickets/DESK-1/comments');
const beats = () =>
  testId('story-beat')
    .elements()
    .map((line) => line.textContent ?? '');

function top(id: string): number {
  return testId(id).element().getBoundingClientRect().top;
}

function bottom(id: string): number {
  return testId(id).element().getBoundingClientRect().bottom;
}

function field(): HTMLTextAreaElement | HTMLInputElement {
  const element = comment().element();
  if (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement) return element;
  throw new Error('not a field');
}

function screenshot(): File {
  return new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' });
}

function carrying(file: File): DataTransfer {
  const data = new DataTransfer();
  data.items.add(file);
  return data;
}

function paste(target: Element, data: DataTransfer): void {
  target.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
}

function drag(target: Element, type: 'dragenter' | 'dragover' | 'drop', data: DataTransfer): void {
  target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }));
}

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

describe('the states of the ticket page', () => {
  test('its place in the shape of the page while it loads', async () => {
    await openPages('/tickets/DESK-1', { hang: new Set(['ticket']) });

    await expect.element(testId('ticket-loading')).toBeInTheDocument();
    await expect.element(testId('ticket-back')).toBeVisible();
    await expect.element(testId('ticket-key')).toHaveTextContent('DESK-1');
  });

  test('a ticket that does not exist', async () => {
    await openPages('/tickets/DESK-99');

    await expect.element(testId('ticket-not-found')).toHaveTextContent('You can see no ticket DESK-99.');
  });

  test('a ticket that could not be loaded offers to try again', async () => {
    const desk = await openPages('/tickets/DESK-1', { fail: new Set(['ticket']) });
    await expect.element(testId('ticket-error')).toHaveTextContent('DESK-1 could not be loaded.');

    desk.state.fail.clear();
    await page.getByRole('button', { name: 'Try again' }).click();

    await expect.element(testId('ticket-title')).toBeVisible();
  });

  test('one part that failed says so in its place and leaves the rest working', async () => {
    const history = [changeOf('h1', 'priority', null, 'P1')];
    const desk = await openPages('/tickets/DESK-1', {
      fail: new Set(['lifecycle', 'history', 'attachments']),
      tickets: [errorTicket(1, 'ready', { history, historyTotal: 30 })],
      history: { 'DESK-1': [...history, changeOf('h0', 'severity', null, 'S1')] },
    });

    await expect.element(testId('release-error')).toHaveTextContent('The environments could not be loaded.');
    await expect.element(testId('files-error')).toHaveTextContent('The files could not be loaded.');
    await page.getByRole('button', { name: 'Earlier lines' }).click();
    await expect.element(testId('history-error')).toHaveTextContent('The earlier lines could not be loaded.');
    await expect.element(testId('ticket-title')).toBeVisible();
    await expect.element(testId('evidence-block')).toBeVisible();
    await expect.element(comment()).toBeVisible();

    desk.state.fail.delete('history');
    await testId('history-error').getByRole('button', { name: 'Try again' }).click();

    await expect.poll(beats).toContainEqual(expect.stringContaining('set the severity to S1'));
    expect(testId('history-error').query()).toBeNull();
    desk.state.fail.clear();
    await testId('release-error').getByRole('button', { name: 'Try again' }).click();
    await expect.element(testId('release-none')).toBeVisible();
  });

  test.each([
    { part: 'attachments' as const, line: 'files-error' },
    { part: 'lifecycle' as const, line: 'release-error' },
  ])('Try again in $line gives the focus to the headline, whatever comes', async ({ part, line }) => {
    const desk = await openPages('/tickets/DESK-1', { fail: new Set([part]) });
    const again = () => testId(line).getByRole('button', { name: 'Try again' });
    await expect.element(again()).toBeVisible();

    await again().click();

    await expect.element(testId('ticket-title')).toHaveFocus();
    await expect.element(again()).toBeVisible();
    desk.state.fail.clear();
    await again().click();
    await expect.poll(() => testId(line).query()).toBeNull();
    await expect.element(testId('ticket-title')).toHaveFocus();
  });

  test('a refresh that fails keeps the page and says as of when it stands', async () => {
    const desk = await openPages('/tickets/DESK-1');
    await expect.element(testId('ticket-title')).toBeVisible();
    const before = statusRegions();

    desk.state.fail.add('ticket');
    window.dispatchEvent(new Event('focus'));

    await expect.element(testId('ticket-refresh-error')).toHaveTextContent(/^As of \d{2}:\d{2}\. /);
    expect(before.has(regionOf('ticket-refresh-error'))).toBe(true);
    await expect
      .element(testId('ticket-refresh-error'))
      .toHaveTextContent(describeApiError({ kind: 'request_failed', status: 500, code: 'internal' }));
    await expect.element(testId('story-now')).toHaveTextContent(/^\d{2}:\d{2}/);
    await expect.element(testId('evidence-block')).toBeVisible();
  });
});

describe('what happened, how often, since when and what now', () => {
  test('is answered by the panel and the first line, without scrolling', async () => {
    await openPages('/tickets/DESK-1');

    await expect.element(testId('ticket-title')).toHaveTextContent('checkout: TypeError in sumCart');
    await expect.element(testId('ticket-facts')).toHaveTextContent('ready, S1, P1.');
    await expect.element(testId('ticket-facts')).toHaveTextContent('Nobody is on it.');
    await expect.element(testId('ticket-facts')).toHaveTextContent('128 errors in all.');
    for (const id of ['ticket-title', 'ticket-facts', 'evidence-block']) {
      expect(bottom(id), id).toBeLessThanOrEqual(window.innerHeight);
    }
    await expect.element(testId('activity-chart')).toBeInTheDocument();
    expect(page.getByRole('checkbox', { name: /force/i }).query()).toBeNull();
  });

  test('the first two frames of the own code, the others on demand', async () => {
    await openPages('/tickets/DESK-1');

    await expect.element(testId('stack-frames')).toHaveTextContent('sumCart');
    expect(testId('stack-frames').element().textContent).not.toContain('node_modules');
    await page.getByRole('button', { name: '1 more, 1 from dependencies' }).click();

    await expect.element(testId('stack-frames')).toHaveTextContent('node_modules/hono/dist/compose.js:22');
  });

  test('the analysis is marked as a guess and says which model wrote it', async () => {
    await openPages('/tickets/DESK-1');

    await expect.poll(beats).toContainEqual(expect.stringContaining('AI guess, high confidence'));
    await expect.element(testId('root-cause-text')).toHaveTextContent('The voucher is read before it is loaded');
    await page.getByRole('button', { name: 'Why, and by which model' }).click();

    await expect.element(testId('analysis-note')).toHaveTextContent(/model-a wrote it .+ ago\. It can be wrong\./);
  });

  test('a stack of 200 lines stays one screen until it is opened', async () => {
    const excerpt = [
      'RangeError: too many roles',
      ...Array.from({ length: 200 }, (_, index) => `  at step${index} (src/roles/walk.ts:${index + 1})`),
    ].join('\n');
    await openPages('/tickets/DESK-1', {
      tickets: [errorTicket(1, 'ready', { evidence: { excerpt, traceIds: [] } })],
    });

    await expect.element(testId('stack-frames')).toBeVisible();
    expect(testId('evidence-block').element().getBoundingClientRect().height).toBeLessThan(600);
    await testId('evidence-block').getByRole('button', { name: '198 more' }).click();

    await expect.element(testId('stack-frames')).toHaveTextContent('step199');
  });

  test('400 comments: the first line and the last ten, the others on demand', async () => {
    const comments = Array.from({ length: 400 }, (_, index) => commentOf(`c${index}`, `note ${index}`));
    await openPages('/tickets/DESK-1', { tickets: [errorTicket(1, 'ready', { comments })] });

    await expect.poll(() => testId('comment').elements().length).toBe(10);
    expect(testId('story').element().textContent).toContain('note 399');
    page.getByRole('button', { name: '391 earlier lines' }).element().focus();
    await userEvent.keyboard('{Enter}');

    await expect.poll(() => testId('comment').elements().length).toBe(400);
    await expect.poll(() => document.activeElement).toBe(testId('story-beat').nth(1).element());
  });

  test('earlier lines that come after the reader moved on never take the focus', async () => {
    const history = [changeOf('h1', 'priority', null, 'P1')];
    const desk = await openPages('/tickets/DESK-1', {
      tickets: [errorTicket(1, 'ready', { history, historyTotal: 30 })],
      history: { 'DESK-1': [...history, changeOf('h0', 'severity', null, 'S1')] },
      hang: new Set(['history']),
    });
    const earlier = () => testId('story-earlier').getByRole('button');
    await expect.element(earlier()).toBeVisible();
    earlier().element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(testId('history-loading')).toBeVisible();
    await testId('comment-input').click();
    desk.release();
    await expect.poll(() => testId('history-loading').query()).toBeNull();

    testId('comment-input').element().blur();
    const ticket = desk.state.tickets[0];
    if (ticket === undefined) throw new Error('no ticket');
    desk.state.tickets[0] = { ...ticket, history: [changeOf('h2', 'severity', 'S1', 'S3'), ...ticket.history] };
    window.dispatchEvent(new Event('focus'));

    await expect.element(testId('story')).toHaveTextContent('S3');
    expect(document.activeElement).toBe(document.body);
  });
});

describe('writing on the ticket', () => {
  test('a refused title stays in its field with the reason', async () => {
    await openPages('/tickets/DESK-1', { refuse: new Set(['patch']) });
    await testId('ticket-menu').click();
    await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
    await testId('title-input').fill('password=Tr0ub4dor');
    await testId('save-title').click();

    await expect.element(page.getByRole('alert')).toHaveTextContent(/Not saved\. This looks like a password or key/);
    await expect.element(testId('title-input')).toHaveValue('password=Tr0ub4dor');
  });

  test('a refused comment stays in its field and is not kept as a draft', async () => {
    await openPages('/tickets/DESK-1', { refuse: new Set(['comment']) });
    await comment().fill('password=Tr0ub4dor');
    await testId('comment-submit').click();

    await expect.element(testId('comment-error')).toHaveTextContent('Not saved.');
    await expect.element(comment()).toHaveValue('password=Tr0ub4dor');
    expect(JSON.stringify(window.localStorage)).not.toContain('Tr0ub4dor');
  });

  test('a question of an AI client reads as asked and is not edited, its answer as answered', async () => {
    const comments = [
      { ...commentOf('q-1', 'May the old field go?', 'u-alice'), kind: 'question' as const, via: 'mcp' as const },
      { ...commentOf('a-1', 'Yes, drop it.', 'u-alice'), answers: 'q-1' },
    ];
    await openPages('/tickets/DESK-1', { tickets: [errorTicket(1, 'ready', { comments })] });

    await expect.poll(beats).toContainEqual(expect.stringContaining('Your AI asked'));
    await expect.poll(beats).toContainEqual(expect.stringContaining('You answered'));
    const shown = testId('comment');
    await expect.element(testId('comment-edit')).toBeVisible();
    expect(shown.first().element().querySelector('[data-testid="comment-edit"]')).toBeNull();
  });

  test('a refused edit of a comment stays in its field with the reason', async () => {
    const comments = [commentOf('c-1', 'seen twice today', 'u-alice')];
    await openPages('/tickets/DESK-1', {
      refuse: new Set(['comment']),
      tickets: [errorTicket(1, 'ready', { comments })],
    });
    await testId('comment-edit').click();
    await testId('comment-edit-input').fill('password=Tr0ub4dor');
    await testId('comment-edit-save').click();

    await expect.element(testId('comment-edit-error')).toHaveTextContent('Not saved.');
    await expect.element(testId('comment-edit-input')).toHaveValue('password=Tr0ub4dor');
  });

  test('a change that is saving shows at once, keeps the controls and says Saving', async () => {
    const desk = await openPages('/tickets/DESK-1', { hang: new Set(['patch']) });
    await word('the severity').click();
    await page.getByRole('menuitemradio', { name: 'S2', exact: true }).click();

    await expect.element(testId('ticket-facts')).toHaveTextContent('ready, S2, P1.');
    await expect.element(word('the severity')).toBeEnabled();
    await barSays('Saving');
    desk.release();

    await barSays('DESK-1 is S2.');
  });

  test('a comment is sent with Ctrl Enter and joins the story', async () => {
    const desk = await openPages('/tickets/DESK-1');
    await comment().fill('seen again');
    await userEvent.keyboard('{Control>}{Enter}{/Control}');

    await expect.poll(() => posted(desk)).toEqual([{ body: 'seen again' }]);
    await expect.element(comment()).toHaveValue('');
    await expect.element(testId('comment')).toHaveTextContent('seen again');
    expect(testId('arrived').query()).toBeNull();
  });

  test('a draft survives leaving the page and is gone once sent', async () => {
    const desk = await openPages('/tickets/DESK-1');
    await comment().fill('half a sentence');
    await desk.go('/board');
    await expect.element(testId('board')).toBeVisible();
    await desk.go('/tickets/DESK-1');

    await expect.element(comment()).toHaveValue('half a sentence');
    await testId('comment-submit').click();
    await expect.element(comment()).toHaveValue('');
    await desk.go('/board');
    await desk.go('/tickets/DESK-1');
    await expect.element(comment()).toHaveValue('');
  });

  test('a comment of somebody else while reading is named above the comment box and led to', async () => {
    const earlier = Array.from({ length: 12 }, (_, index) => commentOf(`c${index}`, `note ${index}`, 'u-alice'));
    const desk = await openPages('/tickets/DESK-1', { tickets: [errorTicket(1, 'ready', { comments: earlier })] });
    await expect.element(testId('ticket-title')).toBeVisible();

    const [ticket] = desk.state.tickets;
    if (ticket === undefined) throw new Error('no ticket');
    desk.state.tickets[0] = { ...ticket, comments: [...ticket.comments, commentOf('c-new', 'Same on my phone.')] };
    window.dispatchEvent(new Event('focus'));

    await expect.element(testId('arrived')).toHaveTextContent('Bob wrote a comment');
    const announced = () => [...document.querySelectorAll('output')].map((region) => region.textContent);
    expect(announced()).toContain('Bob wrote a comment');
    const main = document.getElementById('main');
    expect(main?.scrollTop).toBe(0);
    await testId('arrived').click();

    await expect.poll(() => testId('arrived').query()).toBeNull();
    const added = page.getByText('Same on my phone.');
    await expect.poll(() => added.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(window.innerHeight);
  });

  test('a change by somebody else joins the story and is named above the comment box', async () => {
    const earlier = Array.from({ length: 12 }, (_, index) => commentOf(`c${index}`, `note ${index}`, 'u-alice'));
    const desk = await openPages('/tickets/DESK-1', {
      tickets: [errorTicket(1, 'ready', { history: [changeOf('h1', 'priority', null, 'P1')], comments: earlier })],
    });
    await expect.poll(beats).toContainEqual(expect.stringContaining('set the priority to P1'));

    const [ticket] = desk.state.tickets;
    if (ticket === undefined) throw new Error('no ticket');
    const history = [changeOf('h2', 'severity', 'S2', 'S3'), ...ticket.history];
    desk.state.tickets[0] = { ...ticket, history };
    window.dispatchEvent(new Event('focus'));

    await expect.element(testId('arrived')).toHaveTextContent('Bob set the');
    await expect.poll(beats).toContainEqual(expect.stringContaining('set the severity to S3'));
  });
});

describe('the comment draft', () => {
  test('stays through a reload, one for each ticket', async () => {
    const desk = await openPages('/tickets/DESK-1');
    await comment().fill('half a sentence');
    await desk.go('/tickets/DESK-2');
    await expect.element(testId('ticket-key')).toHaveTextContent('DESK-2');
    await expect.element(comment()).toHaveValue('');
    await comment().fill('other words');
    await cleanup();

    await openPages('/tickets/DESK-1');

    await expect.element(comment()).toHaveValue('half a sentence');
  });

  test('stays when the session has ended, with the reason under it', async () => {
    await openPages('/tickets/DESK-1', { ended: true });
    await comment().fill('seen again');
    await userEvent.keyboard('{Meta>}{Enter}{/Meta}');

    await expect.element(testId('comment-error')).toHaveTextContent('You are signed out.');
    await expect.element(comment()).toHaveValue('seen again');
    expect(JSON.stringify(window.localStorage)).toContain('seen again');
  });

  test('keeps what is typed while the comment goes up', async () => {
    const desk = await openPages('/tickets/DESK-1', { hang: new Set(['comment']) });
    await comment().fill('first thought');
    await userEvent.keyboard('{Control>}{Enter}{/Control}');
    await comment().fill('first thought and a second');
    desk.release();

    await expect.element(comment()).toHaveValue('and a second');
    expect(posted(desk)).toEqual([{ body: 'first thought' }]);
  });
});

describe('files', () => {
  test('one dropped anywhere on the page is attached', async () => {
    const desk = await openPages('/tickets/DESK-1');
    await expect.element(testId('attachment-file')).toBeInTheDocument();
    const data = carrying(screenshot());
    const title = testId('ticket-title').element();

    drag(title, 'dragenter', data);
    await expect.element(testId('drop-target')).toHaveTextContent('Drop it to add it to DESK-1');
    drag(title, 'dragover', data);
    drag(title, 'drop', data);

    await expect.poll(() => desk.uploads.map((file) => file.name)).toEqual(['image.png']);
    await expect.poll(() => testId('drop-target').query()).toBeNull();
    await barSays('image.png added.');
    await expect.element(button('Open image.png')).toBeVisible();
    expect(testId('upload-line').query()).toBeNull();
  });

  test('a screenshot pasted into a comment is attached under a name of its own', async () => {
    const desk = await openPages('/tickets/DESK-1');
    await expect.element(testId('attachment-file')).toBeInTheDocument();
    await comment().click();

    paste(field(), carrying(screenshot()));

    await expect
      .poll(() => desk.uploads.map((file) => file.name.replace(/\d/g, '0')))
      .toEqual(['screenshot 0000-00-00 00.00.00.png']);
  });

  test('a paste on the page works too, and text pasted into a field stays text', async () => {
    const desk = await openPages('/tickets/DESK-1');
    await expect.element(testId('attachment-file')).toBeInTheDocument();
    const text = carrying(screenshot());
    text.setData('text/plain', 'a sentence');

    paste(field(), text);
    paste(document.body, carrying(screenshot()));

    await expect.poll(() => desk.uploads).toHaveLength(1);
  });

  test('a project with patient data asks once for all files, and takes none on a yes', async () => {
    const desk = await openPages('/tickets/DESK-1', { confirmationRequired: true });
    await expect.element(testId('attachment-file')).toBeInTheDocument();
    const two = [
      new File(['a'], 'a.md', { type: 'text/markdown' }),
      new File(['b'], 'b.md', { type: 'text/markdown' }),
    ];

    await userEvent.upload(testId('attachment-file'), two);

    await barSays('Do these files show patient data?');
    expect(desk.uploads).toEqual([]);
    await button('Leave them out').click();
    await userEvent.upload(testId('attachment-file'), two);
    await button('No, add them').click();

    await expect.poll(() => desk.uploads).toHaveLength(2);
    await barSays('2 files added.');
  });

  test('each file has a line while it goes up, and can be cancelled', async () => {
    const desk = await openPages('/tickets/DESK-1', { hang: new Set(['upload']) });
    await expect.element(testId('attachment-file')).toBeInTheDocument();

    paste(document.body, carrying(screenshot()));

    await expect.element(testId('upload-line')).toHaveTextContent(/^Adding screenshot .+\.png/);
    await page.getByRole('button', { name: /^Cancel screenshot / }).click();
    await expect.poll(() => testId('upload-line').query()).toBeNull();
    desk.release();
  });

  test('a file the desk refused says why and can be tried again', async () => {
    const desk = await openPages('/tickets/DESK-1', { fail: new Set(['upload']) });
    await expect.element(testId('attachment-file')).toBeInTheDocument();
    await userEvent.upload(testId('attachment-file'), new File(['a'], 'a.md', { type: 'text/markdown' }));

    await expect.element(testId('upload-line')).toHaveTextContent('a.md was not added.');
    desk.state.fail.clear();
    await button('Try again').click();

    await barSays('a.md added.');
    expect(testId('upload-line').query()).toBeNull();
  });

  test('names each file it leaves out, and why, beside those it adds', async () => {
    const desk = await openPages('/tickets/DESK-1');
    await expect.element(testId('attachment-file')).toBeInTheDocument();
    const files = [
      new File(['a'], 'a.md', { type: 'text/markdown' }),
      new File(['b'], 'b.txt', { type: 'text/plain' }),
    ];

    await userEvent.upload(testId('attachment-file'), files);

    await barSays('1 file added, 1 refused.');
    await expect.element(testId('upload-line')).toHaveTextContent(/^b\.txt was not added\. Only PNG/);
    expect(desk.uploads.map((file) => file.name)).toEqual(['a.md']);
  });

  test('is removed from its view after a question', async () => {
    const shown = {
      id: 'a-9',
      fileName: 'shot.png',
      contentType: 'image/png',
      sizeBytes: 4,
      createdAt: '2026-11-25T07:00:00.000Z',
      uploadedBy: { userId: 'u-bob', handle: 'bob' },
    };
    const desk = await openPages('/tickets/DESK-1', { files: { 'DESK-1': [shown] } });

    await button('Open shot.png').click();
    await testId('attachment-remove').click();
    await barSays('Remove shot.png for good?');
    await button('Keep it').click();
    expect(desk.written('DELETE', '/api/tickets/DESK-1/attachments/a-9')).toEqual([]);
    await button('Open shot.png').click();
    await testId('attachment-remove').click();
    desk.state.hang.add('remove-file');
    await button('Remove it').click();

    await expect.poll(() => testId('story-file').query()).toBeNull();
    desk.release();
    await barSays('shot.png removed.');
    await expect.poll(() => testId('story-file').query()).toBeNull();
    expect(desk.written('DELETE', '/api/tickets/DESK-1/attachments/a-9')).toHaveLength(1);
  });

  test('comes back when it could not be removed', async () => {
    const shown = {
      id: 'a-9',
      fileName: 'shot.png',
      contentType: 'image/png',
      sizeBytes: 4,
      createdAt: '2026-11-25T07:00:00.000Z',
      uploadedBy: { userId: 'u-bob', handle: 'bob' },
    };
    await openPages('/tickets/DESK-1', { files: { 'DESK-1': [shown] }, fail: new Set(['remove-file']) });

    await button('Open shot.png').click();
    await testId('attachment-remove').click();
    await button('Remove it').click();

    await expect.element(page.getByRole('alertdialog')).toHaveTextContent('shot.png is not removed.');
    await expect.element(button('Open shot.png')).toBeVisible();
  });

  test('where the desk stores none, there is no paperclip and a drop says so', async () => {
    const desk = await openPages('/tickets/DESK-1', { noFileStore: true });
    await expect.element(testId('ticket-title')).toBeVisible();
    await expect.element(comment()).toBeVisible();

    await expect.poll(() => testId('attach-files').query()).toBeNull();
    paste(document.body, carrying(screenshot()));

    await barSays('This desk stores no files.');
    expect(desk.uploads).toEqual([]);
  });

  test('the native file field is not what people see, and the keyboard reaches the paperclip', async () => {
    await openPages('/tickets/DESK-1');
    await expect.element(testId('attachment-file')).toBeInTheDocument();
    const input = testId('attachment-file').element();

    expect(input.getBoundingClientRect().width).toBeLessThanOrEqual(1);
    await comment().click();
    await userEvent.tab();
    expect(document.activeElement).toBe(testId('attach-files').element());
  });
});

describe('the empty parts', () => {
  test('without environments the page says so, and a relation is found from the menu', async () => {
    const tickets = [ticketOf(1, 'ready', 'Write the notes')];
    await openPages('/tickets/DESK-1', { tickets, releaseEnvironments: { DESK: [] } });

    await expect.element(testId('release-none')).toHaveTextContent('A merged fix closes the ticket.');
    await testId('ticket-menu').click();
    await page.getByRole('menuitem', { name: 'Link to a ticket', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Part of…', exact: true }).click();

    await expect.element(page.getByRole('combobox', { name: 'Which ticket is this a part of?' })).toHaveFocus();
  });
});

describe('the ticket on a phone', () => {
  beforeEach(async () => {
    await page.viewport(390, 844);
  });

  test('shows the facts above the story and does not scroll sideways', async () => {
    await openPages('/tickets/DESK-1');

    await expect.element(testId('ticket-facts')).toBeVisible();
    expect(bottom('ticket-facts')).toBeLessThan(window.innerHeight);
    expect(top('ticket-facts')).toBeLessThan(top('evidence-block'));
    await expect.element(word('the status')).toBeInTheDocument();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(390);
    for (const target of [testId('ticket-menu'), comment(), testId('attach-files'), testId('comment-submit')]) {
      expect(target.element().getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    }
  });
});
