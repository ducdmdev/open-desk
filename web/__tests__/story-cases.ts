import { Temporal } from 'temporal-polyfill';
import { ticketOf } from './pages-desk.tsx';

const HOUR_MS = 3_600_000;
const BUCKETS = 336;
const STARTED = Temporal.Now.instant().epochMilliseconds;

export const ago = (hours: number) =>
  Temporal.Instant.fromEpochMilliseconds(Math.round(STARTED - hours * HOUR_MS)).toString();

function hourly(spans: readonly (readonly [number, number, number])[]) {
  const from = STARTED - (STARTED % HOUR_MS) - (BUCKETS - 1) * HOUR_MS;
  const counts = Array.from({ length: BUCKETS }, () => 0);
  for (const [since, until, perDay] of spans) {
    let step = 0;
    for (const [index] of counts.entries()) {
      const before = (STARTED - (from + (index + 0.5) * HOUR_MS)) / HOUR_MS;
      if (before > since || before <= until) continue;
      counts[index] = (counts[index] ?? 0) + Math.floor(((step + 1) * perDay) / 24) - Math.floor((step * perDay) / 24);
      step += 1;
    }
  }
  return { from: Temporal.Instant.fromEpochMilliseconds(from).toString(), counts };
}

type Handle = 'alice' | 'bob' | 'dana' | 'emil' | 'farah' | 'jonas';

type Who = Handle | 'desk' | 'github';

const NAMES: Readonly<Record<Handle, string>> = {
  alice: 'Alice Novak',
  bob: 'Bob Miller',
  dana: 'Dana Fischer',
  emil: 'Emil Berg',
  farah: 'Farah Khan',
  jonas: 'Jonas Weber',
};

export const EVERYONE = Object.entries(NAMES).map(([handle, displayName]) => ({
  id: `u-${handle}`,
  handle,
  displayName,
}));

const STATUSES = [
  ['backlog', 'Backlog', 'open', null],
  ['ready', 'To do', 'open', null],
  ['in-progress', 'In progress', 'active', null],
  ['in-review', 'In review', 'active', 'in_review'],
  ['fix-merged', 'Fix merged', 'active', 'fix_merged'],
  ['on-dev', 'Ready on dev', 'active', 'deployed'],
  ['on-staging', 'Ready on staging', 'active', 'deployed'],
  ['closed', 'Closed', 'done', null],
] as const;

export const STORY_WORKFLOW = {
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
  revision: 'rev-1',
};

const PROJECT_NAMES = { SHOP: 'Online shop', KIOSK: 'Store kiosk', DESK: 'Back office', PORTAL: 'Customer portal' };

type ProjectKey = keyof typeof PROJECT_NAMES;

function statusOf(key: string) {
  const [found, name, category] = STATUSES.find(([status]) => status === key) ?? STATUSES[0];
  return { key: found, name, category, color: '#64748b' };
}

const assigned = (...handles: Handle[]) => handles.map((handle) => ({ id: `u-${handle}`, handle }));

function actorOf(who: Who) {
  if (who === 'desk') return { kind: 'system', userId: null, handle: null };
  if (who === 'github') return { kind: 'github', userId: null, handle: null };
  return { kind: 'user', userId: `u-${who}`, handle: who };
}

let serial = 0;

function next(prefix: string): string {
  serial += 1;
  return `${prefix}-${serial}`;
}

function did(who: Who, field: string, from: unknown, to: unknown, hours: number, via = 'ui') {
  return { id: next('h'), field, from, to, via, forced: false, actor: actorOf(who), createdAt: ago(hours) };
}

const moved = (who: Who, from: string, to: string, hours: number) =>
  did(who, 'status', from, to, hours, who === 'desk' ? 'job' : 'mcp');

const triaged = (who: Handle, severity: string, hours: number) => [
  did(who, 'severity', null, severity, hours, 'mcp'),
  did(who, 'assignees', [], [`u-${who}`], hours - 0.05, 'mcp'),
];

function said(who: Handle, body: string, hours: number, via = 'ui', extra: Record<string, unknown> = {}) {
  return {
    id: next('c'),
    body,
    kind: 'comment',
    author: actorOf(who),
    via,
    createdAt: ago(hours),
    editedAt: null,
    ...extra,
  };
}

const pullUrl = (number: number, repo = 'acme/shop') => `https://github.com/${repo}/pull/${number}`;

const by = (who: Handle) => ({ login: who, person: { id: `u-${who}`, name: NAMES[who] } });

