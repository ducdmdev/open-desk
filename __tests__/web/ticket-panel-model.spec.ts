import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import type { TicketDetail } from '@web/api.ts';
import type { NextStep } from '@web/next-step-model.ts';
import {
  askedBlock,
  detailsOf,
  factLines,
  howOften,
  linkedText,
  promptDeed,
  secondDeeds,
  stepSegments,
  stepShown,
  togetherLists,
} from '@web/ticket-panel-model.ts';
import { describe, expect, test } from 'vitest';
import {
  environment,
  errorTicket,
  filedTicket,
  hoursAgo,
  lifecycle,
  NOW,
  PEOPLE,
  statusOf,
  WORKFLOW,
} from './story-world.ts';

const person = (name: keyof typeof PEOPLE) => ({ id: PEOPLE[name].id, handle: PEOPLE[name].handle });

const facts = (ticket: TicketDetail, step: NextStep | null = null) =>
  factLines({ ticket, meId: 'u-alice', people: Object.values(PEOPLE), step, now: NOW }).map((line) =>
    line.map((segment) => segment.text).join(''),
  );

const step = (over: Partial<NextStep> = {}): NextStep => ({
  turn: 'other',
  text: 'Started 2 d ago.',
  short: 'In work',
  tone: 'calm',
  plain: false,
  ...over,
});

const peer = (key: string, statusKey = 'ready') => ({ key, title: `title of ${key}`, status: statusOf(statusKey) });

const NO_RELATIONS = { parent: null, subTickets: [], openSubTicketCount: 0, blockedBy: [], blocks: [] };

const SHELVED = {
  ...WORKFLOW,
  statuses: [
    ...WORKFLOW.statuses,
    {
      id: 's-archived',
      key: 'archived',
      name: 'Archived',
      position: 20,
      category: 'done' as const,
      color: '#64748b',
      isInitial: false,
      isTerminal: true,
      lifecycleRole: null,
      boardVisibility: 'archive' as const,
    },
  ],
};

describe('the facts of a ticket', () => {
  test('say only what there is to say', () => {
    const ticket = errorTicket({
      status: statusOf('in-review'),
      severity: 'S1',
      priority: 'P1',
      assignees: [person('bob'), person('alice')],
      errorsDay: { now: 138, before: 30 },
    });

    expect(facts(ticket)).toEqual(['In review, S1, P1.', 'You and Bob are on it.', '138 errors in 24 h, 412 in all.']);
  });

  test('say who is on it, and who of them is locked out', () => {
    expect(facts(filedTicket())).toEqual(['Ready, no severity.', 'Nobody is on it.']);
    expect(facts(filedTicket({ type: 'task', assignees: [person('alice')] }))).toEqual(['Ready.', 'You are on it.']);
    const emil = { id: 'u-emil', handle: 'emil' };
    const locked = filedTicket({
      assignees: [person('bob'), emil],
      lockedOut: [{ id: 'u-emil', name: 'Emil Hoffmann' }],
    });
    expect(facts(locked)).toEqual(['Ready, no severity.', 'Bob and Emil are on it. Emil is locked out.']);
  });

  test('mark the words that open a choice', () => {
    const words = factLines({
      ticket: errorTicket({ priority: 'P2', relations: { ...NO_RELATIONS, parent: peer('KIOSK-6') } }),
      meId: 'u-alice',
      people: Object.values(PEOPLE),
      step: null,
      now: NOW,
    })
      .flat()
      .flatMap((segment) => (segment.word === undefined ? [] : [[segment.word, segment.text]]));

    expect(words).toEqual([
      ['status', 'Ready'],
      ['severity', 'no severity'],
      ['priority', 'P2'],
      ['people', 'Nobody'],
      ['parent', 'KIOSK-6'],
    ]);
  });

  test('name another project, a parent and what blocks or blocked it', () => {
    const relations = {
      parent: peer('KIOSK-6'),
      subTickets: [],
      openSubTicketCount: 0,
      blockedBy: [peer('SHOP-9'), peer('SHOP-3', 'closed')],
      blocks: [],
    };
    const moved = filedTicket({ key: 'SHOP-4', project: { key: 'DESK', name: 'Back office' }, relations });

    expect(facts(moved)).toEqual([
      'Ready, no severity.',
      'Nobody is on it.',
      'In Back office.',
      'Part of KIOSK-6.',
      'Blocked by SHOP-9.',
      'Was blocked by SHOP-3.',
    ]);
    expect(facts(moved, step({ text: 'Blocked by SHOP-9.' }))).not.toContain('Blocked by SHOP-9.');
    expect(facts({ ...moved, status: statusOf('closed') })).not.toContain('Was blocked by SHOP-3.');
  });

  test('say how often, also when it went quiet', () => {
    const often = (over: Partial<TicketDetail>) => howOften(errorTicket(over), NOW);

    expect(often({ errorsDay: { now: 412, before: 0 } })).toBe('412 errors in 24 h.');
    expect(often({ errorsDay: { now: 0, before: 3 } })).toBe('No error for 3 min, 412 in all.');
    expect(often({ errorsDay: null })).toBe('412 errors in all.');
    expect(often({ occurrences: null })).toBeNull();
  });
});

