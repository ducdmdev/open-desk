import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import type { TicketActivity, TicketDetail, TicketTemplate } from '@web/api.ts';
import type { Beat, BeatPart } from '@web/story-beat.ts';
import { arrivalIn, filterStory, foldAt, foldStory, followedFrom, newSinceIn, storyOf } from '@web/story-model.ts';
import { chartOf } from '@web/story-rate.ts';
import { describe, expect, test } from 'vitest';
import {
  author,
  comment,
  entry,
  environment,
  errorTicket,
  evidence,
  file,
  filedTicket,
  fix,
  hoursAgo,
  input,
  lifecycle,
  link,
  NOW,
  pullUrl,
} from './story-world.ts';

type Hours = NonNullable<TicketActivity['hours']>;

function hoursOf(events: readonly (readonly [number, number])[]): Hours {
  const counts = Array.from({ length: 336 }, () => 0);
  for (const [ago, count] of events) counts[335 - ago] = (counts[335 - ago] ?? 0) + count;
  return { from: hoursAgo(335), counts };
}

const spread = (from: number, to: number, total: number): [number, number][] => {
  const hours = from - to;
  return Array.from({ length: hours }, (_, index) => {
    const share = Math.floor(((index + 1) * total) / hours) - Math.floor((index * total) / hours);
    return [to + index + 1, share] as [number, number];
  });
};

const release = (version: string, ago: number) => ({ environment: 'production', version, at: hoursAgo(ago) });

function activity(events: readonly (readonly [number, number])[], releases: ReturnType<typeof release>[]) {
  return { days: [], versions: [], hours: hoursOf(events), releases };
}

const BUG: TicketTemplate = {
  type: 'bug',
  label: 'Bug',
  description: '',
  sections: [
    ['current_situation', 'summary', 'Current situation'],
    ['steps_to_reproduce', 'reproduction', 'Steps to reproduce'],
    ['expected_result', 'expectedResult', 'Expected result'],
    ['environments', 'environments', 'Environments'],
    ['component', 'component', 'Component'],
  ].map(([id, field, label]) => ({
    id: String(id),
    field: field as TicketTemplate['sections'][number]['field'],
    label: String(label),
    required: false,
    input: 'text' as const,
    help: '',
    placeholder: '',
  })),
};

const beatsOf = (over: Parameters<typeof input>[0] = {}) => storyOf(input(over));

const told = (beat: Beat) => (beat.moved === null ? beat.title : `${beat.title} → ${beat.moved.name}`);

const linesOf = (over: Parameters<typeof input>[0] = {}) => beatsOf(over).map(told);

function partOf<K extends BeatPart['kind']>(beat: Beat | undefined, kind: K): Extract<BeatPart, { kind: K }> {
  const found = beat?.parts.find((part) => part.kind === kind);
  if (found === undefined) throw new Error(`no ${kind} part in ${beat?.title}`);
  return found as Extract<BeatPart, { kind: K }>;
}

const titled = (beats: Beat[], title: string) => beats.find((beat) => beat.title === title);

describe('the first error', () => {
  const cause = (ago: number) =>
    linesOf({ ticket: errorTicket({ activity: activity([], [release('2.14.0', ago)]) }) })[0];

  test('names a version that arrived at most 6 hours before', () => {
    expect(cause(240 + 40 / 60)).toBe('First error, 40 min after 2.14.0');
    expect(cause(240 + 5 + 59 / 60)).toBe('First error, 6 h after 2.14.0');
    expect(cause(240 + 6 + 1 / 60)).toBe('First error');
  });

  test('names a commit that arrived by its first 7 characters', () => {
    const commit = '4f9c2a7d1e8b3c6f5a0d9e2b7c4a1f8e6d3b5c9a';
    const ticket = errorTicket({
      createdAt: hoursAgo(240 + 40 / 60),
      activity: activity([], [release(commit, 240 + 80 / 60)]),
      occurrences: { count: 1, firstSeenAt: hoursAgo(240), lastSeenAt: hoursAgo(240) },
    });

    expect(linesOf({ ticket })).toEqual(['First error, 1 h after 4f9c2a7']);
  });

  test('quotes the program: message, place, service, code, frames and the trace', () => {
    const [first] = beatsOf({
      ticket: errorTicket({
        evidence: { excerpt: 'Card declined\n  at pay (src/pay.ts:4)', errorCode: 'card.declined', traceIds: [] },
      }),
    });

    expect(first?.look).toBe('loud');
    expect(partOf(first, 'quote').quote).toMatchObject({
      exception: null,
      message: 'Card declined',
      where: ['POST /checkout', 'shop-web', 'code card.declined'],
      frames: [{ name: 'pay', location: 'src/pay.ts:4', foreign: false }],
      traceId: null,
    });
  });

  test('names the exception once, also where the message starts with it', () => {
    const [first] = beatsOf({
      ticket: errorTicket({
        evidence: { excerpt: 'TypeError: cannot read total', exceptionType: 'TypeError', traceIds: [] },
      }),
    });

    expect(partOf(first, 'quote').quote).toMatchObject({ exception: 'TypeError', message: 'cannot read total' });
  });

  test('says when the program sent no message, and stands first without any evidence', () => {
    const [first] = beatsOf({ ticket: errorTicket({ evidence: null, errorPlace: null }) });

    expect(first?.title).toBe('First error');
    expect(partOf(first, 'quote').quote).toMatchObject({ message: null, where: [], frames: [] });
  });
});

