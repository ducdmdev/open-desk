import { HISTORY_FIELD_SIDES } from '@desk/domain/activity-feed.ts';
import { brokenVoice as broken } from '@tests/fixtures/voice-rules.ts';
import type { ActivityChange, ActivityFeed, ActivityTicket, Workflow } from '@web/api.ts';
import { type ChangeContext, changeLines, feedEntries, outcomesFirst } from '@web/change-model.ts';
import { describe, expect, test } from 'vitest';

const SINCE = '2026-12-24T17:00:00Z';
const at = (hour: number, minute = 0) =>
  `2026-12-25T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00Z`;

const STATUSES: Workflow['statuses'] = (
  [
    ['backlog', 'Backlog', 'open', null],
    ['in-progress', 'In progress', 'active', null],
    ['in-review', 'In review', 'active', 'in_review'],
    ['fix-merged', 'Fix merged', 'active', 'fix_merged'],
    ['ready-on-dev', 'Ready on dev', 'active', 'deployed'],
    ['closed', 'Closed', 'done', null],
  ] as const
).map(([key, name, category, lifecycleRole], position) => ({
  id: `s-${key}`,
  key,
  name,
  position,
  category,
  color: '#64748b',
  isInitial: position === 0,
  isTerminal: category === 'done',
  lifecycleRole,
}));

const CONTEXT: ChangeContext = {
  meId: 'u-alice',
  statuses: STATUSES,
  projectName: (key) => (key === 'KIOSK' ? 'Store kiosk' : key),
  environmentName: (_project, key) => (key === 'production' ? 'Production' : 'Dev'),
  personName: (id) => (id === 'u-bob' ? 'Bob Miller' : null),
  deskName: 'open-desk',
  ownRepos: (project) => (project === 'KIOSK' ? ['acme/kiosk', 'acme/shop'] : ['acme/shop']),
};

type Who = ActivityChange['actor'];

const ALICE: Who = { kind: 'user', userId: 'u-alice', name: 'Alice Novak' };
const BOB: Who = { kind: 'user', userId: 'u-bob', name: 'Bob Miller' };
const DESK: Who = { kind: 'system', userId: null, name: null };
const AGENT: Who = { kind: 'agent', userId: null, name: null };
const GITHUB: Who = { kind: 'github', userId: null, name: null };

let next = 0;

function change(field: string, over: Partial<ActivityChange> = {}): ActivityChange {
  next += 1;
  return {
    id: `h-${next}`,
    at: at(9, next % 60),
    field,
    from: null,
    to: null,
    via: 'ui',
    forced: false,
    actor: BOB,
    ...over,
  };
}

const URL = 'https://github.com/acme/shop/pull/305';
const byBob = { repo: 'acme/shop', number: 305, author: { login: 'bob', person: { id: 'u-bob', name: 'Bob Miller' } } };
const opened = (over: Partial<ActivityChange> = {}) =>
  change('link', { actor: GITHUB, via: 'github', to: { kind: 'pr', url: URL, state: 'open' }, pull: byBob, ...over });
const merged = (over: Partial<ActivityChange> = {}) =>
  change('link_state', {
    actor: GITHUB,
    via: 'github',
    from: { url: URL, state: 'open' },
    to: { url: URL, state: 'merged' },
    pull: byBob,
    ...over,
  });

const said = (changes: ActivityChange[], context = CONTEXT, omitted = 0) =>
  changeLines(changes, { project: 'SHOP', source: 'error', omitted, since: SINCE }, context).lines.map((line) =>
    [line.who, line.text, line.quote].filter((part) => part !== null).join(' | '),
  );

describe('a quote of a comment', () => {
  test.concurrent('shows the words without the marks of Markdown, also where the desk cut them', () => {
    const marked = change('comment', { to: {}, text: '## Cause\n- `basketTotal` is **wrong**' });
    const cut = change('question', { to: {}, text: 'See **the [log](https://x.dev/lo', textCut: true });

    expect(said([marked])).toEqual(['Bob | wrote | Cause: basketTotal is wrong']);
    expect(said([cut])).toEqual(['Bob | asked | See the log…']);
    expect(said([change('comment', { to: {}, text: 'short', textCut: true })])).toEqual(['Bob | wrote | short…']);
  });
});

