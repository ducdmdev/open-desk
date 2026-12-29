import { brokenVoice as broken } from '@tests/fixtures/voice-rules.ts';
import type { Ticket, Workflow } from '@web/api.ts';
import { type NextStep, nextStep, type StepReader, urgency } from '@web/next-step-model.ts';
import { describe, expect, test } from 'vitest';

const NOW = '2026-12-25T12:00:00.000Z';
const hoursAgo = (hours: number) => new Date(Date.parse(NOW) - hours * 3_600_000).toISOString();

const ME: StepReader = { id: 'u-alice', seesGithub: true };
const NO_GITHUB: StepReader = { id: 'u-alice', seesGithub: false };

type Role = Workflow['statuses'][number]['lifecycleRole'];

const STATUSES: readonly (readonly [string, string, 'open' | 'active' | 'done', Role])[] = [
  ['backlog', 'Backlog', 'open', null],
  ['ready', 'To do', 'open', null],
  ['in-progress', 'In progress', 'active', null],
  ['in-review', 'In review', 'active', 'in_review'],
  ['fix-merged', 'Fix merged', 'active', 'fix_merged'],
  ['ready-on-dev', 'Ready on dev', 'active', 'deployed'],
  ['ready-on-staging', 'Ready on staging', 'active', 'deployed'],
  ['closed', 'Closed', 'done', null],
];

const WORKFLOW: Workflow = {
  statuses: STATUSES.map(([key, name, category, lifecycleRole], position) => ({
    id: `s-${key}`,
    key,
    name,
    position,
    category,
    color: '#64748b',
    isInitial: position === 0,
    isTerminal: category === 'done',
    lifecycleRole,
  })),
  transitions: [],
  revision: 'r1',
};

type Environment = NonNullable<Ticket['lifecycle']>['environments'][number];

const environment = (key: string, name: string, over: Partial<Environment> = {}): Environment => ({
  key,
  name,
  statusKey: key === 'production' ? null : `ready-on-${key}`,
  isClosing: key === 'production',
  runningVersion: '12.3',
  fixed: false,
  lapsed: false,
  covered: 0,
  total: 1,
  ...over,
});

const PATH = (over: Partial<Record<'dev' | 'staging' | 'production', Partial<Environment>>> = {}) => ({
  environments: [
    environment('dev', 'Dev', over.dev),
    environment('staging', 'Staging', over.staging),
    environment('production', 'Production', over.production),
  ],
});

const FIXED = { fixed: true, covered: 1 };

function statusFacts(statusKey: string) {
  const found = STATUSES.find(([key]) => key === statusKey);
  if (found === undefined) throw new Error(`no status ${statusKey}`);
  return found;
}

function ticket(statusKey: string, over: Partial<Ticket> = {}): Ticket {
  const [, name, category] = statusFacts(statusKey);
  return {
    id: 't-1',
    key: 'SHOP-1',
    number: 1,
    title: 'Cart total wrong',
    status: { key: statusKey, name, category, color: '#64748b' },
    assignees: [{ id: 'u-bob', handle: 'bob' }],
    environments: [],
    labels: [],
    source: 'desk',
    githubLabels: [],
    project: { key: 'SHOP', name: 'Online shop' },
    createdAt: hoursAgo(72),
    createdBy: 'u-bob',
    statusSince: hoursAgo(48),
    ...over,
  };
}

type Pull = NonNullable<Ticket['pullRequest']>;

function pull(over: Partial<Pull> = {}): Pull {
  return {
    url: 'https://github.com/acme/shop/pull/1742',
    repo: 'acme/shop',
    number: 1742,
    state: 'open',
    headSha: 'a'.repeat(40),
    title: 'fix: keep the voucher',
    author: { login: 'bob-m', person: { id: 'u-bob', name: 'Bob Miller' } },
    checks: { verdict: 'success', passed: 3, failed: 0, pending: 0 },
    reviews: { decision: 'none', approvals: 0, changesRequested: 0 },
    closingIssues: [],
    ...over,
  };
}

const MINE: Pull['author'] = { login: 'alice-n', person: { id: 'u-alice', name: 'Alice Novak' } };
const OUTSIDE: Pull['author'] = { login: 'octocat', person: null };