function evidence(number: number, who: Handle, title: string, over: Record<string, unknown> = {}) {
  return {
    url: pullUrl(number),
    repo: 'acme/shop',
    number,
    state: 'open',
    headSha: 'a'.repeat(40),
    title,
    author: by(who),
    failing: [],
    checks: { verdict: 'success', passed: 12, failed: 0, pending: 0 },
    reviews: { decision: 'none', approvals: 0, changesRequested: 0 },
    closingIssues: [],
    ...over,
  };
}

function prLink(number: number, who: Handle, title: string, state: string, hours: number, repo = 'acme/shop') {
  return {
    id: `l-${number}`,
    kind: 'pr',
    url: pullUrl(number, repo),
    number,
    state,
    title,
    author: by(who),
    createdAt: ago(hours),
  };
}

const linked = (number: number, hours: number, repo = 'acme/shop') =>
  did('github', 'link', null, { kind: 'pr', url: pullUrl(number, repo), state: 'open' }, hours, 'github');

const merged = (number: number, hours: number, repo = 'acme/shop') =>
  did(
    'github',
    'link_state',
    { url: pullUrl(number, repo), state: 'open' },
    { url: pullUrl(number, repo), state: 'merged' },
    hours,
    'github',
  );

function fix(number: number, mergedAgo: number, repo = 'acme/shop') {
  return {
    repo,
    prNumber: number,
    url: pullUrl(number, repo),
    source: 'pr_link',
    mergedAt: ago(mergedAgo),
    backportOfPrNumber: null,
    required: true,
    excluded: null,
    supersededAt: null,
  };
}

function environment(key: string, name: string, position: number, over: Record<string, unknown> = {}) {
  return {
    key,
    name,
    position,
    isClosing: false,
    enabled: true,
    runningVersion: null,
    fixed: null,
    lapsed: null,
    coverage: { covered: 0, total: 0 },
    ...over,
  };
}

const shop = (dev: object = {}, staging: object = {}, production: object = {}) => [
  environment('dev', 'Dev', 0, { runningVersion: '2.15.0', ...dev }),
  environment('staging', 'Staging', 1, { runningVersion: '2.15.0', ...staging }),
  environment('production', 'Production', 2, { runningVersion: '2.14.1', isClosing: true, ...production }),
];

const released = (environments: object[], fixes: object[] = []) => ({ configured: true, fixes, environments });

const version = (env: string, serviceVersion: string, count: number, lastAgo: number) => ({
  environment: env,
  serviceVersion,
  count,
  lastSeenAt: ago(lastAgo),
});

function failing(
  first: number,
  count: number,
  day: number,
  excerpt: string,
  traced: boolean,
  activity: Record<string, unknown>,
) {
  const [exceptionType] = excerpt.split(':');
  return {
    source: 'error',
    occurrences: { count, firstSeenAt: ago(first), lastSeenAt: ago(day > 0 ? 0.7 : 27) },
    errorsDay: { now: day, before: 0 },
    evidence: {
      excerpt,
      errorCode: null,
      exceptionType: exceptionType ?? null,
      traceIds: traced ? ['4bf92f3577b34da6a3ce929d0e0e4736'] : [],
    },
    activity: { days: [], versions: [], hours: hourly([]), releases: [], ...activity },
  };
}

const guessed = (hours: number, confidence: string, cause: string, fixText: string) => ({
  analysis: { model: 'claude-sonnet', finishedAt: ago(hours), confidenceReason: 'One frame in every error' },
  triageModel: 'claude-sonnet',
  confidence,
  suspectedRootCause: cause,
  suggestedFix: fixText,
});

const arrived = (versionName: string, hours: number, env = 'production') => ({
  environment: env,
  version: versionName,
  at: ago(hours),
});

function ticket(project: ProjectKey, number: number, title: string, status: string, fields: Record<string, unknown>) {
  return ticketOf(number, status, title, {
    id: `t-${project}-${number}`,
    key: `${project}-${number}`,
    status: statusOf(status),
    project: { key: project, name: PROJECT_NAMES[project] },
    source: 'desk',
    author: { kind: 'system', userId: null, handle: null },
    createdAt: ago(96),
    updatedAt: ago(1),
    statusSince: ago(20),
    ...fields,
  });
}

export type StoryCase = {
  key: string;
  ticket: ReturnType<typeof ticket>;
  lifecycle: object;
  beside?: Record<string, unknown>;
  files?: unknown[];
  history?: unknown[];
  others?: ReturnType<typeof ticket>[];
  title: string;
  facts: string[];
  next: string | null;
  lines: (string | RegExp)[];
  now: (string | RegExp)[];
};