describe('a version that changed the rate', () => {
  const ticket = (events: readonly (readonly [number, number])[], releases = [release('2.14.1', 48)]) =>
    errorTicket({
      createdAt: hoursAgo(300),
      occurrences: { count: 500, firstSeenAt: hoursAgo(300), lastSeenAt: hoursAgo(0) },
      activity: activity(events, releases),
    });
  const rates = (events: readonly (readonly [number, number])[], releases?: ReturnType<typeof release>[]) =>
    linesOf({ ticket: ticket(events, releases) }).filter((line) => / since /.test(line));
  const around = (before: number, after: number) => [...spread(120, 48, before * 3), ...spread(48, 0, after * 2)];

  test('says worse with the errors a day, and carries the chart once', () => {
    const beats = beatsOf({ ticket: ticket(around(35, 145)) });
    const worse = titled(beats, 'Worse since 2.14.1: 145 a day, 35 before');

    expect(worse?.look).toBe('loud');
    expect(partOf(worse, 'chart').chart.days).toHaveLength(14);
    expect(beats.flatMap((beat) => beat.parts).filter((part) => part.kind === 'chart')).toHaveLength(1);
  });

  test('says better and silent calmly', () => {
    expect(rates(around(30, 4))).toEqual(['Better since 2.14.1: 4 a day, 30 before']);
    expect(rates(around(10, 0))).toEqual(['Silent since 2.14.1']);
    expect(beatsOf({ ticket: ticket(around(30, 4)) }).at(-1)?.look).toBe('calm');
  });

  test('keeps quiet below 3 a day on both sides', () => {
    expect(rates([...spread(120, 48, 3), ...spread(48, 0, 5)])).toEqual([]);
    expect(rates([...spread(120, 48, 3), ...spread(48, 0, 6)])).toEqual(['Worse since 2.14.1: 3 a day, 1 before']);
  });

  test('keeps quiet for a change of 1.6 or a half, and speaks beyond them', () => {
    expect(rates(around(10, 16))).toEqual([]);
    expect(rates([...spread(120, 48, 30), ...spread(48, 0, 33)])).toEqual(['Worse since 2.14.1: 15 a day, 10 before']);
    expect(rates(around(10, 5))).toEqual([]);
    expect(rates([...spread(120, 48, 30), ...spread(48, 0, 9)])).toEqual(['Better since 2.14.1: 5 a day, 10 before']);
  });

  test('counts a window of half a day as half a day', () => {
    expect(rates([...spread(84, 12, 3), ...spread(12, 0, 4)], [release('2.14.1', 12)])).toEqual([
      'Worse since 2.14.1: 8 a day, 1 before',
    ]);
  });

  test('says nothing of an arrival the desk has no numbers for', () => {
    const old = errorTicket({
      createdAt: hoursAgo(1000),
      occurrences: { count: 900, firstSeenAt: hoursAgo(1000), lastSeenAt: hoursAgo(0) },
      activity: activity(spread(300, 0, 900), [release('2.0.0', 400), release('2.1.0', 335)]),
    });

    expect(linesOf({ ticket: old })).toEqual(['First error']);
  });

  test('waits half a day before it says that things got better', () => {
    expect(rates(spread(96, 6, 45), [release('2.14.1', 6)])).toEqual([]);
    expect(rates(spread(96, 12, 42), [release('2.14.1', 12)])).toEqual(['Silent since 2.14.1']);
  });

  test('names a commit by its first 7 characters', () => {
    const commit = '4f9c2a7d1e8b3c6f5a0d9e2b7c4a1f8e6d3b5c9a';

    expect(rates(around(10, 0), [release(commit, 48)])).toEqual(['Silent since 4f9c2a7']);
    expect(rates(around(30, 4), [release(commit, 48)])).toEqual(['Better since 4f9c2a7: 4 a day, 30 before']);
  });

  test('compares 2 arrivals on one day each with its own time', () => {
    const releases = [release('2.14.1', 48), release('2.14.2', 46)];
    const events = [...spread(120, 48, 21), ...spread(46, 0, 200)];

    expect(rates(events, releases)).toEqual([expect.stringMatching(/^Worse since 2\.14\.2: 105 a day, /)]);
  });

  test('is not said once the ticket came back', () => {
    const back = ticket(around(35, 145));
    expect(linesOf({ ticket: { ...back, regressedAt: hoursAgo(5) } })).not.toContain(
      'Worse since 2.14.1: 145 a day, 35 before',
    );
  });

  test('puts the chart under the first error when no version changed the rate', () => {
    const [first] = beatsOf({ ticket: ticket(spread(48, 0, 4), []) });

    expect(partOf(first, 'chart').chart.peak).toBeGreaterThan(0);
  });

  test('draws no chart without an error in 14 days', () => {
    const [first] = beatsOf({ ticket: ticket([], []) });

    expect(first?.parts.map((part) => part.kind)).toEqual(['quote']);
  });
});

describe('the chart', () => {
  const hours = hoursOf([
    [0, 1],
    [17, 2],
    [50, 4],
  ]);

  test('has 14 days of the reader, with the version above the day it arrived', () => {
    const releases = [release('2.14.0', 51), release('2.14.1', 49)];
    const berlin = chartOf(hours, releases, NOW, 'Europe/Berlin');
    const auckland = chartOf(hours, releases, NOW, 'Pacific/Auckland');

    expect(berlin?.days.slice(-3)).toEqual([
      { day: '2026-12-22', count: 4, release: '2.14.1' },
      { day: '2026-12-23', count: 2, release: null },
      { day: '2026-12-24', count: 1, release: null },
    ]);
    expect(auckland?.days.at(-1)).toEqual({ day: '2026-12-25', count: 1, release: null });
    expect(auckland?.days.at(-2)).toEqual({ day: '2026-12-24', count: 2, release: null });
    expect(berlin?.total).toBe(7);
    expect(berlin?.peak).toBe(4);
  });
});

describe('the error is back', () => {
  const back = (over: Partial<TicketDetail> = {}) =>
    errorTicket({
      regressedAt: hoursAgo(30),
      activity: activity(spread(30, 0, 12), []),
      ...over,
    });
  const regression = entry('release_regression', {
    by: 'desk',
    to: { environment: 'production', serviceVersion: '5.2.1', fixVersion: '5.2.0' },
    createdAt: hoursAgo(30),
  });
  const came = (over: Parameters<typeof input>[0]) => linesOf(over).filter((line) => line.startsWith('Came back'));

  test('names the version that brought it back and the errors since', () => {
    expect(came({ ticket: back(), history: [regression] })).toEqual(['Came back after 5.2.1, 12 errors since']);
  });

  test('without a version says only how many came since', () => {
    expect(came({ ticket: back() })).toEqual(['Came back, 12 errors since']);
  });

  test('takes a version that arrived after it was closed', () => {
    const closed = entry('status', { by: 'dana', from: 'ready', to: 'closed', createdAt: hoursAgo(100) });
    const ticket = back({ activity: activity(spread(30, 0, 12), [release('5.1.4', 200), release('5.2.1', 40)]) });

    expect(came({ ticket, history: [closed] })).toEqual(['Came back after 5.2.1, 12 errors since']);
  });

  test('counts nothing the desk has no numbers for', () => {
    const ticket = back({ regressedAt: hoursAgo(400) });

    expect(came({ ticket, history: [{ ...regression, createdAt: hoursAgo(400) }] })).toEqual(['Came back after 5.2.1']);
  });
});

