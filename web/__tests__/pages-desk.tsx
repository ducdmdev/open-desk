import '@web/styles.css';
import { createApiClient, type FetchLike } from '@web/api.ts';
import { DESK_ROUTES } from '@web/app.tsx';
import { ApiContext, SessionWatchContext } from '@web/session.tsx';
import { createSessionWatch } from '@web/session-watch.ts';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { Temporal } from 'temporal-polyfill';
import { render } from 'vitest-browser-react';
import desk from './fixtures/desk.json';

export const AT = '2026-11-25T08:00:00.000Z';

const HOUR_MS = 3_600_000;

function recentHours() {
  const hour = Temporal.Now.instant().epochMilliseconds;
  const from = Temporal.Instant.fromEpochMilliseconds(hour - (hour % HOUR_MS) - 335 * HOUR_MS);
  return { from: from.toString(), counts: Array.from({ length: 336 }, (_, at) => (at > 240 && at % 6 === 0 ? 8 : 0)) };
}

const RECORDED = desk.signedIn['/api/tickets/DESK-11'].body.ticket;

const STATUS_NAMES: readonly (readonly [string, string])[] = [
  ['backlog', 'Backlog'],
  ['ready', 'Ready'],
  ['in-progress', 'In progress'],
  ['in-review', 'In review'],
  ['done', 'Done'],
];

const ALLOWED: readonly (readonly [string, string])[] = [
  ['backlog', 'ready'],
  ['ready', 'in-progress'],
  ['in-progress', 'in-review'],
  ['in-review', 'done'],
];

export function workflowOf(names: readonly (readonly [string, string])[] = STATUS_NAMES) {
  return {
    statuses: names.map(([key, name], position) => ({
      id: `s-${key}`,
      key,
      name,
      position,
      category: 'open',
      color: '#64748b',
      isInitial: position === 0,
      isTerminal: false,
    })),
    transitions: ALLOWED.map(([from, to]) => ({ id: `${from}-${to}`, from, to, name: `${from} to ${to}` })),
    revision: 'rev-1',
  };
}

type Overrides = Record<string, unknown>;

export function ticketOf(number: number, statusKey: string, title: string, fields: Overrides = {}) {
  return {
    ...RECORDED,
    id: `t-${number}`,
    key: `DESK-${number}`,
    number,
    title,
    status: { key: statusKey, name: statusKey, category: 'open', color: '#64748b' },
    severity: null,
    priority: null,
    summary: null,
    environments: [],
    labels: [],
    comments: noComments(),
    history: noHistory(),
    assignees: noAssignees(),
    relations: noRelations(),
    links: [],
    evidence: null,
    occurrences: noOccurrences(),
    muted: false,
    canonicalKey: noKey(),
    activity: null,
    analysis: null,
    questions: noQuestions(),
    question: noQuestion(),
    openQuestions: 0,
    ...fields,
  };
}

export type FakeTicket = ReturnType<typeof ticketOf>;

const ASKERS = {
  alice: { userId: 'u-alice', handle: 'alice', name: 'Alice Novak' },
  bob: { userId: 'u-bob', handle: 'bob', name: 'Bob Miller' },
  dana: { userId: 'u-dana', handle: 'dana', name: 'Dana Fischer' },
} as const;

export type Asker = keyof typeof ASKERS;

export function questionOf(id: string, text: string, by: Asker, to: Asker | null = by, at = AT) {
  return { id, text, by: ASKERS[by], for: to === null ? null : ASKERS[to], at };
}

export type FakeQuestion = ReturnType<typeof questionOf>;

type FakeAnswer = { id: string; text: string; by: (typeof ASKERS)[Asker]; via: 'ui' | 'mcp'; at: string };

type FakeQuestions = { open: FakeQuestion[]; answered: (FakeQuestion & { answers: FakeAnswer[] })[] };

function noQuestions(): FakeQuestions {
  return { open: [], answered: [] };
}

function noQuestion(): (FakeQuestion & { textCut: boolean }) | null {
  return null;
}

function rowQuestion(open: readonly FakeQuestion[]) {
  const oldest = [...open].sort((left, right) => left.at.localeCompare(right.at));
  const shown = oldest.find((question) => question.for?.userId === ASKERS.alice.userId) ?? oldest[0];
  return shown === undefined ? null : { ...shown, textCut: false };
}