const BASKET_STACK = [
  "TypeError: Cannot read properties of undefined (reading 'total')",
  '  at basketTotal (src/checkout/basket.js:41)',
  '  at placeOrder (src/checkout/order.js:88)',
  '  at submit (src/checkout/form.js:12)',
  '  at retry (src/voucher/client.js:30)',
  '  at next (node_modules/express/lib/router.js:131) [dependency]',
  '  at handle (node_modules/express/lib/layer.js:95) [dependency]',
].join('\n');

const shop1 = (): StoryCase => ({
  key: 'SHOP-1',
  ticket: ticket('SHOP', 1, 'Checkout fails for guests with a slow voucher', 'in-review', {
    ...failing(140, 412, 170, BASKET_STACK, true, {
      releases: [arrived('2.14.0', 140 + 50 / 60), arrived('2.14.1', 70)],
      hours: hourly([
        [140, 70, 35],
        [70, 0, 145],
      ]),
      versions: [version('production', '2.14.1', 278, 3), version('production', '2.14.0', 134, 71)],
    }),
    severity: 'S1',
    priority: 'P1',
    assignees: assigned('alice', 'bob'),
    environments: ['production'],
    ...guessed(139, 'high', 'The basket of a guest is emptied when the voucher answers late.', 'Load it again.'),
    pullRequest: evidence(1742, 'bob', 'Load the basket again before the total', {
      failing: ['unit / checkout', 'e2e / guest order'],
      checks: { verdict: 'failure', passed: 41, failed: 2, pending: 0 },
    }),
    links: [
      {
        ...prLink(1742, 'bob', 'Load the basket again before the total', 'open', 2),
        evidence: evidence(1742, 'bob', 'Load the basket again before the total', {
          failing: ['unit / checkout', 'e2e / guest order'],
          checks: { verdict: 'failure', passed: 41, failed: 2, pending: 0 },
        }),
      },
    ],
    history: [...triaged('alice', 'S1', 138), linked(1742, 2), moved('desk', 'in-progress', 'in-review', 1.99)],
    comments: [
      said('bob', 'I can reproduce it with a guest basket.', 30, 'mcp'),
      said('alice', 'Then the retry in the voucher client makes it frequent.', 29),
    ],
  }),
  lifecycle: released(shop()),
  beside: { errorPlace: { service: 'shop-web', operation: 'POST /checkout' } },
  title: 'Checkout fails for guests with a slow voucher',
  facts: ['In review, S1, P1.', 'You and Bob are on it.', '170 errors in 24 h, 412 in all.'],
  next: "2 checks fail on Bob's #1742.",
  lines: [
    'First error, 50 min after 2.14.0',
    'AI guess, high confidence',
    'Your AI set the severity to S1 and took the ticket',
    /^Worse since 2\.14\.1: 145 a day, 35 before$/,
    "Bob's AI",
    'You',
    'Bob opened a pull request, moved to In review',
  ],
  now: [
    /^Production \| 2\.14\.1 \| No fix \| 278 errors, last 3 h ago$/,
    'Staging | 2.15.0 | No fix | No error',
    'Dev | 2.15.0 | No fix | No error',
  ],
});

const shop2 = (): StoryCase => ({
  key: 'SHOP-2',
  ticket: ticket('SHOP', 2, 'Card payments time out in the evening', 'ready', {
    ...failing(96, 96, 38, 'PaymentTimeout: Card payment timed out after 15000 ms', false, {
      releases: [arrived('2.14.1', 70)],
      hours: hourly([
        [96, 70, 15],
        [70, 0, 35],
      ]),
      versions: [version('production', '2.14.1', 73, 5)],
    }),
    severity: 'S1',
    priority: 'P1',
    assignees: assigned('dana'),
    ...guessed(95, 'medium', 'The payment provider answers slowly.', 'Ask it for the state first.'),
    history: [...triaged('dana', 'S1', 94), moved('dana', 'backlog', 'ready', 30)],
  }),
  lifecycle: released(shop()),
  title: 'Card payments time out in the evening',
  facts: ['To do, S1, P1.', 'Dana is on it.', '38 errors in 24 h, 96 in all.'],
  next: 'Not started yet.',
  lines: [
    'First error',
    'AI guess, medium confidence',
    "Dana's AI set the severity to S1 and took the ticket",
    'Worse since 2.14.1: 35 a day, 15 before',
    "Dana's AI moved it to To do",
  ],
  now: [
    'Production | 2.14.1 | No fix | 73 errors, last 5 h ago',
    'Staging | 2.15.0 | No fix | No error',
    'Dev | 2.15.0 | No fix | No error',
  ],
});

