import type { ApiError, TicketComment } from '@web/api.ts';
import {
  type CommentEditOutcome,
  type CommentEditorState,
  canEditComment,
  commentSaid,
  createCommentEditor,
  createCommentEditors,
  editRefusalReloads,
  type HeldEdit,
  type HeldEdits,
  overtakenSentence,
  replaceComment,
} from '@web/comment-model.ts';
import { describe, expect, test } from 'vitest';

const ME = 'u-bob';
const ALICE = 'u-alice';

function comment(id: string, author: TicketComment['author'], body = `body ${id}`): TicketComment {
  return { id, body, kind: 'comment', author, createdAt: '2026-12-14T08:00:00.000Z', editedAt: null };
}

const bob = (id: string) => comment(id, { kind: 'user', userId: ME, handle: 'bob' });
const alice = (id: string) => comment(id, { kind: 'user', userId: ALICE, handle: 'alice' });
const agent = (id: string) => comment(id, { kind: 'agent', userId: null, handle: null });

describe('what a comment is', () => {
  test.concurrent('a question is said as asked and never edited, an answer as answered', () => {
    const question = { ...bob('c1'), kind: 'question' as const };
    const reply = { ...bob('c2'), answers: 'c1' };

    expect([question, reply, bob('c3'), { ...bob('c4'), kind: 'feedback' as const }].map(commentSaid)).toEqual([
      'asked',
      'answered',
      null,
      'feedback',
    ]);
    expect([canEditComment([question], 'c1', ME), canEditComment([question, reply], 'c2', ME)]).toEqual([false, true]);
  });
});

describe('canEditComment', () => {
  test.concurrent('my last comment is editable, alone or after comments of other people', () => {
    expect(canEditComment([bob('c1')], 'c1', ME)).toBe(true);
    expect(canEditComment([alice('c1'), bob('c2')], 'c2', ME)).toBe(true);
  });

  test.concurrent('only the last comment of the ticket is edited, not an earlier one of mine', () => {
    expect(canEditComment([bob('c1'), bob('c2')], 'c1', ME)).toBe(false);
    expect(canEditComment([bob('c1'), bob('c2')], 'c2', ME)).toBe(true);
    expect(canEditComment([bob('c1'), alice('c2'), bob('c3')], 'c3', ME)).toBe(true);
    expect(canEditComment([bob('c1'), alice('c2'), bob('c3')], 'c1', ME)).toBe(false);
  });

  test.concurrent('a comment that came through an AI client is not edited here', () => {
    expect(canEditComment([{ ...bob('c1'), via: 'mcp' }], 'c1', ME)).toBe(false);
    expect(canEditComment([{ ...bob('c1'), via: 'mcp' }, bob('c2')], 'c2', ME)).toBe(true);
    expect(canEditComment([bob('c1'), { ...bob('c2'), via: 'mcp' }], 'c1', ME)).toBe(false);
  });

  test.concurrent('a later agent, system or GitHub comment locks it like a person does', () => {
    expect(canEditComment([bob('c1'), agent('c2')], 'c1', ME)).toBe(false);
    expect(canEditComment([bob('c1'), comment('c2', { kind: 'system', userId: null, handle: null })], 'c1', ME)).toBe(
      false,
    );
    expect(canEditComment([bob('c1'), comment('c2', { kind: 'github', userId: null, handle: null })], 'c1', ME)).toBe(
      false,
    );
  });

  test.concurrent('a comment of somebody else, of an agent, or one that is not in the list is never editable', () => {
    expect(canEditComment([alice('c1')], 'c1', ME)).toBe(false);
    expect(canEditComment([agent('c1')], 'c1', ME)).toBe(false);
    expect(canEditComment([comment('c1', { kind: 'user', userId: null, handle: null })], 'c1', ME)).toBe(false);
    expect(canEditComment([bob('c1')], 'missing', ME)).toBe(false);
    expect(canEditComment([], 'c1', ME)).toBe(false);
  });
});

