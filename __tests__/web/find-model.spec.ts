import type { DeskIgnoreRule, IgnoreRule, SavedBoardView, Ticket, Workflow } from '@web/api.ts';
import { matches, readFilter } from '@web/board-filter-model.ts';
import { poolOf } from '@web/board-groups-model.ts';
import {
  type Answer,
  exampleQueries,
  type FindReader,
  findDeeds,
  findPages,
  findSections,
  foundTickets,
  NOTHING,
  type ServerState,
  type ServerWords,
  serverLine,
  type TicketSources,
  understood,
  wordsToAsk,
} from '@web/find-model.ts';
import { describe, expect, test } from 'vitest';

const NOW = '2026-11-25T12:00:00.000Z';
const ALICE: FindReader = { meId: 'u-alice', admin: true, seesGithub: true };
const OUTSIDER: FindReader = { meId: 'u-carol', admin: false, seesGithub: false };

const WORKFLOW: Workflow = {
  revision: 'r',
  transitions: [],
  statuses: (
    [
      ['backlog', 'Backlog', 'open', 'column'],
      ['closed', 'Closed', 'done', 'column'],
      ['archived', 'Archived', 'done', 'archive'],
    ] as const
  ).map(([key, name, category, boardVisibility], position) => ({
    id: key,
    key,
    name,
    position,
    category,
    color: '#64748b',
    isInitial: position === 0,
    isTerminal: category === 'done',
    lifecycleRole: null,
    boardVisibility,
  })),
};

function ticket(number: number, fields: Partial<Ticket> = {}): Ticket {
  return {
    id: `t-${number}`,
    key: `SHOP-${number}`,
    number,
    title: `title ${number}`,
    status: { key: 'backlog', name: 'Backlog', category: 'open', color: '#64748b' },
    project: { key: 'SHOP', name: 'Online shop' },
    assignees: [],
    environments: [],
    labels: [],
    githubLabels: [],
    source: 'desk',
    createdAt: '2026-11-13T08:00:00.000Z',
    createdBy: 'user:u1',
    updatedAt: `2026-11-${String(10 + (number % 15)).padStart(2, '0')}T08:00:00.000Z`,
    ...fields,
  };
}

const archived = { key: 'archived', name: 'Archived', category: 'done' as const, color: '#64748b' };

const BOARD: Ticket[] = [
  ticket(1, { title: 'Checkout fails for guests', severity: 'S1', source: 'error' }),
  ticket(2, {
    title: 'Basket loses the price',
    summary: 'Seen on checkout.',
    severity: 'S1',
    assignees: [{ id: 'u-alice', handle: 'alice' }],
  }),
  ticket(3, { title: 'Voucher export', severity: 'S2' }),
  ticket(10, { title: 'Login loop', severity: 'S3' }),
];

const sources = (fields: Partial<TicketSources> = {}): TicketSources => ({
  board: { tickets: BOARD, workflow: WORKFLOW },
  server: new Map(),
  github: null,
  now: NOW,
  ...fields,
});

const answer = (board: Ticket[], kept: Ticket[] = [], totals: Partial<ServerWords> = {}): ServerWords => ({
  board,
  boardTotal: board.length,
  archived: kept,
  archivedTotal: kept.length,
  ...totals,
});

const listed = (typed: string, given: TicketSources = sources(), reader: FindReader = ALICE) =>
  foundTickets(typed, reader, given).listed.map((entry) => entry.ticket.key);