const failing = pull({ checks: { verdict: 'failure', passed: 1, failed: 2, pending: 0 } });
const approvedWith = (verdict: Pull['checks']['verdict']) =>
  pull({
    checks: { verdict, passed: 3, failed: 0, pending: verdict === 'pending' ? 1 : 0 },
    reviews: { decision: 'approved', approvals: 1, changesRequested: 0 },
  });

const step = (of: Ticket, reader: StepReader = ME): NextStep => nextStep(of, reader, WORKFLOW, NOW);

const line = (next: NextStep) => [next.turn, next.text, next.short, next.tone, next.plain];

type Case = { name: string; of: Ticket; reader?: StepReader; says: readonly [string, string, string, string, boolean] };

const CASES: readonly Case[] = [
  {
    name: '1 grouped under another',
    of: ticket('backlog', { canonicalKey: 'SHOP-4' }),
    says: ['quiet', 'Same failure as SHOP-4.', 'Same as SHOP-4', 'calm', false],
  },
  {
    name: '2 muted and open',
    of: ticket('backlog', { muted: true }),
    says: ['quiet', 'Muted. Once closed, it stays closed.', 'Muted', 'calm', false],
  },
  {
    name: '3 muted and done',
    of: ticket('closed', { muted: true }),
    says: ['quiet', 'Muted. It stays closed when the error returns.', 'Muted', 'calm', false],
  },
  {
    name: '4 done with the fix on the closing environment',
    of: ticket('closed', { closedAt: hoursAgo(48), lifecycle: PATH({ production: FIXED }) }),
    says: ['done', 'Fix live for 2 d.', 'Live', 'good', false],
  },
  {
    name: '4 with errors it counts how long they are silent',
    of: ticket('closed', {
      closedAt: hoursAgo(48),
      lifecycle: PATH({ production: FIXED }),
      occurrences: { count: 9, firstSeenAt: hoursAgo(90), lastSeenAt: hoursAgo(50) },
    }),
    says: ['done', 'Fix live for 2 d.', 'Silent for 2 d', 'good', false],
  },
  {
    name: '5 done otherwise',
    of: ticket('closed', { closedAt: hoursAgo(5) }),
    says: ['done', 'Closed without a release.', 'Closed', 'calm', false],
  },
  {
    name: '5 a done ticket whose fix is gone from the closing environment says so',
    of: ticket('closed', { lifecycle: PATH({ production: { lapsed: true } }) }),
    says: ['done', 'Production runs 12.3 again, without the fix.', 'Fix is gone', 'bad', false],
  },
  {
    name: '6 an environment lost the fix',
    of: ticket('ready-on-staging', { lifecycle: PATH({ dev: { lapsed: true }, staging: FIXED }) }),
    says: ['other', 'Dev runs 12.3 again, without the fix.', 'Fix is gone', 'bad', false],
  },
  {
    name: '6 a whole commit is named by its first 7 characters',
    of: ticket('fix-merged', {
      assignees: [],
      lifecycle: PATH({ dev: { lapsed: true, runningVersion: '4f9c2a7d1e8b3c6f5a0d9e2b7c4a1f8e6d3b5c9a' } }),
    }),
    says: ['nobody', 'Dev runs 4f9c2a7 again, without the fix.', 'Fix is gone', 'bad', false],
  },
  {
    name: '6 without a version it says only what it knows',
    of: ticket('fix-merged', { assignees: [], lifecycle: PATH({ dev: { lapsed: true, runningVersion: null } }) }),
    says: ['nobody', 'Dev no longer runs the fix.', 'Fix is gone', 'bad', false],
  },
  {
    name: '7 an environment runs some of several fixes',
    of: ticket('ready-on-dev', {
      lifecycle: PATH({ dev: { fixed: true, covered: 2, total: 2 }, staging: { covered: 1, total: 2 } }),
    }),
    says: ['release', 'Staging runs 1 of 2 fixes.', '1 of 2 fixes', 'calm', false],
  },
  {
    name: '8 moved by hand without a merged fix',
    of: ticket('fix-merged'),
    says: ['release', 'Moved by hand. No merged fix yet.', 'Not merged', 'warn', false],
  },
  {
    name: '8 also when every fix was set aside',
    of: ticket('ready-on-dev', {
      lifecycle: PATH({ dev: { total: 0 }, staging: { total: 0 }, production: { total: 0 } }),
    }),
    says: ['release', 'Moved by hand. No merged fix yet.', 'Not merged', 'warn', false],
  },
  {
    name: '9 deployed by hand to an environment that never had the fix',
    of: ticket('ready-on-dev', { lifecycle: PATH() }),
    says: ['release', 'Moved by hand. No fix seen on Dev.', 'No fix seen', 'warn', false],
  },
  {
    name: '10 merged and more to come',
    of: ticket('fix-merged', { lifecycle: PATH() }),
    says: ['release', 'Merged 2 d ago. Waits for Dev.', 'Waits for Dev', 'calm', false],
  },
  {
    name: '11 deployed and more to come',
    of: ticket('ready-on-dev', { statusSince: hoursAgo(3), lifecycle: PATH({ dev: FIXED }) }),
    says: ['release', 'On Dev for 3 h. Waits for Staging.', 'Waits for Staging', 'calm', false],
  },
  {
    name: '10 merged 2 days ago, moved away and back just now',
    of: ticket('fix-merged', { statusSince: hoursAgo(0), lifecycle: { ...PATH(), fixMergedAt: hoursAgo(48) } }),
    says: ['release', 'Merged 2 d ago. Waits for Dev.', 'Waits for Dev', 'calm', false],
  },
  {
    name: '11 runs on Dev since 3 hours, moved there again just now',
    of: ticket('ready-on-dev', {
      statusSince: hoursAgo(0),
      lifecycle: PATH({ dev: { ...FIXED, fixedAt: hoursAgo(3) } }),
    }),
    says: ['release', 'On Dev for 3 h. Waits for Staging.', 'Waits for Staging', 'calm', false],
  },
  {
    name: '4 live since 2 days, closed again just now',
    of: ticket('closed', {
      closedAt: hoursAgo(0),
      lifecycle: PATH({ production: { ...FIXED, fixedAt: hoursAgo(48) } }),
    }),
    says: ['done', 'Fix live for 2 d.', 'Live', 'good', false],
  },
  {
    name: '12 the next one closes it',
    of: ticket('ready-on-staging', { statusSince: hoursAgo(3), lifecycle: PATH({ dev: FIXED, staging: FIXED }) }),
    says: ['release', 'On Staging for 3 h. Closes when Production runs it.', 'Waits for Production', 'calm', false],
  },
  {
    name: '12 also from Fix merged when only the closing environment is left',
    of: ticket('fix-merged', { lifecycle: { environments: [environment('production', 'Production')] } }),
    says: ['release', 'Merged 2 d ago. Closes when Production runs it.', 'Waits for Production', 'calm', false],
  },
  {
    name: '12 while every environment runs it, the desk has not closed it yet',
    of: ticket('ready-on-staging', { lifecycle: PATH({ dev: FIXED, staging: FIXED, production: FIXED }) }),
    says: ['release', 'Production runs the fix.', 'Live', 'calm', false],
  },
  {
    name: '13 merged where no environment is followed',
    of: ticket('fix-merged', { lifecycle: { environments: [] } }),
    says: ['release', 'Merged 2 d ago.', 'Merged', 'calm', false],
  },
  {
    name: '14 a pull request read too long ago',
    of: ticket('in-review', { pullRequest: { ...failing, staleSince: hoursAgo(2) } }),
    says: ['other', "Bob's #1742 was last read 2 h ago.", 'Not read for 2 h', 'calm', false],
  },
  {
    name: '15 failed checks',
    of: ticket('in-review', { pullRequest: failing }),
    says: ['other', "2 checks fail on Bob's #1742.", '2 checks fail', 'bad', false],
  },
  {
    name: '15 one failed check of my pull request',
    of: ticket('in-review', { pullRequest: { ...failing, author: MINE, checks: { ...failing.checks, failed: 1 } } }),
    says: ['you', '1 check fails on your #1742.', '1 check fails', 'bad', false],
  },
  {
    name: '16 changes requested',
    of: ticket('in-review', {
      pullRequest: pull({ reviews: { decision: 'changes_requested', approvals: 0, changesRequested: 1 } }),
    }),
    says: ['other', "Changes requested on Bob's #1742.", 'Changes requested', 'warn', false],
  },
  {
    name: '17 a draft of somebody outside the desk',
    of: ticket('in-progress', { pullRequest: pull({ state: 'draft', author: OUTSIDE }) }),
    says: ['other', "octocat's #1742 is a draft.", 'Draft', 'calm', false],
  },
  {
    name: '18 approved with passed checks',
    of: ticket('in-review', { pullRequest: approvedWith('success') }),
    says: ['other', "Bob's #1742 can be merged.", 'Ready to merge', 'good', false],
  },
  {
    name: '18 approved without checks, author unknown',
    of: ticket('in-review', { pullRequest: { ...approvedWith('none'), author: null } }),
    says: ['other', '#1742 can be merged.', 'Ready to merge', 'good', false],
  },
  {
    name: '19 approved while checks run',
    of: ticket('in-review', { pullRequest: { ...approvedWith('pending'), author: MINE } }),
    says: ['you', 'Your #1742 is approved. Checks are running.', 'Approved', 'calm', false],
  },
  {
    name: '19 approved with checks the desk does not know',
    of: ticket('in-review', { pullRequest: approvedWith('unknown') }),
    says: ['other', "Bob's #1742 is approved. Its checks are unknown.", 'Approved', 'calm', false],
  },
  {
    name: '20 a pull request of somebody else needs a review',
    of: ticket('in-review', { pullRequest: pull() }),
    says: ['review', "Bob's #1742 needs a review.", 'Needs a review', 'calm', true],
  },
  {
    name: '20 my own waits for others',
    of: ticket('in-review', { pullRequest: pull({ author: MINE }) }),
    says: ['other', 'Your #1742 needs a review.', 'Needs a review', 'calm', false],
  },
  {
    name: '21 in review for a reader without GitHub',
    of: ticket('in-review', { statusSince: hoursAgo(2), assignees: [{ id: 'u-alice', handle: 'alice' }] }),
    reader: NO_GITHUB,
    says: ['you', 'In review for 2 h.', 'In review', 'calm', false],
  },
  {
    name: '22 one open blocker',
    of: ticket('ready', { blockedBy: ['SHOP-9'] }),
    says: ['other', 'Blocked by SHOP-9.', 'Blocked by SHOP-9', 'warn', false],
  },
  {
    name: '22 two blockers and nobody on it',
    of: ticket('ready', { assignees: [], blockedBy: ['SHOP-9', 'SHOP-12'] }),
    says: ['nobody', 'Blocked by SHOP-9 and SHOP-12.', 'Blocked by 2', 'warn', false],
  },
  {
    name: '22 more blockers than a sentence holds',
    of: ticket('ready', { blockedBy: ['SHOP-9', 'SHOP-12', 'SHOP-13', 'SHOP-14'] }),
    says: ['other', 'Blocked by 4 tickets.', 'Blocked by 4', 'warn', false],
  },
  {
    name: '23 came back',
    of: ticket('backlog', { regressedAt: hoursAgo(48) }),
    says: ['other', 'It came back 2 d ago.', 'Came back', 'bad', false],
  },
  {
    name: '23 came back in a version the desk knows',
    of: ticket('backlog', { regressedAt: hoursAgo(48), regressedIn: '5.2.1' }),
    says: ['other', 'It came back 2 d ago, after 5.2.1.', 'Came back', 'bad', false],
  },
  {
    name: '23 came back in a whole commit, named by its first 7 characters',
    of: ticket('backlog', { regressedAt: hoursAgo(48), regressedIn: '4f9c2a7d1e8b3c6f5a0d9e2b7c4a1f8e6d3b5c9a' }),
    says: ['other', 'It came back 2 d ago, after 4f9c2a7.', 'Came back', 'bad', false],
  },
  {
    name: '23 keeps a version that only holds a commit whole',
    of: ticket('backlog', { regressedAt: hoursAgo(48), regressedIn: 'web-4f9c2a7d1e8b3c6f5a0d9e2b7c4a1f8e6d3b5c9a' }),
    says: [
      'other',
      'It came back 2 d ago, after web-4f9c2a7d1e8b3c6f5a0d9e2b7c4a1f8e6d3b5c9a.',
      'Came back',
      'bad',
      false,
    ],
  },
  {
    name: '24 new and nobody has it',
    of: ticket('backlog', {
      assignees: [],
      createdAt: hoursAgo(3),
      occurrences: { count: 4, firstSeenAt: hoursAgo(3), lastSeenAt: hoursAgo(1) },
    }),
    says: ['nobody', 'New, first seen 3 h ago.', 'New', 'warn', false],
  },
  {
    name: '24 new without errors',
    of: ticket('backlog', { assignees: [], createdAt: hoursAgo(3) }),
    says: ['nobody', 'New, filed 3 h ago.', 'New', 'warn', false],
  },
  {
    name: '25 nobody has it',
    of: ticket('backlog', { assignees: [] }),
    says: ['nobody', 'Nobody is on it.', 'Unassigned', 'calm', true],
  },
  {
    name: '25 nobody has an S1',
    of: ticket('backlog', { assignees: [], severity: 'S1' }),
    says: ['nobody', 'Nobody is on it.', 'Unassigned', 'bad', true],
  },
  {
    name: '26 not started',
    of: ticket('ready'),
    says: ['other', 'Not started yet.', 'Not started', 'calm', true],
  },
  {
    name: '27 started without a pull request',
    of: ticket('in-progress'),
    says: ['other', 'Started 2 d ago, no pull request yet.', 'No pull request', 'calm', false],
  },
  {
    name: '27 for a reader without GitHub',
    of: ticket('in-progress'),
    reader: NO_GITHUB,
    says: ['other', 'Started 2 d ago.', 'In work', 'calm', false],
  },
  {
    name: '27 with a pull request the desk tells nothing about',
    of: ticket('in-progress', { pullRequest: null, untoldPull: true }),
    says: ['other', 'Started 2 d ago.', 'In work', 'calm', false],
  },
  {
    name: '27 in review with a pull request the desk tells nothing about',
    of: ticket('in-review', { pullRequest: null, untoldPull: true }),
    says: ['other', 'In review for 2 d.', 'In review', 'calm', false],
  },
];

