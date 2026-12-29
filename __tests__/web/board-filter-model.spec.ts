import type { SavedBoardView, Ticket } from '@web/api.ts';
import {
  type BoardFilter,
  choicesFrom,
  compareKeys,
  countOf,
  countsOf,
  FACETS,
  type Facet,
  type FilterFacts,
  filterSearch,
  isFiltered,
  joinOf,
  type Known,
  knownFilter,
  knownPeople,
  matches,
  mutedCount,
  NO_FILTER,
  NOBODY,
  ordered,
  phrasesOf,
  readFilter,
  UNASSIGNED,
  withChoice,
} from '@web/board-filter-model.ts';
import { environmentName } from '@web/environment-names.ts';
import { urgency } from '@web/next-step-model.ts';
import { describe, expect, test } from 'vitest';

const NOW = '2026-11-25T12:00:00.000Z';
const OLD = '2026-11-13T08:00:00.000Z';

const ALICE = { id: 'u-alice', handle: 'alice' };
const BOB = { id: 'u-bob', handle: 'bob' };
const CAROL = { id: 'u-carol', handle: 'carol' };

function ticket(number: number, fields: Partial<Ticket> = {}): Ticket {
  return {
    id: `t-${number}`,
    key: `SHOP-${number}`,
    number,
    title: `title ${number}`,
    status: { key: 'backlog', name: 'Backlog', category: 'open', color: '#64748b' },
    project: { key: 'SHOP', name: 'Storefront' },
    severity: null,
    priority: null,
    assignee: null,
    assignees: [],
    summary: null,
    environments: [],
    evidence: null,
    suspectedRootCause: null,
    component: null,
    reproduction: null,
    suggestedFix: null,
    expectedResult: null,
    confidence: null,
    triageModel: null,
    fingerprintId: null,
    labels: [],
    regressedAt: null,
    githubIssueNumber: null,
    githubIssueUrl: null,
    source: 'desk',
    githubRepo: null,
    githubLabels: [],
    closedAt: null,
    createdAt: OLD,
    createdBy: 'user:u1',
    updatedAt: OLD,
    updatedBy: 'user:u1',
    ...fields,
  };
}

const DONE = { key: 'done', name: 'Done', category: 'done' as const, color: '#64748b' };

const PULL: NonNullable<Ticket['pullRequest']> = {
  url: 'https://github.com/acme/shop/pull/7',
  repo: 'acme/shop',
  number: 7,
  state: 'open',
  headSha: 'f00ba4',
  checks: { verdict: 'failure', passed: 3, failed: 2, pending: 0 },
  reviews: { decision: 'none', approvals: 0, changesRequested: 0 },
  closingIssues: [],
};

const by = (person: { id: string; handle: string }): Ticket['author'] => ({
  kind: 'user',
  userId: person.id,
  handle: person.handle,
  githubLogin: null,
});

const POOL: Ticket[] = [
  ticket(1, {
    title: 'GET /checkout: CartError',
    headline: 'The basket could not be read',
    source: 'error',
    severity: 'S1',
    priority: 'P1',
    assignee: ALICE,
    assignees: [ALICE, BOB],
    labels: ['ui'],
    environments: ['production'],
    createdAt: '2026-11-25T09:00:00.000Z',
    updatedAt: '2026-11-25T09:00:00.000Z',
    errorsDay: { now: 138, before: 2 },
    occurrences: { count: 140, firstSeenAt: '2026-11-25T09:00:00.000Z', lastSeenAt: '2026-11-25T11:00:00.000Z' },
  }),
  ticket(2, {
    title: 'Kiosk sync fails',
    source: 'github',
    severity: 'S2',
    priority: 'P2',
    assignee: BOB,
    assignees: [BOB],
    labels: ['UI', 'backend'],
    environments: ['Production', 'staging'],
    author: { kind: 'github', userId: BOB.id, handle: BOB.handle, githubLogin: 'bob' },
    pullRequest: PULL,
  }),
  ticket(3, {
    title: 'Sync worker stalls',
    type: 'bug',
    severity: 'S3',
    priority: 'P3',
    labels: ['ui-review'],
    environments: ['production-eu'],
    author: by(CAROL),
    blockedBy: ['SHOP-9'],
    summary: 'The archive export skips a checksum.',
    updatedAt: '2026-11-20T08:00:00.000Z',
  }),
  ticket(4, {
    title: 'Voucher export',
    type: 'task',
    author: by(ALICE),
    muted: true,
    githubLabels: ['ui'],
    lifecycle: { environments: [{ key: 'production', name: 'Production', fixed: true }] },
  }),
  ticket(5, { title: 'Login fails', status: DONE, source: 'error', environments: ['staging'] }),
  ticket(6, {
    title: 'Legacy primary only',
    assignee: CAROL,
    assignees: [],
    author: { kind: 'system', userId: null, handle: null, githubLogin: null },
  }),
  ticket(7, {
    title: 'Draft with failing checks',
    assignees: [CAROL],
    assignee: CAROL,
    author: { kind: 'github', userId: null, handle: 'stranger', githubLogin: 'stranger' },
    pullRequest: { ...PULL, state: 'draft' },
  }),
  ticket(8, {
    title: 'Stale read',
    pullRequest: { ...PULL, staleSince: OLD },
    author: { kind: 'agent', userId: null, handle: null, githubLogin: null },
  }),
];