const WORDS: ReadonlyArray<readonly [string, Partial<ActivityChange>, string]> = [
  ['created', { to: { status: 'backlog', title: 'x' } }, 'Bob | filed the ticket'],
  ['created', { actor: DESK, via: 'job' }, 'The desk | filed it from an error'],
  ['created', { actor: GITHUB, via: 'github' }, 'GitHub | sent the issue'],
  ['status', { from: 'backlog', to: 'in-progress' }, 'Bob | moved it to In progress'],
  ['status', { from: 'in-progress', to: 'closed', forced: true }, 'Bob | moved it to Closed, against the workflow'],
  ['status', { from: 'closed', to: 'backlog' }, 'Bob | opened it again'],
  ['status_taken_back', { from: 'closed', to: 'backlog' }, 'Bob | took it back'],
  ['title', { from: 'a', to: 'b' }, 'Bob | renamed it'],
  ['summary', { to: 'b' }, 'Bob | changed the summary'],
  ['severity', { to: 'S1' }, 'Bob | set the severity to S1'],
  ['severity', { from: 'S1' }, 'Bob | removed the severity'],
  ['priority', { to: 'P2' }, 'Bob | set the priority to P2'],
  ['priority', { from: 'P2' }, 'Bob | removed the priority'],
  ['assigneeUserId', { from: null, to: 'u-bob' }, 'Bob | took the ticket'],
  ['assignees', { from: [], to: ['u-bob'] }, 'Bob | took the ticket'],
  ['assignees', { from: ['u-dana'], to: ['u-dana', 'u-bob'] }, 'Bob | took it too'],
  ['assignees', { from: ['u-bob'], to: [] }, 'Bob | stepped back'],
  ['assignees', { from: ['u-dana', 'u-emil'], to: [] }, 'Bob | took everybody off'],
  ['assignees', { from: [], to: ['u-alice'] }, 'Bob | gave it to you'],
  ['assignees', { from: ['u-alice'], to: [], actor: BOB }, 'Bob | took you off'],
  ['assignees', { from: ['u-alice', 'u-bob'], to: ['u-bob'] }, 'Bob | took you off'],
  ['assignees', { from: ['u-alice'], to: ['u-bob'] }, 'Bob | took it over from you'],
  ['assignees', { from: [], to: ['u-bob', 'u-alice'] }, 'Bob | took it with you'],
  ['labels', { from: [], to: ['shop'] }, 'Bob | added the label shop'],
  ['labels', { from: ['shop'], to: [] }, 'Bob | removed the label shop'],
  ['labels', { from: ['a'], to: ['b'] }, 'Bob | changed the labels'],
  ['environments', { from: [], to: ['production'] }, 'Bob | changed the environments'],
  ['environments', { actor: DESK, from: ['dev'], to: ['dev', 'production'] }, 'The desk | saw it on Production'],
  ['component', { to: 'cart' }, 'Bob | changed the component'],
  ['suspectedRootCause', { to: 'x' }, 'Bob | changed the cause'],
  [
    'suspectedRootCause',
    { to: 'It is the paper sensor.', correctsGuess: true },
    'Bob | corrected the AI guess | It is the paper sensor.',
  ],
  ['suggestedFix', { to: 'x' }, 'Bob | changed the suggested fix'],
  ['suggestedFix', { to: null, correctsGuess: true }, 'Bob | corrected the AI guess'],
  ['reproduction', { to: 'x' }, 'Bob | changed the steps to reproduce'],
  ['expectedResult', { to: 'x' }, 'Bob | changed the expected result'],
  ['acceptanceCriteria', { to: 'x' }, 'Bob | changed the acceptance criteria'],
  ['confidence', { to: 'high' }, 'Bob | changed the confidence'],
  ['releaseTracking', { to: 'tracked' }, 'Bob | let the desk follow its release'],
  ['releaseTracking', { to: 'untracked' }, 'Bob | stopped following its release'],
  ['releaseTracking', { to: 'auto' }, 'Bob | left its release to the rules'],
  ['project', { from: 'SHOP', to: 'KIOSK' }, 'Bob | moved it to Store kiosk'],
  ['comment', { to: { commentId: 'c1' }, text: 'Both checks pass.' }, 'Bob | wrote | Both checks pass.'],
  ['comment', { actor: AGENT, via: 'job', text: 'A long guess.' }, 'The AI agent | wrote a guess'],
  ['question', { via: 'mcp', text: 'May it retry?' }, "Bob's AI | asked | May it retry?"],
  ['comment', { to: { commentId: 'c2', answers: 'c1' }, text: 'Yes, once.' }, 'Bob | answered | Yes, once.'],
  ['comment_edited', { to: { commentId: 'c1' }, text: 'x' }, 'Bob | edited a comment'],
  ['attachment_added', { fileName: 'basket.png' }, 'Bob | added basket.png'],
  ['attachment_added', { fileName: null }, 'Bob | added a file'],
  ['attachment_removed', { fileName: 'basket.png' }, 'Bob | removed basket.png'],
  ['link', { to: { kind: 'pr', url: URL }, pull: byBob }, 'Bob | linked #305'],
  ['link', { to: { kind: 'issue', url: 'https://github.com/acme/shop/issues/12' } }, 'Bob | linked issue #12'],
  ['link', { to: { kind: 'commit', url: 'https://github.com/acme/shop/commit/abc' } }, 'Bob | linked a commit'],
  ['link', { to: { kind: 'trace', url: 'https://traces.example.test/a' } }, 'Bob | linked a trace'],
  ['link_state', { actor: GITHUB, to: { url: URL, state: 'merged' }, pull: byBob }, "Bob's | #305 was merged"],
  [
    'link_state',
    { actor: GITHUB, from: { url: URL, state: 'open' }, to: { url: URL, state: 'closed' }, pull: byBob },
    "Bob's | #305 was closed without a merge",
  ],
  [
    'link_state',
    { actor: GITHUB, from: { url: URL, state: 'draft' }, to: { url: URL, state: 'open' }, pull: byBob },
    "Bob's | #305 is ready for review",
  ],
  [
    'link_state',
    { actor: GITHUB, from: { url: URL, state: 'closed' }, to: { url: URL, state: 'open' }, pull: byBob },
    "Bob's | #305 was reopened",
  ],
  [
    'link_state',
    { actor: GITHUB, from: { url: URL, state: 'open' }, to: { url: URL, state: 'draft' }, pull: byBob },
    "Bob's | #305 became a draft",
  ],
  ['fixes', { from: { live: [] }, to: { live: ['acme/shop#305'] } }, 'Bob | counted #305 as a fix'],
  ['fixes', { from: { live: ['acme/shop#305'] }, to: { live: [], reason: 'x' } }, 'Bob | dropped the earlier fixes'],
  ['fixes', { from: { live: 0 }, to: { live: 1 } }, 'Bob | recorded a fix'],
  [
    'fix_required',
    { from: { fix: 'acme/shop#305', required: true }, to: { fix: 'acme/shop#305', required: false } },
    'Bob | stopped counting #305 as a fix',
  ],
  ['fix_required', { from: { required: false }, to: { required: true } }, 'Bob | counted a fix again'],
  ['relation', { to: { kind: 'parent', direction: 'outgoing', key: 'SHOP-3' } }, 'Bob | made it a part of SHOP-3'],
  ['relation', { to: { kind: 'parent', direction: 'incoming', key: 'SHOP-5' } }, 'Bob | added SHOP-5 as a part'],
  [
    'relation',
    { to: { kind: 'blocked_by', direction: 'outgoing', key: 'SHOP-9' } },
    'Bob | marked it blocked by SHOP-9',
  ],
  [
    'relation',
    { to: { kind: 'blocked_by', direction: 'incoming', key: 'SHOP-5' } },
    'Bob | marked it as blocking SHOP-5',
  ],
  [
    'relation',
    { from: { kind: 'blocked_by', direction: 'outgoing', key: 'SHOP-9' } },
    'Bob | removed the blocker SHOP-9',
  ],
  ['canonical_ticket', { from: { ticket: null }, to: { ticket: 'SHOP-4' } }, 'Bob | grouped it under SHOP-4'],
  ['canonical_ticket', { from: { ticket: 'SHOP-4' }, to: { ticket: null } }, 'Bob | took it out of its group'],
  ['fingerprint_muted', { to: true }, 'Bob | muted it'],
  ['fingerprint_muted', { to: false }, 'Bob | unmuted it'],
  ['regressed_at', { actor: DESK, to: at(9) }, 'The desk | saw the error come back'],
  [
    'release_regression',
    { actor: DESK, to: { environment: 'production' } },
    'The desk | saw the error again on Production',
  ],
  ['environment_state', { actor: DESK, to: { environment: 'dev' } }, 'The desk | saw the fix on Dev'],
  [
    'release_completed',
    { actor: DESK, to: { environment: 'production' } },
    'The desk | saw the fix live in Production',
  ],
];