const shop7 = (): StoryCase => ({
  key: 'SHOP-7',
  ticket: ticket('SHOP', 7, 'Invalid time value', 'on-staging', {
    ...failing(120, 33, 6, 'RangeError: Invalid time value\n  at formatDay (src/orders/list.js:19)', true, {
      releases: [arrived('2.14.0', 123)],
      hours: hourly([[120, 8, 6]]),
      versions: [version('production', '2.14.1', 15, 8)],
    }),
    severity: 'S3',
    priority: 'P3',
    assignees: assigned('dana'),
    statusSince: ago(23),
    lifecycle: {
      environments: [
        { key: 'dev', name: 'Dev', statusKey: 'on-dev', isClosing: false, fixed: true, covered: 1, total: 1 },
        {
          key: 'staging',
          name: 'Staging',
          statusKey: 'on-staging',
          isClosing: false,
          fixed: true,
          covered: 1,
          total: 1,
        },
        { key: 'production', name: 'Production', statusKey: 'closed', isClosing: true, fixed: false, total: 1 },
      ],
    },
    links: [
      prLink(1731, 'dana', 'Show no date instead of failing', 'merged', 60),
      prLink(1729, 'dana', 'Guess the date from the order number', 'closed', 70),
    ],
    history: [
      ...triaged('dana', 'S3', 119),
      moved('dana', 'backlog', 'ready', 90),
      moved('dana', 'ready', 'in-progress', 75),
      linked(1731, 60),
      moved('desk', 'in-progress', 'in-review', 59.99),
      merged(1731, 45),
      moved('desk', 'in-review', 'fix-merged', 44.99),
      moved('desk', 'fix-merged', 'on-dev', 27),
      moved('desk', 'on-dev', 'on-staging', 23),
    ],
  }),
  lifecycle: released(
    shop(
      { fixed: { version: '2.15.0', deployedAt: ago(27), prNumber: 1731 } },
      { fixed: { version: '2.15.0', deployedAt: ago(23), prNumber: 1731 } },
    ),
    [fix(1731, 45)],
  ),
  title: 'Invalid time value',
  facts: ['Ready on staging, S3, P3.', 'Dana is on it.', '6 errors in 24 h, 33 in all.'],
  next: 'On Staging for 23 h. Closes when Production runs it.',
  lines: [
    'First error, 3 h after 2.14.0',
    "Dana's AI set the severity to S3 and took the ticket",
    "Dana's AI moved it to To do",
    "Dana's AI moved it to In progress",
    'Dana opened #1731, moved to In review',
    "Dana's fix was merged, moved to Fix merged",
    'Fix on Dev, with 2.15.0, moved to Ready on dev',
    'Fix on Staging, with 2.15.0, moved to Ready on staging',
  ],
  now: [
    'Production | 2.14.1 | No fix yet | 15 errors, last 8 h ago',
    'Staging | 2.15.0 | Fixed since 2.15.0 | No error',
    'Dev | 2.15.0 | Fixed since 2.15.0 | No error',
  ],
});