function commentFrom(id: string, body: string, by: Asker, fields: Overrides) {
  return { ...commentOf(id, body, ASKERS[by].userId), ...fields };
}

export function asking(...open: FakeQuestion[]) {
  return {
    questions: { open: [...open].reverse(), answered: [] },
    question: rowQuestion(open),
    openQuestions: open.length,
    comments: open.map((question) =>
      commentFrom(question.id, question.text, question.by.handle, {
        kind: 'question',
        via: 'mcp',
        createdAt: question.at,
      }),
    ),
  };
}

export function answerElsewhere(
  desk: PagesDesk,
  key: string,
  questionId: string,
  answer: { by: Asker; text: string; via: 'ui' | 'mcp' },
): void {
  const ticket = desk.state.tickets.find((entry) => entry.key === key);
  const asked = ticket?.questions.open.find((question) => question.id === questionId);
  if (ticket === undefined || asked === undefined) throw new Error(`no open question ${questionId} on ${key}`);
  const open = ticket.questions.open.filter((question) => question.id !== questionId);
  const given = { id: `a-${questionId}`, text: answer.text, by: ASKERS[answer.by], via: answer.via, at: AT };
  change(desk.state, key, {
    questions: { open, answered: [{ ...asked, answers: [given] }, ...ticket.questions.answered] },
    question: rowQuestion(open),
    openQuestions: open.length,
    comments: [
      ...ticket.comments,
      commentFrom(given.id, answer.text, answer.by, { answers: questionId, via: answer.via }),
    ],
  });
}

function takeAnswer(state: PagesState, ticket: FakeTicket, questionId: string, written: Overrides): Response {
  const { open, answered } = ticket.questions;
  const asked = open.find((question) => question.id === questionId);
  const settled = answered.find((question) => question.id === questionId);
  const found = asked ?? settled;
  if (found === undefined) return reply({ error: 'question_not_found' }, 404);
  const answer = { id: String(written.id), text: String(written.body), by: ASKERS.alice, via: 'ui' as const, at: AT };
  const left = open.filter((question) => question.id !== questionId);
  const answers = [...(settled?.answers ?? []), answer];
  change(state, ticket.key, {
    comments: [...ticket.comments, written],
    questions: {
      open: left,
      answered: [{ ...found, answers }, ...answered.filter((question) => question.id !== questionId)],
    },
    question: rowQuestion(left),
    openQuestions: left.length,
  });
  return reply({ comment: written, ...(asked === undefined ? { alreadyAnswered: true } : {}) });
}

const STACK = [
  'TypeError: cannot read the voucher of the cart',
  '  at sumCart (src/cart/total.ts:41)',
  '  at next (node_modules/hono/dist/compose.js:22) [dependency]',
  '  at handleCheckout (src/http/checkout.ts:8)',
].join('\n');

export function errorTicket(number: number, statusKey = 'ready', fields: Overrides = {}): FakeTicket {
  return ticketOf(number, statusKey, 'checkout: TypeError in sumCart', {
    severity: 'S1',
    priority: 'P1',
    environments: ['production'],
    source: 'error',
    evidence: { excerpt: STACK, errorCode: 'CHECKOUT_SUM_FAILED', exceptionType: 'TypeError', traceIds: ['a1b2c3d4'] },
    occurrences: { count: 128, firstSeenAt: '2026-11-20T10:00:00.000Z', lastSeenAt: '2026-11-25T07:56:00.000Z' },
    activity: {
      days: Array.from({ length: 14 }, (_, index) => ({
        day: `2026-11-${String(12 + index).padStart(2, '0')}`,
        count: index < 8 ? 0 : (index - 7) * 4,
      })),
      versions: [
        { environment: 'production', serviceVersion: '1.2.0', count: 128, lastSeenAt: '2026-11-25T07:56:00.000Z' },
      ],
      hours: recentHours(),
    },
    analysis: {
      model: 'model-a',
      finishedAt: '2026-11-20T10:02:00.000Z',
      confidenceReason: 'One frame in every event',
    },
    triageModel: 'model-a',
    summary: 'Checkout fails for carts with a voucher.',
    suspectedRootCause: 'The voucher is read before it is loaded (src/cart/total.ts:41).',
    reproduction: 'Add a voucher to a cart and open the checkout.',
    expectedResult: 'The sum is shown with the voucher taken off.',
    confidence: 'high',
    ...fields,
  });
}