describe('editing refusals', () => {
  const refused = (code: string, status: number): ApiError => ({ kind: 'request_failed', status, code });

  test.concurrent('a refusal that says the list is out of date reloads it, anything else leaves it', () => {
    expect(editRefusalReloads(refused('comment_has_reply', 409))).toBe(true);
    expect(editRefusalReloads(refused('comment_not_found', 404))).toBe(true);
    expect(editRefusalReloads(refused('not_comment_author', 403))).toBe(true);
    expect(editRefusalReloads(refused('invalid_request', 400))).toBe(false);
    expect(editRefusalReloads({ kind: 'network' })).toBe(false);
    expect(editRefusalReloads({ kind: 'unauthorized' })).toBe(false);
  });

  test.concurrent('replaceComment swaps only the edited comment and keeps the order', () => {
    const edited = { ...bob('c2'), body: 'new text', editedAt: '2026-12-14T09:00:00.000Z' };

    const next = replaceComment([alice('c1'), bob('c2'), alice('c3')], edited);

    expect(next.map((item) => [item.id, item.body])).toEqual([
      ['c1', 'body c1'],
      ['c2', 'new text'],
      ['c3', 'body c3'],
    ]);
    expect(next[1]?.editedAt).toBe('2026-12-14T09:00:00.000Z');
  });
});

type PendingSave = { body: string; settle: (outcome: CommentEditOutcome) => void };

function editorWithDeferredSaves(restored: HeldEdit | null = null) {
  const states: CommentEditorState[] = [];
  const saves: PendingSave[] = [];
  const sends: PendingSave[] = [];
  const deferred = (into: PendingSave[]) => (body: string) =>
    new Promise<CommentEditOutcome>((resolve) => {
      into.push({ body, settle: resolve });
    });
  const editor = createCommentEditor({
    save: deferred(saves),
    send: deferred(sends),
    restored,
    onChange: (state) => {
      states.push(state);
    },
  });
  return { editor, saves, sends, states };
}

describe('comment editor', () => {
  test.concurrent('while a save is pending the draft, Cancel, a second Save and reopening change nothing', async () => {
    const { editor, saves, states } = editorWithDeferredSaves();

    editor.open('first text');
    editor.type('  second text  ');
    const saving = editor.submit();
    const whileSaving = editor.state();
    editor.type('typed while saving');
    editor.cancel();
    editor.open('another body');
    const again = editor.submit();

    expect(editor.state()).toBe(whileSaving);
    expect(whileSaving).toMatchObject({ phase: 'saving', draft: '  second text  ' });
    expect(saves.map((save) => save.body)).toEqual(['second text']);
    saves[0]?.settle({ ok: true });
    await Promise.all([saving, again]);

    expect(editor.state()).toMatchObject({ phase: 'closed', error: null, refused: false });
    expect(saves).toHaveLength(1);
    expect(states.map((state) => state.phase)).toEqual(['editing', 'editing', 'saving', 'closed']);
  });

  test.concurrent('a save that fails for a reason that may pass again keeps the draft and can be retried', async () => {
    const { editor, saves } = editorWithDeferredSaves();
    editor.open('first text');
    editor.type('second text');

    const failing = editor.submit();
    saves[0]?.settle({ ok: false, message: 'The server could not be reached.', final: false });
    await failing;

    expect(editor.state()).toMatchObject({
      phase: 'editing',
      draft: 'second text',
      error: 'The server could not be reached.',
      refused: false,
    });
    const retry = editor.submit();
    saves[1]?.settle({ ok: true });
    await retry;
    expect(saves.map((save) => save.body)).toEqual(['second text', 'second text']);
    expect(editor.state().phase).toBe('closed');
  });

  test.concurrent(
    'a final refusal keeps the draft and refuses Save and reopening whatever the reloaded list says',
    async () => {
      const { editor, saves } = editorWithDeferredSaves();
      editor.open('first text');
      editor.type('second text');

      const refused = editor.submit();
      saves[0]?.settle({ ok: false, message: 'Someone replied.', final: true });
      await refused;

      expect(editor.state()).toMatchObject({
        phase: 'editing',
        draft: 'second text',
        error: 'Someone replied.',
        refused: true,
      });
      void editor.submit();
      expect(saves).toHaveLength(1);
      expect(editor.state().draft).toBe('second text');

      editor.cancel();
      editor.open('first text');
      expect(editor.state()).toMatchObject({ phase: 'closed', refused: true });
      void editor.submit();
      expect(saves).toHaveLength(1);
    },
  );

  test.concurrent('an empty or unchanged draft closes without a request, and Save sends the trimmed text', async () => {
    const { editor, saves } = editorWithDeferredSaves();

    editor.open('first text');
    editor.type('  first text ');
    await editor.submit();
    expect(editor.state().phase).toBe('closed');

    editor.open('first text');
    editor.type('   ');
    await editor.submit();
    expect(editor.state().phase).toBe('closed');
    expect(saves).toHaveLength(0);

    editor.open('first text');
    editor.type('  changed ');
    const saving = editor.submit();
    expect(saves.map((save) => save.body)).toEqual(['changed']);
    saves[0]?.settle({ ok: true });
    await saving;
  });

  test.concurrent('Cancel closes the editor and drops the error, and reopening starts from the comment text', () => {
    const { editor } = editorWithDeferredSaves();
    editor.open('first text');
    editor.type('half written');

    editor.cancel();
    expect(editor.state()).toMatchObject({ phase: 'closed', error: null });
    editor.open('first text');

    expect(editor.state()).toMatchObject({ phase: 'editing', draft: 'first text', original: 'first text' });
  });
});