describe('the words of a change', () => {
  test('every field the server calls a change has words', () => {
    const changes = Object.entries(HISTORY_FIELD_SIDES).flatMap(([field, side]) => (side === 'change' ? [field] : []));

    expect([...new Set(WORDS.map(([field]) => field))].sort()).toEqual([...changes].sort());
  });

  test.each(WORDS)('%s', (field, over, words) => {
    expect(said([change(field, over)])).toEqual([words]);
  });

  test('keeps each phrase within the rules of the voice, quotes aside', () => {
    const ticket = { project: 'SHOP', source: 'error', omitted: 0, since: SINCE } as const;
    const phrases = WORDS.map(([field, over]) => {
      const [line] = changeLines([change(field, over)], ticket, CONTEXT).lines;
      return [line?.who, line?.text].filter((part) => part != null).join(' ');
    });

    expect(phrases.flatMap(broken)).toEqual([]);
  });
});

describe('who did it', () => {
  const by = (actor: Who, via: ActivityChange['via'] = 'ui') =>
    said([change('fingerprint_muted', { actor, via, to: true })])[0];

  test('names you, a person, their AI client, the desk and the AI agent', () => {
    expect([by(ALICE), by(BOB), by(BOB, 'mcp'), by(ALICE, 'mcp'), by(DESK), by(AGENT)]).toEqual([
      'You | muted it',
      'Bob | muted it',
      "Bob's AI | muted it",
      'Your AI | muted it',
      'The desk | muted it',
      'The AI agent | muted it',
    ]);
  });

  test('gives a face to who it names', () => {
    const faces = (actor: Who) =>
      changeLines(
        [change('fingerprint_muted', { actor, to: true })],
        { project: 'SHOP', source: 'error', omitted: 0, since: SINCE },
        CONTEXT,
      ).lines.map((line) => [line.face.kind, line.face.name]);

    expect([faces(ALICE), faces(BOB), faces(DESK)]).toEqual([
      [['you', 'Alice Novak']],
      [['person', 'Bob Miller']],
      [['desk', 'open-desk']],
    ]);
  });
});