describe('the step and the buttons', () => {
  const pull = {
    url: 'https://github.com/acme/shop/pull/1742',
    repo: 'acme/shop',
    number: 1742,
    state: 'open' as const,
    headSha: 'a'.repeat(40),
    checks: { verdict: 'success' as const, passed: 1, failed: 0, pending: 0 },
    reviews: { decision: 'none' as const, approvals: 0, changesRequested: 0 },
    closingIssues: [],
  };

  test('show the step unless it is how most tickets are', () => {
    expect(stepShown(step({ plain: true, turn: 'nobody' }))).toBe(false);
    expect(stepShown(step({ plain: true, turn: 'you' }))).toBe(true);
    expect(stepShown(step({ turn: 'release' }))).toBe(true);
  });

  test('link the pull request and the tickets a step names', () => {
    expect(linkedText("2 checks fail on Bob's #1742.", pull)).toEqual([
      { text: "2 checks fail on Bob's " },
      { text: '#1742', url: 'https://github.com/acme/shop/pull/1742' },
      { text: '.' },
    ]);
    expect(linkedText('Blocked by SHOP-9 and SHOP-12.', null)).toEqual([
      { text: 'Blocked by ' },
      { text: 'SHOP-9', to: '/tickets/SHOP-9' },
      { text: ' and ' },
      { text: 'SHOP-12', to: '/tickets/SHOP-12' },
      { text: '.' },
    ]);
  });

  test("offer the prompt for open work, filled when it is the reader's turn", () => {
    expect(promptDeed(errorTicket(), step({ turn: 'nobody' }))).toEqual({ main: true });
    expect(promptDeed(errorTicket(), step({ turn: 'release' }))).toEqual({ main: false });
    expect(promptDeed(errorTicket({ status: statusOf('closed') }), step())).toBeNull();
    expect(promptDeed(errorTicket({ canonicalKey: 'SHOP-4' }), step())).toBeNull();
  });

  test('offer what a person does here beside it', () => {
    const second = (over: Partial<TicketDetail>, next = step(), seesGithub = true) =>
      secondDeeds(errorTicket(over), next, SHELVED, seesGithub).map((deed) => [deed.label, deed.main]);
    const blocker = { ...NO_RELATIONS, blockedBy: [peer('SHOP-9')] };

    expect(second({ canonicalKey: 'SHOP-4' })).toEqual([
      ['Open SHOP-4', false],
      ['Take it out', false],
    ]);
    expect(second({ pullRequest: pull }, step({ turn: 'review' }))).toEqual([['Review #1742', true]]);
    expect(second({ pullRequest: pull })).toEqual([['Open #1742', false]]);
    expect(second({ pullRequest: pull }, step(), false)).toEqual([]);
    expect(second({}, step({ turn: 'nobody' }))).toEqual([['Take it', false]]);
    expect(second({ relations: blocker }, step({ turn: 'nobody' }))).toEqual([]);
    expect(second({ assignees: [person('bob')] }, step({ turn: 'nobody' }))).toEqual([]);
    expect(second({ muted: true, pullRequest: pull })).toEqual([['Unmute', false]]);
    expect(second({ muted: true, status: statusOf('closed') })).toEqual([
      ['Unmute', false],
      ['Archive', false],
    ]);
    expect(second({ pullRequest: pull, status: statusOf('closed') })).toEqual([['Archive', false]]);
    expect(second({ status: { key: 'archived', name: 'Archived', category: 'done', color: '#000' } })).toEqual([
      ['Bring back', false],
    ]);
    expect(second({})).toEqual([]);
  });

  test('turn the blockers a step names into words', () => {
    expect(stepSegments(step({ text: 'Blocked by SHOP-9.' }), null)).toEqual([
      { text: 'Blocked by ' },
      { text: 'SHOP-9', strong: true, word: 'blocker' },
      { text: '.' },
    ]);
    expect(stepSegments(step({ text: 'Same failure as SHOP-4.' }), null)[1]).toEqual({
      text: 'SHOP-4',
      to: '/tickets/SHOP-4',
    });
  });
});