describe('words that mean a filter', () => {
  test.concurrent.each([
    ['my tickets', { who: 'u-alice', words: '' }],
    ['unassigned S1 errors', { who: 'nobody', severity: 'S1', kind: 'error', words: '' }],
    ['new errors', { is: 'new', kind: 'error', words: '' }],
    ['failed checks', { is: 'failing', words: '' }],
    ['checks failing', { is: 'failing', words: '' }],
    ['muted bugs p2 in checkout', { muted: true, kind: 'bug', priority: 'P2', words: 'checkout' }],
    ['the S1 "my cart"', { severity: 'S1', words: '"my cart"' }],
  ])('"%s"', (typed, meant) => {
    expect(understood(typed, ALICE)).toMatchObject(meant);
  });

  test.concurrent('words with no meaning stay as typed, small words too', () => {
    expect(understood('  payment by card ', ALICE)).toMatchObject({
      who: null,
      severity: null,
      words: 'payment by card',
    });
    expect(understood('tickets', ALICE).words).toBe('tickets');
    expect(understood('failed checks', OUTSIDER)).toMatchObject({ is: null, words: 'failed checks' });
  });

  test.concurrent('are offered as examples, the check one only to who can see them', () => {
    expect(exampleQueries({ seesGithub: true, readsGithub: true })).toEqual([
      'my tickets',
      'unassigned S1',
      'failed checks',
      'new errors',
    ]);
    expect(exampleQueries({ seesGithub: false, readsGithub: true })).not.toContain('failed checks');
    expect(exampleQueries({ seesGithub: true, readsGithub: false })).not.toContain('failed checks');
  });
});

describe('the tickets Find lists', () => {
  test.concurrent('what the browser has at once, what the server found after it, in that order', () => {
    const operation = ticket(4, { title: 'Payment timeout' });
    const kept = ticket(20, { title: 'Checkout broke', status: archived });
    const before = foundTickets('checkout', ALICE, sources());
    const after = foundTickets(
      'checkout',
      ALICE,
      sources({ server: new Map([['checkout', answer([...BOARD.slice(0, 2), operation], [kept])]]) }),
    );

    expect(before.listed.map((entry) => entry.ticket.key)).toEqual(['SHOP-1', 'SHOP-2']);
    expect([before.onBoard, before.archived]).toEqual([null, null]);
    expect(after.listed.map((entry) => [entry.ticket.key, entry.archived])).toEqual([
      ['SHOP-1', false],
      ['SHOP-2', false],
      ['SHOP-20', true],
      ['SHOP-4', false],
    ]);
    expect([after.onBoard, after.archived]).toEqual([3, 1]);
    expect(wordsToAsk('checkout', ALICE, sources().board, NOW)).toEqual(['checkout']);
    expect(wordsToAsk('  ', ALICE, sources().board, NOW)).toEqual([]);
  });

  test.concurrent('counts for words alone what the server counts, also beyond what it sends', () => {
    const operation = ticket(4, { title: 'Payment timeout' });
    const sent = sources({ server: new Map([['checkout', answer([operation], [], { boardTotal: 2040 })]]) });

    expect(foundTickets('checkout', ALICE, sent).onBoard).toBe(2040);
    const mine = sources({ server: new Map([['checkout', answer([operation], [], { boardTotal: 2040 })]]) });
    expect(foundTickets('my checkout', ALICE, mine).onBoard).toBeLessThan(2040);
  });

  test.concurrent('a meaning that finds tickets is the answer, else the words as they are', () => {
    expect(listed('unassigned S1')).toEqual(['SHOP-1']);
    expect(wordsToAsk('unassigned S1', ALICE, sources().board, NOW)).toEqual([]);
    expect(foundTickets('unassigned S1', ALICE, sources()).filter).toMatchObject({ who: 'nobody', severity: 'S1' });

    const loose = foundTickets('unassigned S4', ALICE, sources());
    expect(loose.filter).toMatchObject({ severity: null, words: 'unassigned S4' });
    expect(wordsToAsk('unassigned S4', ALICE, sources().board, NOW)).toEqual(['unassigned S4']);
  });

  test.concurrent('a meaning the server alone can find is taken when nothing else was shown', () => {
    const mine = ticket(5, { title: 'Order stuck', assignees: [{ id: 'u-alice', handle: 'alice' }] });

    expect(wordsToAsk('my invoice', ALICE, sources().board, NOW)).toEqual(['invoice', 'my invoice']);
    const found = foundTickets(
      'my invoice',
      ALICE,
      sources({
        server: new Map([
          ['invoice', answer([mine])],
          ['my invoice', answer([])],
        ]),
      }),
    );
    expect(found.filter).toMatchObject({ who: 'u-alice', words: 'invoice' });
    expect(found.listed.map((entry) => entry.ticket.key)).toEqual(['SHOP-5']);
    expect(found.onBoard).toBe(1);
  });

  test.concurrent('a typed key waits for the server when the browser does not have it', () => {
    const kept = ticket(30, { status: archived });
    const later = ticket(300);
    const given = sources({ board: { tickets: [...BOARD, later], workflow: WORKFLOW } });

    expect(listed('shop-30', given)).toEqual([]);
    expect(listed('shop-30', { ...given, server: new Map([['shop-30', answer([later], [kept])]]) })).toEqual([
      'SHOP-30',
      'SHOP-300',
    ]);
    expect(listed('shop-1', given).slice(0, 2)).toEqual(['SHOP-1', 'SHOP-10']);
  });

  test.concurrent('keeps 7, and adds what GitHub found after them', () => {
    const many = Array.from({ length: 12 }, (_, index) => ticket(40 + index, { title: `Kiosk ${index}` }));
    const bodyOnly = ticket(90, { title: 'Screen stays on' });
    const given = sources({
      board: { tickets: [...BOARD, ...many], workflow: WORKFLOW },
      server: new Map([['kiosk', answer(many)]]),
    });

    const found = foundTickets('kiosk', ALICE, {
      ...given,
      github: { words: 'kiosk', tickets: [...many, bodyOnly], total: 13, coverage: 'complete' },
    });

    expect(found.listed).toHaveLength(8);
    expect(found.listed.at(-1)?.ticket.key).toBe('SHOP-90');
    expect([found.onBoard, found.github]).toEqual([13, 1]);
    expect(foundTickets('kiosk', ALICE, given).listed).toHaveLength(7);
    expect(foundTickets('', ALICE, given)).toBe(NOTHING);
  });
});