describe('several changes of one person in a row', () => {
  test('become one sentence, with statuses in a chain', () => {
    const changes = [
      change('assignees', { from: [], to: ['u-bob'] }),
      change('status', { from: 'backlog', to: 'in-progress' }),
      change('status', { from: 'in-progress', to: 'in-review' }),
      change('severity', { to: 'S1' }),
    ];

    expect(said(changes)).toEqual([
      'Bob | took the ticket, moved it to In progress, then In review and set the severity to S1',
    ]);
  });

  test('stop at another person, at their AI client and at a comment', () => {
    const changes = [
      change('severity', { to: 'S1' }),
      change('severity', { to: 'S2', via: 'mcp' }),
      change('comment', { text: 'Done.', via: 'mcp' }),
      change('fingerprint_muted', { to: true, via: 'mcp' }),
      change('fingerprint_muted', { to: false, actor: ALICE }),
    ];

    expect(said(changes)).toEqual([
      'Bob | set the severity to S1',
      "Bob's AI | set the severity to S2",
      "Bob's AI | wrote | Done.",
      "Bob's AI | muted it",
      'You | unmuted it',
    ]);
  });

  test('keep a status somebody moved back to', () => {
    const changes = [
      change('status', { from: 'backlog', to: 'in-progress' }),
      change('status', { from: 'in-progress', to: 'backlog' }),
      change('status', { from: 'backlog', to: 'in-progress' }),
    ];

    expect(said(changes)).toEqual(['Bob | moved it to In progress, then Backlog, then In progress']);
  });

  test('keep every time a move was taken back', () => {
    const closed = () => change('status', { from: 'backlog', to: 'closed' });
    const back = () => change('status_taken_back', { from: 'closed', to: 'backlog' });

    expect(said([closed(), back(), closed(), back()])).toEqual([
      'Bob | moved it to Closed, took it back, moved it to Closed and took it back',
    ]);
  });

  test('say a repeated change once', () => {
    expect(said([change('labels', { from: ['a'], to: ['b'] }), change('labels', { from: ['b'], to: ['c'] })])).toEqual([
      'Bob | changed the labels',
    ]);
  });
});

