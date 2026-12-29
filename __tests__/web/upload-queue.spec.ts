import {
  answerDraftName,
  closeDraft,
  commentDraftName,
  type DraftStorage,
  forgetDrafts,
  hasCommentDrafts,
  isClosed,
  keepDraft,
  newTicketDraftName,
  openDraft,
  readDraft,
} from '@web/draft-store.ts';
import { writeRefusal } from '@web/refusal-model.ts';
import { leaveUploads, takeUploads } from '@web/upload-handover.ts';
import {
  createUploadQueue,
  type Failure,
  type Finished,
  pastedFiles,
  patientQuestion,
  screenshotName,
  sortUploads,
  uploadSentence,
} from '@web/upload-queue.ts';
import { describe, expect, test } from 'vitest';

const LIMITS = { maxBytes: 100, perTicket: 3 };

function file(name: string, size = 10) {
  return { name, size, type: 'image/png' };
}

type Answer = (failure: Failure | null) => void;

function recording() {
  const sent: [string, boolean][] = [];
  const answers = new Map<string, Answer>();
  const signals = new Map<string, AbortSignal>();
  const finished: Finished[] = [];
  const queue = createUploadQueue<ReturnType<typeof file>>(
    (next, confirmed, signal) => {
      sent.push([next.name, confirmed]);
      signals.set(next.name, signal);
      return new Promise((resolve) => answers.set(next.name, resolve));
    },
    (batch) => finished.push(batch),
  );
  const answer = async (name: string, failure: Failure | null = null) => {
    answers.get(name)?.(failure);
    await Promise.resolve();
  };
  const found = (name: string) => queue.state().find((item) => item.file.name === name);
  const shown = () => queue.state().map((item) => [item.file.name, item.state, item.problem]);
  const id = (name: string) => found(name)?.id ?? -1;
  const again = (name: string) => found(name)?.again;
  return { queue, sent, finished, signals, answer, shown, id, again };
}