const line = (fields: Partial<ServerState> = {}, github: Partial<ServerState['github']> = {}) =>
  serverLine({
    pending: false,
    failure: null,
    offersGithub: true,
    github: { state: 'idle', coverage: null, found: 0, ...github },
    ...fields,
  });

describe('the last line', () => {
  test.concurrent('asks GitHub only on a click, and says how that went', () => {
    expect(line()).toEqual({ text: 'Search the texts of GitHub issues', act: 'github' });
    expect(line({ offersGithub: false })).toBeNull();
    expect(line({}, { state: 'waits' })).toEqual({ text: 'Searching', act: null });
    expect(line({}, { state: 'done', coverage: 'complete' })?.text).toBe('Nothing more there.');
    expect(line({}, { state: 'done', coverage: 'complete', found: 3 })?.text).toBe('GitHub found 3 more.');
    for (const coverage of ['partial', 'rate_limited'] as const) {
      expect(line({}, { state: 'done', coverage })?.text).toBe('GitHub answered only in part. There may be more.');
    }
    for (const coverage of ['unavailable', 'skipped'] as const) {
      expect(line({}, { state: 'done', coverage })).toEqual({ text: 'That did not work. Try again', act: 'github' });
    }
    expect(line({}, { state: 'failed' })).toEqual({ text: 'That did not work. Try again', act: 'github' });
    expect(line({}, { state: 'out' })).toEqual({ text: 'You are signed out.', act: null });
  });

  test.concurrent('says that it searches, or that it could not', () => {
    expect(line({ pending: true })).toEqual({ text: 'Searching', act: null });
    expect(line({ failure: 'failed', offersGithub: false })).toEqual({
      text: 'That did not work. Try again',
      act: 'retry',
    });
    expect(line({ failure: 'out' })).toEqual({ text: 'You are signed out.', act: null });
  });
});