const shop12 = (): StoryCase => ({
  key: 'SHOP-12',
  ticket: ticket('SHOP', 12, 'Redis command timed out after 2000 ms', 'on-dev', {
    ...failing(150, 75, 6, 'TimeoutError: Redis command timed out after 2000 ms', false, {
      hours: hourly([[150, 5, 12]]),
      versions: [version('production', '2.14.1', 21, 5)],
    }),
    severity: 'S2',
    priority: 'P2',
    assignees: assigned('jonas'),
    statusSince: ago(10),
    lifecycle: {
      environments: [
        { key: 'staging', name: 'Staging', statusKey: 'on-staging', fixed: false, covered: 1, total: 2 },
        { key: 'production', name: 'Production', statusKey: 'closed', isClosing: true, fixed: false },
      ],
    },
    links: [
      prLink(1734, 'jonas', 'Reuse the Redis connection of a session', 'merged', 60),
      prLink(1736, 'jonas', 'Close idle Redis connections', 'merged', 33),
    ],
    history: [
      ...triaged('jonas', 'S2', 149),
      moved('jonas', 'backlog', 'ready', 120),
      moved('jonas', 'ready', 'in-progress', 96),
      linked(1734, 60),
      moved('desk', 'in-progress', 'in-review', 59.99),
      merged(1734, 40),
      moved('desk', 'in-review', 'fix-merged', 39.99),
      linked(1736, 33),
      merged(1736, 30),
      moved('desk', 'fix-merged', 'on-dev', 10),
    ],
    comments: [
      said('bob', 'Should the later change win, or should the shop say so?', 90, 'mcp', {
        id: 'q-1',
        kind: 'question',
      }),
      said('alice', 'Say so, and keep what the first one saved.', 89, 'ui', { answers: 'q-1' }),
      said('jonas', 'Each request opened its own connection. They share one now.', 31, 'mcp'),
    ],
  }),
  lifecycle: released(
    shop(
      { fixed: { version: '2.15.0', deployedAt: ago(10), prNumber: 1736 }, coverage: { covered: 2, total: 2 } },
      { coverage: { covered: 1, total: 2 } },
    ),
    [fix(1734, 40), fix(1736, 30)],
  ),
  title: 'Redis command timed out after 2000 ms',
  facts: ['Ready on dev, S2, P2.', 'Jonas is on it.', '6 errors in 24 h, 75 in all.'],
  next: 'Staging runs 1 of 2 fixes.',
  lines: [
    'First error',
    "Jonas's AI set the severity to S2 and took the ticket",
    "Jonas's AI moved it to To do",
    "Jonas's AI moved it to In progress",
    "Bob's AI asked",
    'You answered',
    'Jonas opened #1734, moved to In review',
    "Jonas's fix was merged, moved to Fix merged",
    'Jonas opened #1736',
    "Jonas's AI",
    'One more fix of Jonas was merged',
    'Fix on Dev, with 2.15.0, moved to Ready on dev',
  ],
  now: [
    'Production | 2.14.1 | No fix yet | 21 errors, last 5 h ago',
    'Staging | 2.15.0 | 1 of 2 fixes | No error',
    'Dev | 2.15.0 | Fixed since 2.15.0 | No error',
  ],
});

const shop14 = (): StoryCase => ({
  key: 'SHOP-14',
  ticket: ticket('SHOP', 14, 'Basket keeps the old price after a price change', 'ready', {
    type: 'bug',
    severity: 'S2',
    priority: 'P2',
    assignees: assigned('alice'),
    author: { kind: 'user', userId: 'u-alice', handle: 'alice' },
    createdAt: ago(60),
    updatedAt: ago(6),
    environments: ['production'],
    component: 'basket',
    summary: 'A basket that was filled before a price change shows the old price.',
    reproduction: '1. Put a product into the basket.\n2. Change its price.\n3. Reload the basket.',
    expectedResult: 'The basket shows the new price and says that it changed.',
    relations: {
      parent: null,
      subTickets: [],
      openSubTicketCount: 0,
      blockedBy: [],
      blocks: [{ key: 'SHOP-17', title: 'Combine a gift card with a voucher', status: statusOf('backlog') }],
    },
    history: [...triaged('alice', 'S2', 59), moved('alice', 'backlog', 'ready', 12)],
  }),
  lifecycle: released(shop()),
  files: [
    {
      id: 'f-1',
      fileName: 'basket-old-price.png',
      contentType: 'image/png',
      sizeBytes: 31_744,
      uploadedBy: { userId: 'u-dana', handle: 'dana' },
      createdAt: ago(6),
    },
  ],
  title: 'Basket keeps the old price after a price change',
  facts: ['To do, S2, P2.', 'You are on it.'],
  next: 'Not started yet.',
  lines: [
    'You filed this bug',
    'Your AI set the severity to S2 and took the ticket',
    'Your AI moved it to To do',
    'Dana added basket-old-price.png',
  ],
  now: ['Last changed 6 h ago'],
});

const shop19 = (): StoryCase => ({
  key: 'SHOP-19',
  ticket: ticket('SHOP', 19, 'Order export drops the last order of the day', 'backlog', {
    source: 'github',
    author: { kind: 'github', userId: null, handle: 'alice', githubLogin: 'alice' },
    githubIssueNumber: 1701,
    githubIssueUrl: 'https://github.com/acme/shop/issues/1701',
    githubCreatedAt: ago(73),
    createdAt: ago(72),
    updatedAt: ago(72),
  }),
  lifecycle: released(shop()),
  title: 'Order export drops the last order of the day',
  facts: ['Backlog.', 'Nobody is on it.'],
  next: null,
  lines: ['You opened issue #1701'],
  now: ['Last changed 3 d ago'],
});