function noComments(): ReturnType<typeof commentOf>[] {
  return [];
}

function noHistory(): ReturnType<typeof changeOf>[] {
  return [];
}

function noOccurrences(): { count: number; firstSeenAt: string; lastSeenAt: string } | null {
  return null;
}

function noKey(): string | null {
  return null;
}

type Person = { id: string; handle: string };

type Peer = { key: string; title: string; status: { key: string; name: string; category: string; color: string } };

type Relations = {
  parent: Peer | null;
  subTickets: Peer[];
  openSubTicketCount: number;
  blockedBy: Peer[];
  blocks: Peer[];
};

function noAssignees(): Person[] {
  return [];
}

function noRelations(): Relations {
  return { parent: null, subTickets: [], openSubTicketCount: 0, blockedBy: [], blocks: [] };
}

export function commentOf(id: string, body: string, authorId = 'u-bob') {
  return {
    id,
    body,
    kind: 'comment',
    author: { kind: 'user', userId: authorId, handle: authorId.slice(2) },
    createdAt: AT,
    editedAt: null,
  };
}

export function changeOf(id: string, field: string, from: string | null, to: string | null, userId = 'u-bob') {
  return {
    id,
    field,
    from,
    to,
    via: 'ui',
    forced: false,
    actor: { kind: 'user', userId, handle: userId.slice(2) },
    createdAt: AT,
  };
}

export function projectOf(key: string, name: string, privacy = 'standard') {
  return {
    key,
    name,
    description: null,
    isDefault: key === 'DESK',
    repos: [],
    areaLabels: [],
    issueLabels: [],
    workRules: null,
    privacy,
    agentEnabled: true,
    agentDailyUsdCap: null,
    revision: 1,
  };
}

type Area =
  | 'board'
  | 'ticket'
  | 'history'
  | 'lifecycle'
  | 'attachments'
  | 'move'
  | 'patch'
  | 'project-move'
  | 'comment'
  | 'mute'
  | 'group'
  | 'analyse'
  | 'search'
  | 'templates'
  | 'create'
  | 'people'
  | 'relation'
  | 'candidates'
  | 'upload'
  | 'remove-file'
  | 'desk-people';

type AnalysisControlState = {
  running: boolean;
  cannotStart: { reason: string; message: string } | null;
  lastProblem: string | null;
  lastRun?: { end: string; code: string; at: string };
};

export type PagesState = {
  role: 'admin' | 'member';
  tickets: FakeTicket[];
  workflow: ReturnType<typeof workflowOf>;
  history: Record<string, ReturnType<typeof changeOf>[]>;
  confirmationRequired: boolean;
  projects: ReturnType<typeof projectOf>[] | null;
  fail: Set<Area>;
  hang: Set<Area>;
  refuse: Set<Area>;
  analysis: AnalysisControlState;
  refusal: { status: number; error: string; under?: string } | null;
  personFields: { field: string; by: string | null; via?: 'ui' | 'mcp' | 'api' }[];
  projectMove: { to: { key: string; name: string }; reason: string; recorded: string[] } | null;
  stricterProject: boolean;
  retitled?: boolean;
  releaseEnvironments: Record<string, string[]>;
  lifecycles: Record<string, unknown>;
  files: Record<string, unknown[]>;
  beside: Record<string, Overrides>;
  me: Overrides;
  people: unknown[];
  removed: Set<string>;
  ended: boolean;
  noFileStore: boolean;
  offline: Set<Area>;
  templates: unknown;
  creation: 'offline' | { status: number; body: unknown } | null;
  failUploads: Set<string>;
  refusedUploads: Record<string, string>;
  contents: Record<string, Uint8Array<ArrayBuffer>>;
  editRefusal: string | null;
  watched: boolean;
};

type Call = { method: string; path: string; body: unknown };

export type PagesDesk = {
  state: PagesState;
  calls: Call[];
  uploads: File[];
  path: () => string;
  go: (to: string) => Promise<void>;
  written: (method: string, path: string) => unknown[];
  release: () => void;
};

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const FAILED = () => reply({ error: 'internal' }, 500);
const NOT_FOUND = () => reply({ error: 'not_found' }, 404);
const REFUSED = (field: string) =>
  reply({ error: 'text_refused', fields: [{ field, rule: 'secret', hint: 'Remove the secret.' }] }, 422);