const QUESTIONERS = {
  alice: { userId: 'u-alice', handle: 'alice', name: 'Alice Novak' },
  bob: { userId: 'u-bob', handle: 'bob', name: 'Bob Miller' },
  dana: { userId: 'u-dana', handle: 'dana', name: 'Dana Fischer' },
} as const;

type Questioner = keyof typeof QUESTIONERS;

const question = (by: Questioner, to: Questioner | null): NonNullable<Ticket['question']> => ({
  id: 'q-1',
  text: 'May the kiosk print the receipt twice?',
  textCut: false,
  by: QUESTIONERS[by],
  for: to === null ? null : QUESTIONERS[to],
  at: hoursAgo(1),
});

const heldBy = (...names: Questioner[]) => names.map((name) => ({ id: `u-${name}`, handle: name }));

const readerOf = (name: Questioner): StepReader => ({ id: `u-${name}`, seesGithub: true });

type AskedCase = {
  reader: Questioner;
  by: Questioner;
  to: Questioner | null;
  holds?: Questioner[];
  says: readonly [string, string, string];
};

const ASKED: readonly AskedCase[] = [
  { reader: 'alice', by: 'alice', to: 'alice', says: ['you', 'Your AI has a question.', 'Your AI asks'] },
  { reader: 'alice', by: 'alice', to: 'bob', says: ['other', 'Your AI has a question.', 'Your AI asks'] },
  { reader: 'alice', by: 'alice', to: 'dana', says: ['other', 'Your AI has a question.', 'Your AI asks'] },
  { reader: 'alice', by: 'bob', to: 'alice', says: ['you', "Bob's AI has a question.", "Bob's AI asks"] },
  { reader: 'alice', by: 'bob', to: 'bob', says: ['other', "Bob's AI has a question.", "Bob's AI asks"] },
  { reader: 'alice', by: 'bob', to: 'dana', says: ['other', "Bob's AI asks Dana.", "Bob's AI asks"] },
  { reader: 'alice', by: 'bob', to: null, says: ['other', "Bob's AI has a question.", "Bob's AI asks"] },
  { reader: 'alice', by: 'dana', to: 'alice', says: ['you', "Dana's AI has a question.", "Dana's AI asks"] },
  { reader: 'alice', by: 'dana', to: 'bob', says: ['other', "Dana's AI asks Bob.", "Dana's AI asks"] },
  { reader: 'alice', by: 'dana', to: 'dana', says: ['other', "Dana's AI has a question.", "Dana's AI asks"] },
  { reader: 'bob', by: 'bob', to: 'dana', says: ['you', 'Your AI has a question.', 'Your AI asks'] },
  { reader: 'bob', by: 'alice', to: 'dana', says: ['you', "Alice's AI asks Dana.", "Alice's AI asks"] },
  { reader: 'dana', by: 'bob', to: 'dana', says: ['you', "Bob's AI has a question.", "Bob's AI asks"] },
  { reader: 'dana', by: 'alice', to: 'alice', says: ['other', "Alice's AI has a question.", "Alice's AI asks"] },
  {
    reader: 'alice',
    by: 'bob',
    to: 'dana',
    holds: ['alice'],
    says: ['you', "Bob's AI asks Dana.", "Bob's AI asks"],
  },
  {
    reader: 'alice',
    by: 'bob',
    to: 'dana',
    holds: [],
    says: ['nobody', "Bob's AI asks Dana.", "Bob's AI asks"],
  },
  {
    reader: 'alice',
    by: 'bob',
    to: null,
    holds: ['dana', 'alice'],
    says: ['you', "Bob's AI has a question.", "Bob's AI asks"],
  },
  { reader: 'alice', by: 'bob', to: null, holds: [], says: ['nobody', "Bob's AI has a question.", "Bob's AI asks"] },
];