describe('somebody filed it', () => {
  const sections = {
    summary: 'A basket shows the old price.',
    reproduction: '1. Put a product into the basket.\n2. Change its price.',
    expectedResult: '- The basket shows the new price.\n- It says that it changed.',
    component: 'basket',
    environments: ['production', 'staging'],
  };

  test('names who filed what, with the sections of its type', () => {
    const [filed] = beatsOf({
      ticket: filedTicket(sections),
      template: BUG,
      lifecycle: lifecycle(),
    });

    expect(filed?.title).toBe('Dana filed this bug');
    expect(partOf(filed, 'told')).toMatchObject({
      sections: [
        { label: 'Current situation', text: 'A basket shows the old price.', shape: 'text' },
        { label: 'Steps to reproduce', shape: 'steps' },
        { label: 'Expected result', shape: 'bullets' },
      ],
      seen: 'Seen on Production and Staging, component basket.',
    });
  });

  test('names a place once, by the name of the project, however it was written', () => {
    const [filed] = beatsOf({
      ticket: filedTicket({ ...sections, environments: ['prod', 'production', 'staging'] }),
      template: BUG,
      lifecycle: lifecycle(),
      places: [
        { key: 'production', name: 'Production', tags: ['prod'] },
        { key: 'staging', name: 'Staging' },
      ],
    });

    expect(partOf(filed, 'told')).toMatchObject({ seen: 'Seen on Production and Staging, component basket.' });
  });

  test('says whose AI client filed it, and says you', () => {
    const by = (userId: string, via: 'ui' | 'mcp') =>
      linesOf({
        ticket: filedTicket({ type: 'task', author: { kind: 'user', userId, handle: 'x', via } }),
      })[0];

    expect(by('u-bob', 'mcp')).toBe("Bob's AI filed this task");
    expect(by('u-alice', 'ui')).toBe('You filed this task');
  });

  test('says who opened the issue, at the time they opened it', () => {
    const issue = filedTicket({
      source: 'github',
      type: null,
      summary: 'The export drops the last order.',
      author: { kind: 'github', githubLogin: 'bob', userId: 'u-bob', handle: 'bob' },
      githubIssueNumber: 1709,
      githubIssueUrl: 'https://github.com/acme/shop/issues/1709',
      githubCreatedAt: hoursAgo(72),
    });
    const [filed] = beatsOf({ ticket: issue });

    expect(filed?.title).toBe('Bob opened issue #1709');
    expect(filed?.link).toEqual({ label: '#1709', url: 'https://github.com/acme/shop/issues/1709' });
    expect(filed?.at).toBe(hoursAgo(72));
    expect(partOf(filed, 'told').sections).toEqual([
      { id: 'summary', label: 'What it is about', text: 'The export drops the last order.', shape: 'text' },
    ]);
  });

  test('knows the person behind an issue by the desk name of their login', () => {
    const issue = filedTicket({
      source: 'github',
      type: null,
      author: { kind: 'github', userId: null, handle: 'alice', githubLogin: 'octoalice' },
      githubIssueNumber: 1701,
    });
    const [filed] = beatsOf({ ticket: issue });

    expect(filed?.title).toBe('You opened issue #1701');
    expect(partOf(filed, 'told').knownAs).toBe('Opened on GitHub as octoalice.');
    expect(filed?.mark).toMatchObject({ kind: 'face', face: { kind: 'you' } });
  });

  test('keeps the GitHub name of somebody the desk knows by another', () => {
    const issue = (handle: string, githubLogin: string) =>
      filedTicket({
        source: 'github',
        type: null,
        author: { kind: 'github', userId: 'u-bob', handle, githubLogin },
        githubIssueNumber: 7,
      });
    const known = (ticket: TicketDetail) => partOf(beatsOf({ ticket })[0], 'told').knownAs;

    expect(known(issue('bob', 'octobob'))).toBe('Opened on GitHub as octobob.');
    expect(known(issue('bob', 'Bob'))).toBeNull();
    expect(linesOf({ ticket: issue('bob', 'octobob') })[0]).toBe('Bob opened issue #7');
  });

  test('says somebody for a person the desk cannot name, and the machines by their own name', () => {
    const by = (author: TicketDetail['author']) => linesOf({ ticket: filedTicket({ type: null, author }) })[0];

    expect(by({ kind: 'user', userId: 'u-x', handle: null })).toBe('Somebody filed this ticket');
    expect(by({ kind: 'agent' })).toBe('The AI agent filed this ticket');
    expect(by({ kind: 'system' })).toBe('The desk filed this ticket');
    expect(linesOf({ ticket: filedTicket({ source: 'github', type: null, author: { kind: 'github' } }) })[0]).toBe(
      'Somebody opened an issue',
    );
  });

  test('names no number and no login to a reader without GitHub', () => {
    const issue = filedTicket({
      source: 'github',
      type: null,
      author: { kind: 'github', githubLogin: 'octocat' },
      githubIssueNumber: null,
      githubIssueUrl: null,
    });

    expect(linesOf({ ticket: issue, me: { id: 'u-alice', seesGithub: false } })[0]).toBe('Somebody opened an issue');
  });
});

describe('the guess of the AI agent', () => {
  const analysed = errorTicket({
    analysis: { model: 'Claude Opus 5.6', finishedAt: hoursAgo(230), confidenceReason: 'The same frame each time.' },
    triageModel: 'Claude Opus 5.6',
    suspectedRootCause: 'The basket is read before it is loaded (src/checkout/basket.js:41).',
    suggestedFix: 'Load the basket again.',
    confidence: 'high',
    summary: 'Guests cannot pay.',
    reproduction: 'Delay the voucher service.',
    expectedResult: 'The basket stays.',
  });
  const written = [
    entry('title', { by: 'agent', from: 'a', to: 'b', createdAt: hoursAgo(230) }),
    entry('severity', { by: 'agent', to: 'S1', createdAt: hoursAgo(230) }),
    entry('comment', { by: 'agent', to: { commentId: 'c-agent', kind: 'comment' }, createdAt: hoursAgo(230) }),
  ];
  const note = comment('c-agent', { by: 'agent', body: 'Triage agent run.', createdAt: hoursAgo(230) });

  test('stands once, with its note, and never again as a comment or a change', () => {
    const beats = beatsOf({ ticket: { ...analysed, comments: [note] }, history: written });
    const guess = titled(beats, 'AI guess, high confidence');

    expect(beats.map(told)).toEqual(['First error', 'AI guess, high confidence']);
    expect(partOf(guess, 'guess')).toMatchObject({
      folded: false,
      guess: {
        cause: 'The basket is read before it is loaded (src/checkout/basket.js:41).',
        fix: 'Load the basket again.',
        parts: [
          ['In short', 'Guests cannot pay.'],
          ['To reproduce', 'Delay the voucher service.'],
          ['Expected', 'The basket stays.'],
        ],
        why: 'The same frame each time.',
        model: 'Claude Opus 5.6',
        note: 'Triage agent run.',
      },
    });
  });

  test('keeps what the agent did besides, such as a grouping', () => {
    const grouped = entry('canonical_ticket', {
      by: 'agent',
      from: { ticket: null },
      to: { ticket: 'SHOP-4' },
      createdAt: hoursAgo(230),
    });

    expect(linesOf({ ticket: analysed, history: [...written, grouped] })).toContain(
      'The AI agent grouped it under SHOP-4',
    );
  });

  test('is folded once a person corrected it, and the correction leads', () => {
    const corrected = entry('suspectedRootCause', {
      by: 'jonas',
      from: 'The basket is read before it is loaded.',
      to: 'It is the voucher client.',
      createdAt: hoursAgo(5),
    });
    const beats = beatsOf({
      ticket: {
        ...analysed,
        suspectedRootCause: 'It is the voucher client.',
        personFields: [{ field: 'suspectedRootCause', by: 'jonas', via: 'ui' }],
      },
      history: [...written, corrected],
    });

    expect(beats.map(told)).toEqual(['First error', 'AI guess, corrected since', 'Jonas corrected the guess']);
    expect(partOf(titled(beats, 'AI guess, corrected since'), 'guess')).toMatchObject({
      folded: true,
      guess: { cause: 'The basket is read before it is loaded.', fix: 'Load the basket again.' },
    });
    const correction = titled(beats, 'Jonas corrected the guess');
    expect(correction?.at).toBe(hoursAgo(5));
    expect(partOf(correction, 'written').texts).toEqual([
      { label: null, text: 'It is the voucher client.', cited: true },
    ]);
  });

  test('keeps a fix a person wrote before the run out of the guess', () => {
    const ours = entry('suggestedFix', {
      by: 'jonas',
      from: 'The fix of the run before.',
      to: 'Ours.',
      createdAt: hoursAgo(240),
    });
    const beats = beatsOf({
      ticket: { ...analysed, suggestedFix: 'Ours.', personFields: [{ field: 'suggestedFix', by: 'jonas', via: 'ui' }] },
      history: [ours, ...written],
    });
    const guess = titled(beats, 'AI guess, high confidence');

    expect(partOf(guess, 'guess')).toMatchObject({ folded: false, guess: { fix: null } });
    expect(partOf(titled(beats, 'Jonas corrected the guess'), 'written').texts).toEqual([
      { label: 'Try this', text: 'Ours.', cited: false },
    ]);
  });

  test('says whose AI client wrote over it, and that a cause was removed', () => {
    const beats = beatsOf({
      ticket: {
        ...analysed,
        summary: 'Only carts with 2 vouchers.',
        suspectedRootCause: null,
        personFields: [
          { field: 'summary', by: 'jonas', via: 'mcp' },
          { field: 'suspectedRootCause', by: 'bob', via: 'ui' },
        ],
      },
    });

    expect(beats.map(told)).toContain("Jonas's AI corrected the guess");
    expect(beats.map(told)).toContain('Bob removed the likely cause');
    expect(partOf(titled(beats, "Jonas's AI corrected the guess"), 'written').texts).toEqual([
      { label: 'In short', text: 'Only carts with 2 vouchers.', cited: false },
    ]);
  });

  test('that found no cause says so', () => {
    const bare = { ...analysed, suspectedRootCause: null, suggestedFix: null, confidence: null };
    const guess = titled(beatsOf({ ticket: bare }), 'AI guess');

    expect(partOf(guess, 'guess').guess.cause).toBeNull();
  });
});

