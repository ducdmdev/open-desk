import type { ActivityFeed, ActivityTicket, Ticket } from '@web/api.ts';
import { changedKeys, edgeOf, type Held, withOwn } from '@web/arrival-model.ts';
import { describe, expect, test } from 'vitest';

function ticket(number: number, over: Partial<Ticket> = {}): Ticket {
  return {
    id: `t-${number}`,
    key: `SHOP-${number}`,
    number,
    title: `Ticket ${number}`,
    status: { key: 'ready', name: 'To do', category: 'open', color: '#64748b' },
    assignees: [],
    environments: [],
    labels: [],
    source: 'error',
    githubLabels: [],
    project: { key: 'SHOP', name: 'Online shop' },
    createdAt: '2026-12-20T09:00:00Z',
    createdBy: 'u-bob',
    errorsDay: { now: 3, before: 1 },
    occurrences: { count: 9, firstSeenAt: '2026-12-20T09:00:00Z', lastSeenAt: '2026-12-25T08:00:00Z' },
    ...over,
  };
}

function entry(number: number, ids: readonly string[]): ActivityTicket {
  return {
    key: `SHOP-${number}`,
    title: `Ticket ${number}`,
    project: { key: 'SHOP', name: 'Online shop' },
    status: { key: 'ready', name: 'To do', category: 'open', color: '#64748b' },
    source: 'error',
    muted: false,
    lastAt: '2026-12-25T08:00:00Z',
    changes: ids.map((id) => ({
      id,
      at: '2026-12-25T08:00:00Z',
      field: 'title',
      from: null,
      to: null,
      via: 'ui',
      forced: false,
      actor: { kind: 'user', userId: 'u-bob', name: 'Bob' },
    })),
    omitted: 0,
  };
}

function feed(...tickets: ActivityTicket[]): ActivityFeed {
  return {
    since: '2026-12-24T17:00:00Z',
    until: '2026-12-25T09:00:00Z',
    totals: { changes: tickets.length, throughClients: 0, tickets: tickets.length },
    tickets,
    nextCursor: null,
  };
}

const workflow = { statuses: [], transitions: [], revision: 'r1' };
const held = (tickets: Ticket[], entries: ActivityTicket[] = []): Held => ({
  tickets,
  total: tickets.length,
  workflow,
  feed: feed(...entries),
});
const NONE: ReadonlySet<string> = new Set();

const pull = {
  url: 'https://github.com/acme/shop/pull/1',
  repo: 'acme/shop',
  number: 1,
  state: 'open' as const,
  headSha: 'a'.repeat(40),
  checks: { verdict: 'pending' as const, passed: 0, failed: 0, pending: 1 },
  reviews: { decision: 'none' as const, approvals: 0, changesRequested: 0 },
  closingIssues: [],
};

function asked(id: string): NonNullable<Ticket['question']> {
  const bob = { userId: 'u-bob', handle: 'bob', name: 'Bob Miller' };
  return { id, text: 'May it retry?', textCut: false, by: bob, for: bob, at: '2026-12-25T08:00:00Z' };
}