type PendingRegistrySave = PendingSave & { commentId: string };

function memoryOfEdits() {
  const kept = new Map<string, HeldEdit>();
  const held: HeldEdits = {
    read: (commentId) => kept.get(commentId) ?? null,
    write: (commentId, edit) => {
      if (edit === null) kept.delete(commentId);
      else kept.set(commentId, edit);
    },
  };
  return { kept, held };
}

function editorsWithDeferredSaves(held: HeldEdits = memoryOfEdits().held) {
  const saves: PendingRegistrySave[] = [];
  const editors = createCommentEditors({
    save: (commentId, body) =>
      new Promise<CommentEditOutcome>((resolve) => {
        saves.push({ commentId, body, settle: resolve });
      }),
    send: async () => ({ ok: true }),
    overtaken: () => null,
    held,
  });
  return { editors, saves };
}

describe('comment editors (the state that outlives the Comments tab)', () => {
  test.concurrent(
    'a final refusal survives the comment list being unmounted and mounted again, so Edit stays closed and the draft stays',
    async () => {
      const { editors, saves } = editorsWithDeferredSaves();
      const first = editors.editor('c1');
      first.open('first text');
      first.type('second text');

      const refused = first.submit();
      saves[0]?.settle({ ok: false, message: 'Someone replied.', final: true });
      await refused;

      const remounted = editors.editor('c1');
      expect(remounted).toBe(first);
      expect(remounted.state()).toMatchObject({
        phase: 'editing',
        draft: 'second text',
        error: 'Someone replied.',
        refused: true,
      });
      void remounted.submit();
      remounted.cancel();
      remounted.open('first text');
      expect(remounted.state()).toMatchObject({ phase: 'closed', refused: true });
      void remounted.submit();
      expect(saves).toHaveLength(1);
    },
  );

  test.concurrent('each comment has its own editor, and a save is addressed to the comment of its editor', async () => {
    const { editors, saves } = editorsWithDeferredSaves();
    const first = editors.editor('c1');
    first.open('first text');
    first.type('changed');
    const saving = first.submit();
    saves[0]?.settle({ ok: false, message: 'Someone replied.', final: true });
    await saving;

    const second = editors.editor('c2');
    expect(second).not.toBe(first);
    expect(second.state()).toMatchObject({ phase: 'closed', refused: false });
    second.open('other text');
    second.type('other change');
    const secondSaving = second.submit();
    saves[1]?.settle({ ok: true });
    await secondSaving;

    expect(saves.map((save) => [save.commentId, save.body])).toEqual([
      ['c1', 'changed'],
      ['c2', 'other change'],
    ]);
    expect(second.state().phase).toBe('closed');
    expect(first.state().refused).toBe(true);
  });

  test.concurrent(
    'a save that settles while nobody is subscribed is recorded, and a subscriber is told of changes only',
    async () => {
      const { editors, saves } = editorsWithDeferredSaves();
      const told: string[] = [];
      const unsubscribe = editors.subscribe(() => {
        told.push(editors.editor('c1').state().phase);
      });
      const editor = editors.editor('c1');
      editor.open('first text');
      editor.type('second text');
      const saving = editor.submit();
      expect(told).toEqual(['editing', 'editing', 'saving']);

      unsubscribe();
      saves[0]?.settle({ ok: true });
      await saving;

      expect(told).toEqual(['editing', 'editing', 'saving']);
      expect(editors.editor('c1').state()).toMatchObject({ phase: 'closed', error: null });
    },
  );
});