describe('a filed ticket that carries error data', () => {
  test('shows it with the filing', () => {
    const ticket = filedTicket({ evidence: { excerpt: 'Error: no session', traceIds: [] } });
    const [filed] = beatsOf({ ticket });

    expect(partOf(filed, 'quote').quote.message).toBe('Error: no session');
  });
});

describe('what a person wrote over the guess', () => {
  test('says you, also without a change in the history that is shown', () => {
    const ticket = errorTicket({
      suspectedRootCause: 'Ours.',
      triageModel: 'claude-sonnet',
      personFields: [{ field: 'suspectedRootCause', by: 'alice' }],
    });

    expect(beatsOf({ ticket }).map(told)).toContain('You corrected the guess');
  });
});

describe('comments', () => {
  const comments = [
    comment('c1', { by: 'bob', via: 'mcp', createdAt: hoursAgo(9) }),
    comment('c2', { by: 'alice', createdAt: hoursAgo(8), editedAt: hoursAgo(7) }),
    comment('c3', { by: 'jonas', createdAt: hoursAgo(7) }),
    comment('q1', { by: 'alice', via: 'mcp', kind: 'question', createdAt: hoursAgo(6) }),
    comment('a1', { by: 'alice', answers: 'q1', createdAt: hoursAgo(5) }),
    comment('c4', { by: 'alice', createdAt: hoursAgo(4) }),
  ];

  test('name who wrote them, asked and answered, and never again as a change', () => {
    const history = [
      entry('comment', { by: 'bob', to: { commentId: 'c1', kind: 'comment' }, createdAt: hoursAgo(9) }),
      entry('question', { by: 'alice', to: { commentId: 'q1' }, createdAt: hoursAgo(6) }),
    ];
    const beats = beatsOf({ ticket: errorTicket({ comments }), history });

    expect(beats.slice(1).map(told)).toEqual([
      "Bob's AI",
      'You',
      'Jonas Weber',
      'Your AI asked',
      'You answered',
      'You',
    ]);
    expect(beats[2]?.edited).toBe(hoursAgo(7));
    expect(beats.slice(1).map((beat) => beat.writer)).toEqual([
      'client',
      'person',
      'person',
      'client',
      'person',
      'person',
    ]);
  });

  test('name the question an answer answers, by its first words', () => {
    const long = 'The mail server refuses addresses with a plus sign. Should the shop refuse them too?';
    const asked = comments.map((found) => (found.id === 'q1' ? { ...found, body: long } : found));
    const beats = beatsOf({ ticket: errorTicket({ comments: asked }) });
    const named = beats.slice(1).map((beat) => partOf(beat, 'speech').question);

    expect(named).toEqual([
      null,
      null,
      null,
      null,
      { beat: 'comment-q1', words: 'The mail server refuses addresses with a plus…' },
      null,
    ]);
    expect(
      partOf(beatsOf({ ticket: errorTicket({ comments: [comment('a9', { answers: 'gone' })] }) })[1], 'speech')
        .question,
    ).toBeNull();
  });

  test('lose the marks of Markdown above an answer and in the old value of a change', () => {
    const asked = comment('q1', { by: 'alice', kind: 'question', body: 'Drop the **old** `voucher` column?' });
    const history = [entry('suspectedRootCause', { by: 'bob', from: '**Cause**\n- `sum`', to: 'other' })];
    const beats = beatsOf({
      ticket: errorTicket({ comments: [asked, comment('c1', { answers: 'q1' })] }),
      history,
    });
    const answer = beats.find((beat) => beat.title === 'Bob Miller answered');

    expect(partOf(answer, 'speech').question?.words).toBe('Drop the old voucher column?');
    expect(beats.flatMap((beat) => beat.details)).toContain('Before: Cause\n• sum');
  });

  test('can be edited by their writer when it is the last one, never a question', () => {
    const beats = beatsOf({ ticket: errorTicket({ comments }) });
    const editable = beats.slice(1).map((beat) => partOf(beat, 'speech').editable);

    expect(editable).toEqual([false, false, false, false, false, true]);
  });

  test('of the desk stand beside the move they explain', () => {
    const moved = entry('status', { by: 'desk', from: 'in-review', to: 'closed', createdAt: hoursAgo(5) });
    const why = comment('d1', { by: 'desk', body: 'Closed (shop issue #3).', createdAt: hoursAgo(5) });
    const beats = beatsOf({ ticket: errorTicket({ comments: [why] }), history: [moved] });

    expect(beats.map(told)).toEqual(['First error', 'The desk moved it to Closed']);
    expect(beats.at(-1)?.details).toEqual(['Closed (shop issue #3).', 'Before: In review']);
  });

  test('of the desk without a move stand by themselves', () => {
    const seen = comment('d1', { by: 'desk', body: 'Seen in staging for the first time.', createdAt: hoursAgo(5) });

    expect(linesOf({ ticket: errorTicket({ comments: [seen] }) })).toEqual(['First error', 'The desk']);
  });
});

describe('files', () => {
  const added = entry('attachment_added', { by: 'dana', to: { id: 'f1' }, createdAt: hoursAgo(6) });

  test('stand once, as a file of who added it', () => {
    const beats = beatsOf({ files: [file('f1')], history: [added] });

    expect(beats.map(told)).toEqual(['First error', 'Dana added basket-old-price.png']);
    expect(partOf(beats[1], 'file').file.fileName).toBe('basket-old-price.png');
  });

  test('that were removed are said as a change, with kind and size behind a click', () => {
    const from = { id: 'f0', contentType: 'image/png', sizeBytes: 2048 };
    const removed = entry('attachment_removed', { by: 'bob', from, createdAt: hoursAgo(5) });
    const beats = beatsOf({ files: [file('f1')], history: [added, removed] });

    expect(beats.map(told)).toEqual(['First error', 'Dana added basket-old-price.png', 'Bob removed a PNG image']);
    expect(beats[2]?.details).toEqual(['Removed: PNG image, 2 KB']);
  });

  test('are said by their history while the list is not there, never on a desk without a file store', () => {
    expect(linesOf({ files: null, history: [added] })).toEqual(['First error', 'Dana added a file']);
    expect(linesOf({ files: null, filesOff: true, history: [added] })).toEqual(['First error']);
  });
});