describe('files on their way to a ticket', () => {
  test('that do not fit are named with why, and the others go on', () => {
    const { fits, refused } = sortUploads(
      [file('big.png', 101), file('c.png'), file('d.png'), file('e.png'), file('f.png', 0)],
      { limits: LIMITS, count: 1 },
    );

    expect(fits.map((found) => found.name)).toEqual(['c.png', 'd.png']);
    expect(refused.map((found) => [found.file.name, found.why])).toEqual([
      ['big.png', 'Too large: 101 B. The limit is 100 B.'],
      ['e.png', 'A ticket holds at most 3 files. Remove 1 first.'],
      ['f.png', 'A ticket holds at most 3 files. Remove 1 first.'],
    ]);
  });

  test('that lie about what they are are refused at once, like the desk would refuse them', () => {
    const lying = file('lying.png');
    const { fits, refused } = sortUploads([lying, file('ok.png')], {
      limits: LIMITS,
      count: 0,
      wrong: new Map([[lying, 'The file name says one type but the content is another.']]),
    });

    expect(fits.map((found) => found.name)).toEqual(['ok.png']);
    expect(refused.map((found) => found.file.name)).toEqual(['lying.png']);
  });

  test('are counted in the bar, and named there only when all went in', () => {
    expect(uploadSentence({ added: ['a.png'], refused: 0, failed: 0 })).toBe('a.png added.');
    expect(uploadSentence({ added: ['a.png', 'b.png'], refused: 0, failed: 0 })).toBe('2 files added.');
    expect(uploadSentence({ added: ['a.png', 'b.png'], refused: 6, failed: 0 })).toBe('2 files added, 6 refused.');
    expect(uploadSentence({ added: [], refused: 3, failed: 0 })).toBe('3 files refused.');
    expect(uploadSentence({ added: [], refused: 1, failed: 0 })).toBe('1 file refused.');
    expect(uploadSentence({ added: ['a.png'], refused: 0, failed: 1 })).toBe('1 file added, 1 not added.');
    expect(uploadSentence({ added: [], refused: 1, failed: 2 })).toBe('1 file refused, 2 not added.');
  });

  test('are asked about once, all of them, where the project asks for it', () => {
    expect(patientQuestion(['a.png'])).toBe('Does a.png show patient data?');
    expect(patientQuestion(['a.png', 'b.png'])).toBe('Do these files show patient data?');
  });

  test('are sent one after the other, and said together when all have arrived', async () => {
    const { queue, sent, finished, answer, shown } = recording();

    queue.add([file('a.png'), file('b.png')], true);
    expect(sent).toEqual([['a.png', true]]);
    expect(shown()).toEqual([
      ['a.png', 'sending', null],
      ['b.png', 'waiting', null],
    ]);
    await answer('a.png');
    expect(finished).toEqual([]);
    await answer('b.png');

    expect(sent).toEqual([
      ['a.png', true],
      ['b.png', true],
    ]);
    expect(shown()).toEqual([]);
    expect(finished).toEqual([{ added: ['a.png', 'b.png'], refused: 0, failed: 0 }]);
  });

  test('that failed stay with why, and only a failure that a second try can help offers one', async () => {
    const { queue, sent, finished, answer, shown, id, again } = recording();
    queue.add([file('a.png'), file('b.png'), file('c.png')], false);

    await answer('a.png', { problem: 'The file store did not answer.', again: true });
    await answer('b.png', { problem: 'The file is damaged.', again: false });
    await answer('c.png');

    expect(shown()).toEqual([
      ['a.png', 'failed', 'The file store did not answer.'],
      ['b.png', 'failed', 'The file is damaged.'],
    ]);
    expect([again('a.png'), again('b.png')]).toEqual([true, false]);
    expect(finished).toEqual([{ added: ['c.png'], refused: 1, failed: 1 }]);
    queue.retry(id('a.png'));
    await answer('a.png');
    expect(sent.map(([name]) => name)).toEqual(['a.png', 'b.png', 'c.png', 'a.png']);
    expect(finished.at(-1)).toEqual({ added: ['a.png'], refused: 0, failed: 0 });
  });

  test('that were refused before they went stand at once, and are counted with the others when told', async () => {
    const { queue, finished, answer, shown, again } = recording();

    const tell = queue.refuse([{ file: file('big.png'), why: 'The file is too large.' }]);
    expect(shown()).toEqual([['big.png', 'failed', 'The file is too large.']]);
    expect(finished).toEqual([]);
    queue.add([file('a.png')], false);
    tell();
    expect(finished).toEqual([]);
    await answer('a.png');

    expect(shown()).toEqual([['big.png', 'failed', 'The file is too large.']]);
    expect(again('big.png')).toBe(false);
    expect(finished).toEqual([{ added: ['a.png'], refused: 1, failed: 0 }]);
    queue.refuse([{ file: file('c.zip'), why: 'Only images.' }])();
    expect(finished.at(-1)).toEqual({ added: [], refused: 1, failed: 0 });
  });

  test('that are cancelled are not sent, or stop on the way', async () => {
    const { queue, sent, finished, signals, answer, shown, id } = recording();
    queue.add([file('a.png'), file('b.png'), file('c.png')], false);

    queue.cancel(id('b.png'));
    queue.cancel(id('a.png'));
    await answer('a.png');

    expect(signals.get('a.png')?.aborted).toBe(true);
    expect(sent.map(([name]) => name)).toEqual(['a.png', 'c.png']);
    await answer('c.png');
    expect(shown()).toEqual([]);
    expect(finished).toEqual([{ added: ['c.png'], refused: 0, failed: 0 }]);
  });

  test('handed over as failed stand with why, and go when somebody tries again', async () => {
    const { queue, sent, finished, answer, shown, id } = recording();

    queue.fail([]);
    queue.fail([{ file: file('b.png'), confirmed: true, problem: 'The file store did not answer.', again: true }]);

    expect(sent).toEqual([]);
    expect(shown()).toEqual([['b.png', 'failed', 'The file store did not answer.']]);
    queue.retry(id('b.png'));
    await answer('b.png');
    expect(sent).toEqual([['b.png', true]]);
    expect(shown()).toEqual([]);
    expect(finished).toEqual([{ added: ['b.png'], refused: 0, failed: 0 }]);
  });

  test('come from a paste, unless it is text that goes into a field', () => {
    const data = { files: [file('image.png')], types: ['Files', 'text/plain'] };
    expect(pastedFiles(data, false)).toHaveLength(1);
    expect(pastedFiles(data, true)).toHaveLength(0);
    expect(pastedFiles({ ...data, types: ['Files'] }, true)).toHaveLength(1);
    expect(pastedFiles(null, false)).toHaveLength(0);
  });

  test('get a name of their own when they were pasted as a picture, in the time of the reader', () => {
    const at = '2026-12-25T18:18:45.123Z';
    expect(screenshotName('image.png', at, 'Asia/Ho_Chi_Minh')).toBe('screenshot 2026-12-26 01.18.45.png');
    expect(screenshotName('image.JPG', at, 'UTC')).toBe('screenshot 2026-12-25 18.18.45.jpg');
    expect(screenshotName('receipt.png', at, 'UTC')).toBe('receipt.png');
  });
});

function memoryStorage(): DraftStorage & { names(): string[] } {
  const kept = new Map<string, string>();
  return {
    getItem: (name) => kept.get(name) ?? null,
    setItem: (name, value) => void kept.set(name, value),
    removeItem: (name) => void kept.delete(name),
    key: (index) => [...kept.keys()][index] ?? null,
    get length() {
      return kept.size;
    },
    names: () => [...kept.keys()],
  };
}