describe('what others changed since the page was drawn', () => {
  const shown = held([ticket(1), ticket(2, { pullRequest: pull })], [entry(1, ['h-1'])]);

  test('is nothing when only numbers of errors went up', () => {
    const more = ticket(1, {
      errorsDay: { now: 30, before: 1 },
      occurrences: { count: 40, firstSeenAt: '2026-12-20T09:00:00Z', lastSeenAt: '2026-12-25T09:00:00Z' },
      updatedAt: '2026-12-25T09:00:00Z',
    });
    const latest = held([more, ticket(2, { pullRequest: pull })], [entry(1, ['h-1'])]);

    expect([...changedKeys(shown, latest, NONE)]).toEqual([]);
  });

  test.each([
    ['its status', ticket(1, { status: { key: 'done', name: 'Done', category: 'done', color: '#64748b' } })],
    ['who has it', ticket(1, { assignees: [{ id: 'u-bob', handle: 'bob' }] })],
    ['its severity', ticket(1, { severity: 'S1' })],
    ['its name', ticket(1, { headline: 'Guests cannot pay' })],
    ['muting', ticket(1, { muted: true })],
    ['a question of an AI client', ticket(1, { question: asked('q-1'), openQuestions: 1 })],
  ])('counts %s', (_what, changed) => {
    const latest = held([changed, ticket(2, { pullRequest: pull })], [entry(1, ['h-1'])]);

    expect([...changedKeys(shown, latest, NONE)]).toEqual(['SHOP-1']);
  });

  test('counts the checks of its pull request, a ticket that came and one that went, and a new change', () => {
    const passed = { ...pull, checks: { verdict: 'success' as const, passed: 1, failed: 0, pending: 0 } };
    const latest = held([ticket(2, { pullRequest: passed }), ticket(3)], [entry(1, ['h-1', 'h-2'])]);

    expect([...changedKeys(shown, latest, NONE)].sort()).toEqual(['SHOP-1', 'SHOP-2', 'SHOP-3']);
  });

  test('counts a question that another one took the place of, and one that was answered', () => {
    const before = held([
      ticket(1, { question: asked('q-1'), openQuestions: 1 }),
      ticket(2, { question: asked('q-2'), openQuestions: 2 }),
    ]);
    const after = held([
      ticket(1, { question: asked('q-3'), openQuestions: 1 }),
      ticket(2, { question: asked('q-2'), openQuestions: 1 }),
    ]);

    expect([...changedKeys(before, after, NONE)]).toEqual(['SHOP-1', 'SHOP-2']);
  });

  test('does not count an entry that only left the span, and nothing the reader did', () => {
    const aged = held([ticket(1), ticket(2, { pullRequest: pull })]);
    const own = held([ticket(1, { severity: 'S1' }), ticket(2, { pullRequest: pull })], [entry(1, ['h-1', 'h-2'])]);

    expect([...changedKeys(shown, aged, NONE)]).toEqual([]);
    expect([...changedKeys(shown, own, new Set(['SHOP-1']))]).toEqual([]);
  });

  test('counts nothing in a feed that was not read yet', () => {
    const early = { ...shown, feed: null };

    expect([...changedKeys(early, shown, NONE)]).toEqual([]);
  });

  test('takes what the reader did at once, and nothing else', () => {
    const latest = held(
      [ticket(1, { severity: 'S1' }), ticket(2, { pullRequest: pull, muted: true }), ticket(3)],
      [entry(1, ['h-1', 'h-2']), entry(3, ['h-3'])],
    );

    const next = withOwn(shown, latest, new Set(['SHOP-1']));

    expect(next.tickets.map((row) => [row.key, row.severity ?? null, row.muted ?? false])).toEqual([
      ['SHOP-1', 'S1', false],
      ['SHOP-2', null, false],
    ]);
    expect(next.feed?.tickets.map((row) => [row.key, row.changes.length])).toEqual([['SHOP-1', 2]]);
  });

  const windowed = (tickets: Ticket[]): Held => ({ ...held(tickets), total: 100, edge: edgeOf(tickets) });
  const at = (number: number, day: number) => ticket(number, { updatedAt: `2026-12-${day}T09:00:00Z` });

  test('counts no ticket that only entered or left the part that is loaded', () => {
    const before = windowed([at(9, 24), at(8, 23), at(7, 22)]);
    const putAway = windowed([at(8, 23), at(7, 22), at(6, 21)]);
    const filed = windowed([at(10, 25), at(9, 24), at(8, 23)]);

    expect([...changedKeys(before, putAway, new Set(['SHOP-9']))]).toEqual([]);
    expect([...changedKeys(before, putAway, NONE)]).toEqual(['SHOP-9']);
    expect([...changedKeys(before, filed, NONE)]).toEqual(['SHOP-10']);
  });

  test('takes the edge of the list a ticket stands in, where a page holds two', () => {
    const shelved = { key: 'archived', name: 'Archived', category: 'done' as const, color: '#64748b' };
    const closed = { ...shelved, key: 'closed', name: 'Closed' };
    const done = (number: number, day: number) => ({ ...at(number, day), status: closed });
    const away = (number: number, day: number) => ({ ...at(number, day), status: shelved });
    const twoLists = (cut: Ticket[], whole: Ticket[]): Held => ({
      ...held([...cut, ...whole]),
      edge: (of) => (of.status.key === 'closed' ? edgeOf(cut) : null),
    });
    const before = twoLists([done(9, 24), done(8, 23)], [away(1, 12)]);
    const putAway = twoLists([done(8, 23), done(7, 22)], [away(9, 28), away(1, 12)]);
    const closedMore = twoLists([done(10, 25), done(9, 24)], [away(1, 12)]);
    const oldAway = twoLists([done(9, 24), done(8, 23)], [away(2, 11), away(1, 12)]);

    expect([...changedKeys(before, putAway, NONE)]).toEqual(['SHOP-9']);
    expect([...changedKeys(before, closedMore, NONE)]).toEqual(['SHOP-10']);
    expect([...changedKeys(before, oldAway, NONE)]).toEqual(['SHOP-2']);
  });

  test('counts a ticket that appears where the whole list is loaded, however old it is', () => {
    const latest = held([ticket(1), ticket(2, { pullRequest: pull }), at(3, 1)], [entry(1, ['h-1'])]);

    expect([...changedKeys(shown, latest, NONE)]).toEqual(['SHOP-3']);
  });

  test('counts no blocker the reader took away, and still one that somebody else added', () => {
    const before = held([ticket(1, { blockedBy: ['SHOP-9'] }), ticket(2, { blockedBy: ['SHOP-9'] })]);
    const after = held([ticket(1), ticket(2, { blockedBy: ['SHOP-9', 'SHOP-4'] })]);

    expect([...changedKeys(before, after, new Set(['SHOP-9']))]).toEqual(['SHOP-2']);
  });

  test('takes the totals of the newest answer as soon as the reader did something', () => {
    const latest = { ...held([ticket(2, { pullRequest: pull })]), total: 40, statusTotals: { ready: 39 } };

    expect(withOwn(shown, latest, new Set(['SHOP-1']))).toMatchObject({ total: 40, statusTotals: { ready: 39 } });
    expect(withOwn(shown, latest, NONE)).toBe(shown);
  });

  test('lets a ticket go that the reader put away', () => {
    const latest = held([ticket(2, { pullRequest: pull })], [entry(1, ['h-1', 'h-2'])]);

    expect(withOwn(shown, latest, new Set(['SHOP-1'])).tickets.map((row) => row.key)).toEqual(['SHOP-2']);
  });
});