describe('a pull request', () => {
  test('that was opened names its author, and one that was merged is theirs', () => {
    expect(said([opened()])).toEqual(['Bob | opened #305']);
    expect(said([merged()])).toEqual(["Bob's | #305 was merged"]);
    expect(said([opened(), merged()])).toEqual(["Bob's | #305 was opened and merged"]);
  });

  test('of the reader, of somebody outside and of nobody known', () => {
    const mine = { ...byBob, author: { login: 'alice', person: { id: 'u-alice', name: 'Alice Novak' } } };
    const outside = { ...byBob, author: { login: 'octocat', person: null } };

    expect(said([opened({ pull: mine })])).toEqual(['You | opened #305']);
    expect(said([merged({ pull: mine })])).toEqual(['Your | #305 was merged']);
    expect(said([merged({ pull: outside })])).toEqual(["octocat's | #305 was merged"]);
    expect(said([merged({ pull: { repo: 'acme/shop', number: 305, author: null } })])).toEqual(['#305 was merged']);
    expect(said([opened({ pull: null })])).toEqual(['#305 was opened']);
  });

  test('is named by nothing for a reader who does not see GitHub', () => {
    const hidden = { pull: null, to: { kind: 'pr', state: 'open' } };
    const gone = { pull: null, from: { state: 'open' }, to: { state: 'merged' } };

    expect(said([opened(hidden)])).toEqual(['A pull request was opened']);
    expect(said([merged(gone)])).toEqual(['A pull request was merged']);
    expect(said([opened(hidden), merged(gone)])).toEqual(['A pull request was opened and merged']);
    expect(said([change('link', { to: { kind: 'pr' } })])).toEqual(['Bob | linked a pull request']);
  });
});

describe('a close by an AI client', () => {
  const close = (over: Partial<ActivityChange> = {}) =>
    change('status', { from: 'in-progress', to: 'closed', via: 'mcp', at: at(12), ...over });

  test('says when nobody of that name wrote why', () => {
    expect(said([close()])).toEqual(["Bob's AI | moved it to Closed, without a comment"]);
  });

  test('says nothing of it when they commented within 2 hours', () => {
    const before = change('comment', { text: 'Fixed by #305.', via: 'mcp', at: at(10, 30) });

    expect(said([before, close()])).toEqual(["Bob's AI | wrote | Fixed by #305.", "Bob's AI | moved it to Closed"]);
    const long = change('comment', { text: 'Old note.', via: 'mcp', at: at(9) });
    expect(said([long, close()])[1]).toBe("Bob's AI | moved it to Closed, without a comment");
    const other = change('comment', { text: 'Why?', actor: ALICE, at: at(11, 30) });
    expect(said([other, close()])[1]).toBe("Bob's AI | moved it to Closed, without a comment");
  });

  test('says nothing of it when the desk cannot know', () => {
    expect(said([close()], CONTEXT, 3)).toEqual(["Bob's AI | moved it to Closed"]);
    expect(said([close({ at: '2026-12-24T18:00:00Z' })])).toEqual(["Bob's AI | moved it to Closed"]);
  });
});

