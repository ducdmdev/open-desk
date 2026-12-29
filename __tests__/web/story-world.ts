import type {
  Attachment,
  HistoryEntry,
  LifecycleEnvironment,
  LifecycleFix,
  PullEvidence,
  TicketComment,
  TicketDetail,
  TicketLifecycle,
  TicketLink,
  Workflow,
} from '@web/api.ts';
import type { StoryInput } from '@web/story-beat.ts';

export const NOW = '2026-12-24T14:00:00Z';

const HOUR_MS = 3_600_000;

export const hoursAgo = (hours: number) => new Date(Date.parse(NOW) - hours * HOUR_MS).toISOString();

export const PEOPLE = {
  alice: { id: 'u-alice', name: 'Alice Novak', handle: 'alice' },
  bob: { id: 'u-bob', name: 'Bob Miller', handle: 'bob' },
  dana: { id: 'u-dana', name: 'Dana Fischer', handle: 'dana' },
  jonas: { id: 'u-jonas', name: 'Jonas Weber', handle: 'jonas' },
} as const;

type Person = keyof typeof PEOPLE;

const EVERYONE = Object.values(PEOPLE);

const STATUSES = [
  ['backlog', 'Backlog', 'open', null],
  ['ready', 'Ready', 'open', null],
  ['in-progress', 'In progress', 'active', null],
  ['in-review', 'In review', 'active', 'in_review'],
  ['fix-merged', 'Fix merged', 'active', 'fix_merged'],
  ['ready-on-dev', 'Ready on dev', 'active', 'deployed'],
  ['closed', 'Closed', 'done', null],
] as const;