function askedStep({ reader, by, to, holds = ['bob'] }: AskedCase): NextStep {
  return step(ticket('in-progress', { assignees: heldBy(...holds), question: question(by, to) }), readerOf(reader));
}

describe('an AI client that asks', () => {
  test.each(ASKED)('$by asks $to, $reader reads it', (given) => {
    const { turn, text, short, tone, plain } = askedStep(given);

    expect([turn, text, short, tone, plain]).toEqual([...given.says, 'warn', false]);
  });

  test('keeps the rules of the voice', () => {
    const said = ASKED.flatMap((given) => [askedStep(given).text, askedStep(given).short]);

    expect(said.flatMap(broken)).toEqual([]);
  });

  test.each([
    { name: 'grouped', of: { canonicalKey: 'SHOP-4' }, short: 'Same as SHOP-4' },
    { name: 'muted', of: { muted: true }, short: 'Muted' },
    { name: 'closed', of: { status: ticket('closed').status }, short: 'Closed' },
  ])('says nothing of the question on a ticket that is $name', ({ of, short }) => {
    expect(step(ticket('backlog', { question: question('bob', 'alice'), ...of })).short).toBe(short);
  });

  test.each([
    { name: 'a lost fix', of: { lifecycle: PATH({ dev: { lapsed: true } }) } },
    { name: 'several fixes', of: { lifecycle: PATH({ staging: { covered: 1, total: 2 } }) } },
    { name: 'a fix on its way', of: { lifecycle: PATH() } },
    { name: 'an open pull request', of: { pullRequest: failing } },
    { name: 'blockers', of: { blockedBy: ['SHOP-9'] } },
    { name: 'a return', of: { regressedAt: hoursAgo(1) } },
    { name: 'nobody on it', of: { assignees: [] } },
  ])('comes before $name', ({ of }) => {
    const found = ticket('fix-merged', { question: question('bob', 'alice'), ...of });

    expect(step(found).text).toBe("Bob's AI has a question.");
  });
});