const ME = {
  id: 'u-alice',
  handle: 'alice',
  role: 'admin',
  disabled: false,
  createdAt: AT,
  via: 'session',
  expiresAt: AT,
};

const PEOPLE = [
  { id: 'u-alice', handle: 'alice' },
  { id: 'u-bob', handle: 'bob' },
];

const NAMED = [
  { id: 'u-alice', handle: 'alice', displayName: 'Alice Novak' },
  { id: 'u-bob', handle: 'bob', displayName: 'Bob Miller' },
];

function fieldsOf(body: unknown): Overrides {
  return typeof body === 'object' && body !== null ? { ...body } : {};
}

function secretField(body: unknown): string {
  const [name] = Object.entries(fieldsOf(body)).find(([, value]) => JSON.stringify(value).includes('password=')) ?? [];
  return name ?? 'title';
}

const ACTION_AREAS: Readonly<Record<string, Area>> = { mute: 'mute', group: 'group', retriage: 'analyse' };

function groupedUnder(state: PagesState, key: string) {
  return state.tickets
    .filter((entry) => entry.canonicalKey === key)
    .map((entry) => ({
      key: entry.key,
      title: entry.title,
      status: entry.status,
      count: entry.occurrences?.count ?? null,
      lastSeenAt: entry.occurrences?.lastSeenAt ?? null,
      muted: entry.muted === true,
    }));
}

function actionAnswer(state: PagesState, ticket: FakeTicket, area: Area, method: string, body: unknown): Response {
  if (state.refusal !== null) {
    const { status, ...refusal } = state.refusal;
    return reply(refusal, status);
  }
  if (area === 'mute') {
    const muted = fieldsOf(body).muted === true;
    const changed = (ticket.muted === true) !== muted;
    change(state, ticket.key, { muted });
    return reply({ ticketKey: ticket.key, muted, changed });
  }
  if (area === 'analyse') {
    const queued = !state.analysis.running;
    state.analysis = { ...state.analysis, running: true };
    return reply({ ticketKey: ticket.key, queued }, 202);
  }
  if (method === 'DELETE') {
    change(state, ticket.key, { canonicalKey: null });
    return reply({ key: ticket.key, ungrouped: true });
  }
  const under = String(fieldsOf(body).under);
  change(state, ticket.key, { canonicalKey: under });
  return reply({ key: ticket.key, under, movedKeys: [], changed: true });
}

function ticketPage(state: PagesState, ticket: FakeTicket): Response {
  const error = ticket.source === 'error';
  return reply({
    ticket,
    analysisGap: ticket.type === null ? null : 'the AI agent reads error tickets only.',
    ...(error ? { analysisControl: state.analysis } : {}),
    ...(state.personFields.length === 0 ? {} : { personFields: state.personFields }),
    grouped: groupedUnder(state, ticket.key),
    ...state.beside[ticket.key],
  });
}

function areaOf(method: string, part: string): Area {
  const action = ACTION_AREAS[part];
  if (action !== undefined) return action;
  if (part === 'assignees') return 'people';
  if (part === 'labels') return 'patch';
  if (part === 'relations') return 'relation';
  if (part === 'link-candidates') return 'candidates';
  if (part === 'attachments' && method === 'DELETE') return 'remove-file';
  if (part === 'attachments' && method === 'POST') return 'upload';
  if (part === 'status') return 'move';
  if (part === 'project-move') return 'project-move';
  if (part === 'comments') return 'comment';
  if (part === 'history') return 'history';
  if (part === 'lifecycle') return 'lifecycle';
  if (part === 'attachments') return 'attachments';
  return method === 'PATCH' ? 'patch' : 'ticket';
}

function change(state: PagesState, key: string, fields: Overrides): FakeTicket | null {
  const at = state.tickets.findIndex((ticket) => ticket.key === key);
  const found = state.tickets[at];
  if (found === undefined) return null;
  const next = { ...found, ...fields };
  state.tickets[at] = next;
  return next;
}

function refusedAction(state: PagesState): Response | null {
  if (state.refusal === null) return null;
  const { status, ...refusal } = state.refusal;
  return reply(refusal, status);
}