const kiosk2 = (): StoryCase => ({
  key: 'KIOSK-2',
  ticket: ticket('KIOSK', 2, 'Receipts are missing after a paper change', 'in-progress', {
    ...failing(72, 57, 33, 'PrinterOffline: Receipt printer did not answer within 5 s', false, {
      releases: [arrived('5.2.1', 72 + 1 / 60, 'stores')],
      hours: hourly([[72, 1, 19]]),
      versions: [version('stores', '5.2.1', 57, 1)],
    }),
    severity: 'S2',
    priority: 'P2',
    assignees: assigned('jonas', 'emil', 'farah'),
    ...guessed(70, 'medium', 'The paper sensor reports late.', 'Wait for the ready signal.'),
    suspectedRootCause: 'It is the paper sensor, not the printer driver.',
    pullRequest: {
      ...evidence(214, 'jonas', 'Retry the receipt once after a reset', { state: 'draft' }),
      url: pullUrl(214, 'acme/kiosk'),
      repo: 'acme/kiosk',
    },
    links: [prLink(214, 'jonas', 'Retry the receipt once after a reset', 'draft', 20, 'acme/kiosk')],
    history: [
      did('jonas', 'assignees', ['u-jonas'], ['u-jonas', 'u-emil', 'u-farah'], 71.5),
      moved('jonas', 'backlog', 'ready', 40),
      linked(214, 20, 'acme/kiosk'),
      moved('jonas', 'ready', 'in-progress', 10),
      did('jonas', 'suspectedRootCause', 'The paper sensor reports late.', 'It is the paper sensor.', 9),
    ],
    comments: [
      said('jonas', 'The printer needs 8 s after a paper change. I retry once.', 8, 'mcp'),
      said('jonas', 'May the kiosk print the receipt twice?', 7.8, 'mcp', { id: 'q-2', kind: 'question' }),
    ],
  }),
  lifecycle: released([environment('stores', 'Stores', 0, { isClosing: true, runningVersion: '5.2.1' })]),
  beside: { personFields: [{ field: 'suspectedRootCause', by: 'jonas' }] },
  title: 'Receipts are missing after a paper change',
  facts: ['In progress, S2, P2.', 'Jonas, Emil and Farah are on it.', '33 errors in 24 h, 57 in all.'],
  next: "Jonas's #214 is a draft.",
  lines: [
    'First error, 1 min after 5.2.1',
    'Jonas gave it to Emil and Farah',
    'AI guess, corrected since',
    "Jonas's AI moved it to To do",
    'Jonas started a pull request',
    "Jonas's AI moved it to In progress",
    'Jonas corrected the guess',
    "Jonas's AI",
    "Jonas's AI asked",
  ],
  now: ['Stores | 5.2.1 | No fix | 57 errors, last 1 h ago'],
});

const kiosk3 = (): StoryCase => ({
  key: 'KIOSK-3',
  ticket: ticket('KIOSK', 3, 'Card terminal closes the connection during a payment', 'ready', {
    ...failing(500, 64, 15, 'SocketClosed: Card terminal closed the connection', true, {
      releases: [arrived('5.2.1', 52, 'stores')],
      hours: hourly([[40, 10, 23.2]]),
      versions: [version('stores', '5.2.1', 29, 10), version('stores', '5.1.9', 35, 400)],
    }),
    severity: 'S1',
    priority: 'P1',
    assignees: assigned('farah'),
    regressedAt: ago(48),
    closedAt: null,
    links: [prLink(203, 'farah', 'Send a keep-alive to the card terminal', 'merged', 440, 'acme/kiosk')],
    history: [
      ...triaged('farah', 'S1', 499),
      moved('farah', 'ready', 'in-progress', 460),
      linked(203, 440, 'acme/kiosk'),
      moved('desk', 'in-progress', 'in-review', 439.99),
      merged(203, 420, 'acme/kiosk'),
      moved('desk', 'in-review', 'fix-merged', 419.99),
      moved('desk', 'fix-merged', 'closed', 400),
      did('desk', 'release_regression', null, { environment: 'stores', serviceVersion: '5.2.1' }, 48, 'job'),
      did('desk', 'regressed_at', null, ago(48), 48, 'job'),
      moved('desk', 'closed', 'backlog', 47.99),
      moved('farah', 'backlog', 'ready', 5),
    ],
    comments: [
      said('farah', 'This was fixed in 5.2.0. The terminal update brought it back.', 40),
      said('farah', 'The terminal closes the socket after 30 s without a keep-alive.', 6, 'mcp'),
    ],
  }),
  lifecycle: released(
    [
      environment('stores', 'Stores', 0, {
        isClosing: true,
        runningVersion: '5.2.1',
        fixed: { version: '5.2.0', deployedAt: ago(400), prNumber: 203 },
      }),
    ],
    [fix(203, 420, 'acme/kiosk')],
  ),
  title: 'Card terminal closes the connection during a payment',
  facts: ['To do, S1, P1.', 'Farah is on it.', '15 errors in 24 h, 64 in all.'],
  next: 'It came back 2 d ago.',
  lines: [
    'First error',
    "Farah's AI set the severity to S1 and took the ticket",
    "Farah's AI moved it to In progress",
    'Farah opened #203, moved to In review',
    "Farah's fix was merged, moved to Fix merged",
    'Fix live in Stores, with 5.2.0, moved to Closed',
    'Came back after 5.2.1, 29 errors since, moved to Backlog',
    'Farah Khan',
    "Farah's AI",
    "Farah's AI moved it to To do",
  ],
  now: ['Stores | 5.2.1 | Came back | 29 errors, last 10 h ago'],
});