const CONJUNCTION = /\bOnce(?= closed)/;

describe('whose turn it is and what comes next', () => {
  test.each(CASES)('$name', ({ of, reader, says }) => {
    expect(line(step(of, reader))).toEqual(says);
  });

  test('every sentence keeps the rules of the voice', () => {
    const said = CASES.flatMap(({ of, reader }) => {
      const next = step(of, reader);
      return [next.text, next.short];
    });

    expect(said.map((text) => text.replace(CONJUNCTION, 'when')).flatMap(broken)).toEqual([]);
  });

  test.each([
    {
      name: 'grouped wins over muted',
      of: ticket('backlog', { canonicalKey: 'SHOP-4', muted: true }),
      short: 'Same as SHOP-4',
    },
    {
      name: 'muted wins over a lost fix',
      of: ticket('fix-merged', { muted: true, lifecycle: PATH({ dev: { lapsed: true } }) }),
      short: 'Muted',
    },
    {
      name: 'a lost fix wins over several fixes',
      of: ticket('fix-merged', { lifecycle: PATH({ dev: { lapsed: true }, staging: { covered: 1, total: 2 } }) }),
      short: 'Fix is gone',
    },
    {
      name: 'the release wins over an open pull request',
      of: ticket('fix-merged', { lifecycle: PATH(), pullRequest: failing }),
      short: 'Waits for Dev',
    },
    {
      name: 'an open pull request wins over blockers',
      of: ticket('in-progress', { blockedBy: ['SHOP-9'], pullRequest: failing }),
      short: '2 checks fail',
    },
    {
      name: 'blockers win over having come back',
      of: ticket('backlog', { regressedAt: hoursAgo(1), blockedBy: ['SHOP-9'] }),
      short: 'Blocked by SHOP-9',
    },
    {
      name: 'having come back wins over nobody',
      of: ticket('backlog', { assignees: [], regressedAt: hoursAgo(1) }),
      short: 'Came back',
    },
    {
      name: 'the reader leads when they are one of several',
      of: ticket('ready', {
        assignees: [
          { id: 'u-bob', handle: 'bob' },
          { id: 'u-alice', handle: 'alice' },
        ],
      }),
      short: 'Not started',
    },
  ])('the first case that fits counts: $name', ({ of, short }) => {
    expect(step(of).short).toBe(short);
  });

  test('the turn of a shared ticket is the reader, else the first assignee', () => {
    const shared = ticket('ready', {
      assignees: [
        { id: 'u-bob', handle: 'bob' },
        { id: 'u-alice', handle: 'alice' },
      ],
    });

    expect(step(shared).turn).toBe('you');
    expect(step(shared, { id: 'u-carol', seesGithub: true }).turn).toBe('other');
  });
});