function selected(list: unknown): string[] | null {
  return Array.isArray(list) ? list.map((entry) => String(entry).replace(/^id:/, '')) : null;
}

function peopleAnswer(state: PagesState, ticket: FakeTicket, body: unknown): Response {
  const fields = fieldsOf(body);
  const person = (id: string) => ticket.assignees.find((found) => found.id === id) ?? { id, handle: id.slice(2) };
  const whole = selected(fields.assignees);
  const removed = selected(fields.remove) ?? [];
  const kept = ticket.assignees.filter((found) => !removed.includes(found.id));
  const added = (selected(fields.add) ?? []).filter((id) => !kept.some((found) => found.id === id));
  const assignees = whole === null ? [...kept, ...added.map(person)] : whole.map(person);
  return reply({ ticket: change(state, ticket.key, { assignees }), changed: true });
}

function labelsAnswer(state: PagesState, ticket: FakeTicket, body: unknown): Response {
  if (state.refuse.has('patch')) return REFUSED('labels');
  const fields = fieldsOf(body);
  const removed = selected(fields.remove) ?? [];
  const added = selected(fields.add) ?? [];
  const labels = [...new Set([...ticket.labels, ...added])].filter((label) => !removed.includes(label)).sort();
  return reply({ ticket: change(state, ticket.key, { labels }), changed: ['labels'] });
}

function peerOf(ticket: FakeTicket): Peer {
  return { key: ticket.key, title: ticket.title, status: ticket.status };
}

const relationsOf = (state: PagesState, key: string) =>
  state.tickets.find((ticket) => ticket.key === key)?.relations ?? noRelations();

function listed(peers: readonly Peer[], peer: Peer | null, gone: string): Peer[] {
  const others = peers.filter((found) => found.key !== gone);
  return peer === null ? others : [...others, peer];
}

function relate(state: PagesState, ticket: FakeTicket, kind: string, other: string, on: boolean): Response {
  const target = state.tickets.find((found) => found.key === other);
  if (target === undefined) return NOT_FOUND();
  const mine = relationsOf(state, ticket.key);
  if (kind === 'parent') {
    const old = mine.parent?.key;
    if (old !== undefined) {
      const held = relationsOf(state, old);
      change(state, old, { relations: { ...held, subTickets: listed(held.subTickets, null, ticket.key) } });
    }
    change(state, ticket.key, { relations: { ...mine, parent: on ? peerOf(target) : null } });
    const theirs = relationsOf(state, other);
    const subTickets = listed(theirs.subTickets, on ? peerOf(ticket) : null, ticket.key);
    change(state, other, { relations: { ...theirs, subTickets, openSubTicketCount: subTickets.length } });
    return reply({ changed: true });
  }
  change(state, ticket.key, {
    relations: { ...mine, blockedBy: listed(mine.blockedBy, on ? peerOf(target) : null, other) },
  });
  const theirs = relationsOf(state, other);
  change(state, other, {
    relations: { ...theirs, blocks: listed(theirs.blocks, on ? peerOf(ticket) : null, ticket.key) },
  });
  return reply({ changed: true });
}

function linked(state: PagesState, ticket: FakeTicket, kind: string | null): (string | null | undefined)[] {
  const relations = relationsOf(state, ticket.key);
  if (kind === 'parent') return [relations.parent?.key];
  if (kind === 'blocked_by') return relations.blockedBy.map((peer) => peer.key);
  return [ticket.canonicalKey];
}

function candidatesAnswer(state: PagesState, ticket: FakeTicket, url: URL): Response {
  const term = url.searchParams.get('text')?.toLowerCase() ?? '';
  const kind = url.searchParams.get('kind');
  const taken = new Set([ticket.key, ...linked(state, ticket, kind)]);
  const refused = state.tickets.filter((other) => other.key.toLowerCase() === term && taken.has(other.key));
  const offered = state.tickets
    .filter((other) => !taken.has(other.key) && (kind !== 'same' || other.source === 'error'))
    .filter((other) => term === '' || `${other.key} ${other.title}`.toLowerCase().includes(term));
  const candidates = [...refused, ...offered].map((other) => ({
    ...(taken.has(other.key) ? { refusal: other.key === ticket.key ? 'self' : 'listed' } : {}),
    key: other.key,
    title: other.title,
    headline: other.title,
    severity: other.severity,
    project: other.project,
    status: other.status,
    errors:
      other.occurrences === null ? null : { count: other.occurrences.count, lastSeenAt: other.occurrences.lastSeenAt },
  }));
  return reply({ candidates });
}