describe('what the desk does by itself', () => {
  const desk = (field: string, over: Partial<ActivityChange> = {}) =>
    change(field, { actor: DESK, via: 'job', ...over });

  test('is left out unless it matters', () => {
    const changes = [
      desk('created'),
      desk('status', { from: 'backlog', to: 'in-review' }),
      desk('environments', { from: [], to: ['production'] }),
      desk('comment', { text: 'The desk wrote a long note.' }),
      desk('status', { from: 'in-review', to: 'fix-merged' }),
      desk('status', { from: 'fix-merged', to: 'ready-on-dev' }),
      desk('environment_state', { to: { environment: 'dev' } }),
    ];

    expect(said(changes)).toEqual(['The desk | moved it to Ready on dev']);
  });

  test('keeps what it did last when nothing else happened', () => {
    expect(said([desk('created'), desk('status', { from: 'backlog', to: 'in-review' })])).toEqual([
      'The desk | moved it to In review',
    ]);
  });

  test('keeps a fix it saw and an error that came back', () => {
    expect(said([desk('environment_state', { to: { environment: 'dev' } })])).toEqual([
      'The desk | saw the fix on Dev',
    ]);
    const back = [desk('regressed_at'), desk('release_regression', { to: { environment: 'production' } })];
    expect(said(back)).toEqual(['The desk | saw the error come back']);
  });
});

function ticketOf(key: string, lastAt: string, changes: ActivityChange[]): ActivityTicket {
  return {
    key,
    title: key,
    headline: `${key} headline`,
    project: { key: 'SHOP', name: 'Online shop' },
    severity: null,
    status: { key: 'backlog', name: 'Backlog', category: 'open', color: '#64748b' },
    source: 'error',
    type: null,
    muted: false,
    lastAt,
    changes,
    omitted: 0,
  };
}

describe('the entries of the feed', () => {
  const feed: ActivityFeed = {
    since: SINCE,
    until: at(12),
    totals: { changes: 4, throughClients: 0, tickets: 4 },
    tickets: [
      ticketOf('SHOP-1', at(11), [change('severity', { to: 'S1' })]),
      ticketOf('SHOP-2', at(10), [merged()]),
      ticketOf('SHOP-3', at(9), [change('comment', { text: `${'A'.repeat(70)} ${'word '.repeat(20)}` })]),
      ticketOf('SHOP-4', at(8), [change('suspectedRootCause', { correctsGuess: true })]),
    ],
    nextCursor: null,
  };

  test('put those with an outcome first, then the newest, where the order is asked', () => {
    expect(feedEntries(feed, CONTEXT).map((entry) => entry.ticket.key)).toEqual([
      'SHOP-1',
      'SHOP-2',
      'SHOP-3',
      'SHOP-4',
    ]);
    const entries = outcomesFirst(feedEntries(feed, CONTEXT));

    expect(entries.map((entry) => [entry.ticket.key, entry.outcome])).toEqual([
      ['SHOP-2', true],
      ['SHOP-4', true],
      ['SHOP-1', false],
      ['SHOP-3', false],
    ]);
  });

  test('cut a long quote at a word', () => {
    const quote = feedEntries(feed, CONTEXT).find((entry) => entry.ticket.key === 'SHOP-3')?.lines[0]?.quote ?? '';

    expect(quote.endsWith('…')).toBe(true);
    expect(quote.length).toBeLessThanOrEqual(105);
    expect(quote.startsWith('A'.repeat(70))).toBe(true);
  });

  test('count the changes the desk left out of a ticket', () => {
    const [first] = feed.tickets;
    const omitted = first === undefined ? [] : [{ ...first, omitted: 5 }];

    expect(feedEntries({ ...feed, tickets: omitted }, CONTEXT)[0]?.omitted).toBe(5);
  });
});

