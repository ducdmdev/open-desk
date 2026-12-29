import type { ActivityChange, ActivityFeed, ActivityTicket, TicketSource, Workflow } from '@web/api.ts';
import { repoLabel, reposOf } from '@web/board-model.ts';
import { epochMs } from '@web/format.ts';
import { plainWords } from '@web/markdown-model.ts';
import { firstName, list, number } from '@web/say.ts';

export type ChangeContext = {
  meId: string;
  statuses: Workflow['statuses'];
  projectName: (key: string) => string;
  environmentName: (project: string, key: string) => string;
  personName: (id: string) => string | null;
  deskName: string;
  ownRepos: (project: string) => readonly string[] | null;
};

export type ChangedTicket = { project: string; source: TicketSource; omitted: number; since: string };

type FeedFace = { name: string; kind: 'you' | 'person' | 'desk'; mark?: string };

export type ChangeLine = {
  id: string;
  who: string | null;
  face: FeedFace;
  text: string;
  quote: string | null;
  at: string;
};

export type FeedEntry = { ticket: ActivityTicket; lines: ChangeLine[]; outcome: boolean; omitted: number };

type Subject = { who: string | null; face: FeedFace };

type PullStep = { step: 'opened' | 'merged'; number: number | null };

type Pair = { key: string; added: boolean };

type Said = {
  text: string;
  outcome?: boolean;
  quote?: string;
  quoteCut?: boolean;
  status?: string;
  pull?: PullStep;
  subject?: Subject;
  pair?: Pair;
  tally?: string;
  undoes?: true;
};

type Numbered = (repo: string | null, number: number) => string;

type Words = (change: ActivityChange, ticket: ChangedTicket, context: ChangeContext, numbered: Numbered) => Said;

const QUOTE_LIMIT = 110;
const QUOTE_CUT = 104;
const COMMENT_WINDOW_MS = 2 * 3_600_000;
const SAME_STEP_MS = 10 * 60_000;

function record(value: unknown): Readonly<Record<string, unknown>> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : null;
}

