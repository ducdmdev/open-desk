import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import type { Moved, MoveRow } from '@web/api.ts';
import {
  arrivalNote,
  belongsTitle,
  choiceWords,
  closingQuestion,
  finishedWords,
  isGoing,
  keysSentence,
  movedSentence,
  moveLabel,
  moveProblem,
  moverName,
  staysTitle,
  stricterHint,
} from '@web/move-matching-model.ts';
import { describe, expect, test } from 'vitest';

function row(fields: Partial<MoveRow> = {}): MoveRow {
  return {
    key: 'SHOP-1',
    title: 'Total is cut off',
    from: 'SHOP',
    status: { key: 'backlog', name: 'Backlog' },
    assignees: [],
    outcome: 'moves',
    to: null,
    cleaned: false,
    chosenBy: null,
    ...fields,
  };
}

const moved = (fields: Partial<Moved> = {}): Moved => ({
  moved: 5,
  statusChanged: 0,
  closed: 0,
  left: { count: 0, tickets: [] },
  ...fields,
});

describe('the line that says tickets belong here', () => {
  test.each([
    [5, 2, ['Online shop'], '5 tickets of Online shop belong here'],
    [1, 3, ['Online shop'], '1 ticket of Online shop belongs here'],
    [2, 0, ['Online shop', 'Portal'], '2 tickets of Online shop and Portal belong here'],
    [0, 1, ['Online shop'], '1 finished ticket of Online shop belongs here'],
    [0, 2, ['Online shop'], '2 finished tickets of Online shop belong here'],
    [1200, 0, ['Online shop'], '1,200 tickets of Online shop belong here'],
  ])('counts %i moving and %i finished of %j', (moving, finished, from, said) => {
    expect(belongsTitle(moving, finished, from)).toBe(said);
    expect(brokenVoice(said)).toEqual([]);
  });

  test('says of 1 ticket that it keeps its key, and of more that all do', () => {
    expect([keysSentence(1), keysSentence(2), keysSentence(0)]).toEqual([
      'It keeps its key.',
      'All keep their keys.',
      'All keep their keys.',
    ]);
  });

  test('counts the finished ones too while they go along, as the button does', () => {
    expect(belongsTitle(1, 1, ['Online shop'], true)).toBe('2 tickets of Online shop belong here');
    expect(belongsTitle(0, 2, ['Online shop'], true)).toBe('2 finished tickets of Online shop belong here');
    expect(belongsTitle(3, 2, ['Online shop'], false)).toBe('3 tickets of Online shop belong here');
  });

  test('says on the button how many move, and whether the finished ones go along', () => {
    expect(moveLabel(1)).toBe('Move 1 ticket');
    expect(moveLabel(250)).toBe('Move 250 tickets');
    expect(finishedWords(false, 2)).toBe('Without 2 finished tickets');
    expect(finishedWords(true, 2)).toBe('With 2 finished tickets');
    expect(finishedWords(false, 1)).toBe('Without 1 finished ticket');
  });
});

describe('what happens to each ticket', () => {
  test('says that it closes, or where it arrives, or nothing', () => {
    expect(arrivalNote(row({ outcome: 'closes', to: { key: 'closed', name: 'Closed' } }))).toEqual({
      tone: 'warning',
      text: 'It closes here. No environment waits for its fix.',
    });
    expect(arrivalNote(row({ to: { key: 'fix-merged', name: 'Fix merged' } }))).toEqual({
      tone: 'calm',
      text: 'It arrives in Fix merged.',
    });
    expect(arrivalNote(row())).toBeNull();
  });

  test('counts only what moves as going', () => {
    expect((['moves', 'closes', 'finished', 'chosen'] as const).map((outcome) => isGoing(row({ outcome })))).toEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  test('names people as everywhere, and the reader as You', () => {
    const me = { handle: 'alice' };
    const people = [
      { handle: 'alice', name: 'Alice Novak' },
      { handle: 'bob', name: 'Bob Stone' },
      { handle: 'ci', name: '' },
    ];
    const named = (handle: string) => moverName(handle, me, people);

    expect([named('alice'), named('bob'), named('gone'), named('ci')]).toEqual(['You', 'Bob', 'gone', 'ci']);
    expect(choiceWords({ by: named('alice'), via: 'ui' }, 'Warehouse')).toBe('You chose Warehouse.');
  });

  test('says who chose the project of a ticket that stays, and how', () => {
    expect(staysTitle(1)).toBe('1 ticket stays');
    expect(staysTitle(3)).toBe('3 tickets stay');
    expect(choiceWords({ by: 'dana', via: 'mcp' }, 'Online shop')).toBe('dana chose Online shop through an AI client.');
    expect(choiceWords({ by: 'bob', via: 'ui' }, 'Online shop')).toBe('bob chose Online shop.');
    expect(choiceWords({ by: null, via: 'api' }, 'Online shop')).toBe('Somebody chose Online shop over the API.');
    expect(choiceWords(null, 'Online shop')).toBe('Somebody chose Online shop.');
  });

  test('says that text from GitHub is cleaned again when the project hides more', () => {
    expect(stricterHint('Store kiosk')).toBe(
      'Store kiosk hides more. Text from GitHub is cleaned again. What people wrote stays.',
    );
    expect(brokenVoice(stricterHint('Store kiosk'))).toEqual([]);
  });
});

describe('before and after a move', () => {
  test('asks with the tickets that close', () => {
    expect(closingQuestion({ count: 1, tickets: ['SHOP-7'] })).toBe(
      'SHOP-7 closes on arrival. No environment here waits for its fix.',
    );
    expect(closingQuestion({ count: 2, tickets: ['SHOP-7', 'SHOP-9'] })).toBe(
      'SHOP-7 and SHOP-9 close on arrival. No environment here waits for their fix.',
    );
    const keys = Array.from({ length: 10 }, (_, index) => `SHOP-${index + 1}`);
    expect(closingQuestion({ count: 12, tickets: keys })).toContain('SHOP-10 and 2 more close on arrival.');
  });

  test('says how many moved, how many closed and which stayed', () => {
    expect(movedSentence(moved(), 'Store kiosk')).toBe('5 tickets moved to Store kiosk.');
    expect(movedSentence(moved({ moved: 1, closed: 1 }), 'Store kiosk')).toBe(
      '1 ticket moved to Store kiosk. 1 closed.',
    );
    expect(movedSentence(moved({ left: { count: 1, tickets: ['SHOP-3'] } }), 'Kiosk')).toBe(
      '5 tickets moved to Kiosk. SHOP-3 stayed. It changed meanwhile.',
    );
    expect(movedSentence(moved({ left: { count: 2, tickets: ['SHOP-3', 'SHOP-4'] } }), 'Kiosk')).toBe(
      '5 tickets moved to Kiosk. SHOP-3 and SHOP-4 stayed. They changed meanwhile.',
    );
  });

  test('never says that a move did not happen when the desk did not answer', () => {
    expect(moveProblem({ kind: 'network' })).toBe('The desk does not answer. The move may be unfinished.');
    expect(moveProblem({ kind: 'request_failed', status: 500, code: 'internal_error' })).toBe(
      'The move did not finish.',
    );
    expect(brokenVoice(moveProblem({ kind: 'network' }))).toEqual([]);
  });
});