export const WORKFLOW: Workflow = {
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

export function statusOf(key: string): TicketDetail['status'] {
  const found = WORKFLOW.statuses.find((status) => status.key === key);
  if (found === undefined) throw new Error(`no status ${key}`);
  return { key, name: found.name, category: found.category, color: found.color };
}

const EXCERPT = [
  "Cannot read properties of undefined (reading 'total')",
  '  at basketTotal (src/checkout/basket.js:41)',
  '  at placeOrder (src/checkout/order.js:88)',
  '  at handle (src/server/routes.js:23)',
  '  at dispatch (node_modules/hono/dist/compose.js:29) [dependency]',
].join('\n');

export function errorTicket(over: Partial<TicketDetail> = {}): TicketDetail {
  return {
    id: 't-1',
    key: 'SHOP-1',
    number: 1,
    title: 'POST /checkout: TypeError',
    status: statusOf('ready'),
    assignees: [],
    environments: ['production'],
    labels: [],
    githubLabels: [],
    source: 'error',
    project: { key: 'SHOP', name: 'Online shop' },
    createdAt: hoursAgo(240),
    createdBy: 'system:ingest',
    author: { kind: 'system' },
    occurrences: { count: 412, firstSeenAt: hoursAgo(240), lastSeenAt: hoursAgo(0.05) },
    evidence: { excerpt: EXCERPT, exceptionType: 'TypeError', errorCode: null, traceIds: ['4bf92f3577b34da6'] },
    errorPlace: { service: 'shop-web', operation: 'POST /checkout' },
    comments: [],
    history: [],
    historyTotal: 0,
    links: [],
    ...over,
  };
}

export function filedTicket(over: Partial<TicketDetail> = {}): TicketDetail {
  return errorTicket({
    key: 'SHOP-14',
    number: 14,
    title: 'Basket keeps the old price',
    source: 'desk',
    type: 'bug',
    author: { kind: 'user', userId: 'u-dana', handle: 'dana', via: 'ui' },
    occurrences: null,
    evidence: null,
    errorPlace: null,
    environments: ['production'],
    createdBy: 'u-dana',
    ...over,
  });
}

let sequence = 0;

type Machine = 'desk' | 'agent' | 'github';

const MACHINES: Readonly<Record<Machine, Pick<HistoryEntry, 'via'> & { kind: HistoryEntry['actor']['kind'] }>> = {
  desk: { kind: 'system', via: 'job' },
  agent: { kind: 'agent', via: 'job' },
  github: { kind: 'github', via: 'github' },
};

function writerOf(by: Person | Machine) {
  if (by === 'desk' || by === 'agent' || by === 'github') return { ...MACHINES[by], person: null };
  return { kind: 'user' as const, via: 'ui' as const, person: PEOPLE[by] };
}

export function entry(field: string, over: Partial<HistoryEntry> & { by?: Person | Machine } = {}) {
  sequence += 1;
  const { by = 'bob', ...fields } = over;
  const { kind, via, person } = writerOf(by);
  const found: HistoryEntry = {
    id: `h-${String(sequence).padStart(4, '0')}`,
    field,
    from: null,
    to: null,
    via,
    forced: false,
    actor: { kind, userId: person?.id ?? null, handle: person?.handle ?? null },
    createdAt: hoursAgo(1),
    ...fields,
  };
  return found;
}

export function comment(id: string, over: Partial<TicketComment> & { by?: Person | 'desk' | 'agent' } = {}) {
  const { by = 'bob', ...fields } = over;
  const { kind, person } = writerOf(by);
  const found: TicketComment = {
    id,
    body: `text of ${id}`,
    kind: 'comment',
    author: { kind, userId: person?.id ?? null, handle: person?.handle ?? null },
    via: 'ui',
    createdAt: hoursAgo(1),
    ...fields,
  };
  return found;
}

export function environment(key: string, over: Partial<LifecycleEnvironment> = {}): LifecycleEnvironment {
  const names: Record<string, string> = { dev: 'Dev', staging: 'Staging', production: 'Production' };
  return {
    key,
    name: names[key] ?? key,
    position: ['dev', 'staging', 'production'].indexOf(key),
    isClosing: key === 'production',
    enabled: true,
    runningVersion: '2.14.1',
    fixed: null,
    lapsed: null,
    coverage: { covered: 0, total: 0 },
    ...over,
  };
}

export function lifecycle(over: Partial<TicketLifecycle> = {}): TicketLifecycle {
  return {
    configured: true,
    fixes: [],
    fixesHidden: false,
    environments: [environment('dev'), environment('staging'), environment('production')],
    ...over,
  };
}

export const pullUrl = (number: number, repo = 'acme/shop') => `https://github.com/${repo}/pull/${number}`;

export function fix(number: number, over: Partial<LifecycleFix> = {}): LifecycleFix {
  return {
    repo: 'acme/shop',
    prNumber: number,
    url: pullUrl(number),
    source: 'pr_link',
    mergedAt: hoursAgo(20),
    required: true,
    excluded: null,
    supersededAt: null,
    covers: [],
    ...over,
  };
}

export function author(name: Person): NonNullable<TicketLink['author']> {
  return { login: PEOPLE[name].handle, person: { id: PEOPLE[name].id, name: PEOPLE[name].name } };
}

export function evidence(number: number, over: Partial<PullEvidence> = {}): PullEvidence {
  return {
    url: pullUrl(number),
    repo: 'acme/shop',
    number,
    state: 'open',
    headSha: 'a'.repeat(40),
    title: 'Load the basket again before the total',
    author: author('bob'),
    failing: [],
    checks: { verdict: 'success', passed: 4, failed: 0, pending: 0 },
    reviews: { decision: 'none', approvals: 0, changesRequested: 0 },
    closingIssues: [],
    staleSince: null,
    staleReason: null,
    error: null,
    ...over,
  };
}

export function link(number: number, over: Partial<TicketLink> = {}): TicketLink {
  return {
    id: `l-${number}`,
    kind: 'pr',
    url: pullUrl(number),
    number,
    state: 'open',
    title: 'Load the basket again before the total',
    author: author('bob'),
    evidence: null,
    createdAt: hoursAgo(30),
    ...over,
  };
}

export function file(id: string, over: Partial<Attachment> = {}): Attachment {
  return {
    id,
    fileName: 'basket-old-price.png',
    contentType: 'image/png',
    sizeBytes: 184_000,
    uploadedBy: { userId: 'u-dana', handle: 'dana' },
    via: 'ui',
    createdAt: hoursAgo(6),
    ...over,
  };
}

export function input(over: Partial<StoryInput> = {}): StoryInput {
  return {
    ticket: errorTicket(),
    history: [],
    lifecycle: null,
    files: [],
    template: null,
    workflow: WORKFLOW,
    people: EVERYONE,
    projectName: (key) => (key === 'SHOP' ? 'Online shop' : key),
    deskName: 'open-desk',
    me: { id: 'u-alice', seesGithub: true },
    now: NOW,
    timeZone: 'UTC',
    ...over,
  };
}