const PLACES = { today: '/today?project=all', board: '/board?project=all', archive: '/archive?project=all' };
const PROJECTS = [
  { key: 'SHOP', name: 'Online shop' },
  { key: 'KIOSK', name: 'Store kiosk' },
];

const rule = (fields: Partial<IgnoreRule> = {}): IgnoreRule => ({
  id: 'r1',
  project: 'SHOP',
  field: 'message',
  pattern: '*reset by peer*',
  reason: 'The mail provider does this.',
  enabled: true,
  droppedCount: 0,
  lastDroppedAt: null,
  ...fields,
});

const deskRule: DeskIgnoreRule = {
  id: 'r-desk',
  field: 'operation',
  pattern: 'GET /health*',
  reason: 'Checks of the load balancer',
  enabled: true,
  droppedCount: 0,
  lastDroppedAt: null,
};

const view: SavedBoardView = {
  id: 'v1',
  name: 'Loud checkout',
  filters: {
    text: '',
    submitted: false,
    origin: { source: null, project: null },
    assignee: { kind: 'all' },
    label: null,
    severity: 'S1',
    priority: null,
    environment: null,
  },
};

function sections(typed: string, { admin = true, found = foundTickets(typed, ALICE, sources()) } = {}) {
  return findSections({
    typed,
    examples: exampleQueries({ seesGithub: true, readsGithub: true }),
    found,
    pages: findPages({ projects: PROJECTS, admin, places: PLACES }),
    deeds: findDeeds({ canStart: true, dark: false }),
    views: [view],
    rules: admin ? [rule()] : [],
    deskRules: admin ? [deskRule] : [],
    deskRulesAt: 'SHOP',
    projects: PROJECTS,
    line: null,
  }).map((section) => [section.name, section.answers.map(named)]);
}

function named(entry: Answer): string {
  switch (entry.kind) {
    case 'page':
    case 'deed':
    case 'more':
      return entry.label;
    case 'ticket':
      return entry.ticket.key;
    case 'view':
      return entry.view.name;
    case 'rule':
      return entry.rule.pattern;
    case 'example':
      return entry.text;
    case 'server':
      return entry.line.text;
    default:
      return entry satisfies never;
  }
}