const FACTS: FilterFacts = { now: NOW, seesGithub: true, found: null };

const PEOPLE = [
  { id: ALICE.id, handle: 'alice', displayName: 'Alice Novak' },
  { id: BOB.id, handle: 'bob', displayName: 'Bob Stern' },
  { id: CAROL.id, handle: 'carol', displayName: null },
  { id: 'u-dora', handle: 'dora', displayName: 'Dora Lind' },
];

const known: Known = knownPeople({
  people: PEOPLE,
  tickets: POOL,
  views: [],
  me: { id: ALICE.id, handle: 'alice', displayName: 'Alice Novak' },
});

const keys = (filter: Partial<BoardFilter>, facts: FilterFacts = FACTS, pool: readonly Ticket[] = POOL) =>
  pool.filter((entry) => matches(entry, { ...NO_FILTER, ...filter }, facts)).map((entry) => entry.number);

const EVERY: BoardFilter = {
  who: BOB.id,
  by: CAROL.id,
  kind: 'bug',
  is: 'blocked',
  label: 'ui review',
  severity: 'S2',
  priority: 'P3',
  environment: 'production',
  muted: true,
  words: 'kiosk timeout',
  search: true,
  order: 'often',
};

describe('the filter in the address', () => {
  test.concurrent('writes every field and reads it back, one by one and all together', () => {
    for (const [field, value] of Object.entries(EVERY)) {
      const alone = { ...NO_FILTER, [field]: value, ...(field === 'search' ? { words: 'x' } : {}) };

      expect(readFilter(filterSearch(alone, null)), field).toEqual(alone);
    }
    expect(readFilter(filterSearch(EVERY, 'SHOP'))).toEqual(EVERY);
  });

  test.concurrent('is empty without a filter, and keeps the project', () => {
    expect(filterSearch(NO_FILTER, null)).toBe('');
    expect(filterSearch(NO_FILTER, 'all')).toBe('?project=all');
    expect(filterSearch({ ...NO_FILTER, severity: 'S1', who: NOBODY }, 'SHOP')).toBe(
      '?project=SHOP&who=nobody&severity=S1',
    );
    expect(readFilter('?project=SHOP')).toEqual(NO_FILTER);
  });

  test.concurrent('reads the links of Today', () => {
    expect(readFilter('?project=all&severity=S1')).toEqual({ ...NO_FILTER, severity: 'S1' });
    expect(readFilter('?severity=S1&who=nobody')).toEqual({ ...NO_FILTER, severity: 'S1', who: NOBODY });
    expect(readFilter('?project=SHOP&muted=1')).toEqual({ ...NO_FILTER, muted: true });
  });

  test.concurrent('leaves out what it does not know', () => {
    const unknown =
      '?severity=S9&priority=P9&kind=feature&is=muted&order=updated&muted=0&search=1&label=&environment=%20&who=' +
      'x'.repeat(65);

    expect(readFilter(unknown)).toEqual(NO_FILTER);
    expect(readFilter(`?label=${'l'.repeat(101)}&environment=${'e'.repeat(121)}`)).toEqual(NO_FILTER);
    expect(readFilter(`?words=${'w'.repeat(201)}`).words).toHaveLength(200);
  });

  test.concurrent(
    'leaves out a person nobody knows once the people are known, and failed checks without GitHub',
    () => {
      const asked = readFilter('?who=u-ghost&by=u-ghost&is=failing');

      expect(knownFilter(asked, known, { complete: false, seesGithub: true })).toEqual(asked);
      expect(knownFilter(asked, known, { complete: true, seesGithub: true })).toEqual({ ...NO_FILTER, is: 'failing' });
      expect(knownFilter(asked, known, { complete: true, seesGithub: false })).toEqual(NO_FILTER);
      for (const who of [NOBODY, UNASSIGNED, 'u-dora', ALICE.id]) {
        expect(knownFilter({ ...NO_FILTER, who }, known, { complete: true, seesGithub: true }).who).toBe(who);
      }
    },
  );

  test.concurrent('counts the search and the order as no filter of their own', () => {
    expect(isFiltered(NO_FILTER)).toBe(false);
    expect(isFiltered({ ...NO_FILTER, order: 'seen', search: true })).toBe(false);
    expect(isFiltered({ ...NO_FILTER, words: '   ' })).toBe(false);
    for (const field of [...FACETS, 'muted', 'words'] as const) {
      expect(isFiltered({ ...NO_FILTER, [field]: EVERY[field] }), field).toBe(true);
    }
  });

  test.concurrent('shows two people who open one link the same tickets, and says who to whom', () => {
    const link = filterSearch({ ...NO_FILTER, who: ALICE.id }, 'all');

    for (const reader of [ALICE.id, BOB.id]) {
      expect(keys(readFilter(link))).toEqual([1]);
      expect(phrasesOf(readFilter(link), reader, known)).toEqual([
        { key: 'who', text: reader === ALICE.id ? 'with you' : 'with Alice' },
      ]);
    }
  });
});