const desk7 = (): StoryCase => ({
  key: 'DESK-7',
  ticket: ticket('DESK', 7, 'The note is empty', 'backlog', {
    ...failing(27, 1, 0, 'ValidationError: The note is empty', true, {
      hours: hourly([[28, 26, 12]]),
      versions: [version('dev', '12.3', 1, 27)],
    }),
    createdAt: ago(27),
    fingerprintRef: 'ed-7777777777777777',
  }),
  others: [
    ticket('DESK', 8, 'The note is empty in the app', 'backlog', {
      source: 'error',
      canonicalKey: 'DESK-7',
      occurrences: { count: 3, firstSeenAt: ago(20), lastSeenAt: ago(2) },
    }),
  ],
  lifecycle: released([
    environment('dev', 'Dev', 0, { runningVersion: '12.3' }),
    environment('production', 'Production', 1, { isClosing: true, runningVersion: '12.3' }),
  ]),
  title: 'The note is empty',
  facts: ['Backlog, no severity.', 'Nobody is on it.', 'No error for 27 h, 1 in all.'],
  next: null,
  lines: ['First error'],
  now: ['Production | 12.3 | No fix | No error', 'Dev | 12.3 | No fix | 1 error, last 27 h ago'],
});

const desk14 = (): StoryCase => ({
  key: 'DESK-14',
  ticket: ticket('DESK', 14, 'frontend: tooltip overlaps the save button in settings', 'on-dev', {
    type: 'bug',
    severity: 'S4',
    assignees: assigned('alice'),
    author: { kind: 'user', userId: 'u-alice', handle: 'alice' },
    createdAt: ago(60),
    environments: ['staging'],
    summary: 'A tooltip stays visible after the pointer leaves.',
    lifecycle: {
      environments: [
        { key: 'dev', name: 'Dev', statusKey: 'on-dev', fixed: false, lapsed: true, runningVersion: '12.3' },
        { key: 'production', name: 'Production', statusKey: 'closed', isClosing: true, fixed: false },
      ],
    },
    links: [prLink(305, 'alice', 'Keep the tooltip above the save button', 'merged', 30)],
    history: [
      ...triaged('alice', 'S4', 59),
      moved('alice', 'backlog', 'ready', 50),
      moved('alice', 'ready', 'in-progress', 40),
      linked(305, 30),
      moved('desk', 'in-progress', 'in-review', 29.99),
      merged(305, 26),
      moved('desk', 'in-review', 'fix-merged', 25.99),
      moved('desk', 'fix-merged', 'on-dev', 12),
    ],
  }),
  lifecycle: released(
    [
      environment('dev', 'Dev', 0, {
        runningVersion: '12.3',
        runningSince: ago(4),
        lapsed: { version: '12.4', deployedAt: ago(12), prNumber: 305 },
      }),
      environment('production', 'Production', 1, { isClosing: true, runningVersion: '12.3' }),
    ],
    [fix(305, 26)],
  ),
  title: 'frontend: tooltip overlaps the save button in settings',
  facts: ['Ready on dev, S4.', 'You are on it.'],
  next: 'Dev runs 12.3 again, without the fix.',
  lines: [
    'You filed this bug',
    'Your AI set the severity to S4 and took the ticket',
    'Your AI moved it to To do',
    'Your AI moved it to In progress',
    'You opened #305, moved to In review',
    'Your fix was merged, moved to Fix merged',
    'Fix on Dev, with 12.4, moved to Ready on dev',
    'Dev runs 12.3 again, without the fix',
  ],
  now: ['Production | 12.3 | No fix yet', 'Dev | 12.3 | No fix yet'],
});