function moveAnswer(state: PagesState, ticket: FakeTicket, body: unknown): Response {
  const asked = fieldsOf(body);
  const target = String(asked.status);
  const allowed = state.workflow.transitions
    .filter((transition) => transition.from === ticket.status.key)
    .map((transition) => transition.to);
  if (asked.force !== true && !allowed.includes(target)) {
    return reply({ error: 'transition_not_allowed', from: ticket.status.key, to: target, allowed }, 409);
  }
  const from = ticket.status.key;
  const named = state.workflow.statuses.find((status) => status.key === target);
  const status = { ...ticket.status, key: target, name: named?.name ?? target };
  const moved = change(state, ticket.key, { status: { ...status, category: named?.category ?? status.category } });
  return reply({ ticket: moved, from });
}

function attachmentOf(file: File, at: number) {
  return {
    id: `a-${at}`,
    fileName: file.name,
    contentType: file.type,
    sizeBytes: file.size,
    createdAt: AT,
    uploadedBy: { userId: 'u-alice', handle: 'alice' },
  };
}

const TRACKED: Readonly<Record<string, Overrides>> = {
  auto: { tracked: true, by: 'default' },
  tracked: { tracked: true, by: 'override' },
  untracked: { tracked: false, by: 'override' },
};

function patched(state: PagesState, ticket: FakeTicket, body: unknown): Overrides {
  const fields = fieldsOf(body);
  if (typeof fields.releaseTracking === 'string') return { ...fields, releaseTracked: TRACKED[fields.releaseTracking] };
  const project = state.projects?.find((entry) => entry.key === fields.project);
  if (project === undefined) return fields;
  const moved = state.projectMove;
  return {
    ...fields,
    project: { ...ticket.project, key: project.key, name: project.name },
    ...(moved === null ? {} : { status: { ...ticket.status, key: moved.to.key, name: moved.to.name } }),
  };
}

function lifecycleAnswer(state: PagesState, ticket: FakeTicket): Response {
  const lifecycle = state.lifecycles[ticket.key];
  if (lifecycle !== undefined) return reply({ lifecycle });
  const names = state.releaseEnvironments[ticket.project.key];
  if (names === undefined) return reply(recordedBody('/api/tickets/DESK-11/lifecycle'));
  return reply({
    lifecycle: {
      configured: true,
      fixesHidden: true,
      fixMergedAt: AT,
      fixes: [],
      environments: names.map((name, position) => ({
        key: name.toLowerCase().replaceAll(' ', '-'),
        name,
        position,
        isClosing: position === names.length - 1,
        enabled: true,
        runningVersion: null,
        fixed: null,
        lapsed: null,
        coverage: { covered: 0, total: 1 },
        lastSeenAt: null,
      })),
    },
  });
}

