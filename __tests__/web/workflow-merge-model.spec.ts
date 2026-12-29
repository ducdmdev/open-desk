import { merge } from '@web/workflow-merge-model.ts';
import {
  addStatus,
  type Draft,
  draftOf,
  endOf,
  type Facts,
  moveTo,
  type PLACES,
  setEnd,
  setMeaning,
  setMove,
  setStart,
  statusesIn,
  statusOf,
  update,
} from '@web/workflow-model.ts';
import { describe, expect, test } from 'vitest';
import { FACTS, SEEDED, status, workflow } from './workflow-world.ts';

const base = () => draftOf(SEEDED);
const free: Facts = { ...FACTS, uses: {} };

function done(edit: ReturnType<typeof moveTo>): Draft {
  if (!edit.ok) throw new Error(`refused: ${edit.refusal.rule}`);
  return edit.draft;
}

function added(draft: Draft, place: Parameters<typeof addStatus>[1], name: string) {
  const result = addStatus(draft, place, FACTS);
  if (!result.ok) throw new Error('refused');
  return { draft: update(result.draft, result.key, { name }), key: result.key };
}

function without(draft: Draft, key: string): Draft {
  return {
    statuses: draft.statuses.filter((each) => each.key !== key),
    moves: draft.moves.filter((move) => !move.split('>').includes(key)),
  };
}

function theyAdded(draft: Draft, key: string, name: string, fields: Partial<Parameters<typeof status>[1]> = {}): Draft {
  const extra = draftOf(workflow([status(key, { name, ...fields })])).statuses;
  return { ...draft, statuses: [...draft.statuses, ...extra] };
}

const names = (draft: Draft, place: (typeof PLACES)[number]['key']) =>
  statusesIn(draft, place).map((each) => each.name);