describe('what a filter keeps', () => {
  test.concurrent(
    'a person first or later, the primary assignee of an old ticket, and nobody with a ticket to do',
    () => {
      expect(keys({ who: BOB.id })).toEqual([1, 2]);
      expect(keys({ who: CAROL.id })).toEqual([6, 7]);
      expect(keys({ who: NOBODY })).toEqual([3, 4, 8]);
      expect(keys({ who: UNASSIGNED })).toEqual([3, 4, 5, 8]);
    },
  );

  test.concurrent(
    'who filed it: a desk person or the person behind a GitHub login, never the system or an agent',
    () => {
      expect(keys({ by: BOB.id })).toEqual([2]);
      expect(keys({ by: CAROL.id })).toEqual([3]);
      expect(keys({ by: ALICE.id })).toEqual([4]);
    },
  );

  test.concurrent('errors, GitHub issues, what people filed, and bugs among that', () => {
    expect(keys({ kind: 'error' })).toEqual([1, 5]);
    expect(keys({ kind: 'issue' })).toEqual([2]);
    expect(keys({ kind: 'filed' })).toEqual([3, 4, 6, 7, 8]);
    expect(keys({ kind: 'bug' })).toEqual([3]);
  });

  test.concurrent('new in 24 h, failed checks that were read, also of a draft, and blocked', () => {
    expect(keys({ is: 'new' })).toEqual([1]);
    expect(keys({ is: 'failing' })).toEqual([2, 7]);
    expect(keys({ is: 'failing' }, { ...FACTS, seesGithub: false })).toEqual([]);
    expect(keys({ is: 'blocked' })).toEqual([3]);
  });

  test.concurrent('a whole label or environment in any letter case, desk labels only', () => {
    expect(keys({ label: 'ui' })).toEqual([1, 2]);
    expect(keys({ label: 'UI' })).toEqual([1, 2]);
    expect(keys({ label: 'review' })).toEqual([]);
    expect(keys({ environment: 'production' })).toEqual([1, 2]);
    expect(keys({ environment: 'PRODUCTION' })).toEqual([1, 2]);
  });

  test.concurrent('a severity or a priority exactly, muted only, and all of it together', () => {
    expect(keys({ severity: 'S1' })).toEqual([1]);
    expect(keys({ priority: 'P2' })).toEqual([2]);
    expect(keys({ muted: true })).toEqual([4]);
    expect(keys({ who: BOB.id, label: 'ui', severity: 'S2', environment: 'staging' })).toEqual([2]);
    expect(keys({})).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test.concurrent('words in the key, the title, the headline and the summary, trimmed and in any case', () => {
    expect(keys({ words: 'shop-1' })).toEqual([1]);
    expect(keys({ words: '  SYNC ' })).toEqual([2, 3]);
    expect(keys({ words: 'basket could not' })).toEqual([1]);
    expect(keys({ words: 'CheCkSuM' })).toEqual([3]);
    expect(keys({ words: '   ' })).toHaveLength(8);
    expect(keys({ words: 'only in an issue body' })).toEqual([]);
  });

  test.concurrent('each word anywhere, with the people and the numbers, as the server reads them', () => {
    expect(keys({ words: 'checkout read' })).toEqual([1]);
    expect(keys({ words: 'kiosk bob' })).toEqual([2]);
    expect(keys({ words: '#7 draft' })).toEqual([7]);
    expect(keys({ words: 'stranger' })).toEqual([7]);
  });

  test.concurrent('words the server found too, and still meeting the other filters', () => {
    const facts: FilterFacts = { ...FACTS, found: new Set(['SHOP-2', 'SHOP-3']) };

    expect(keys({ words: 'only in an issue body', search: true }, facts)).toEqual([2, 3]);
    expect(keys({ words: 'only in an issue body' }, facts)).toEqual([2, 3]);
    expect(keys({ words: 'only in an issue body', severity: 'S2' }, facts)).toEqual([2]);
    expect(keys({ words: 'only in an issue body' }, FACTS)).toEqual([]);
  });
});

describe('the choices of a filter', () => {
  const choicesOf = (
    facet: Facet,
    tickets: readonly Ticket[],
    filter: BoardFilter,
    facts: FilterFacts,
    meId: string,
    names: Known,
  ) => {
    const counts = countsOf(facet, tickets, filter, facts);
    return choicesFrom({ facet, counts, counted: true, filter, facts, meId, known: names });
  };

  const choices = (facet: (typeof FACETS)[number], filter: Partial<BoardFilter> = {}, facts = FACTS) =>
    choicesOf(facet, POOL, { ...NO_FILTER, ...filter }, facts, ALICE.id, known).map((choice) => [
      choice.name,
      choice.count,
      choice.on,
    ]);

  test.concurrent('counts each as many tickets as the board shows once it is chosen', () => {
    const starts: Partial<BoardFilter>[] = [
      {},
      { severity: 'S2' },
      { who: NOBODY },
      { label: 'ui', words: 'sync' },
      { muted: true },
      { environment: 'staging', kind: 'error' },
    ];
    for (const start of starts) {
      const filter = { ...NO_FILTER, ...start };
      for (const facet of FACETS) {
        for (const choice of choicesOf(facet, POOL, filter, FACTS, ALICE.id, known)) {
          const then = withChoice(filter, facet, choice.value);

          expect(choice.count, `${JSON.stringify(start)} ${facet} ${choice.value}`).toBe(
            POOL.filter((entry) => matches(entry, then, FACTS)).length,
          );
        }
      }
    }
  });

  test.concurrent('leaves out what would show nothing and keeps what is chosen', () => {
    expect(choices('severity')).toEqual([
      ['S1', 1, false],
      ['S2', 1, false],
      ['S3', 1, false],
    ]);
    expect(choices('severity', { severity: 'S4' })).toContainEqual(['S4', 0, true]);
    expect(choices('priority', { words: 'sync' })).toEqual([
      ['P2', 1, false],
      ['P3', 1, false],
    ]);
  });

  test.concurrent('offers nobody first, then you, then the others by name', () => {
    expect(choices('who')).toEqual([
      ['Nobody', 3, false],
      ['You', 1, false],
      ['Bob', 2, false],
      ['carol', 2, false],
    ]);
    expect(choices('who', { who: UNASSIGNED })[0]).toEqual(['Nobody', 3, true]);
    expect(choices('who', { who: 'u-dora' })).toContainEqual(['Dora', 0, true]);
    expect(choices('by')).toEqual([
      ['You', 1, false],
      ['Bob', 1, false],
      ['carol', 1, false],
    ]);
  });

  test.concurrent('offers labels and environments once, whatever the case, sorted', () => {
    expect(choices('label')).toEqual([
      ['backend', 1, false],
      ['ui', 2, false],
      ['ui-review', 1, false],
    ]);
    expect(choices('environment')).toEqual([
      ['production', 2, false],
      ['production-eu', 1, false],
      ['staging', 2, false],
    ]);
    expect(choices('label', { label: 'Gone' })).toContainEqual(['Gone', 0, true]);
  });

  test.concurrent('offers a place once, under the name of the project, however it was written', () => {
    const facts: FilterFacts = {
      ...FACTS,
      placeName: (_project, environment) =>
        environmentName([{ key: 'production', name: 'Production', tags: ['prod'] }], environment),
    };
    const pool = [ticket(9, { environments: ['prod'] }), ticket(10, { environments: ['production'] })];

    expect(choicesOf('environment', pool, NO_FILTER, facts, ALICE.id, known)).toEqual([
      expect.objectContaining({ value: 'production', name: 'Production', count: 2 }),
    ]);
    expect(keys({ environment: 'production' }, facts, pool)).toEqual([9, 10]);
    expect(keys({ environment: 'prod' }, facts, pool)).toEqual([9]);
  });

  test.concurrent('counts a person or a name repeated on one ticket once', () => {
    const repeated = [ticket(9, { labels: ['UI', 'ui'], assignees: [ALICE, ALICE] })];

    const counted = (facet: 'who' | 'label') =>
      choicesOf(facet, repeated, NO_FILTER, FACTS, ALICE.id, known).map((choice) => [choice.name, choice.count]);

    expect(counted('who')).toEqual([['You', 1]]);
    expect(counted('label')).toEqual([['UI', 1]]);
  });

  test.concurrent('names the kinds and the states, without failed checks for a reader without GitHub', () => {
    expect(choices('kind').map(([name]) => name)).toEqual(['Errors', 'Bugs', 'GitHub issues', 'Filed by people']);
    expect(choices('is').map(([name]) => name)).toEqual(['New in 24 h', 'With failed checks', 'Blocked']);
    expect(choices('is', {}, { ...FACTS, seesGithub: false }).map(([name]) => name)).toEqual([
      'New in 24 h',
      'Blocked',
    ]);
  });

  test.concurrent('counts the muted tickets the other filters leave', () => {
    expect(mutedCount(POOL, NO_FILTER, FACTS)).toBe(1);
    expect(mutedCount(POOL, { ...NO_FILTER, muted: true }, FACTS)).toBe(1);
    expect(mutedCount(POOL, { ...NO_FILTER, severity: 'S1' }, FACTS)).toBe(0);
  });

  test.concurrent('knows the people of the desk, of the tickets and of saved views', () => {
    const view: SavedBoardView = {
      id: 'v-1',
      name: 'x',
      filters: {
        text: '',
        submitted: false,
        origin: { source: null, project: null },
        assignee: { kind: 'user', id: 'u-gone', handle: 'gone' },
        label: null,
        severity: null,
        priority: null,
        environment: null,
      },
    };
    const found = knownPeople({
      people: [],
      tickets: POOL,
      views: [view],
      me: { id: 'u-me', handle: 'me' },
    });

    expect([...found.keys()].sort()).toEqual([ALICE.id, BOB.id, CAROL.id, 'u-gone', 'u-me']);
  });
});

describe('the order of the tickets', () => {
  const orderedBy = (order: BoardFilter['order'], pool: readonly Ticket[]) =>
    ordered(pool, order, NOW).map((entry) => entry.number);
  const at = (number: number, updatedAt: string, fields: Partial<Ticket> = {}) =>
    ticket(number, { updatedAt, ...fields });
  const seen = (count: number, lastSeenAt: string) => ({ count, firstSeenAt: OLD, lastSeenAt });

  test.concurrent('most urgent as the next step says it, then last changed, then the key', () => {
    const calm = at(10, '2026-11-20T00:00:00.000Z', { severity: 'S3' });
    const loud = at(11, '2026-11-01T00:00:00.000Z', { severity: 'S1' });
    const twin = at(3, '2026-11-20T00:00:00.000Z', { severity: 'S3' });
    const newer = at(12, '2026-11-21T00:00:00.000Z', { severity: 'S3' });

    expect(urgency(loud, NOW)).toBeGreaterThan(urgency(calm, NOW));
    expect(urgency(newer, NOW)).toBe(urgency(calm, NOW));
    expect(orderedBy('urgent', [calm, loud, twin, newer])).toEqual([11, 12, 3, 10]);
    expect(orderedBy('urgent', [newer, twin, calm, loud])).toEqual([11, 12, 3, 10]);
  });

  test.concurrent('keeps the rank a ticket had when the list was drawn', () => {
    const first = at(1, OLD, { severity: 'S4' });
    const second = at(2, OLD, { severity: 'S1' });

    const ranks = new Map([
      ['SHOP-1', 500],
      ['SHOP-2', 10],
    ]);

    expect(ordered([first, second], 'urgent', NOW, ranks).map((entry) => entry.number)).toEqual([1, 2]);
  });

  test.concurrent('last changed, most errors in 24 h and last seen, never seen last', () => {
    const typed = at(1, '2026-11-24T00:00:00.000Z');
    const often = at(2, '2026-11-02T00:00:00.000Z', {
      errorsDay: { now: 90, before: 0 },
      occurrences: seen(90, '2026-11-20T00:00:00.000Z'),
    });
    const lately = at(3, '2026-11-10T00:00:00.000Z', {
      errorsDay: { now: 2, before: 0 },
      occurrences: seen(2, '2026-11-25T00:00:00.000Z'),
    });

    expect(orderedBy('changed', [often, typed, lately])).toEqual([1, 3, 2]);
    expect(orderedBy('often', [typed, often, lately])).toEqual([2, 3, 1]);
    expect(orderedBy('seen', [typed, often, lately])).toEqual([3, 2, 1]);
  });

  test.concurrent('orders keys by project and then by number, not by their letters', () => {
    expect(['SHOP-10', 'SHOP-9', 'BACK-3', 'SHOP-100'].sort(compareKeys)).toEqual([
      'BACK-3',
      'SHOP-9',
      'SHOP-10',
      'SHOP-100',
    ]);
  });
});

describe('the sentence', () => {
  test.concurrent('says each filter as a phrase, in one order', () => {
    const all = { ...EVERY, who: BOB.id, by: ALICE.id, label: 'ui', words: ' kiosk ' };

    expect(phrasesOf(all, ALICE.id, known).map((phrase) => phrase.text)).toEqual([
      'at S2',
      'with P3',
      'only bugs',
      'blocked',
      'with Bob',
      'filed by you',
      'labelled ui',
      'seen on production',
      'muted',
      'about “kiosk”',
    ]);
    expect(phrasesOf({ ...NO_FILTER, who: NOBODY }, ALICE.id, known)).toEqual([{ key: 'who', text: 'unassigned' }]);
    expect(phrasesOf({ ...NO_FILTER, who: UNASSIGNED }, ALICE.id, known)).toEqual([
      { key: 'who', text: 'unassigned, closed ones too' },
    ]);
    expect(phrasesOf({ ...NO_FILTER, kind: 'filed', is: 'failing' }, ALICE.id, known).map((p) => p.text)).toEqual([
      'only filed by people',
      'with failed checks',
    ]);
    expect(phrasesOf(NO_FILTER, ALICE.id, known)).toEqual([]);
  });

  test.concurrent('counts the tickets, and out of how many once something is filtered', () => {
    expect(countOf(46, 46, false)).toBe('46 tickets');
    expect(countOf(12, 46, true)).toBe('12 of 46 tickets');
    expect(countOf(1, 1, false)).toBe('1 ticket');
    expect(countOf(1, 2043, true)).toBe('1 of 2,043 tickets');
  });

  test.concurrent('joins a phrase that reads on without a comma, everything else with one', () => {
    expect(['at S2', 'with you', 'only errors', 'blocked'].map((text) => joinOf(0, text))).toEqual([
      ' ',
      ' ',
      ', ',
      ', ',
    ]);
    expect(joinOf(1, 'at S2')).toBe(', ');
  });

  test.concurrent('takes one filter out and keeps the others', () => {
    for (const facet of FACETS) {
      const after = withChoice(EVERY, facet, null);

      expect(after).toEqual({ ...EVERY, [facet]: null });
    }
  });
});