function ticketAnswer(desk: PagesDesk, url: URL, method: string, body: unknown, form: FormData | null): Response {
  const { state } = desk;
  const [, , , key = '', part = '', id = ''] = url.pathname.split('/');
  const area = areaOf(method, part);
  if (state.fail.has(area) || (area === 'upload' && state.fail.has('attachments'))) return FAILED();
  const ticket = state.tickets.find((entry) => entry.key === key);
  if (ticket === undefined) return NOT_FOUND();
  if (area === 'move') return moveAnswer(state, ticket, body);
  if (area === 'mute' || area === 'group' || area === 'analyse') {
    return actionAnswer(state, ticket, area, method, body);
  }
  if (area === 'history') return reply({ history: state.history[key] ?? [] });
  if (area === 'lifecycle') return lifecycleAnswer(state, ticket);
  if (area === 'project-move') {
    const retitled = state.retitled === true;
    return reply({ move: state.projectMove, stricter: state.stricterProject, retitled });
  }
  if (area === 'remove-file') {
    state.removed.add(id);
    return reply({ removed: { id, contentType: 'image/png', sizeBytes: 1 } });
  }
  if (area === 'people') return refusedAction(state) ?? peopleAnswer(state, ticket, body);
  if (part === 'labels') return labelsAnswer(state, ticket, body);
  if (area === 'candidates') return candidatesAnswer(state, ticket, url);
  if (area === 'relation') {
    const [kind = '', other = ''] = url.pathname.split('/').slice(5).map(decodeURIComponent);
    return refusedAction(state) ?? relate(state, ticket, kind, other, method === 'PUT');
  }
  if (area === 'upload') {
    const file = form?.get('file');
    if (!(file instanceof File) || state.failUploads.has(file.name)) return FAILED();
    const refusal = state.refusedUploads[file.name];
    if (refusal !== undefined) return reply({ error: refusal }, 422);
    desk.uploads.push(file);
    return reply({ attachment: attachmentOf(file, desk.uploads.length) }, 201);
  }
  if (area === 'attachments') {
    const content = state.contents[id];
    if (content !== undefined) return new Response(content);
    return reply({
      attachments: [
        ...(state.files[key] ?? []),
        ...desk.uploads.map((entry, at) => attachmentOf(entry, at + 1)),
      ].filter((file) => !state.removed.has(String(fieldsOf(file).id))),
      limits: { maxBytes: 1_000_000, perTicket: 20 },
      confirmationRequired: state.confirmationRequired,
    });
  }
  if (area === 'comment') {
    if (method === 'PATCH' && state.editRefusal !== null) return reply({ error: state.editRefusal }, 409);
    if (state.refuse.has('comment')) return REFUSED('body');
    const written = commentOf(id === '' ? `c-${desk.calls.length}` : id, String(fieldsOf(body).body), 'u-alice');
    const comment = { ...written, createdAt: new Date().toISOString() };
    const { answers } = fieldsOf(body);
    if (typeof answers === 'string') return takeAnswer(state, ticket, answers, { ...comment, answers });
    const others = ticket.comments.filter((entry) => entry.id !== comment.id);
    change(state, key, { comments: [...others, comment] });
    return reply({ comment });
  }
  if (area === 'patch') {
    if (state.refuse.has('patch')) return REFUSED(Object.keys(fieldsOf(body))[0] ?? 'title');
    return reply({ ticket: change(state, key, patched(state, ticket, body)) });
  }
  return ticketPage(state, ticket);
}

function recordedBody(path: string): unknown {
  return Object.entries(desk.signedIn).find(([recorded]) => recorded === path)?.[1].body;
}

function listAnswer(state: PagesState, url: URL): Response {
  if (state.fail.has('board')) return FAILED();
  const term = url.searchParams.get('text')?.toLowerCase() ?? null;
  const source = url.searchParams.get('source');
  const ofSource = source === null ? state.tickets : state.tickets.filter((ticket) => ticket.source === source);
  const tickets =
    term === null
      ? ofSource
      : ofSource.filter((ticket) => ticket.title.toLowerCase().includes(term) || ticket.key.toLowerCase() === term);
  const page = { tickets, total: tickets.length, limit: Number(url.searchParams.get('limit')), offset: 0 };
  return reply(term === null ? page : { ...page, githubBodySearch: 'complete' });
}

function created(state: PagesState, body: unknown): Response {
  if (state.refuse.has('patch')) return REFUSED(secretField(body));
  const ticket = ticketOf(900 + state.tickets.length, 'backlog', String(fieldsOf(body).title));
  state.tickets.push(ticket);
  return reply({ ticket }, 201);
}