describe('two people changed the workflow', () => {
  test.concurrent('other names stand side by side', () => {
    const theirs = update(base(), 'ready', { name: 'Queue' });
    const mine = update(base(), 'backlog', { name: 'Inbox' });

    const { draft, lost } = merge(base(), theirs, mine);

    expect(names(draft, 'waiting')).toEqual(['Inbox', 'Queue']);
    expect(lost).toEqual([]);
  });

  test.concurrent('where both changed one thing, mine stands and theirs is named', () => {
    const theirs = update(base(), 'ready', { name: 'Queue', color: '#ef4444' });
    const mine = update(base(), 'ready', { name: 'Next', color: '#f97316' });

    const { draft, lost } = merge(base(), theirs, mine);

    expect(statusOf(draft, 'ready')).toMatchObject({ name: 'Next', color: '#f97316' });
    expect(lost).toEqual([
      { kind: 'name', mine: 'Next', theirs: 'Queue' },
      { kind: 'color', name: 'Next' },
    ]);
    expect(merge(base(), theirs, theirs).lost).toEqual([]);
  });

  test.concurrent('spaces typed inside a name change nothing of mine', () => {
    const theirs = update(base(), 'ready', { name: 'Queue' });
    const spaced = update(base(), 'ready', { name: 'To   do' });

    const { draft, lost } = merge(base(), theirs, spaced);

    expect(statusOf(draft, 'ready')?.name).toBe('Queue');
    expect(lost).toEqual([]);
    expect(merge(base(), without(base(), 'ready'), spaced).lost).toEqual([]);
  });

  test.concurrent('a status added on both sides is kept once, with the moves of both', () => {
    const theirs = setMove(theyAdded(base(), 'testing', 'Testing'), 'in-review', 'testing', true);
    const own = added(base(), 'waiting', 'testing');
    const mine = setMove(own.draft, 'backlog', own.key, true);

    const { draft, lost } = merge(base(), theirs, mine);

    expect(draft.statuses.filter((each) => each.name.toLowerCase() === 'testing').map((each) => each.key)).toEqual([
      'testing',
    ]);
    expect(draft.moves).toContain('backlog>testing');
    expect(draft.moves).toContain('in-review>testing');
    expect(lost).toEqual([{ kind: 'twice', name: 'Testing' }]);
  });

  test.concurrent('a status deleted over there takes the move I gave it, and says so', () => {
    const theirs = without(base(), 'ready');
    const mine = setMove(base(), 'in-progress', 'ready', true);

    const { draft, lost } = merge(base(), theirs, mine);

    expect(statusOf(draft, 'ready')).toBeUndefined();
    expect(draft.moves.some((move) => move.includes('ready>') || move.endsWith('>ready'))).toBe(false);
    expect(lost).toEqual([{ kind: 'gone_moves', name: 'To do' }]);
    expect(merge(base(), theirs, update(mine, 'ready', { name: 'Queue' })).lost).toEqual([
      { kind: 'gone', name: 'To do' },
    ]);
    expect(merge(base(), theirs, update(base(), 'backlog', { name: 'Inbox' })).lost).toEqual([]);
  });

  test.concurrent('a new status of mine keeps its place, theirs stays too', () => {
    const theirs = theyAdded(base(), 'blocked', 'Blocked', { category: 'open' });
    const own = added(base(), 'work', 'Testing');
    const mine = done(moveTo(own.draft, own.key, 'work', 'in-review', FACTS));

    const { draft, lost } = merge(base(), theirs, mine);

    expect(names(draft, 'work')).toEqual(['In progress', 'Testing', 'In review']);
    expect(names(draft, 'waiting')).toEqual(['Backlog', 'To do', 'Blocked']);
    expect(statusOf(draft, own.key)?.saved).toBe(false);
    expect(lost).toEqual([]);
  });

  test.concurrent('moves: what I took away and added is applied on top of theirs', () => {
    const theirs = setMove(setMove(base(), 'closed', 'ready', true), 'ready', 'closed', false);
    const mine = setMove(setMove(base(), 'backlog', 'ready', false), 'backlog', 'closed', true);

    const { draft } = merge(base(), theirs, mine);

    expect(draft.moves).toContain('backlog>closed');
    expect(draft.moves).toContain('closed>ready');
    expect(draft.moves).not.toContain('backlog>ready');
    expect(draft.moves).not.toContain('ready>closed');
  });

  test.concurrent('the order of each place is mine where I changed it, else theirs', () => {
    const theirs = done(moveTo(base(), 'ready', 'waiting', 'backlog', FACTS));
    const mine = done(moveTo(base(), 'in-review', 'work', 'in-progress', FACTS));

    const { draft, lost } = merge(base(), theirs, mine);

    expect(names(draft, 'waiting')).toEqual(['To do', 'Backlog']);
    expect(names(draft, 'work')).toEqual(['In review', 'In progress']);
    expect(lost).toEqual([]);
  });

  test.concurrent('two orders of one place keep mine', () => {
    const three = draftOf(
      workflow([
        status('a', { category: 'open', isInitial: true }),
        status('b', { category: 'open' }),
        status('c', { category: 'open' }),
        status('closed', { category: 'done' }),
      ]),
    );
    const facts = { ...FACTS, base: three };
    const theirs = done(moveTo(three, 'c', 'waiting', 'a', facts));
    const mine = done(moveTo(three, 'b', 'waiting', 'a', facts));

    const { draft, lost } = merge(three, theirs, mine);

    expect(names(draft, 'waiting')).toEqual(['B', 'A', 'C']);
    expect(lost).toEqual([{ kind: 'order' }]);
  });

  test.concurrent('the start and the closing status are mine where I chose them', () => {
    const two = done(addStatus(base(), 'done', FACTS));
    const closedTwice = theyAdded(base(), 'declined', 'Declined', { category: 'done' });
    const theirs = setStart(closedTwice, 'ready');
    const mineStart = setStart(two, 'in-progress');

    const started = merge(base(), theirs, mineStart);

    expect(started.draft.statuses.filter((each) => each.initial).map((each) => each.key)).toEqual(['in-progress']);
    expect(started.lost).toEqual([{ kind: 'start', kept: 'mine' }]);

    const withSecond = theyAdded(base(), 'declined', 'Declined', { category: 'done' });
    const chosen = merge(withSecond, setEnd(withSecond, 'declined'), setEnd(withSecond, 'closed'));
    expect(chosen.lost).toEqual([]);
    const taken = merge(base(), theirs, setStart(base(), 'ready'));
    expect(taken.lost).toEqual([]);
    const moved = done(moveTo(base(), 'in-progress', 'done', null, FACTS));
    expect(merge(base(), moved, setStart(base(), 'in-progress')).lost).toEqual([{ kind: 'start', kept: 'theirs' }]);
    expect(endOf(merge(withSecond, withSecond, setEnd(withSecond, 'declined')).draft)?.key).toBe('declined');
  });

  test.concurrent('a start I closed meanwhile gives way to the one I had', () => {
    const theirs = setStart(base(), 'ready');
    const mine = done(moveTo(base(), 'ready', 'done', null, FACTS));

    const { draft, lost } = merge(base(), theirs, mine);

    expect(draft.statuses.filter((each) => each.initial).map((each) => each.key)).toEqual(['backlog']);
    expect(lost).toEqual([{ kind: 'start', kept: 'mine' }]);
  });

  test.concurrent('a meaning only one status has goes where I put it', () => {
    const theirs = done(setMeaning(base(), 'ready-on-dev', 'fix_merged', free));
    const mine = done(setMeaning(base(), 'ready-on-staging', 'fix_merged', free));

    const { draft, lost } = merge(base(), theirs, mine);

    expect(draft.statuses.filter((each) => each.role === 'fix_merged').map((each) => each.key)).toEqual([
      'ready-on-staging',
    ]);
    expect(lost).toEqual([{ kind: 'meaning', name: 'Ready on dev' }]);
  });

  test.concurrent('what a status is for is taken whole', () => {
    const theirs = done(moveTo(base(), 'ready', 'work', null, FACTS));
    const mine = done(moveTo(base(), 'ready', 'done', null, FACTS));

    const { draft, lost } = merge(base(), theirs, mine);

    expect(statusOf(draft, 'ready')).toMatchObject({ category: 'done', role: null });
    expect(lost).toEqual([{ kind: 'meaning', name: 'To do' }]);
  });
});