describe('a change told as one line', () => {
  const mine = (field: string, over: Partial<ActivityChange> = {}) => change(field, { actor: ALICE, ...over });
  const blocking = { kind: 'blocked_by', direction: 'incoming', key: 'SHOP-15' };

  test('says the same verbs of you as of others', () => {
    expect(said([mine('releaseTracking', { to: 'tracked' })])).toEqual(['You | let the desk follow its release']);
    expect(said([mine('fix_required', { to: { fix: 'acme/shop#305', required: true } })])).toEqual([
      'You | counted #305 as a fix again',
    ]);
  });

  test('tells nothing of a relation taken out and put back, or put in and taken out', () => {
    const out = mine('relation', { from: blocking });
    const back = mine('relation', { to: blocking });

    expect(said([out, back])).toEqual([]);
    expect(said([mine('relation', { to: blocking }), mine('relation', { from: blocking })])).toEqual([]);
    expect(said([out, back, mine('severity', { to: 'S1' })])).toEqual(['You | set the severity to S1']);
    expect(said([mine('relation', { from: blocking }), back, mine('relation', { from: blocking })])).toEqual([
      'You | stopped it blocking SHOP-15',
    ]);
    expect(
      said([
        mine('canonical_ticket', { from: { ticket: 'SHOP-4' } }),
        mine('canonical_ticket', { to: { ticket: 'SHOP-4' } }),
      ]),
    ).toEqual([]);
  });

  test('leaves a ticket out of the news when nothing is left to tell of it', () => {
    const ticket: ActivityTicket = {
      key: 'SHOP-9',
      title: 'x',
      project: { key: 'SHOP', name: 'Online shop' },
      status: { key: 'backlog', name: 'Backlog', category: 'open', color: '#64748b' },
      source: 'desk',
      muted: false,
      lastAt: at(9),
      changes: [change('relation', { from: blocking }), change('relation', { to: blocking })],
      omitted: 0,
    };
    const feed: ActivityFeed = {
      since: SINCE,
      until: at(10),
      totals: { changes: 2, throughClients: 0, tickets: 1 },
      tickets: [ticket],
      nextCursor: null,
    };

    expect(feedEntries(feed, CONTEXT)).toEqual([]);
  });

  const hidden = (kind: string) => change('link', { to: { kind } });

  test.each([
    ['issue', 'linked 2 issues'],
    ['pr', 'linked 2 pull requests'],
    ['commit', 'linked 2 commits'],
    ['trace', 'linked 2 traces'],
  ])('counts 2 links of the kind %s that carry no number', (kind, words) => {
    expect(said([hidden(kind), hidden(kind)])).toEqual([`Bob | ${words}`]);
  });

  test('keeps a link with its number apart from those without one', () => {
    const numbered = change('link', { to: { kind: 'issue', url: 'https://github.com/acme/shop/issues/12' } });

    expect(said([numbered, hidden('issue'), hidden('issue'), numbered])).toEqual([
      'Bob | linked issue #12 and linked 2 issues',
    ]);
  });
});

describe('a number of another repository than the project own', () => {
  const kiosk = (changes: ActivityChange[]) =>
    changeLines(changes, { project: 'KIOSK', source: 'error', omitted: 0, since: SINCE }, CONTEXT).lines.map(
      (line) => `${line.who} | ${line.text}`,
    );

  test('carries the name of its repository wherever a change names it', () => {
    const issue = { kind: 'issue', url: 'https://github.com/acme/shop/issues/1705' };
    const pull = { repo: 'acme/shop', number: 1799, author: null };

    expect(kiosk([change('link', { to: issue })])).toEqual(['Bob | linked issue shop #1705']);
    expect(
      kiosk([change('link', { to: { kind: 'pr', url: 'https://github.com/acme/shop/pull/1799' }, pull })]),
    ).toEqual(['Bob | linked shop #1799']);
    expect(kiosk([change('fixes', { from: { live: [] }, to: { live: ['acme/shop#1799'] } })])).toEqual([
      'Bob | counted shop #1799 as a fix',
    ]);
    expect(kiosk([change('fix_required', { to: { fix: 'acme/shop#1799', required: false } })])).toEqual([
      'Bob | stopped counting shop #1799 as a fix',
    ]);
  });

  test('writes the owner too where 2 repositories are called alike', () => {
    const issue = (repo: string) =>
      change('link', { to: { kind: 'issue', url: `https://github.com/${repo}/issues/1` } });

    expect(kiosk([issue('acme/shop'), issue('umbrella/shop')])).toEqual([
      'Bob | linked issue acme/shop #1 and linked issue umbrella/shop #1',
    ]);
  });

  test('stays short while the desk does not know the repositories of the project', () => {
    const issue = change('link', { to: { kind: 'issue', url: 'https://github.com/acme/other/issues/3' } });

    expect(said([issue], { ...CONTEXT, ownRepos: () => null })).toEqual(['Bob | linked issue #3']);
    expect(said([issue])).toEqual(['Bob | linked issue other #3']);
  });
});