describe('the details', () => {
  const details = (over: Partial<TicketDetail>, cycle = lifecycle()) =>
    detailsOf({
      ticket: errorTicket(over),
      lifecycle: cycle,
      people: Object.values(PEOPLE),
      meId: 'u-alice',
      seesGithub: true,
      now: NOW,
    });
  const tracked = (by: 'default' | 'rule' | 'override', isTracked: boolean, note: string | null = null) => ({
    releaseTracked: { tracked: isTracked, by, rulePosition: 2, note },
    releaseTrackingBy: by === 'override' ? { handle: 'bob', at: '2026-12-03T10:00:00Z' } : null,
  });

  test('say whether its release is followed, and why not', () => {
    expect(details(tracked('default', true)).release).toBe('Followed until it is live.');
    expect(details(tracked('override', true)).release).toBe('Followed until it is live. Set by Bob, 3 Dec.');
    expect(details(tracked('rule', false, 'Documentation is not released.')).release).toBe(
      'Not followed, documentation is not released. A merged fix closes it.',
    );
    expect(details(tracked('rule', false)).release).toBe('Not followed, by a rule. A merged fix closes it.');
    expect(details(tracked('override', false)).release).toBe(
      'Not followed. Set by Bob, 3 Dec. A merged fix closes it.',
    );
  });

  test('keep saying why a closed ticket is not followed', () => {
    const closed = { status: statusOf('closed') };
    const none = lifecycle({ environments: [environment('dev', { enabled: false })] });
    const ruled = { ...tracked('rule', false, 'Screens ship with the next release.'), ...closed };

    expect(details(ruled).release).toBe('Not followed, screens ship with the next release.');
    expect(details(ruled, none).release).toBe('Not followed, screens ship with the next release.');
    expect(details({ ...tracked('override', false), ...closed }).release).toBe('Not followed. Set by Bob, 3 Dec.');
  });

  test('say nothing about releases without environments or for work closed without one', () => {
    const none = lifecycle({ environments: [environment('dev', { enabled: false })] });

    expect(details(tracked('default', true), none).release).toBeNull();
    expect(details({ ...tracked('default', true), status: statusOf('closed') }).release).toBeNull();
  });

  test('say who made it and when', () => {
    expect(details({ createdAt: '2026-12-19T10:00:00Z' }).made).toMatch(/^(18|19|20) Dec \d{2}:\d{2} by the desk$/);
    expect(details({ author: { kind: 'user', userId: 'u-alice' } }).made).toMatch(/ by you$/);
    expect(details({ author: { kind: 'user', userId: 'u-bob', via: 'mcp' } }).made).toMatch(/ by Bob's AI$/);
    const issue = { kind: 'github' as const, userId: null, githubLogin: 'octoalice' };
    expect(details({ author: { ...issue, handle: 'alice' } }).made).toMatch(/ by you$/);
    expect(details({ author: { ...issue, handle: null } }).made).toMatch(/ by octoalice$/);
  });
});

describe('the question in the panel', () => {
  test('keeps its lines and lists, and loses the marks of Markdown', () => {
    const asked = {
      id: 'q1',
      text: '**Which** column?\n\n- `voucher`\n- [the old one](https://x.dev)',
      by: { userId: PEOPLE.bob.id, handle: 'bob', name: PEOPLE.bob.name },
      for: null,
      at: hoursAgo(1),
    };

    expect(askedBlock(asked, 1, 'u-alice').text).toBe('Which column?\n• voucher\n• the old one');
  });

  const by = (name: keyof typeof PEOPLE) => ({ userId: PEOPLE[name].id, handle: name, name: PEOPLE[name].name });
  const question = (from: keyof typeof PEOPLE, to: keyof typeof PEOPLE | null) => ({
    id: 'q1',
    text: 'May the kiosk print twice?',
    by: by(from),
    for: to === null ? null : by(to),
    at: hoursAgo(1),
  });

  test('says who asks, quotes the whole question and counts the others', () => {
    expect(askedBlock(question('alice', 'alice'), 1, 'u-alice')).toEqual({
      lead: 'Your AI asks:',
      text: 'May the kiosk print twice?',
      more: null,
    });
    expect(askedBlock(question('bob', 'alice'), 3, 'u-alice')).toMatchObject({
      lead: "Bob's AI asks:",
      more: '2 more questions',
    });
    expect(askedBlock(question('bob', 'dana'), 2, 'u-alice')).toMatchObject({
      lead: "Bob's AI asks Dana:",
      more: '1 more question',
    });
  });
});

describe('the lists below the story', () => {
  const lists = (over: Partial<TicketDetail>) => togetherLists(errorTicket(over), WORKFLOW, NOW);

  test('count the tickets with the same failure, open parts and waiting tickets', () => {
    const found = lists({
      grouped: [
        {
          key: 'SHOP-8',
          title: 'x',
          status: { key: 'ready', name: 'Ready', color: '#000' },
          count: 3,
          lastSeenAt: hoursAgo(2),
          muted: false,
        },
      ],
      relations: {
        parent: null,
        subTickets: [peer('SHOP-20'), peer('SHOP-21', 'fix-merged'), peer('SHOP-22', 'closed')],
        openSubTicketCount: 2,
        blockedBy: [],
        blocks: [peer('SHOP-30'), peer('SHOP-31', 'closed')],
      },
      peerErrors: [{ key: 'SHOP-30', count: 1, lastSeenAt: hoursAgo(1), muted: true }],
    });

    expect(found.map((list) => list.title)).toEqual([
      '1 ticket has the same failure',
      '1 of 3 parts is open',
      '1 ticket waits for this one',
    ]);
    expect(found[0]?.items).toEqual([{ key: 'SHOP-8', title: 'x', note: '3 errors, last 2 h ago. Ready' }]);
    expect(found[1]?.items[0]).toEqual({ key: 'SHOP-20', title: 'title of SHOP-20', note: 'Ready' });
    expect(found[2]?.items).toEqual([
      { key: 'SHOP-30', title: 'title of SHOP-30', note: '1 error, last 1 h ago. Muted' },
    ]);
  });

  test('are none when nothing hangs on the ticket', () => {
    expect(lists({})).toEqual([]);
  });

  test('hold the voice of the desk, "this one" being no number', () => {
    const found = lists({
      relations: {
        parent: null,
        subTickets: [peer('SHOP-20'), peer('SHOP-21')],
        openSubTicketCount: 2,
        blockedBy: [],
        blocks: [peer('SHOP-30'), peer('SHOP-31')],
      },
    });
    const said = found.map((list) => list.title);

    expect(said).toEqual(['2 of 2 parts are open', '2 tickets wait for this one']);
    expect(said.map((title) => title.replace('for this one', 'for it')).flatMap(brokenVoice)).toEqual([]);
  });
});