describe('the answers', () => {
  test.concurrent('offer examples before anything is typed', () => {
    expect(sections('')).toEqual([['For example', ['my tickets', 'unassigned S1', 'failed checks', 'new errors']]]);
  });

  test.concurrent('put an exact page or action first, then tickets, views, pages, rules and actions', () => {
    expect(sections('board')[0]).toEqual(['Pages', ['Board']]);
    expect(sections('dark')[0]).toEqual(['Do', ['Dark theme']]);
    expect(sections('checkout').map(([name]) => name)).toEqual(['Tickets', 'Your views']);
    expect(sections('mcp')).toEqual([['Pages', ['Connect an AI client']]]);
    expect(sections('new')).toEqual([
      ['Do', ['New ticket']],
      ['Pages', ['New project']],
    ]);
    expect(sections('peer')).toEqual([['Ignore rules', ['*reset by peer*']]]);
    expect(sections('peer', { admin: false })).toEqual([]);
    expect(sections('shop privacy')).toEqual([['Pages', ['Online shop: Privacy']]]);
    expect(sections('shop privacy', { admin: false })).toEqual([]);
  });

  test.concurrent('list a rule of the whole desk, and lead to the page that shows it', () => {
    const rules = findSections({
      typed: 'health',
      examples: [],
      found: foundTickets('health', ALICE, sources()),
      pages: [],
      deeds: [],
      views: [],
      rules: [rule()],
      deskRules: [deskRule],
      deskRulesAt: 'SHOP',
      projects: PROJECTS,
      line: null,
    }).flatMap((section) => section.answers);

    expect(rules).toEqual([
      expect.objectContaining({
        kind: 'rule',
        of: 'The whole desk',
        to: '/settings/projects/SHOP/ignored',
        rule: expect.objectContaining({ pattern: 'GET /health*' }),
      }),
    ]);
    expect(sections('health', { admin: false })).toEqual([]);
  });

  test.concurrent('offer the rest on the board and in the archive', () => {
    const many = Array.from({ length: 9 }, (_, index) => ticket(50 + index, { title: 'Kiosk' }));
    const kept = Array.from({ length: 2 }, (_, index) => ticket(70 + index, { title: 'Kiosk', status: archived }));
    const found = foundTickets(
      'kiosk',
      ALICE,
      sources({
        board: { tickets: many, workflow: WORKFLOW },
        server: new Map([['kiosk', answer(many, kept, { archivedTotal: 12 })]]),
      }),
    );
    const shown = findSections({
      typed: 'kiosk',
      examples: [],
      found,
      pages: [],
      deeds: [],
      views: [],
      rules: [],
      deskRules: [],
      deskRulesAt: null,
      projects: PROJECTS,
      line: null,
    });

    expect(shown.at(-1)?.answers.map((entry) => (entry.kind === 'more' ? [entry.label, entry.to] : entry))).toEqual([
      ['Show all 9 on the board', '/board?project=all&words=kiosk'],
      ['Show all 12 in the archive', '/archive?project=all&words=kiosk'],
    ]);
  });
});

describe('the number of "Show all on the board"', () => {
  const pool: Ticket[] = [
    ...Array.from({ length: 10 }, (_, index) =>
      ticket(100 + index, { title: 'Checkout', severity: 'S1', source: 'error', createdAt: NOW }),
    ),
    ...Array.from({ length: 9 }, (_, index) =>
      ticket(120 + index, {
        title: 'Basket',
        severity: 'S2',
        assignees: [{ id: 'u-alice', handle: 'alice' }],
        labels: ['checkout'],
      }),
    ),
    ...Array.from({ length: 8 }, (_, index) =>
      ticket(140 + index, {
        title: 'Muted thing',
        muted: true,
        severity: 'S3',
        status: { key: 'closed', name: 'Closed', category: 'done', color: '#64748b' },
      }),
    ),
  ];
  const onServer = [ticket(160, { title: 'Payment timeout', severity: 'S1' })];

  test.concurrent.each([
    'checkout',
    'my tickets',
    'unassigned S1',
    'new errors',
    'muted',
    'S2 checkout',
    'S1 checkout',
  ])('is what the board shows for "%s"', (typed) => {
    const server = new Map(
      wordsToAsk(typed, ALICE, { tickets: pool, workflow: WORKFLOW }, NOW).map((words) => [words, answer(onServer)]),
    );
    const found = foundTickets(typed, ALICE, sources({ board: { tickets: pool, workflow: WORKFLOW }, server }));
    const [section] = findSections({
      typed,
      examples: [],
      found,
      pages: [],
      deeds: [],
      views: [],
      rules: [],
      deskRules: [],
      deskRulesAt: null,
      projects: PROJECTS,
      line: null,
    }).slice(-1);
    const all = section?.answers.find((entry) => entry.kind === 'more');
    if (all?.kind !== 'more') throw new Error('no line for the board');
    const address = new URL(all.to, 'http://desk');
    const filter = readFilter(address.search);
    const words = filter.words === '' ? null : (server.get(filter.words)?.board ?? []);
    const facts = {
      now: NOW,
      seesGithub: true,
      found: words === null ? null : new Set(words.map((entry) => entry.key)),
    };
    const board = poolOf(pool, WORKFLOW, words).filter((entry) => matches(entry, filter, facts));

    expect(all.label).toBe(`Show all ${board.length} on the board`);
  });
});