describe('pull requests', () => {
  const opened = (number: number, ago: number) =>
    entry('link', {
      by: 'github',
      to: { kind: 'pr', url: pullUrl(number), state: 'open' },
      createdAt: hoursAgo(ago),
    });
  const moved = (to: string, ago: number) =>
    entry('status', { by: 'desk', from: 'ready', to, createdAt: hoursAgo(ago) });

  test('that are open say their title, checks, review and the issues they close', () => {
    const failing = evidence(1742, {
      failing: ['unit / checkout', 'e2e / guest order'],
      checks: { verdict: 'failure', passed: 41, failed: 2, pending: 0 },
      closingIssues: [{ repo: 'acme/shop', number: 1709 }],
    });
    const beats = beatsOf({
      ticket: errorTicket({ links: [link(1742, { evidence: failing })] }),
      history: [opened(1742, 3), moved('in-review', 3)],
    });

    expect(beats.map(told)).toEqual(['First error', 'Bob opened a pull request → In review']);
    expect(partOf(beats[1], 'pull').pull).toMatchObject({
      reference: '#1742',
      title: 'Load the basket again before the total',
      checks: { text: '2 checks failed: unit / checkout and e2e / guest order', tone: 'bad' },
      review: { text: 'No review yet', tone: 'calm' },
      closes: 'Closes #1709',
    });
  });

  test('that are too old say when they were last read, and why', () => {
    const stale = evidence(1742, { staleSince: hoursAgo(2), staleReason: 'checks_http_502' });
    const beats = beatsOf({ ticket: errorTicket({ links: [link(1742, { evidence: stale })] }) });

    expect(partOf(beats[1], 'pull').pull).toMatchObject({
      stale: 'Last read 2 h ago, GitHub did not answer',
      checks: null,
      review: null,
    });
  });

  test('that were merged say whose fix it was, and the opening stays small', () => {
    const merged = link(1731, { state: 'merged', author: author('dana') });
    const beats = beatsOf({
      ticket: errorTicket({ links: [merged] }),
      lifecycle: lifecycle({ fixes: [fix(1731, { mergedAt: hoursAgo(20) })] }),
      history: [opened(1731, 30), moved('in-review', 30), moved('fix-merged', 20)],
    });

    expect(beats.map(told)).toEqual([
      'First error',
      'Dana opened #1731 → In review',
      "Dana's fix was merged → Fix merged",
    ]);
    expect(beats.map((beat) => beat.look)).toEqual(['loud', 'small', 'calm']);
  });

  test('that add to a fix are one more, and those that do not count are folded with the reason', () => {
    const links = [
      link(1728, { state: 'closed', author: author('bob'), createdAt: hoursAgo(50) }),
      link(1731, { state: 'merged', author: author('dana'), createdAt: hoursAgo(40) }),
      link(1736, { state: 'merged', author: author('dana'), createdAt: hoursAgo(10) }),
    ];
    const fixes = [fix(1731, { mergedAt: hoursAgo(30) }), fix(1736, { mergedAt: hoursAgo(5) })];
    const beats = beatsOf({ ticket: errorTicket({ links }), lifecycle: lifecycle({ fixes }) });

    expect(beats.map(told)).toContain('One more fix of Dana was merged');
    expect(partOf(titled(beats, "Dana's fix was merged"), 'aside').pulls).toMatchObject([
      { reference: '#1728', out: 'Does not count. Closed without a merge.' },
    ]);
  });

  test('alone and closed still stand, with what became of them', () => {
    const beats = beatsOf({ ticket: errorTicket({ links: [link(1742, { state: 'closed' })] }) });

    expect(beats.map(told)).toEqual(['First error', 'Bob opened a pull request']);
    expect(partOf(beats[1], 'pull').pull.out).toBe('Does not count. Closed without a merge.');
  });

  test('say how a fix was found and why one is not counted', () => {
    const fixes = [
      fix(10, { source: 'manual', mergedAt: hoursAgo(30) }),
      fix(11, { source: 'backport', covers: [10], mergedAt: hoursAgo(20) }),
      fix(12, {
        mergedAt: hoursAgo(10),
        required: false,
        excluded: { at: hoursAgo(9), reason: 'not_on_main', bySystem: true },
      }),
    ];
    const beats = beatsOf({ lifecycle: lifecycle({ fixes }) });

    expect(beats.slice(1).map(told)).toEqual(['A fix was merged', 'One more fix was merged']);
    expect(partOf(beats[1], 'pull').pull.found).toBe('Linked by hand.');
    expect(partOf(beats[2], 'pull').pull.found).toBe('Backport of #10.');
    expect(partOf(beats[1], 'aside').pulls).toMatchObject([
      { reference: '#12', out: 'Does not count. It did not reach main.' },
    ]);
  });

  test('are only named as such to a reader without GitHub', () => {
    const beats = beatsOf({
      me: { id: 'u-alice', seesGithub: false },
      lifecycle: lifecycle({ fixes: [], fixesHidden: true }),
      history: [
        entry('link', { by: 'github', to: { kind: 'pr', state: 'open' }, createdAt: hoursAgo(30) }),
        moved('in-review', 30),
        entry('link_state', {
          by: 'github',
          from: { state: 'open' },
          to: { state: 'merged' },
          createdAt: hoursAgo(20),
        }),
      ],
    });

    expect(beats.map(told)).toEqual(['First error', 'A pull request was opened → In review', 'A fix was merged']);
    const said = beats.map((beat) => [beat.title, beat.details, beat.parts, beat.link]);
    expect(JSON.stringify(said)).not.toMatch(/#\d|pull\/\d/);
  });

  test('say nothing to them of a pull request that was closed when it was linked', () => {
    const beats = beatsOf({
      me: { id: 'u-alice', seesGithub: false },
      history: [entry('link', { by: 'github', to: { kind: 'pr', state: 'closed' }, createdAt: hoursAgo(30) })],
    });

    expect(beats.map(told)).toEqual(['First error']);
  });
});

describe('a pull request somebody linked by hand', () => {
  const byHand = (number: number, ago: number) =>
    entry('link', { by: 'bob', to: { kind: 'pr', url: pullUrl(number) }, createdAt: hoursAgo(ago) });
  const handLink = (number: number, over = {}) =>
    link(number, { author: null, title: null, createdAt: hoursAgo(2), ...over });
  const commit = entry('link', {
    by: 'bob',
    to: { kind: 'commit', url: 'https://github.com/acme/shop/commit/abc' },
    createdAt: hoursAgo(2),
  });
  const kiosk = { project: { key: 'KIOSK', name: 'Store kiosk' } };
  const repos = ['acme/kiosk', 'acme/shop'];

  test('is one line that says who linked it, and nobody opened it then', () => {
    const beats = beatsOf({
      repos: ['acme/shop'],
      ticket: errorTicket({ links: [handLink(1799)] }),
      history: [byHand(1799, 2), commit],
    });

    expect(beats.map(told)).toEqual(['First error', 'Bob linked #1799', 'Bob linked a commit']);
    expect(partOf(titled(beats, 'Bob linked #1799'), 'pull').pull.reference).toBe('#1799');
  });

  test('names the repository where it is not the one of the project', () => {
    const beats = beatsOf({
      repos,
      ticket: errorTicket({ ...kiosk, links: [handLink(1799)] }),
      history: [byHand(1799, 2)],
    });

    expect(beats.map(told)).toEqual(['First error', 'Bob linked shop #1799']);
    expect(partOf(beats[1], 'pull').pull.reference).toBe('shop #1799');
  });

  test('that was merged says whose fix it was, and the linking as its own line', () => {
    const merged = handLink(1799, { state: 'merged', createdAt: hoursAgo(30) });
    const beats = beatsOf({
      repos: ['acme/shop'],
      ticket: errorTicket({ links: [merged] }),
      lifecycle: lifecycle({ fixes: [fix(1799, { mergedAt: hoursAgo(10), source: 'manual' })] }),
      history: [byHand(1799, 30)],
    });

    expect(beats.map(told)).toEqual(['First error', 'Bob linked #1799', 'A fix was merged']);
  });
});

describe('a change that was taken back', () => {
  const blocking = { kind: 'blocked_by', direction: 'incoming', key: 'SHOP-15' };

  test('is not told at all', () => {
    const history = [
      entry('relation', { by: 'alice', from: blocking, createdAt: hoursAgo(1) }),
      entry('relation', { by: 'alice', to: blocking, createdAt: hoursAgo(1) }),
    ];

    expect(linesOf({ history })).toEqual(['First error']);
  });
});

describe('the fix arrives and leaves', () => {
  const fixed = (version: string, ago: number) => ({ version, deployedAt: hoursAgo(ago), prNumber: 7 });

  test('on each environment, calm, live in the closing one', () => {
    const environments = [
      environment('dev', { fixed: fixed('2.15.0', 30) }),
      environment('staging'),
      environment('production', { fixed: fixed('2.15.0', 10) }),
    ];
    const closed = entry('status', { by: 'desk', from: 'ready-on-dev', to: 'closed', createdAt: hoursAgo(10) });
    const beats = beatsOf({
      ticket: errorTicket({ status: { key: 'closed', name: 'Closed', category: 'done', color: '#64748b' } }),
      lifecycle: lifecycle({ environments }),
      history: [closed],
    });

    expect(beats.map(told)).toEqual([
      'First error',
      'Fix on Dev, with 2.15.0',
      'Fix live in Production, with 2.15.0 → Closed',
    ]);
    expect(beats.slice(1).map((beat) => beat.look)).toEqual(['calm', 'calm']);
  });

  test('and is gone again, said loudly', () => {
    const environments = [
      environment('dev', { runningVersion: '12.3.0', runningSince: hoursAgo(2), lapsed: fixed('12.4.0', 9) }),
    ];
    const beats = beatsOf({ lifecycle: lifecycle({ environments }) });

    expect(beats.slice(1).map(told)).toEqual(['Fix on Dev, with 12.4.0', 'Dev runs 12.3.0 again, without the fix']);
    expect(beats.at(-1)?.look).toBe('loud');
    expect(beats.at(-1)?.at).toBe(hoursAgo(2));
  });

  test('names a whole commit by its first 7 characters', () => {
    const commit = '4f9c2a7d1e8b3c6f5a0d9e2b7c4a1f8e6d3b5c9a';
    const environments = [
      environment('dev', { runningVersion: commit, runningSince: hoursAgo(2), lapsed: fixed(commit, 9) }),
      environment('production', { fixed: fixed(commit, 5) }),
    ];

    expect(linesOf({ lifecycle: lifecycle({ environments }) }).slice(1)).toEqual([
      'Fix on Dev, with 4f9c2a7',
      'Fix live in Production, with 4f9c2a7',
      'Dev runs 4f9c2a7 again, without the fix',
    ]);
  });

  test('keeps the sighting of the desk while the environments are not loaded', () => {
    const seen = entry('environment_state', { by: 'desk', to: { environment: 'dev' }, createdAt: hoursAgo(3) });

    expect(linesOf({ lifecycle: null, history: [seen] })).toEqual(['First error', 'The desk saw the fix on dev']);
    expect(linesOf({ lifecycle: lifecycle(), history: [seen] })).toEqual(['First error']);
  });
});

describe('what else somebody did', () => {
  const took = (by: 'dana' | 'bob', minute: number) =>
    entry('assignees', { by, from: [], to: [`u-${by}`], createdAt: hoursAgo(10 - minute / 60) });
  const ready = (by: 'dana' | 'bob', minute: number, over = {}) =>
    entry('status', { by, from: 'backlog', to: 'ready', createdAt: hoursAgo(10 - minute / 60), ...over });

  test('by one person in a row within 3 hours is one sentence, with what was there before', () => {
    const beats = beatsOf({ history: [took('dana', 0), ready('dana', 179)] });

    expect(beats.map(told)).toEqual(['First error', 'Dana took the ticket and moved it to Ready']);
    expect(beats[1]?.details).toEqual(['People before: Nobody', 'Status before: Backlog']);
    expect(beats[1]?.look).toBe('small');
  });

  test('after 3 hours, or after somebody else, is a sentence of its own', () => {
    expect(linesOf({ history: [took('dana', 0), ready('dana', 181)] }).slice(1)).toEqual([
      'Dana took the ticket',
      'Dana moved it to Ready',
    ]);
    expect(linesOf({ history: [took('dana', 0), took('bob', 5), ready('dana', 10)] }).slice(1)).toEqual([
      'Dana took the ticket',
      'Bob took the ticket',
      'Dana moved it to Ready',
    ]);
  });

  test('breaks at anything else that happened between', () => {
    const between = comment('c1', { by: 'bob', createdAt: hoursAgo(10 - 5 / 60) });

    expect(
      linesOf({ ticket: errorTicket({ comments: [between] }), history: [took('dana', 0), ready('dana', 10)] }),
    ).toEqual(['First error', 'Dana took the ticket', 'Bob Miller', 'Dana moved it to Ready']);
  });

  test('tells a move that was taken back as one line', () => {
    const closed = entry('status', { by: 'alice', from: 'backlog', to: 'closed', createdAt: hoursAgo(10) });
    const back = { by: 'alice', from: 'closed', to: 'backlog', createdAt: hoursAgo(9.9) } as const;
    const history = [closed, entry('status', back), entry('status_taken_back', back)];

    expect(linesOf({ history }).slice(1)).toEqual(['You moved it to Closed and took it back']);
    expect(beatsOf({ history })[1]?.details).toEqual(['Before: Backlog']);
  });

  test('says nothing of the fixes a move that was taken back dropped and brought back', () => {
    const moved = { by: 'alice', from: 'closed', to: 'in-progress', createdAt: hoursAgo(10) } as const;
    const back = { by: 'alice', from: 'in-progress', to: 'closed', createdAt: hoursAgo(9.9) } as const;
    const dropped = entry('fixes', {
      by: 'alice',
      from: { live: ['acme/shop#12'] },
      to: { live: [], reason: 'moved_back_on_board' },
      createdAt: moved.createdAt,
    });
    const returned = entry('fixes', {
      by: 'alice',
      from: { live: [] },
      to: { live: ['acme/shop#12'], reason: 'move_taken_back', undoes: dropped.id },
      createdAt: back.createdAt,
    });
    const history = [
      entry('status', moved),
      dropped,
      entry('status', back),
      entry('status_taken_back', back),
      returned,
    ];

    expect(linesOf({ history }).slice(1)).toEqual(['You opened it again and took it back']);
  });

  test('says the AI client, against the workflow and one field before', () => {
    const beats = beatsOf({ history: [ready('dana', 0, { via: 'mcp', forced: true })] });

    expect(beats[1]?.title).toBe("Dana's AI moved it to Ready, against the workflow");
    expect(beats[1]?.details).toEqual(['Before: Backlog']);
  });

  test('shows old and new of a changed text, and how it came', () => {
    const renamed = entry('title', { by: 'dana', via: 'api', from: 'Old title', to: 'New title' });
    const beats = beatsOf({ history: [renamed] });

    expect(beats[1]?.title).toBe('Dana renamed it');
    expect(beats[1]?.details).toEqual(['Before: Old title', 'After: New title', 'Through the API.']);
  });

  test('of the desk stands by itself without a cause, and says why it closed', () => {
    const closed = entry('status', { by: 'desk', from: 'fix-merged', to: 'closed', createdAt: hoursAgo(3) });
    const why = entry('release_tracking_close', {
      by: 'desk',
      from: 'fix-merged',
      to: { status: 'closed', by: 'rule', rulePosition: 1 },
      createdAt: hoursAgo(3),
    });

    expect(linesOf({ history: [closed, why] })).toEqual([
      'First error',
      'The desk moved it to Closed, release not followed',
    ]);
  });

  test("says why a person's change of the rules closed it, under their move and not under an earlier one", () => {
    const merged = entry('status', { by: 'desk', from: 'in-review', to: 'fix-merged', createdAt: hoursAgo(3) });
    const at = hoursAgo(3 - 1 / 60);
    const closed = entry('status', { by: 'dana', from: 'fix-merged', to: 'closed', createdAt: at });
    const mark = entry('release_tracking_close', {
      by: 'dana',
      from: 'fix-merged',
      to: { status: 'closed', by: 'rule', rulePosition: 1 },
      createdAt: at,
    });
    const body = 'Nothing follows its release any more: screens ship with the next release. Closed.';
    const note = comment('d1', { by: 'desk', body, createdAt: at });

    const beats = beatsOf({ ticket: errorTicket({ comments: [note] }), history: [merged, closed, mark] });

    expect(beats.map(told)).toEqual(['First error', 'The desk moved it to Fix merged', 'The desk']);
    expect(beats.flatMap((beat) => beat.details)).not.toContain(body);
    expect(beats[2]?.parts).toMatchObject([{ kind: 'speech', comment: { body }, editable: false }]);
  });

  test("shows the desk's reason under its own close as well, not behind the move", () => {
    const at = hoursAgo(3);
    const closed = entry('status', { by: 'desk', from: 'fix-merged', to: 'closed', createdAt: at });
    const mark = entry('release_tracking_close', {
      by: 'desk',
      from: 'fix-merged',
      to: { status: 'closed', by: 'rule', rulePosition: 1 },
      createdAt: at,
    });
    const body = 'Nothing follows its release any more: screens ship with the next release. Closed.';
    const note = comment('d1', { by: 'desk', body, createdAt: at });

    const beats = beatsOf({ ticket: errorTicket({ comments: [note] }), history: [closed, mark] });

    expect(beats.map(told)).toEqual(['First error', 'The desk']);
  });

  test('leaves out what the desk only kept for itself', () => {
    const own = [
      entry('evidence', { by: 'desk' }),
      entry('triageModel', { by: 'agent' }),
      entry('closedAt', { by: 'desk' }),
      entry('created', { by: 'desk' }),
      entry('environments', { by: 'desk', from: [], to: ['production'] }),
      entry('labels', { by: 'desk', from: [], to: ['regression'] }),
    ];

    expect(linesOf({ history: own })).toEqual(['First error']);
  });

  test('closes with a line of its own when no move tells it', () => {
    const closed = errorTicket({
      status: { key: 'closed', name: 'Closed', category: 'done', color: '#64748b' },
      closedAt: hoursAgo(3),
    });

    expect(linesOf({ ticket: closed })).toEqual(['First error', 'Closed']);
    expect(
      linesOf({
        ticket: closed,
        history: [entry('status', { by: 'dana', from: 'ready', to: 'closed', createdAt: hoursAgo(3) })],
      }),
    ).toEqual(['First error', 'Dana moved it to Closed']);
  });
});

describe('a long story', () => {
  const many = (count: number) =>
    beatsOf({
      ticket: errorTicket({
        comments: Array.from({ length: count - 1 }, (_, index) =>
          comment(`c${index}`, { by: index % 2 === 0 ? 'bob' : 'dana', createdAt: hoursAgo(100 - index) }),
        ),
      }),
    });

  test('shows 13 entries, and folds a longer one to the first and the last 10', () => {
    expect(foldStory(many(13), { whole: false, complete: true })).toMatchObject({ hidden: 0 });
    const folded = foldStory(many(14), { whole: false, complete: true });

    expect([folded.head.length, folded.hidden, folded.tail.length]).toEqual([1, 3, 10]);
    expect(foldStory(many(14), { whole: true, complete: true }).head).toHaveLength(14);
  });

  test('offers the earlier lines while the desk holds more history, without a count', () => {
    expect(foldStory(many(5), { whole: false, complete: false }).hidden).toBeNull();
    expect(foldStory(many(40), { whole: false, complete: false }).hidden).toBeNull();
  });

  const keys = (beats: readonly Beat[]) => beats.map((beat) => beat.id);
  const decided = (count: number) => foldAt(many(count), true);

  test('stays whole once it was shown whole, however long it grows', () => {
    const folded = foldStory(many(16), { whole: false, complete: true, fold: decided(12) });

    expect([folded.head.length, folded.hidden, folded.tail.length]).toEqual([16, 0, 0]);
  });

  test('keeps the line its shown part begins with, and new lines come at the end', () => {
    const before = foldStory(many(14), { whole: false, complete: true, fold: decided(14) });
    const after = foldStory(many(17), { whole: false, complete: true, fold: decided(14) });

    expect(after.hidden).toBe(before.hidden);
    expect(keys(after.tail)).toEqual([...keys(before.tail), 'comment-c13', 'comment-c14', 'comment-c15']);
  });

  test('counts with the earlier lines what arrives before the shown part', () => {
    const fold = decided(14);
    const late = beatsOf({
      ticket: errorTicket({
        comments: [
          ...Array.from({ length: 13 }, (_, index) => comment(`c${index}`, { createdAt: hoursAgo(100 - index) })),
          comment('late', { createdAt: hoursAgo(99.5) }),
        ],
      }),
    });
    const folded = foldStory(late, { whole: false, complete: true, fold });

    expect(folded.hidden).toBe(4);
    expect(keys(folded.tail)[0]).toBe('comment-c3');
  });

  test('begins with the next line when the one the shown part began with is gone', () => {
    const fold = decided(14);
    const beats = many(14).filter((beat) => beat.id !== 'comment-c3');

    expect(keys(foldStory(beats, { whole: false, complete: true, fold }).tail)[0]).toBe('comment-c4');
  });

  test('begins where the shown part began when that line moved to the end', () => {
    const note = (at: string) => comment('c-note', { by: 'agent', createdAt: at });
    const analysed = (finished: string, comments = 0) =>
      beatsOf({
        ticket: errorTicket({
          analysis: { model: 'm', finishedAt: finished, confidenceReason: null },
          suspectedRootCause: 'Cause.',
          comments: [
            ...(comments === 0 ? [] : [note(hoursAgo(90))]),
            ...Array.from({ length: 9 }, (_, index) => comment(`c${index}`, { createdAt: hoursAgo(80 - index) })),
          ],
        }),
      });
    const before = analysed(hoursAgo(90));
    const fold = foldAt(before, false);
    const after = analysed(hoursAgo(1), 1);

    expect(before[1]?.id).toBe('guess');
    expect(keys(foldStory(after, { whole: false, complete: false, fold }).tail)).toEqual([
      'comment-c-note',
      ...Array.from({ length: 9 }, (_, index) => `comment-c${index}`),
      'guess',
    ]);
  });

  test('offers the earlier lines, and shows the rest, when a whole story misses older history later', () => {
    const folded = foldStory(many(16), { whole: false, complete: false, fold: decided(12) });

    expect([folded.head.length, folded.hidden, folded.tail.length]).toEqual([1, null, 15]);
  });

  test('filters by what people wrote, AI clients wrote or what changed', () => {
    const comments = [comment('c1', { by: 'bob', via: 'mcp' }), comment('c2', { by: 'dana' })];
    const history = [entry('severity', { by: 'dana', to: 'S1', createdAt: hoursAgo(0.5) })];
    const beats = beatsOf({ ticket: errorTicket({ comments }), history });
    const shown = (show: Parameters<typeof filterStory>[1]) => filterStory(beats, show).map(told);

    expect(shown('all')).toHaveLength(4);
    expect(shown('people')).toEqual(['Dana Fischer']);
    expect(shown('clients')).toEqual(["Bob's AI"]);
    expect(shown('did')).toEqual(['First error', 'Dana set the severity to S1']);
  });

  test('marks what is new since the last visit, unless all or nothing is', () => {
    const beats = many(5);

    expect(newSinceIn(beats, null)).toBe(-1);
    expect(newSinceIn(beats, hoursAgo(10000))).toBe(-1);
    expect(newSinceIn(beats, NOW)).toBe(-1);
    expect(newSinceIn(beats, hoursAgo(98.5))).toBe(3);
  });
});

describe('what others do while somebody reads', () => {
  const before = errorTicket({ comments: [comment('c1', { by: 'bob' })] });
  const known = new Set(beatsOf({ ticket: before }).flatMap((beat) => beat.sources));

  test('is named with who did it, the newest first', () => {
    const after = errorTicket({
      comments: [...before.comments, comment('c2', { by: 'dana', createdAt: hoursAgo(0.5) })],
    });

    expect(arrivalIn(beatsOf({ ticket: after }), known, 'u-alice')).toMatchObject({ say: 'Dana wrote a comment' });
  });

  test('says nothing of what the reader did in the web, but of their AI client', () => {
    const own = errorTicket({ comments: [...before.comments, comment('c2', { by: 'alice' })] });
    const client = errorTicket({ comments: [...before.comments, comment('c3', { by: 'alice', via: 'mcp' })] });

    expect(arrivalIn(beatsOf({ ticket: own }), known, 'u-alice')).toBeNull();
    expect(arrivalIn(beatsOf({ ticket: client }), known, 'u-alice')).toMatchObject({ say: 'Your AI wrote a comment' });
  });

  test('counts several new lines', () => {
    const after = errorTicket({
      comments: [
        ...before.comments,
        comment('c2', { by: 'jonas', createdAt: hoursAgo(0.3) }),
        comment('c3', { by: 'jonas', createdAt: hoursAgo(0.2) }),
        comment('c4', { by: 'jonas', createdAt: hoursAgo(0.1) }),
      ],
    });

    expect(arrivalIn(beatsOf({ ticket: after }), known, 'u-alice')).toEqual({
      say: '3 new lines',
      id: 'comment-c4',
    });
  });

  test('leaves out what follows from the reader’s own act', () => {
    const acted = entry('releaseTracking', { by: 'alice', from: 'auto', to: 'untracked', createdAt: hoursAgo(0.5) });
    const closed = entry('status', { by: 'desk', from: 'fix-merged', to: 'closed', createdAt: hoursAgo(0.5) });
    const why = comment('d1', { by: 'desk', body: 'Nothing follows it.', createdAt: hoursAgo(0.5) });
    const later = comment('d2', { by: 'desk', body: 'Seen in staging.', createdAt: hoursAgo(0.1) });
    const ticket = errorTicket({ comments: [...before.comments, why, later] });
    const story = beatsOf({ ticket, history: [acted, closed] });
    const followed = followedFrom(
      [acted, closed, ...[why, later].map((found) => ({ ...found, actor: found.author }))],
      'u-alice',
    );

    expect(followed).toEqual(new Set([closed.id, 'd1']));
    expect(arrivalIn(story, new Set([...known, ...followed]), 'u-alice')).toEqual({
      say: 'The desk wrote a comment',
      id: 'comment-d2',
    });
    expect(followedFrom([{ ...acted, via: 'mcp' }, closed], 'u-alice')).toEqual(new Set());
  });

  test('says a question and a change in their words', () => {
    const asked = errorTicket({
      comments: [...before.comments, comment('q', { by: 'jonas', via: 'mcp', kind: 'question' })],
    });
    const history = [entry('status', { by: 'jonas', from: 'ready', to: 'closed', createdAt: hoursAgo(0) })];

    expect(arrivalIn(beatsOf({ ticket: asked }), known, 'u-alice')?.say).toBe("Jonas's AI asked a question");
    expect(arrivalIn(beatsOf({ ticket: before, history }), known, 'u-alice')?.say).toBe('Jonas moved it to Closed');
  });
});

describe('the voice of the story', () => {
  test('holds for every title and note the desk writes', () => {
    const beats = beatsOf({
      ticket: errorTicket({
        regressedAt: hoursAgo(30),
        activity: activity(spread(30, 0, 12), []),
        links: [link(1731, { state: 'merged' })],
      }),
      lifecycle: lifecycle({
        fixes: [fix(1731)],
        environments: [environment('dev', { lapsed: { version: '1.0.0', deployedAt: hoursAgo(9) } })],
      }),
      history: [
        entry('status', { by: 'desk', from: 'fix-merged', to: 'closed', createdAt: hoursAgo(200) }),
        entry('releaseTracking', { by: 'dana', from: 'auto', to: 'untracked', createdAt: hoursAgo(199) }),
      ],
    });
    const said = beats.flatMap((beat) => [beat.title, ...beat.details]);

    expect(said.flatMap(brokenVoice)).toEqual([]);
  });
});