describe('files handed to a new ticket', () => {
  test('are taken once, by their own ticket', () => {
    const left = [{ file: new File(['x'], 'a.md'), confirmed: false, problem: 'The file is empty.', again: false }];

    leaveUploads('DESK-7', left);
    leaveUploads('DESK-8', []);

    expect(takeUploads('DESK-8')).toEqual([]);
    expect(takeUploads('DESK-7')).toEqual(left);
    expect(takeUploads('DESK-7')).toEqual([]);
  });
});

describe('a comment that was not sent', () => {
  test('is kept for one person and one ticket', () => {
    const storage = memoryStorage();
    keepDraft(storage, commentDraftName('user-1', 'SHOP-1'), 'half a sentence');
    expect(readDraft(storage, commentDraftName('user-1', 'SHOP-1'))).toBe('half a sentence');
    expect(readDraft(storage, commentDraftName('user-2', 'SHOP-1'))).toBe('');
    keepDraft(storage, commentDraftName('user-1', 'SHOP-1'), '  ');
    expect(storage.names()).toEqual([]);
  });

  test('counts for its writer alone when somebody signs out', () => {
    const storage = memoryStorage();
    keepDraft(storage, answerDraftName('user-1', 'SHOP-1'), 'comment');
    keepDraft(storage, newTicketDraftName('user-1'), '{"title":""}');
    keepDraft(storage, commentDraftName('user-2', 'SHOP-1'), 'theirs');
    storage.setItem(commentDraftName('user-1', 'SHOP-3'), '   ');
    expect(hasCommentDrafts(storage, 'user-1')).toBe(false);

    keepDraft(storage, commentDraftName('user-1', 'SHOP-2'), 'mine');

    expect(hasCommentDrafts(storage, 'user-1')).toBe(true);
    expect(hasCommentDrafts(null, 'user-1')).toBe(false);
  });

  test('that the desk refused closes its place, with no text in the mark, until it is sent or emptied', () => {
    const storage = memoryStorage();
    const name = commentDraftName('user-1', 'SHOP-1');
    const held = () => storage.names().map((each) => `${each}=${storage.getItem(each)}`);
    keepDraft(storage, name, 'password=1');

    closeDraft(storage, name);
    keepDraft(storage, name, 'password=1 and more');

    expect(held().join(' ')).not.toContain('password');
    expect(isClosed(storage, name)).toBe(true);
    expect(isClosed(storage, commentDraftName('user-1', 'SHOP-2'))).toBe(false);
    expect(hasCommentDrafts(storage, 'user-1')).toBe(false);
    keepDraft(storage, name, '  ');
    expect(isClosed(storage, name)).toBe(false);
    closeDraft(storage, name);
    openDraft(storage, name);
    keepDraft(storage, name, 'other words');
    expect(readDraft(storage, name)).toBe('other words');
    closeDraft(storage, name);
    forgetDrafts(storage);
    expect(storage.names()).toEqual([]);
  });

  test('goes with the sign-out, and nothing else does', () => {
    const storage = memoryStorage();
    storage.setItem('desk.theme', 'dark');
    keepDraft(storage, commentDraftName('user-1', 'SHOP-1'), 'one');
    keepDraft(storage, commentDraftName('user-1', 'SHOP-2'), 'two');
    forgetDrafts(storage);
    expect(storage.names()).toEqual(['desk.theme']);
  });

  test('is only in the field when the browser refuses storage', () => {
    const refuse = () => {
      throw new Error('refused');
    };
    const storage: DraftStorage = { getItem: refuse, setItem: refuse, removeItem: refuse, key: refuse, length: 1 };
    expect(() => keepDraft(storage, 'name', 'text')).not.toThrow();
    expect(() => forgetDrafts(storage)).not.toThrow();
    expect(hasCommentDrafts(storage, 'user-1')).toBe(false);
    expect(readDraft(storage, 'name')).toBe('');
    expect(readDraft(null, 'name')).toBe('');
  });
});

describe('a refused text', () => {
  test('says that it was not saved, and each rule once', () => {
    const found = writeRefusal({
      kind: 'request_failed',
      status: 422,
      code: 'text_refused',
      detail: {
        gate: [
          { field: 'body', rule: 'secret' },
          { field: 'title', rule: 'secret' },
        ],
      },
    });
    expect(found).toEqual({
      refused: true,
      message: 'Not saved. This looks like a password or key. Take it out.',
    });
  });

  test('is not confused with another failure', () => {
    expect(writeRefusal({ kind: 'request_failed', status: 500, code: 'internal' }).refused).toBe(false);
  });
});