describe('a changed comment that somebody has answered', () => {
  const names = new Map([
    ['u-alice', 'Alice Novak'],
    ['u-dana', 'Dana Fischer'],
  ]);
  const nameOf = (userId: string) => names.get(userId) ?? null;
  const dana = (id: string) => comment(id, { kind: 'user', userId: 'u-dana', handle: 'dana' });
  const said = (...newer: TicketComment[]) => overtakenSentence([bob('c1'), ...newer], 'c1', ME, nameOf);

  test.concurrent.each<[string, TicketComment[], string | null]>([
    ['nobody has written since', [], null],
    ['somebody else', [dana('c2')], 'Dana has answered, so your comment stays.'],
    ['their AI client', [{ ...dana('c2'), via: 'mcp' }], "Dana's AI has answered, so your comment stays."],
    ['the reader', [bob('c2')], 'You have written another one, so your comment stays.'],
    ["the reader's AI client", [{ ...bob('c2'), via: 'mcp' }], 'Your AI has answered, so your comment stays.'],
    ['somebody and then the reader', [dana('c2'), bob('c3')], 'Dana has answered, so your comment stays.'],
    ['the AI agent', [agent('c2')], 'The AI agent has answered, so your comment stays.'],
    [
      'the desk',
      [comment('c2', { kind: 'system', userId: null, handle: null })],
      'The desk has answered, so your comment stays.',
    ],
    [
      'somebody without a name',
      [comment('c2', { kind: 'user', userId: 'u-x', handle: null })],
      'Somebody has answered, so your comment stays.',
    ],
  ])('%s', (_name, newer, sentence) => {
    expect(said(...newer)).toBe(sentence);
  });

  test.concurrent('says nothing of a comment that is not there', () => {
    expect(overtakenSentence([dana('c2')], 'c1', ME, nameOf)).toBeNull();
  });

  test.concurrent('is sent as a new comment with its text, and the editor closes', async () => {
    const { editor, saves, sends } = editorWithDeferredSaves();
    editor.open('first text');
    editor.type('  second text  ');

    const sending = editor.sendAsNew();
    expect(editor.state().phase).toBe('saving');
    sends[0]?.settle({ ok: true });
    await sending;

    expect(sends.map((send) => send.body)).toEqual(['second text']);
    expect(saves).toEqual([]);
    expect(editor.state().phase).toBe('closed');
  });

  test.concurrent('keeps the text and says why when the new comment does not go', async () => {
    const { editor, sends } = editorWithDeferredSaves();
    editor.open('first text');
    editor.type('second text');

    const failing = editor.sendAsNew();
    sends[0]?.settle({ ok: false, message: 'The desk does not answer.', final: false });
    await failing;

    expect(editor.state()).toMatchObject({
      phase: 'editing',
      draft: 'second text',
      error: 'The desk does not answer.',
    });
    editor.type('   ');
    void editor.sendAsNew();
    expect(sends).toHaveLength(1);
  });

  test.concurrent('refused for what it says is kept in the memory of the tab, and found again', async () => {
    const { held, kept } = memoryOfEdits();
    const first = editorsWithDeferredSaves(held);
    first.editors.editor('c1').open('first text');
    first.editors.editor('c1').type('password=1');
    const refused = first.editors.editor('c1').submit();
    first.saves[0]?.settle({ ok: false, message: 'Not saved.', final: false, held: true });
    await refused;

    expect(kept.get('c1')).toEqual({ original: 'first text', draft: 'password=1', error: 'Not saved.' });
    const later = editorsWithDeferredSaves(held);
    expect(later.editors.editor('c1').state()).toMatchObject({
      phase: 'editing',
      draft: 'password=1',
      error: 'Not saved.',
      held: true,
    });
    later.editors.editor('c1').cancel();
    expect(kept.size).toBe(0);
  });

  test.concurrent('that goes, or that the reader changes back, leaves the memory', async () => {
    const { held, kept } = memoryOfEdits();
    const { editors, saves } = editorsWithDeferredSaves(held);
    const editor = editors.editor('c1');
    editor.open('first text');
    editor.type('password=1');
    const refused = editor.submit();
    saves[0]?.settle({ ok: false, message: 'Not saved.', final: false, held: true });
    await refused;
    editor.type('better');
    expect(kept.get('c1')?.draft).toBe('better');

    const saving = editor.submit();
    saves[1]?.settle({ ok: true });
    await saving;

    expect(kept.size).toBe(0);
    expect(editor.state()).toMatchObject({ phase: 'closed', held: false });
  });

  test.concurrent('every changed edit is kept in the memory of the tab, not only a refused one', () => {
    const { held, kept } = memoryOfEdits();
    const { editors } = editorsWithDeferredSaves(held);
    const editor = editors.editor('c1');

    editor.open('first text');
    expect(kept.size).toBe(0);
    editor.type('first text, and more');
    expect(kept.get('c1')).toEqual({ original: 'first text', draft: 'first text, and more', error: null });
    expect(editorsWithDeferredSaves(held).editors.editor('c1').state()).toMatchObject({
      phase: 'editing',
      draft: 'first text, and more',
      held: false,
    });
    editor.type('first text  ');
    expect(kept.size).toBe(0);
    editor.type('second text');
    editor.cancel();

    expect(kept.size).toBe(0);
  });

  test.concurrent('a page that is gone writes nothing over what was typed since', async () => {
    const { held, kept } = memoryOfEdits();
    const first = editorsWithDeferredSaves(held);
    first.editors.editor('c1').open('first text');
    first.editors.editor('c1').type('second text');
    const failing = first.editors.editor('c1').submit();
    first.editors.present(false);
    const later = editorsWithDeferredSaves(held);
    later.editors.editor('c1').type('third text');

    first.saves[0]?.settle({ ok: false, message: 'The desk does not answer.', final: false });
    await failing;

    expect(kept.get('c1')?.draft).toBe('third text');
  });

  test.concurrent.each([
    ['takes what it sent out of the memory', 'second text', 0],
    ['leaves what was typed since', 'third text', 1],
  ])('a save that arrives after its page is gone %s', async (_what, typed, left) => {
    const { held, kept } = memoryOfEdits();
    const first = editorsWithDeferredSaves(held);
    first.editors.editor('c1').open('first text');
    first.editors.editor('c1').type('second text');
    const saving = first.editors.editor('c1').submit();
    first.editors.present(false);
    editorsWithDeferredSaves(held).editors.editor('c1').type(typed);

    first.saves[0]?.settle({ ok: true });
    await saving;

    expect(kept.size).toBe(left);
  });

  test.concurrent('a server that says somebody answered keeps the draft and says so', async () => {
    const { editor, saves } = editorWithDeferredSaves();
    editor.open('first text');
    editor.type('second text');

    const refused = editor.submit();
    saves[0]?.settle({ ok: false, message: 'Someone replied.', final: true, replied: true });
    await refused;

    expect(editor.state()).toMatchObject({
      phase: 'editing',
      draft: 'second text',
      error: null,
      refused: true,
      replied: true,
    });
  });
});
