import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import { describeApiError } from '@web/board-model.ts';
import {
  changedByOf,
  differing,
  leftUnsaved,
  notSaved,
  passing,
  rebased,
  savedFirst,
  savedSentence,
  staleSentence,
  theirsSentence,
} from '@web/settings-save-model.ts';
import { describe, expect, test } from 'vitest';

const NOW = new Date(2026, 11, 25, 15, 0).toISOString();
const AT_TWO = new Date(2026, 11, 25, 14, 2).toISOString();

describe('the words of a save', () => {
  test('name the first name of whoever saved first, and nobody for the desk itself', () => {
    expect(savedFirst('Farah Haddad')).toBe('Farah saved this first.');
    expect(savedFirst('bob')).toBe('bob saved this first.');
    expect(savedFirst(null)).toBe('Somebody else saved this first.');
  });

  test('name 1 or 2 things that were saved, once each, and no longer list', () => {
    expect(savedSentence(['Name'])).toBe('Name saved.');
    expect(savedSentence(['Name', 'Labels'])).toBe('Name and labels saved.');
    expect(savedSentence(['Name', 'What it is', 'Rules', 'Labels'])).toBe('Saved.');
    expect(savedSentence(['Name', 'What it is', 'Rules'])).toBe('Saved.');
    expect(savedSentence(['Key', 'AI agent', 'Key'])).toBe('Key and AI agent saved.');
    expect(savedSentence([])).toBe('Saved.');
  });

  test('keep a name of its own as it is written', () => {
    expect(savedSentence(['Web pages'])).toBe('Web pages saved.');
    expect(savedSentence(['Trace viewer', 'Grafana', 'Grafana'])).toBe('Trace viewer and Grafana saved.');
    expect(savedSentence(['Name', 'VictoriaLogs address'])).toBe('Name and VictoriaLogs address saved.');
    expect(savedSentence(['Name', 'Grafana'])).toBe('Name and Grafana saved.');
  });

  test('show what they saved, on one line and not too long', () => {
    expect(theirsSentence('Farah Haddad', 'Web shop')).toBe('Farah saved “Web shop”.');
    expect(theirsSentence(null, '  Run the tests.\nThen push.  ')).toBe(
      'Somebody else saved “Run the tests. Then push.”.',
    );
    expect(theirsSentence('Farah', '')).toBe('Farah emptied this.');
    expect(theirsSentence('Farah', 'x'.repeat(61))).toBe(`Farah saved “${'x'.repeat(60)}…”.`);
    expect(theirsSentence('Farah', false)).toBe('Farah changed this.');
  });

  test('say that the desk does not answer, or why it refused', () => {
    expect(describeApiError({ kind: 'network' })).toBe('The desk does not answer.');
    expect(describeApiError({ kind: 'request_failed', status: 500, code: 'internal' })).toBe(
      'The desk made a mistake. Try again.',
    );
    expect(notSaved('The desk does not answer.')).toBe('Not saved. The desk does not answer.');
    expect(notSaved('This project is gone. Nothing was saved.')).toBe('This project is gone. Nothing was saved.');
  });

  test('know which failures may pass, and which refusals stay', () => {
    const answered = (status: number) => passing({ kind: 'request_failed', status, code: 'x' });

    expect([passing({ kind: 'network' }), passing({ kind: 'invalid_response' }), answered(503)]).toEqual([
      true,
      true,
      true,
    ]);
    expect([answered(400), answered(404), answered(409)]).toEqual([false, false, false]);
  });

  test('name who saved, when the desk says so', () => {
    const stale = { kind: 'request_failed', status: 409, code: 'project_changed' } as const;

    expect(changedByOf({ ...stale, detail: { changedBy: 'Farah' } })).toBe('Farah');
    expect([changedByOf(stale), changedByOf({ kind: 'network' })]).toEqual([null, null]);
  });

  test('say since when the page is old', () => {
    expect(staleSentence({ kind: 'network' }, AT_TWO, NOW)).toBe('As of 14:02. The desk does not answer.');
    expect(staleSentence({ kind: 'request_failed', status: 500, code: 'internal' }, AT_TWO, NOW)).toBe(
      `As of 14:02. ${describeApiError({ kind: 'request_failed', status: 500, code: 'internal' })}`,
    );
  });

  test('keep the voice of the desk', () => {
    const said = [
      savedFirst('Farah Haddad'),
      savedFirst(null),
      savedSentence(['Name', 'What it is']),
      savedSentence(['Name', 'What it is', 'Rules', 'Labels']),
      theirsSentence('Farah', ''),
      staleSentence({ kind: 'network' }, AT_TWO, NOW),
      notSaved('The desk does not answer.'),
    ];

    expect(said.flatMap((text) => (text === null ? ['no sentence'] : brokenVoice(text)))).toEqual([]);
  });
});

describe('a refusal that arrives after the reader left the form', () => {
  const why = 'Another project has this name.';

  test('says what was not saved, on which page, and why', () => {
    expect(leftUnsaved('General', ['Name'], why)).toBe(`Name not saved on General. ${why}`);
    expect(leftUnsaved('Environments', ['Address', 'Field'], why)).toBe(
      `Address and field not saved on Environments. ${why}`,
    );
  });

  test('names the page alone for more than 2 things, and counts a name once', () => {
    expect(leftUnsaved('Model and limit', ['Model', 'Price', 'Price', 'Limit'], why)).toBe(
      `Not saved on Model and limit. ${why}`,
    );
    expect(leftUnsaved('Model and limit', ['Price', 'Price'], why)).toBe(`Price not saved on Model and limit. ${why}`);
    expect(leftUnsaved('Privacy', [], why)).toBe(`Not saved on Privacy. ${why}`);
    expect(brokenVoice(leftUnsaved('Release tracking', ['Rules'], 'At most 200 characters.'))).toEqual([]);
  });
});

describe('a form that somebody else saved first', () => {
  const base = { name: 'Online shop', about: 'The shop.', labels: 'cart' };

  test('keeps what was typed on top of theirs and names where both changed', () => {
    const draft = { ...base, name: 'My shop', labels: 'cart, pay' };
    const theirs = { name: 'Web shop', about: 'Theirs.', labels: 'cart' };

    expect(rebased(base, draft, theirs)).toEqual({
      draft: { name: 'My shop', about: 'Theirs.', labels: 'cart, pay' },
      conflicts: ['name'],
    });
  });

  test('has no conflict where both saved the same', () => {
    const draft = { ...base, name: 'Web shop' };

    expect(rebased(base, draft, { ...base, name: 'Web shop' })).toEqual({ draft, conflicts: [] });
  });

  test('takes a comparison of its own, so what only looks different is no change', () => {
    const trimmed = (left: typeof base, right: typeof base) =>
      differing(left, right).filter((key) => left[key].trim() !== right[key].trim());
    const draft = { ...base, name: 'Online shop ' };

    expect(rebased(base, draft, { ...base, name: 'Web shop' }, trimmed)).toEqual({
      draft: { ...base, name: 'Web shop' },
      conflicts: [],
    });
  });
});