function answer(fake: PagesDesk, url: URL, method: string, body: unknown, form: FormData | null): Response {
  const { state } = fake;
  const path = url.pathname;
  if (state.ended && method !== 'GET') return reply({ error: 'unauthorized' }, 401);
  if (state.noFileStore && path.endsWith('/attachments')) return reply({ error: 'attachments_disabled' }, 404);
  if (path === '/api/me') return reply({ ...ME, role: state.role, ...state.me });
  if (path === '/api/auth/logout') return reply(null);
  if (path === '/api/workflow') return reply(state.workflow);
  if (path === '/api/me/notifications') return reply({ notifications: [], unreadCount: 0, nextCursor: null });
  if (path === '/api/me/board-views') return reply({ views: [] });
  if (path === '/api/projects' && state.projects !== null) return reply({ projects: state.projects });
  if (path === '/api/users/assignable') return reply({ users: PEOPLE });
  if (path === '/api/people') return state.fail.has('desk-people') ? FAILED() : reply({ people: state.people });
  if (path === '/api/ticket-templates' && state.fail.has('templates')) return FAILED();
  if (path === '/api/ticket-templates' && state.templates !== null) return reply(state.templates);
  if (path === '/api/tickets') {
    if (method === 'POST' && state.creation !== null && state.creation !== 'offline') {
      return reply(state.creation.body, state.creation.status);
    }
    if (method === 'POST') return created(state, body);
    return url.searchParams.get('source') === 'error' && state.fail.has('search') ? FAILED() : listAnswer(state, url);
  }
  if (path.startsWith('/api/tickets/')) return ticketAnswer(fake, url, method, body, form);
  const recorded = recordedBody(path);
  return recorded === undefined ? NOT_FOUND() : reply(recorded);
}

function hanging(state: PagesState, url: URL, method: string): boolean {
  const [, , collection = '', key, part = ''] = url.pathname.split('/');
  if (collection === 'ticket-templates') return state.hang.has('templates');
  if (collection !== 'tickets') return false;
  if (key !== undefined) return state.hang.has(areaOf(method, part));
  if (method === 'POST') return state.hang.has('create');
  const searched = url.searchParams.get('source') === 'error' && state.hang.has('search');
  return method === 'GET' && (searched || state.hang.has('board'));
}

function offline(state: PagesState, url: URL, method: string): boolean {
  const [, , collection = '', key, part = ''] = url.pathname.split('/');
  return collection === 'tickets' && key !== undefined && state.offline.has(areaOf(method, part));
}

export async function openPages(path: string, options: Partial<PagesState> = {}): Promise<PagesDesk> {
  const state: PagesState = {
    role: 'admin',
    tickets: [errorTicket(1), ticketOf(2, 'backlog', 'Write the release notes', { source: 'desk' })],
    workflow: workflowOf(),
    history: {},
    confirmationRequired: false,
    projects: null,
    fail: new Set(),
    hang: new Set(),
    refuse: new Set(),
    analysis: { running: false, cannotStart: null, lastProblem: null },
    refusal: null,
    personFields: [],
    projectMove: null,
    stricterProject: false,
    releaseEnvironments: {},
    lifecycles: {},
    files: {},
    beside: {},
    me: {},
    people: NAMED,
    removed: new Set(),
    ended: false,
    noFileStore: false,
    offline: new Set(),
    templates: null,
    creation: null,
    failUploads: new Set(),
    refusedUploads: {},
    contents: {},
    editRefusal: null,
    watched: false,
    ...options,
  };
  const router = createMemoryRouter(DESK_ROUTES, { initialEntries: [path] });
  const held: (() => void)[] = [];
  const fake: PagesDesk = {
    state,
    calls: [],
    uploads: [],
    release: () => {
      state.hang.clear();
      for (const go of held.splice(0)) go();
    },
    path: () => `${router.state.location.pathname}${router.state.location.search}`,
    go: async (to) => {
      await router.navigate(to);
    },
    written: (method, target) =>
      fake.calls.filter((call) => call.method === method && call.path === target).map((call) => call.body),
  };
  const fetch: FetchLike = async (target, init) => {
    const url = new URL(target, 'http://desk.invalid');
    const method = init.method ?? 'GET';
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    fake.calls.push({ method, path: url.pathname, body });
    const form = init.body instanceof FormData ? init.body : null;
    if (offline(state, url, method)) throw new TypeError('Failed to fetch');
    if (state.creation === 'offline' && method === 'POST' && url.pathname === '/api/tickets') {
      throw new TypeError('Failed to fetch');
    }
    if (hanging(state, url, method)) {
      return new Promise<Response>((resolve) => held.push(() => resolve(answer(fake, url, method, body, form))));
    }
    return answer(fake, url, method, body, form);
  };
  const watch = state.watched ? createSessionWatch() : null;
  const api = createApiClient({ fetch, onUnauthorized: (request) => watch?.lost(request) });
  await render(
    <ApiContext.Provider value={api}>
      <SessionWatchContext.Provider value={watch}>
        <RouterProvider router={router} />
      </SessionWatchContext.Provider>
    </ApiContext.Provider>,
  );
  return fake;
}