const portal1 = (): StoryCase => ({
  key: 'PORTAL-1',
  ticket: ticket('PORTAL', 1, 'SAML assertion expired 4 s ago', 'in-review', {
    ...failing(150, 61, 16, 'SamlError: SAML assertion expired 4 s ago', true, {
      releases: [arrived('3.1.4', 40)],
      hours: hourly([
        [150, 40, 9],
        [40, 0, 15],
      ]),
      versions: [version('production', '3.1.4', 20, 5)],
    }),
    severity: 'S2',
    priority: 'P2',
    assignees: assigned('dana'),
    relations: {
      parent: { key: 'PORTAL-6', title: 'Renew the SAML certificate', status: statusOf('ready') },
      subTickets: [],
      openSubTicketCount: 0,
      blockedBy: [],
      blocks: [],
    },
    pullRequest: {
      ...evidence(88, 'dana', 'Accept a clock difference of 30 seconds', {
        reviews: { decision: 'changes_requested', approvals: 0, changesRequested: 1 },
      }),
      url: pullUrl(88, 'acme/portal'),
      repo: 'acme/portal',
    },
    links: [
      {
        ...prLink(88, 'dana', 'Accept a clock difference of 30 seconds', 'open', 30, 'acme/portal'),
        evidence: {
          ...evidence(88, 'dana', 'Accept a clock difference of 30 seconds', {
            reviews: { decision: 'changes_requested', approvals: 0, changesRequested: 1 },
          }),
          url: pullUrl(88, 'acme/portal'),
          repo: 'acme/portal',
        },
      },
    ],
    history: [
      ...triaged('dana', 'S2', 149),
      moved('dana', 'backlog', 'ready', 100),
      moved('dana', 'ready', 'in-progress', 60),
      linked(88, 30, 'acme/portal'),
      moved('desk', 'in-progress', 'in-review', 29.99),
    ],
    comments: [
      said('jonas', '30 seconds is too much for the auditors. Can we do 10?', 20),
      said('dana', '10 seconds covers every case of the last 30 days.', 19, 'mcp'),
    ],
  }),
  lifecycle: released([
    environment('staging', 'Staging', 0, { runningVersion: '3.2.0' }),
    environment('production', 'Production', 1, { isClosing: true, runningVersion: '3.1.4' }),
  ]),
  title: 'SAML assertion expired 4 s ago',
  facts: ['In review, S2, P2.', 'Dana is on it.', '16 errors in 24 h, 61 in all.', 'Part of PORTAL-6.'],
  next: "Changes requested on Dana's #88.",
  lines: [
    'First error',
    "Dana's AI set the severity to S2 and took the ticket",
    "Dana's AI moved it to To do",
    "Dana's AI moved it to In progress",
    'Worse since 3.1.4: 15 a day, 9 before',
    'Dana opened a pull request, moved to In review',
    'Jonas Weber',
    "Dana's AI",
  ],
  now: ['Production | 3.1.4 | No fix | 20 errors, last 5 h ago', 'Staging | 3.2.0 | No fix | No error'],
});

const CASES: readonly (() => StoryCase)[] = [
  shop1,
  shop2,
  shop7,
  shop12,
  shop14,
  shop19,
  kiosk2,
  kiosk3,
  desk7,
  desk14,
  portal1,
];

export const CASE_KEYS = [
  'SHOP-1',
  'SHOP-2',
  'SHOP-7',
  'SHOP-12',
  'SHOP-14',
  'SHOP-19',
  'KIOSK-2',
  'KIOSK-3',
  'DESK-7',
  'DESK-14',
  'PORTAL-1',
] as const;

export function withoutGithub(made: StoryCase, hidden: number): StoryCase {
  const history = made.ticket.history.map((entry) =>
    entry.field === 'link' || entry.field === 'link_state'
      ? { ...entry, from: null, to: { kind: 'pr', state: entry.field === 'link' ? 'open' : 'merged' } }
      : entry,
  );
  const hiddenLinks = { count: hidden, why: 'ask an admin.' };
  const redacted: Record<string, unknown> = { links: [], history, pullRequest: null, hiddenLinks };
  return {
    ...made,
    ticket: { ...made.ticket, ...redacted },
    lifecycle: { ...made.lifecycle, fixes: [], fixesHidden: true },
  };
}

export function caseOf(key: string): StoryCase {
  const keys: readonly string[] = CASE_KEYS;
  const made = CASES[keys.indexOf(key)];
  if (made === undefined) throw new Error(`no case ${key}`);
  return made();
}