describe('how much a ticket asks for attention', () => {
  const weigh = (over: Partial<Ticket>) =>
    urgency(ticket('ready', { severity: null, createdAt: hoursAgo(100), ...over }), NOW);

  test('adds severity, errors of the day, youth, a return, a lost fix and having nobody', () => {
    expect(weigh({})).toBe(40);
    const bySeverity = (['S1', 'S2', 'S3', 'S4'] as const).map((severity) => weigh({ severity }));
    expect(bySeverity).toEqual([1000, 300, 80, 10]);
    expect(weigh({ errorsDay: { now: 10, before: 0 } })).toBe(56);
    expect(weigh({ errorsDay: { now: 5000, before: 0 } })).toBe(520);
    expect(weigh({ createdAt: hoursAgo(23) })).toBe(260);
    expect(weigh({ regressedAt: hoursAgo(90) })).toBe(540);
    expect(weigh({ lifecycle: PATH({ dev: { lapsed: true } }) })).toBe(440);
    expect(weigh({ assignees: [] })).toBe(100);
  });

  test('puts finished, muted and grouped tickets last', () => {
    expect(urgency(ticket('closed', { severity: 'S1' }), NOW)).toBe(-1);
    expect(weigh({ muted: true, severity: 'S1' })).toBe(-1);
    expect(weigh({ canonicalKey: 'SHOP-4', severity: 'S1' })).toBe(-1);
  });
});