function text(value: unknown, name: string): string | null {
  const held = record(value)?.[name];
  return typeof held === 'string' ? held : null;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function actorOf(change: ActivityChange, context: ChangeContext): Subject {
  const { actor, via } = change;
  if (actor.kind === 'system') return { who: 'The desk', face: { name: context.deskName, kind: 'desk' } };
  if (actor.kind === 'agent') return { who: 'The AI agent', face: { name: 'The AI agent', kind: 'desk', mark: 'AI' } };
  if (actor.kind === 'github') return { who: 'GitHub', face: { name: 'GitHub', kind: 'desk', mark: 'GH' } };
  const name = actor.name ?? (actor.userId == null ? null : context.personName(actor.userId)) ?? 'Somebody';
  const you = actor.userId === context.meId;
  const first = firstName(name);
  const own = you ? 'You' : first;
  const client = you ? 'Your AI' : `${first}'s AI`;
  return { who: via === 'mcp' ? client : own, face: { name, kind: you ? 'you' : 'person' } };
}

function authorOf(change: ActivityChange, context: ChangeContext): { own: Subject; theirs: Subject } | null {
  const author = change.pull?.author;
  if (author == null) return null;
  const name = author.person?.name ?? author.login;
  const you = author.person?.id === context.meId;
  const first = author.person === null ? author.login : firstName(author.person.name);
  const face: FeedFace = { name, kind: you ? 'you' : 'person' };
  return {
    own: { who: you ? 'You' : first, face },
    theirs: { who: you ? 'Your' : `${first}'s`, face },
  };
}

function numberOfUrl(url: string | null): number | null {
  const found = url === null ? null : /\/(?:pull|issues)\/(\d+)\b/.exec(url)?.[1];
  return found == null ? null : Number(found);
}

const addressOf = (change: ActivityChange): string | null => text(change.to, 'url') ?? text(change.from, 'url');

const repoOfUrl = (url: string | null): string | null => reposOf([url])[0] ?? null;

function pullNumber(change: ActivityChange): number | null {
  return change.pull?.number ?? numberOfUrl(addressOf(change));
}

function namedPull(change: ActivityChange, numbered: Numbered): string | null {
  const number = pullNumber(change);
  return number === null ? null : numbered(change.pull?.repo ?? repoOfUrl(addressOf(change)), number);
}

function aboutPull(
  change: ActivityChange,
  context: ChangeContext,
  numbered: Numbered,
  verb: string,
  step?: 'merged',
): Said {
  const author = authorOf(change, context);
  const named = namedPull(change, numbered);
  const outcome = step === 'merged';
  const pull = step === undefined ? {} : { pull: { step, number: pullNumber(change) } };
  if (author === null) {
    const subject = { who: null, face: actorOf(change, context).face };
    return { text: `${named ?? 'A pull request'} ${verb}`, outcome, subject, ...pull };
  }
  return { text: `${named ?? 'pull request'} ${verb}`, outcome, subject: author.theirs, ...pull };
}

const PULL_STATES: Readonly<Record<string, string>> = {
  closed: 'was closed without a merge',
  draft: 'became a draft',
};

function linkState(change: ActivityChange, _ticket: ChangedTicket, context: ChangeContext, numbered: Numbered): Said {
  const state = text(change.to, 'state');
  if (state === 'merged') return aboutPull(change, context, numbered, 'was merged', 'merged');
  if (state === 'open') {
    const reopened = text(change.from, 'state') === 'closed';
    return aboutPull(change, context, numbered, reopened ? 'was reopened' : 'is ready for review');
  }
  return aboutPull(change, context, numbered, PULL_STATES[state ?? ''] ?? 'changed');
}

function linkedPull(change: ActivityChange, context: ChangeContext, numbered: Numbered): Said {
  const number = pullNumber(change);
  const named = namedPull(change, numbered);
  if (change.actor.kind === 'user') {
    return named === null ? { text: 'linked a pull request', tally: 'pull request' } : { text: `linked ${named}` };
  }
  if (text(change.to, 'state') === 'merged') return aboutPull(change, context, numbered, 'was merged', 'merged');
  const author = authorOf(change, context);
  const pull = { step: 'opened' as const, number };
  if (author !== null || change.actor.kind !== 'github') {
    return { text: `opened ${named ?? 'a pull request'}`, subject: author?.own ?? actorOf(change, context), pull };
  }
  const subject = { who: null, face: actorOf(change, context).face };
  return { text: `${named ?? 'A pull request'} was opened`, subject, pull };
}

function link(change: ActivityChange, _ticket: ChangedTicket, context: ChangeContext, numbered: Numbered): Said {
  const linked = change.to ?? change.from;
  const kind = text(linked, 'kind');
  if (kind === 'pr') return linkedPull(change, context, numbered);
  if (kind !== 'issue') {
    const what = kind === 'commit' ? 'commit' : 'trace';
    return { text: `linked a ${what}`, tally: what };
  }
  const url = text(linked, 'url');
  const number = numberOfUrl(url);
  return number === null
    ? { text: 'linked an issue', tally: 'issue' }
    : { text: `linked issue ${numbered(repoOfUrl(url), number)}` };
}

function repoOfRef(ref: string): string | null {
  const at = ref.lastIndexOf('#');
  return at > 0 ? ref.slice(0, at) : null;
}

function fixNumbers(refs: readonly string[], numbered: Numbered): string {
  return list(refs.map((ref) => numbered(repoOfRef(ref), Number(ref.slice(ref.lastIndexOf('#') + 1)))));
}

function fixes(change: ActivityChange, _ticket: ChangedTicket, _context: ChangeContext, numbered: Numbered): Said {
  const before = record(change.from)?.live;
  const after = record(change.to)?.live;
  const dropped = { text: 'dropped the earlier fixes' };
  if (typeof after === 'number') {
    return after > (typeof before === 'number' ? before : 0) ? { text: 'recorded a fix', outcome: true } : dropped;
  }
  const added = strings(after).filter((ref) => !strings(before).includes(ref));
  if (added.length === 0) return dropped;
  const as = added.length === 1 ? 'as a fix' : 'as fixes';
  return { text: `counted ${fixNumbers(added, numbered)} ${as}`, outcome: true };
}

function fixRequired(
  change: ActivityChange,
  _ticket: ChangedTicket,
  _context: ChangeContext,
  numbered: Numbered,
): Said {
  const ref = text(change.to, 'fix');
  const required = record(change.to)?.required === true;
  if (ref === null) return { text: required ? 'counted a fix again' : 'stopped counting a fix' };
  const named = fixNumbers([ref], numbered);
  return { text: required ? `counted ${named} as a fix again` : `stopped counting ${named} as a fix` };
}

const RELATION_WORDS: Readonly<Record<string, readonly [(key: string) => string, (key: string) => string]>> = {
  'parent:outgoing': [(key) => `made it a part of ${key}`, (key) => `took it out of ${key}`],
  'parent:incoming': [(key) => `added ${key} as a part`, (key) => `removed the part ${key}`],
  'blocked_by:outgoing': [(key) => `marked it blocked by ${key}`, (key) => `removed the blocker ${key}`],
  'blocked_by:incoming': [(key) => `marked it as blocking ${key}`, (key) => `stopped it blocking ${key}`],
};

function relation(change: ActivityChange): Said {
  const added = change.to != null;
  const side = change.to ?? change.from;
  const key = text(side, 'key');
  const way = `${text(side, 'kind')}:${text(side, 'direction')}`;
  const words = RELATION_WORDS[way];
  if (key === null || words === undefined) return { text: 'changed a link to another ticket' };
  return { text: words[added ? 0 : 1](key), pair: { key: `${way}:${key}`, added } };
}

function grouping(change: ActivityChange): Said {
  const under = text(change.to, 'ticket');
  const before = text(change.from, 'ticket');
  if (under !== null) {
    const pair = before === null ? { pair: { key: `group:${under}`, added: true } } : {};
    return { text: `grouped it under ${under}`, ...pair };
  }
  const pair = before === null ? {} : { pair: { key: `group:${before}`, added: false } };
  return { text: 'took it out of its group', ...pair };
}

function statusOf(context: ChangeContext, key: unknown) {
  return context.statuses.find((status) => status.key === key);
}

function isReleaseRole(role: string | null | undefined): boolean {
  return role === 'fix_merged' || role === 'deployed' || role === 'released';
}

function statusMove(change: ActivityChange, _ticket: ChangedTicket, context: ChangeContext): Said {
  const to = statusOf(context, change.to);
  const from = statusOf(context, change.from);
  const closed = to?.category === 'done';
  const wasClosed = from?.category === 'done';
  if (wasClosed && !closed) return { text: 'opened it again' };
  const against = change.forced && change.actor.kind === 'user' ? ', against the workflow' : '';
  const name = `${to?.name ?? String(change.to)}${against}`;
  return {
    text: `moved it to ${name}`,
    status: name,
    outcome: (closed && !wasClosed) || isReleaseRole(to?.lifecycleRole),
  };
}

function nameOf(context: ChangeContext, id: string): string {
  if (id === context.meId) return 'you';
  const known = context.personName(id);
  return known === null ? 'somebody' : firstName(known);
}

function assignment(
  before: readonly string[],
  change: ActivityChange,
  context: ChangeContext,
  after: readonly string[],
) {
  const actor = change.actor.userId ?? '';
  const added = after.filter((id) => !before.includes(id));
  const removed = before.filter((id) => !after.includes(id));
  const names = (ids: readonly string[]) => list(ids.map((id) => nameOf(context, id)));
  if (added.length === 1 && added[0] === actor) {
    if (removed.length > 0) return `took it over from ${names(removed)}`;
    return before.length === 0 ? 'took the ticket' : 'took it too';
  }
  if (added.includes(actor)) return `took it with ${names(added.filter((id) => id !== actor))}`;
  if (added.length > 0) return `gave it to ${names(added)}`;
  if (removed.length === 1 && removed[0] === actor) return 'stepped back';
  if (after.length === 0 && removed.length > 1) return 'took everybody off';
  return removed.length > 0 ? `took ${names(removed)} off` : 'changed who leads it';
}

const singleId = (value: unknown): string[] => (typeof value === 'string' ? [value] : []);

function labels(change: ActivityChange): Said {
  const before = strings(change.from);
  const after = strings(change.to);
  const added = after.filter((label) => !before.includes(label));
  const removed = before.filter((label) => !after.includes(label));
  if (added.length === 1 && removed.length === 0) return { text: `added the label ${added[0]}` };
  if (removed.length === 1 && added.length === 0) return { text: `removed the label ${removed[0]}` };
  return { text: 'changed the labels' };
}

function environments(change: ActivityChange, ticket: ChangedTicket, context: ChangeContext): Said {
  const added = strings(change.to).filter((key) => !strings(change.from).includes(key));
  if (change.actor.kind !== 'system' || added.length === 0) return { text: 'changed the environments' };
  return { text: `saw it on ${list(added.map((key) => context.environmentName(ticket.project, key)))}` };
}

function level(what: string, to: unknown): Said {
  return { text: typeof to === 'string' ? `set the ${what} to ${to}` : `removed the ${what}` };
}

const fixed =
  (said: string): Words =>
  () => ({ text: said });

const guess =
  (otherwise: string): Words =>
  (change) => {
    if (change.correctsGuess !== true) return { text: otherwise };
    const said = typeof change.to === 'string' && change.to !== '' ? { quote: plainWords(change.to) } : {};
    return { text: 'corrected the AI guess', outcome: true, ...said };
  };

const TRACKING: Readonly<Record<string, string>> = {
  tracked: 'let the desk follow its release',
  untracked: 'stopped following its release',
  auto: 'left its release to the rules',
};

function quoted(change: ActivityChange): Pick<Said, 'quote' | 'quoteCut'> {
  const cut = change.textCut === true;
  return { quote: plainWords(change.text ?? '', cut), quoteCut: cut };
}

function seenIn(said: (name: string) => string): Words {
  return (change, ticket, context) => {
    const key = text(change.to, 'environment');
    return {
      text: said(key === null ? 'an environment' : context.environmentName(ticket.project, key)),
      outcome: true,
    };
  };
}

const WORDS: Readonly<Record<string, Words>> = {
  created: (change, ticket) => {
    if (change.actor.kind === 'github') return { text: 'sent the issue' };
    const fromError = change.actor.kind === 'system' && ticket.source === 'error';
    return { text: fromError ? 'filed it from an error' : 'filed the ticket' };
  },
  status: statusMove,
  status_taken_back: () => ({ text: 'took it back', undoes: true }),
  title: fixed('renamed it'),
  summary: fixed('changed the summary'),
  severity: (change) => level('severity', change.to),
  priority: (change) => level('priority', change.to),
  assigneeUserId: (change, _ticket, context) => ({
    text: assignment(singleId(change.from), change, context, singleId(change.to)),
  }),
  assignees: (change, _ticket, context) => ({
    text: assignment(strings(change.from), change, context, strings(change.to)),
  }),
  labels,
  environments,
  component: fixed('changed the component'),
  suspectedRootCause: guess('changed the cause'),
  reproduction: fixed('changed the steps to reproduce'),
  suggestedFix: guess('changed the suggested fix'),
  expectedResult: fixed('changed the expected result'),
  acceptanceCriteria: fixed('changed the acceptance criteria'),
  confidence: fixed('changed the confidence'),
  releaseTracking: (change) => ({ text: TRACKING[String(change.to)] ?? 'changed its release tracking' }),
  project: (change, _ticket, context) => ({ text: `moved it to ${context.projectName(String(change.to))}` }),
  comment: (change) => {
    if (change.actor.kind === 'agent') return { text: 'wrote a guess' };
    return { text: text(change.to, 'answers') === null ? 'wrote' : 'answered', ...quoted(change) };
  },
  question: (change) => ({ text: 'asked', ...quoted(change) }),
  comment_edited: fixed('edited a comment'),
  attachment_added: (change) => ({ text: `added ${change.fileName ?? 'a file'}` }),
  attachment_removed: (change) => ({ text: `removed ${change.fileName ?? 'a file'}` }),
  link,
  link_state: linkState,
  fixes,
  fix_required: fixRequired,
  relation,
  canonical_ticket: grouping,
  fingerprint_muted: (change) => ({ text: change.to === true ? 'muted it' : 'unmuted it' }),
  regressed_at: () => ({ text: 'saw the error come back', outcome: true }),
  release_regression: seenIn((name) => `saw the error again on ${name}`),
  environment_state: seenIn((name) => `saw the fix on ${name}`),
  release_completed: seenIn((name) => `saw the fix live in ${name}`),
};

function sameStep(left: ActivityChange, right: ActivityChange): boolean {
  return Math.abs(epochMs(left.at) - epochMs(right.at)) <= SAME_STEP_MS;
}

function deskMoveThatMatters(change: ActivityChange, context: ChangeContext): boolean {
  if (change.actor.kind !== 'system' || change.field !== 'status') return false;
  const to = statusOf(context, change.to);
  const reopens = statusOf(context, change.from)?.category === 'done';
  return reopens || to?.category === 'done' || to?.lifecycleRole === 'deployed';
}

function deskMatters(change: ActivityChange, all: readonly ActivityChange[], context: ChangeContext): boolean {
  if (change.field === 'status') return deskMoveThatMatters(change, context);
  if (change.field === 'regressed_at') return true;
  if (change.field === 'environment_state' || change.field === 'release_completed') {
    return !all.some((other) => deskMoveThatMatters(other, context) && sameStep(other, change));
  }
  if (change.field === 'release_regression') {
    return !all.some((other) => other.field === 'regressed_at' && sameStep(other, change));
  }
  return false;
}

const GITHUB_STEPS: ReadonlySet<string> = new Set(['link', 'link_state', 'created', 'comment']);
const AGENT_STEPS: ReadonlySet<string> = new Set(['comment', 'severity', 'canonical_ticket']);

function matters(change: ActivityChange, all: readonly ActivityChange[], context: ChangeContext): boolean {
  if (change.actor.kind === 'user') return true;
  if (change.actor.kind === 'github') return GITHUB_STEPS.has(change.field);
  if (change.actor.kind === 'agent') return AGENT_STEPS.has(change.field);
  return deskMatters(change, all, context);
}

function closedWithoutWhy(
  change: ActivityChange,
  all: readonly ActivityChange[],
  ticket: ChangedTicket,
  context: ChangeContext,
): boolean {
  if (change.field !== 'status' || change.via !== 'mcp' || change.actor.kind !== 'user') return false;
  if (statusOf(context, change.to)?.category !== 'done' || statusOf(context, change.from)?.category === 'done') {
    return false;
  }
  const closed = epochMs(change.at);
  if (ticket.omitted > 0 || closed - COMMENT_WINDOW_MS < epochMs(ticket.since)) return false;
  return !all.some(
    (other) =>
      (other.field === 'comment' || other.field === 'comment_edited') &&
      other.actor.userId === change.actor.userId &&
      Math.abs(epochMs(other.at) - closed) <= COMMENT_WINDOW_MS,
  );
}

export type Phrase = { change: ActivityChange; said: Said; subject: Subject };

type Draft = {
  id: string;
  by: string;
  subject: Subject;
  parts: Said[];
  quote: string | null;
  at: string;
};

function groupOf({ change }: Phrase): string {
  return `${change.actor.kind}:${change.actor.userId ?? ''}:${change.via === 'mcp'}`;
}

function cutQuote(quote: string, cut: boolean): string {
  const characters = Array.from(quote);
  if (characters.length <= QUOTE_LIMIT) return cut ? `${quote}…` : quote;
  return `${characters
    .slice(0, QUOTE_CUT)
    .join('')
    .replace(/\s+\S*$/, '')}…`;
}

function draftOf(phrase: Phrase): Draft {
  return {
    id: phrase.change.id,
    by: groupOf(phrase),
    subject: phrase.subject,
    parts: [phrase.said],
    quote: phrase.said.quote === undefined ? null : cutQuote(phrase.said.quote, phrase.said.quoteCut === true),
    at: phrase.change.at,
  };
}

function openedThenMerged(last: Draft, phrase: Phrase): Draft | null {
  const [first, ...others] = last.parts;
  const opened = first?.pull;
  const merged = phrase.said.pull;
  if (others.length > 0 || opened?.step !== 'opened' || merged?.step !== 'merged') return null;
  if (opened.number !== merged.number) return null;
  const text = phrase.said.text.replace(/was merged$/, 'was opened and merged');
  return { ...draftOf(phrase), parts: [{ ...phrase.said, text }] };
}

function joins(last: Draft, phrase: Phrase): boolean {
  if (last.by !== groupOf(phrase) || last.quote !== null || phrase.said.quote !== undefined) return false;
  return phrase.said.pull === undefined && last.parts.every((part) => part.pull === undefined);
}

function repeats(parts: readonly Said[], said: Said): boolean {
  const earlier = said.status === undefined && said.undoes !== true ? parts : parts.slice(-1);
  return earlier.some((part) => part.text === said.text);
}

function takenBack(parts: readonly Said[]): Said[] {
  const kept: Said[] = [];
  for (const part of parts) {
    const { pair } = part;
    const undone =
      pair === undefined
        ? -1
        : kept.map((other) => other.pair?.key === pair.key && other.pair.added !== pair.added).lastIndexOf(true);
    if (undone === -1) kept.push(part);
    else kept.splice(undone, 1);
  }
  return kept;
}

function counted(tally: string, total: number): string {
  return total === 1 ? `linked ${tally === 'issue' ? 'an' : 'a'} ${tally}` : `linked ${number(total)} ${tally}s`;
}

function told(said: readonly Said[]): Said[] {
  const kept: Said[] = [];
  const links = new Map<string, { at: number; total: number }>();
  for (const part of takenBack(said)) {
    const { tally } = part;
    if (tally !== undefined) {
      const known = links.get(tally);
      if (known === undefined) links.set(tally, { at: kept.push(part) - 1, total: 1 });
      else {
        known.total += 1;
        kept[known.at] = { ...part, text: counted(tally, known.total) };
      }
      continue;
    }
    if (kept.length === 0 || !repeats(kept, part)) kept.push(part);
  }
  return kept;
}

function drafted(phrases: readonly Phrase[]): Draft[] {
  const drafts: Draft[] = [];
  for (const phrase of phrases) {
    const last = drafts.at(-1);
    const merged = last === undefined ? null : openedThenMerged(last, phrase);
    if (merged !== null) {
      drafts.splice(-1, 1, merged);
      continue;
    }
    if (last === undefined || !joins(last, phrase)) {
      drafts.push(draftOf(phrase));
      continue;
    }
    last.parts.push(phrase.said);
    last.at = phrase.change.at;
  }
  return drafts;
}

function sentence(parts: readonly Said[]): string {
  const segments: { statuses: string[] | null; text: string }[] = [];
  for (const part of parts) {
    const last = segments.at(-1);
    if (part.status === undefined) segments.push({ statuses: null, text: part.text });
    else if (last?.statuses == null) segments.push({ statuses: [part.status], text: '' });
    else last.statuses.push(part.status);
  }
  return list(
    segments.map(({ statuses, text }) => (statuses === null ? text : `moved it to ${statuses.join(', then ')}`)),
  );
}

function reposIn(change: ActivityChange): string[] {
  const urls = reposOf([text(change.to, 'url'), text(change.from, 'url')]);
  const refs = [...strings(record(change.to)?.live), text(change.to, 'fix') ?? ''].flatMap(
    (ref) => repoOfRef(ref) ?? [],
  );
  return [...(change.pull == null ? [] : [change.pull.repo]), ...urls, ...refs];
}

function numberedIn(changes: readonly ActivityChange[], project: string, context: ChangeContext): Numbered {
  const own = context.ownRepos(project);
  const among = [...(own ?? []), ...changes.flatMap(reposIn)];
  const several = new Set(among.map((repo) => repo.toLowerCase())).size > 1;
  return (repo, number) => {
    if (own === null || repo === null) return `#${number}`;
    const elsewhere = own.length === 0 ? several : own.length > 1 || own[0]?.toLowerCase() !== repo.toLowerCase();
    return elsewhere ? `${repoLabel(repo, among)} #${number}` : `#${number}`;
  };
}

export function phrasesOf(changes: readonly ActivityChange[], ticket: ChangedTicket, context: ChangeContext): Phrase[] {
  const numbered = numberedIn(changes, ticket.project, context);
  return changes.map((change) => {
    const words = WORDS[change.field] ?? fixed('changed the ticket');
    const found = words(change, ticket, context, numbered);
    const said = closedWithoutWhy(change, changes, ticket, context)
      ? { ...found, status: `${found.status}, without a comment`, text: `${found.text}, without a comment` }
      : found;
    return { change, said, subject: said.subject ?? actorOf(change, context) };
  });
}

export function joinedPhrases(phrases: readonly Phrase[]): string {
  return sentence(told(phrases.map((phrase) => phrase.said)));
}

export function changeLines(
  changes: readonly ActivityChange[],
  ticket: ChangedTicket,
  context: ChangeContext,
): { lines: ChangeLine[]; outcome: boolean } {
  const phrases = phrasesOf(changes, ticket, context);
  const kept = phrases.filter((phrase) => matters(phrase.change, changes, context));
  const shown = kept.length > 0 ? kept : phrases.slice(-1);
  return {
    lines: drafted(shown).flatMap((draft) => {
      const parts = told(draft.parts);
      if (parts.length === 0) return [];
      const { id, quote, at } = draft;
      return [{ id, who: draft.subject.who, face: draft.subject.face, text: sentence(parts), quote, at }];
    }),
    outcome: phrases.some((phrase) => phrase.said.outcome === true),
  };
}

export function feedEntries(feed: ActivityFeed, context: ChangeContext): FeedEntry[] {
  return feed.tickets.flatMap((ticket) => {
    const found = changeLines(
      ticket.changes,
      { project: ticket.project.key, source: ticket.source, omitted: ticket.omitted, since: feed.since },
      context,
    );
    return found.lines.length === 0 ? [] : [{ ticket, ...found, omitted: ticket.omitted }];
  });
}

export function outcomesFirst(entries: readonly FeedEntry[]): FeedEntry[] {
  const newest = (entry: FeedEntry) => epochMs(entry.ticket.lastAt);
  return [...entries].sort(
    (left, right) => Number(right.outcome) - Number(left.outcome) || newest(right) - newest(left),
  );
}
