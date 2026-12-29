import { beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { asking, commentOf, errorTicket, openPages, type PagesDesk, questionOf } from './pages-desk.tsx';
import { barSays } from './settings-desk-parts.ts';

const testId = (id: string) => page.getByTestId(id);
const button = (name: string) => page.getByRole('button', { name, exact: true });
const comment = () => page.getByRole('textbox', { name: 'Write a comment', exact: true });
const editor = () => testId('comment-edit-input');
const title = () => page.getByRole('textbox', { name: 'Title' });
const posted = (desk: PagesDesk, key = 'DESK-1') => desk.written('POST', `/api/tickets/${key}/comments`);
const patched = (desk: PagesDesk, id: string) => desk.written('PATCH', `/api/tickets/DESK-1/comments/${id}`);

const SECRET = 'password=Tr0ub4dor';

function withComments(...comments: ReturnType<typeof commentOf>[]) {
  return { tickets: [errorTicket(1, 'ready', { comments }), errorTicket(2, 'ready')] };
}

const MINE = commentOf('c-1', 'seen twice today', 'u-alice');

function answered(desk: PagesDesk, ...comments: ReturnType<typeof commentOf>[]): void {
  const [ticket] = desk.state.tickets;
  if (ticket === undefined) throw new Error('no ticket');
  desk.state.tickets[0] = { ...ticket, comments: [...ticket.comments, ...comments] };
  window.dispatchEvent(new Event('focus'));
}

function request(open: IDBOpenDBRequest | IDBRequest<unknown[]>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

async function inDatabases(): Promise<string[]> {
  const found: string[] = [];
  for (const { name } of await indexedDB.databases()) {
    const opened = indexedDB.open(name ?? '');
    await request(opened);
    const database = opened.result;
    for (const store of Array.from(database.objectStoreNames)) {
      found.push(JSON.stringify(await request(database.transaction(store).objectStore(store).getAll())));
    }
    database.close();
  }
  return found;
}

async function keptByTheBrowser(): Promise<string> {
  const entries = (storage: Storage) =>
    Array.from({ length: storage.length }, (_, at) => storage.key(at) ?? '').map((k) => `${k}=${storage.getItem(k)}`);
  return [...entries(window.localStorage), ...entries(window.sessionStorage), ...(await inDatabases())].join('\n');
}

function asksBeforeLeaving(): boolean {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

async function refuseAComment(desk: PagesDesk, text = SECRET): Promise<void> {
  desk.state.refuse.add('comment');
  await comment().fill(text);
  await testId('comment-submit').click();
  await expect.element(testId('comment-error')).toHaveTextContent('Not saved.');
}

async function leaveAndComeBack(desk: PagesDesk, key = 'DESK-1'): Promise<void> {
  await desk.go('/board');
  await expect.element(testId('board')).toBeVisible();
  await desk.go(`/tickets/${key}`);
  await expect.element(testId('ticket-key')).toHaveTextContent(key);
}

async function signOut(): Promise<void> {
  await testId('user-menu').click();
  await testId('sign-out').click();
}

beforeEach(async () => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  await page.viewport(1440, 900);
});

describe('a comment the desk refused', () => {
  test('waits in the tab for its ticket with the reason, and in no store of the browser', async () => {
    const desk = await openPages('/tickets/DESK-1', withComments());
    await refuseAComment(desk);
    expect(await keptByTheBrowser()).not.toContain('Tr0ub4dor');

    await leaveAndComeBack(desk, 'DESK-2');
    await expect.element(comment()).toHaveValue('');
    await leaveAndComeBack(desk);

    await expect.element(comment()).toHaveValue(SECRET);
    await expect.element(testId('comment-error')).toHaveTextContent('This looks like a password or key');
    await comment().fill(`${SECRET} and more`);
    expect(await keptByTheBrowser()).not.toContain('Tr0ub4dor');
    await leaveAndComeBack(desk);
    await expect.element(comment()).toHaveValue(`${SECRET} and more`);
  });

  test('makes closing, reloading and signing out ask, until it is sent or gone', async () => {
    const desk = await openPages('/tickets/DESK-1', withComments());
    expect(asksBeforeLeaving()).toBe(false);
    await refuseAComment(desk);
    await desk.go('/board');
    await expect.element(testId('board')).toBeVisible();

    expect(asksBeforeLeaving()).toBe(true);
    await signOut();
    await barSays('What you typed is not sent. Leave?');
    await button('Stay').click();
    expect(desk.written('POST', '/api/auth/logout')).toEqual([]);

    await desk.go('/tickets/DESK-1');
    await comment().fill('better words');
    desk.state.refuse.clear();
    await testId('comment-submit').click();
    await expect.element(comment()).toHaveValue('');
    expect(posted(desk)).toHaveLength(2);
    expect(asksBeforeLeaving()).toBe(false);
    expect(await keptByTheBrowser()).not.toContain('better words');
  });

  test('stays a comment when a question arrives while it waits', async () => {
    const desk = await openPages('/tickets/DESK-1', withComments());
    await refuseAComment(desk);
    await desk.go('/board');
    await expect.element(testId('board')).toBeVisible();
    const [ticket] = desk.state.tickets;
    if (ticket === undefined) throw new Error('no ticket');
    desk.state.tickets[0] = { ...ticket, ...asking(questionOf('q-1', 'Drop the old field?', 'alice')) };

    await desk.go('/tickets/DESK-1');

    await expect.element(testId('comment-submit')).toHaveTextContent('Send');
    await expect.element(comment()).toHaveValue(SECRET);
  });
});

async function rename(to: string): Promise<void> {
  await testId('ticket-menu').click();
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
  await title().fill(to);
}

describe('what was typed, when the reader goes to another page', () => {
  test('a changed comment stands in its editor on the way back, and signing out asks', async () => {
    const desk = await openPages('/tickets/DESK-1', withComments(MINE));
    await testId('comment-edit').click();
    await editor().fill('seen twice today, and more');

    await leaveAndComeBack(desk);

    await expect.element(editor()).toHaveValue('seen twice today, and more');
    await expect.element(editor()).not.toHaveFocus();
    expect(await keptByTheBrowser()).not.toContain('and more');
    expect(asksBeforeLeaving()).toBe(true);
    await desk.go('/board');
    await expect.element(testId('board')).toBeVisible();
    await signOut();
    await barSays('What you typed is not sent. Leave?');
    await button('Stay').click();
    await desk.go('/tickets/DESK-1');
    await testId('comment-edit-cancel').click();
    expect(asksBeforeLeaving()).toBe(false);
    await leaveAndComeBack(desk);
    await expect.element(testId('comment')).toHaveTextContent('seen twice today');
    expect(editor().query()).toBeNull();
  });

  test('a typed title stands in its field on the way back, and leaves the focus alone', async () => {
    const desk = await openPages('/tickets/DESK-1', withComments());
    await rename('checkout: the sum fails');

    await leaveAndComeBack(desk);

    await expect.element(title()).toHaveValue('checkout: the sum fails');
    await expect.element(title()).not.toHaveFocus();
    expect(asksBeforeLeaving()).toBe(true);
    await button('Save').click();
    await barSays('Title changed.');
    await expect.poll(asksBeforeLeaving).toBe(false);
    await leaveAndComeBack(desk);
    expect(title().query()).toBeNull();
    await rename('a passing thought');
    await button('Cancel').click();
    await leaveAndComeBack(desk);
    expect(title().query()).toBeNull();
  });
});

describe('what fails after the reader has left the ticket', () => {
  const sent = (desk: PagesDesk) => desk.calls.filter((call) => call.method !== 'GET').length;

  async function leaveAndFail(desk: PagesDesk, area: 'comment' | 'patch'): Promise<void> {
    await expect.poll(() => sent(desk)).toBeGreaterThan(0);
    await desk.go('/board');
    await expect.element(testId('board')).toBeVisible();
    desk.state.fail.add(area);
    desk.release();
  }

  async function openIt(desk: PagesDesk): Promise<void> {
    await button('Open it').click();
    await expect.poll(desk.path).toBe('/tickets/DESK-1');
  }

  test.each([
    {
      what: 'a comment',
      area: 'comment' as const,
      ticket: {},
      send: async () => {
        await comment().fill('The fix is in 2.15.1, please check.');
        await testId('comment-submit').click();
      },
      said: 'DESK-1: your comment is not sent.',
      kept: () => expect.element(comment()).toHaveValue('The fix is in 2.15.1, please check.'),
    },
    {
      what: 'an answer',
      area: 'comment' as const,
      ticket: asking(questionOf('q-1', 'Drop the old field?', 'alice')),
      send: async () => {
        await page.getByRole('textbox', { name: 'Answer your AI' }).fill('Yes, drop it.');
        await testId('comment-submit').click();
      },
      said: 'DESK-1: your answer is not sent.',
      kept: () => expect.element(page.getByRole('textbox', { name: 'Answer your AI' })).toHaveValue('Yes, drop it.'),
    },
    {
      what: 'a new title',
      area: 'patch' as const,
      ticket: {},
      send: async () => {
        await rename('checkout: the sum fails');
        await button('Save').click();
      },
      said: 'DESK-1: your title is not saved.',
      kept: () => expect.element(title()).toHaveValue('checkout: the sum fails'),
    },
    {
      what: 'a changed comment',
      area: 'comment' as const,
      ticket: { comments: [MINE] },
      send: async () => {
        await testId('comment-edit').click();
        await editor().fill('seen three times today');
        await testId('comment-edit-save').click();
      },
      said: 'DESK-1: your change is not saved.',
      kept: () => expect.element(editor()).toHaveValue('seen three times today'),
    },
  ])('$what is said in the bar, with a way back to the text', async ({ area, ticket, send, said, kept }) => {
    const desk = await openPages('/tickets/DESK-1', { tickets: [errorTicket(1, 'ready', ticket)] });
    await expect.element(testId('comment-submit')).toBeVisible();
    desk.state.hang.add(area);
    await send();

    await leaveAndFail(desk, area);

    await barSays(`${said} The desk made a mistake. Try again.`);
    await openIt(desk);
    await kept();
  });

  test('a refused text says why, and is still in the box', async () => {
    const desk = await openPages('/tickets/DESK-1', withComments());
    desk.state.hang.add('comment');
    desk.state.refuse.add('comment');
    await comment().fill(SECRET);
    await testId('comment-submit').click();
    await expect.poll(() => sent(desk)).toBe(1);
    await desk.go('/board');
    await expect.element(testId('board')).toBeVisible();
    desk.release();

    await barSays('DESK-1: your comment is not sent. This looks like a password or key.');
    await openIt(desk);

    await expect.element(comment()).toHaveValue(SECRET);
    await expect.element(testId('comment-error')).toHaveTextContent('Not saved.');
    expect(await keptByTheBrowser()).not.toContain('Tr0ub4dor');
  });

  test('an old save that ends late leaves the newer text alone', async () => {
    const desk = await openPages('/tickets/DESK-1', withComments(MINE));
    await testId('comment-edit').click();
    await editor().fill('first change');
    desk.state.hang.add('comment');
    await testId('comment-edit-save').click();
    await expect.poll(() => sent(desk)).toBe(1);
    await leaveAndComeBack(desk);
    await editor().fill('second change');
    desk.state.fail.add('comment');
    desk.release();
    await barSays('DESK-1: your change is not saved.');

    await leaveAndComeBack(desk);

    await expect.element(editor()).toHaveValue('second change');
  });

  test('a change that arrives late leaves nothing behind', async () => {
    const desk = await openPages('/tickets/DESK-1', withComments(MINE));
    await testId('comment-edit').click();
    await editor().fill('seen three times today');
    desk.state.hang.add('comment');
    await testId('comment-edit-save').click();
    await expect.poll(() => sent(desk)).toBe(1);
    await desk.go('/board');
    await expect.element(testId('board')).toBeVisible();
    desk.release();
    await expect.poll(() => asksBeforeLeaving()).toBe(false);

    await desk.go('/tickets/DESK-1');

    await expect.element(testId('comment')).toHaveTextContent('seen three times today');
    expect(editor().query()).toBeNull();
  });
});

describe('a comment whose answer comes after the reader is back', () => {
  async function sendAndReturn(desk: PagesDesk, text: string): Promise<void> {
    desk.state.hang.add('comment');
    await comment().fill(text);
    await testId('comment-submit').click();
    await expect.poll(() => posted(desk)).toHaveLength(1);
    await leaveAndComeBack(desk);
    await expect.element(comment()).toHaveValue(text);
  }

  test('is not offered again, and the box is empty once it has arrived', async () => {
    const desk = await openPages('/tickets/DESK-1', withComments());
    await sendAndReturn(desk, 'The fix is in 2.15.1.');

    await expect.element(testId('comment-submit')).toBeDisabled();
    await comment().click();
    await userEvent.keyboard('{Control>}{Enter}{/Control}');
    desk.release();

    await expect.element(comment()).toHaveValue('');
    await expect.element(testId('story')).toHaveTextContent('The fix is in 2.15.1.');
    expect(posted(desk)).toHaveLength(1);
    expect(await keptByTheBrowser()).not.toContain('2.15.1');
  });

  test('leaves what was typed after it', async () => {
    const desk = await openPages('/tickets/DESK-1', withComments());
    await sendAndReturn(desk, 'The fix is in 2.15.1.');
    await comment().fill('The fix is in 2.15.1. Please check.');

    desk.release();

    await expect.element(comment()).toHaveValue('Please check.');
    await expect.element(testId('comment-submit')).toBeEnabled();
    await leaveAndComeBack(desk);
    await expect.element(comment()).toHaveValue('Please check.');
  });

  test('gives the text back with the reason when it is refused', async () => {
    const desk = await openPages('/tickets/DESK-1', withComments());
    desk.state.refuse.add('comment');
    await sendAndReturn(desk, SECRET);
    await expect.element(testId('comment-submit')).toBeDisabled();

    desk.release();

    await expect.element(testId('comment-error')).toHaveTextContent('Not saved.');
    await expect.element(comment()).toHaveValue(SECRET);
    await expect.element(testId('comment-submit')).toBeEnabled();
    expect(await keptByTheBrowser()).not.toContain('Tr0ub4dor');
  });
});

describe('signing out with a comment that is not sent', () => {
  test('asks before it throws away a comment typed on a ticket that is not open any more', async () => {
    const desk = await openPages('/tickets/DESK-1', withComments());
    await comment().fill('A long comment about the total, not sent yet.');
    await desk.go('/board');
    await expect.element(testId('board')).toBeVisible();

    await signOut();

    await barSays('What you typed is not sent. Leave?');
    await button('Stay').click();
    expect(desk.written('POST', '/api/auth/logout')).toEqual([]);
    await desk.go('/tickets/DESK-1');
    await expect.element(comment()).toHaveValue('A long comment about the total, not sent yet.');
    await comment().fill('');
    await desk.go('/board');
    await expect.element(testId('board')).toBeVisible();
    await signOut();
    await expect.poll(() => desk.written('POST', '/api/auth/logout')).toHaveLength(1);
  });

  test('asks nothing about what somebody else typed in this browser', async () => {
    window.localStorage.setItem('desk.draft.u-bob.DESK-1', 'from the person before');
    const desk = await openPages('/board', withComments());
    await expect.element(testId('board')).toBeVisible();

    await signOut();

    await expect.poll(() => desk.written('POST', '/api/auth/logout')).toHaveLength(1);
    await expect.poll(() => window.localStorage.getItem('desk.draft.u-bob.DESK-1')).toBeNull();
  });
});

describe('a second tab with the same text', () => {
  test('keeps it out of the store of the browser once the desk has refused it', async () => {
    const first = await openPages('/tickets/DESK-1', withComments());
    await openPages('/tickets/DESK-1', withComments());
    const box = (tab: number) => comment().nth(tab);
    await box(0).fill(SECRET);
    await box(1).fill(SECRET);
    first.state.refuse.add('comment');
    await testId('comment-submit').nth(0).click();
    await expect.element(testId('comment-error')).toHaveTextContent('Not saved.');
    expect(await keptByTheBrowser()).not.toContain('Tr0ub4dor');

    await box(1).fill(`${SECRET} and more`);

    expect(await keptByTheBrowser()).not.toContain('Tr0ub4dor');
    await box(1).fill('');
    await box(1).fill('harmless words');
    expect(await keptByTheBrowser()).toContain('harmless words');
  });
});

describe('a changed comment the desk refused', () => {
  test('waits in the tab with its editor open and its reason, and in no store', async () => {
    const desk = await openPages('/tickets/DESK-1', withComments(MINE));
    desk.state.refuse.add('comment');
    await testId('comment-edit').click();
    await editor().fill(SECRET);
    await testId('comment-edit-save').click();
    await expect.element(testId('comment-edit-error')).toHaveTextContent('Not saved.');

    await leaveAndComeBack(desk);

    await expect.element(editor()).toHaveValue(SECRET);
    await expect.element(testId('comment-edit-error')).toHaveTextContent('Not saved.');
    expect(await keptByTheBrowser()).not.toContain('Tr0ub4dor');
    expect(asksBeforeLeaving()).toBe(true);
    await button('Cancel').click();
    await expect.element(testId('comment')).toHaveTextContent('seen twice today');
    expect(asksBeforeLeaving()).toBe(false);
  });
});

describe('a changed comment that is overtaken', () => {
  test('says who answered and goes as a new comment with its text', async () => {
    const desk = await openPages('/tickets/DESK-1', withComments(MINE));
    await testId('comment-edit').click();
    await editor().fill('seen three times today');
    answered(desk, commentOf('c-2', 'I write the test.'));

    await expect.element(testId('comment-edit-kept')).toHaveTextContent('Bob has answered, so your comment stays.');
    await expect.element(editor()).toHaveValue('seen three times today');
    await button('Send as a new comment').click();

    await expect.poll(() => posted(desk)).toEqual([{ body: 'seen three times today' }]);
    await expect.poll(() => editor().query()).toBeNull();
    expect(patched(desk, 'c-1')).toEqual([]);
    await expect.element(page.getByText('seen twice today')).toBeVisible();
  });

  test('says the same when the desk refuses the change because of it, and Ctrl Enter sends it', async () => {
    const desk = await openPages('/tickets/DESK-1', withComments(MINE));
    await testId('comment-edit').click();
    await editor().fill('seen three times today');
    const [ticket] = desk.state.tickets;
    if (ticket === undefined) throw new Error('no ticket');
    desk.state.tickets[0] = { ...ticket, comments: [MINE, commentOf('c-2', 'I write the test.')] };
    desk.state.editRefusal = 'comment_has_reply';
    await testId('comment-edit-save').click();

    await expect.element(testId('comment-edit-kept')).toHaveTextContent('Bob has answered, so your comment stays.');
    expect(testId('comment-edit-error').query()).toBeNull();
    await editor().click();
    await userEvent.keyboard('{Control>}{Enter}{/Control}');

    await expect.poll(() => posted(desk)).toEqual([{ body: 'seen three times today' }]);
    await expect.poll(() => editor().query()).toBeNull();
  });

  test('says that the reader has written another one', async () => {
    const desk = await openPages('/tickets/DESK-1', withComments(MINE));
    await testId('comment-edit').click();
    await editor().fill('seen three times today');
    await comment().fill('And on my phone.');
    await testId('comment-submit').click();

    await expect
      .element(testId('comment-edit-kept'))
      .toHaveTextContent('You have written another one, so your comment stays.');
    await expect.element(editor()).toHaveValue('seen three times today');
    await expect.element(button('Send as a new comment')).toBeEnabled();
    expect(posted(desk)).toEqual([{ body: 'And on my phone.' }]);
  });
});

describe('the editor of a comment and the keyboard', () => {
  test('gives the focus to the comment after saving, and Escape leaves only an unchanged one', async () => {
    const desk = await openPages('/tickets/DESK-1', withComments(MINE));
    await testId('comment-edit').click();
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => editor().query()).toBeNull();
    await expect.element(testId('comment')).toHaveFocus();

    await testId('comment-edit').click();
    await editor().fill('seen three times today');
    await userEvent.keyboard('{Escape}');
    await expect.element(editor()).toHaveValue('seen three times today');
    await userEvent.keyboard('{Control>}{Enter}{/Control}');

    await expect.poll(() => patched(desk, 'c-1')).toEqual([{ body: 'seen three times today' }]);
    await expect.poll(() => editor().query()).toBeNull();
    await expect.element(testId('comment')).toHaveFocus();
  });
});

describe('after signing in again', () => {
  test.each([
    [
      'the editor of a comment',
      async () => {
        await testId('comment-edit').click();
        await editor().fill('seen three times today');
        await testId('comment-edit-save').click();
        await expect.element(testId('comment-edit-error')).toHaveTextContent('You are signed out.');
      },
      () => testId('comment-edit-error'),
      () => expect.element(editor()).toHaveValue('seen three times today'),
    ],
    [
      'the title',
      async () => {
        await testId('ticket-menu').click();
        await page.getByRole('menuitem', { name: 'Rename', exact: true }).click();
        await testId('title-input').fill('Checkout fails for guests');
        await testId('save-title').click();
        await expect.element(testId('rename')).toHaveTextContent('You are signed out.');
      },
      () => testId('rename').getByRole('alert'),
      () => expect.element(testId('title-input')).toHaveValue('Checkout fails for guests'),
    ],
  ])('what %s said about the session goes, and the text stays', async (_name, write, said, stays) => {
    const desk = await openPages('/tickets/DESK-1', { ...withComments(MINE), watched: true });
    await expect.element(testId('comment-edit')).toBeVisible();
    desk.state.ended = true;
    await write();
    await button('Back to the page').click();

    desk.state.ended = false;
    window.dispatchEvent(new Event('focus'));

    await expect.poll(() => said().query()).toBeNull();
    await stays();
  });
});

describe('a new ticket the desk refused', () => {
  const dialog = () => testId('new-ticket-dialog');

  async function refuseATicket(desk: PagesDesk): Promise<void> {
    await testId('new-ticket-button').click();
    await expect.element(title()).toBeVisible();
    await page.getByRole('textbox', { name: 'Current situation' }).fill(`It prints ${SECRET} on the page.`);
    await title().fill('Login shows a password');
    await page.getByRole('textbox', { name: 'Steps to reproduce' }).fill('Open the login.');
    await page.getByRole('textbox', { name: 'Expected result' }).fill('No password.');
    desk.state.refuse.add('patch');
    await testId('new-ticket-submit').click();
    await expect.element(dialog()).toHaveTextContent('This looks like a password or key');
  }

  async function reopen(): Promise<void> {
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => dialog().query()).toBeNull();
    await testId('new-ticket-button').click();
    await expect.element(title()).toBeVisible();
  }

  test('keeps the text and the reason in the tab, and in no store of the browser', async () => {
    const desk = await openPages('/board');
    await refuseATicket(desk);
    expect(await keptByTheBrowser()).not.toContain('Tr0ub4dor');

    await reopen();

    await expect
      .element(page.getByRole('textbox', { name: 'Current situation' }))
      .toHaveValue(`It prints ${SECRET} on the page.`);
    await expect.element(dialog()).toHaveTextContent('This looks like a password or key');
    await title().fill('Login shows a password in clear');
    expect(await keptByTheBrowser()).not.toContain('Tr0ub4dor');
    await reopen();
    await expect.element(title()).toHaveValue('Login shows a password in clear');
    expect(asksBeforeLeaving()).toBe(true);
    await userEvent.keyboard('{Escape}');
    await signOut();
    await barSays('What you typed is not sent. Leave?');
  });

  test('stays out of the store in a second tab that types the same', async () => {
    const desk = await openPages('/board');
    await refuseATicket(desk);
    const [name] = Object.keys(window.localStorage).filter((key) => key.startsWith('desk.draft.u-alice.new'));
    expect(name).toBe('desk.draft.u-alice.new:closed');
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => dialog().query()).toBeNull();

    await openPages('/board');
    const second = testId('new-ticket-button').nth(1);
    await second.click();
    await expect.element(title()).toBeVisible();
    await title().fill(`Login shows ${SECRET}`);

    expect(await keptByTheBrowser()).not.toContain('Tr0ub4dor');
    await userEvent.keyboard('{Escape}');
    await expect.poll(() => dialog().query()).toBeNull();
    await second.click();
    await expect.element(title()).toHaveValue(`Login shows ${SECRET}`);
  });

  test('that is filed leaves nothing behind', async () => {
    const desk = await openPages('/board');
    await refuseATicket(desk);
    desk.state.refuse.clear();
    await page.getByRole('textbox', { name: 'Current situation' }).fill('It prints the password on the page.');
    await testId('new-ticket-submit').click();

    await barSays('is filed.');
    expect(asksBeforeLeaving()).toBe(false);
    await testId('new-ticket-button').click();
    await expect.element(title()).toHaveValue('');
  });

  test('that is started over is gone from the tab, and comes back when asked', async () => {
    const desk = await openPages('/board');
    await refuseATicket(desk);
    await button('Start over').click();
    await expect.element(title()).toHaveValue('');
    expect(asksBeforeLeaving()).toBe(false);

    await button('Bring it back').click();

    await expect.element(title()).toHaveValue('Login shows a password');
    await expect.element(dialog()).toHaveTextContent('This looks like a password or key');
    expect(await keptByTheBrowser()).not.toContain('Tr0ub4dor');
    expect(asksBeforeLeaving()).toBe(true);
  });
});
