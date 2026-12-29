import type { RelationPeer, TicketDetail, TicketLifecycle, Workflow } from '@web/api.ts';
import { safeExternalUrl } from '@web/board-model.ts';
import { plainLines } from '@web/markdown-model.ts';
import type { NextStep } from '@web/next-step-model.ts';
import { askedOf, moreQuestions, type OpenQuestion } from '@web/question-model.ts';
import { ago, count, day, exact, firstName, lasts, list, number } from '@web/say.ts';
import { archiveTarget, isArchived, returnTarget } from '@web/status-moves.ts';
import { showsSeverity } from '@web/ticket-choices-model.ts';

const NAMED_PEOPLE = 3;

type WordKind = 'status' | 'severity' | 'priority' | 'people' | 'parent' | 'blocker';

export type Segment = { text: string; to?: string; url?: string; strong?: boolean; word?: WordKind; retry?: true };

export type Person = { id: string; handle: string; name: string };

type FactsInput = {
  ticket: TicketDetail;
  meId: string;
  people: readonly Person[] | null;
  step: NextStep | null;
  now: string;
};

const ticketPath = (key: string): string => `/tickets/${key}`;

const boardOf = (project: string): string => `/board?project=${encodeURIComponent(project)}`;

const said = (text: string): Segment => ({ text });

const word = (kind: WordKind, text: string): Segment => ({ text, strong: true, word: kind });

function joined(parts: readonly Segment[], last: string): Segment[] {
  return parts.flatMap((part, index) => {
    if (index === 0) return [part];
    return [said(index === parts.length - 1 ? last : ', '), part];
  });
}

function statusLine({ ticket }: FactsInput): Segment[] {
  const severity = showsSeverity(ticket) ? [word('severity', ticket.severity ?? 'no severity')] : [];
  const priority = ticket.priority == null ? [] : [word('priority', ticket.priority)];
  const parts = [word('status', ticket.status.name), ...severity, ...priority];
  return [...parts.flatMap((part, index) => (index === 0 ? [part] : [said(', '), part])), said('.')];
}

function nameOf(input: FactsInput, id: string, handle: string): string {
  if (id === input.meId) return 'You';
  const known = input.people?.find((person) => person.id === id)?.name;
  const locked = input.ticket.lockedOut?.find((person) => person.id === id)?.name;
  return firstName(known ?? locked ?? handle);
}

function lockedSentence(input: FactsInput): string {
  const locked = (input.ticket.lockedOut ?? [])
    .filter((person) => input.ticket.assignees.some((assignee) => assignee.id === person.id))
    .map((person) => firstName(person.name));
  if (locked.length === 0) return '';
  return ` ${list(locked)} ${locked.length === 1 ? 'is' : 'are'} locked out.`;
}

function peopleLine(input: FactsInput): Segment[] {
  const { assignees } = input.ticket;
  if (assignees.length === 0) return [word('people', 'Nobody'), said(' is on it.')];
  const mine = assignees.some((person) => person.id === input.meId);
  const ordered = [...assignees].sort(
    (left, right) => Number(right.id === input.meId) - Number(left.id === input.meId),
  );
  const all = ordered.map((person) => nameOf(input, person.id, person.handle));
  const rest = all.length - NAMED_PEOPLE + 1;
  const names = list(rest > 1 ? [...all.slice(0, NAMED_PEOPLE - 1), `${rest} more`] : all);
  const verb = assignees.length > 1 || mine ? 'are' : 'is';
  return [word('people', names), said(` ${verb} on it.${lockedSentence(input)}`)];
}

const NAMES_NOT_LOADED: Segment[] = [said('The names could not be loaded. '), { text: 'Try again', retry: true }];

function peopleLines(input: FactsInput): Segment[][] {
  if (input.people !== null) return [peopleLine(input)];
  return input.ticket.assignees.length === 0 ? [[said('Nobody is on it.')], NAMES_NOT_LOADED] : [NAMES_NOT_LOADED];
}

export function howOften(ticket: TicketDetail, now: string): string | null {
  const seen = ticket.occurrences;
  if (seen == null || seen.count === 0) return null;
  const all = `${number(seen.count)} in all.`;
  const today = ticket.errorsDay;
  if (today == null) return `${count(seen.count, 'error')} in all.`;
  if (today.now === 0) return `No error for ${lasts(seen.lastSeenAt, now)}, ${all}`;
  const recent = count(today.now, 'error');
  return today.now === seen.count ? `${recent} in 24 h.` : `${recent} in 24 h, ${all}`;
}

function movedLine({ ticket }: FactsInput): Segment[] | null {
  const { key, project } = ticket;
  if (key.startsWith(`${project.key}-`)) return null;
  return [said('In '), { text: project.name, to: boardOf(project.key), strong: true }, said('.')];
}

function keyLine(lead: string, kind: 'parent' | 'blocker', peers: readonly RelationPeer[]): Segment[] {
  const keys = peers.map((peer) => word(kind, peer.key));
  return [said(lead), ...joined(keys, ' and '), said('.')];
}

function relationLines({ ticket, step }: FactsInput): Segment[][] {
  const relations = ticket.relations;
  if (relations == null) return [];
  const done = ticket.status.category === 'done';
  const open = relations.blockedBy.filter((peer) => peer.status.category !== 'done');
  const was = relations.blockedBy.filter((peer) => peer.status.category === 'done');
  const told = step?.text.startsWith('Blocked by') === true;
  return [
    ...(relations.parent === null ? [] : [keyLine('Part of ', 'parent', [relations.parent])]),
    ...(done || told || open.length === 0 ? [] : [keyLine('Blocked by ', 'blocker', open)]),
    ...(done || was.length === 0 ? [] : [keyLine('Was blocked by ', 'blocker', was)]),
  ];
}

export function factLines(input: FactsInput): Segment[][] {
  const often = howOften(input.ticket, input.now);
  const moved = movedLine(input);
  return [
    statusLine(input),
    ...peopleLines(input),
    ...(often === null ? [] : [[said(often)]]),
    ...(moved === null ? [] : [moved]),
    ...relationLines(input),
  ];
}

export type AskedBlock = { lead: string; text: string; more: string | null };

export function askedBlock(question: OpenQuestion, open: number, meId: string): AskedBlock {
  return { lead: `${askedOf(question, meId)}:`, text: plainLines(question.text), more: moreQuestions(open) };
}

export function stepShown(step: NextStep): boolean {
  return !step.plain || step.turn === 'you' || step.turn === 'other';
}

type Pulled = TicketDetail['pullRequest'];

const NAMED = /(#\d+|\b[A-Z][A-Z0-9]{1,9}-[1-9]\d*\b)/g;

export function linkedText(text: string, pull: Pulled): Segment[] {
  const url = pull == null ? null : safeExternalUrl(pull.url);
  return text.split(NAMED).flatMap((part, index) => {
    if (part === '') return [];
    if (index % 2 === 0) return [said(part)];
    if (!part.startsWith('#')) return [{ text: part, to: ticketPath(part) }];
    return [url !== null && part === `#${pull?.number}` ? { text: part, url } : said(part)];
  });
}

export function stepSegments(step: NextStep, pull: Pulled): Segment[] {
  const segments = linkedText(step.text, pull);
  if (!step.text.startsWith('Blocked by')) return segments;
  return segments.map((segment) => (segment.to === undefined ? segment : word('blocker', segment.text)));
}

export function promptDeed(ticket: TicketDetail, step: NextStep): { main: boolean } | null {
  if (ticket.status.category === 'done' || ticket.canonicalKey != null) return null;
  return { main: step.turn === 'you' || step.turn === 'nobody' };
}

export type DeedAct = 'take' | 'unmute' | 'archive' | 'bringBack' | 'ungroup';

export type Deed =
  | { kind: 'open'; label: string; main: boolean; to?: string; url?: string }
  | { kind: 'act'; label: string; main: boolean; act: DeedAct };

const acts = (act: DeedAct, label: string): Deed => ({ kind: 'act', act, label, main: false });

function pullDeed(ticket: TicketDetail, step: NextStep, seesGithub: boolean): Deed | null {
  const pull = seesGithub ? ticket.pullRequest : null;
  const url = pull == null ? null : safeExternalUrl(pull.url);
  if (pull == null || url === null) return null;
  const review = step.turn === 'review';
  return { kind: 'open', label: `${review ? 'Review' : 'Open'} #${pull.number}`, url, main: review };
}

function free(ticket: TicketDetail, step: NextStep): boolean {
  const blockers = ticket.relations?.blockedBy.filter((peer) => peer.status.category !== 'done') ?? [];
  return step.turn === 'nobody' && ticket.assignees.length === 0 && blockers.length === 0;
}

export function secondDeeds(ticket: TicketDetail, step: NextStep, workflow: Workflow, seesGithub: boolean): Deed[] {
  const under = ticket.canonicalKey;
  if (under != null) {
    return [
      { kind: 'open', label: `Open ${under}`, to: ticketPath(under), main: false },
      acts('ungroup', 'Take it out'),
    ];
  }
  if (isArchived(workflow, ticket)) {
    return returnTarget(workflow, ticket) === null ? [] : [acts('bringBack', 'Bring back')];
  }
  const archive = archiveTarget(workflow, ticket) === null ? [] : [acts('archive', 'Archive')];
  if (ticket.muted === true) return [acts('unmute', 'Unmute'), ...archive];
  if (ticket.status.category === 'done') return archive;
  const pull = pullDeed(ticket, step, seesGithub);
  if (pull !== null) return [pull];
  return free(ticket, step) ? [acts('take', 'Take it')] : [];
}

export type Details = {
  project: { name: string; to: string };
  labels: { name: string; to: string }[];
  component: string | null;
  release: string | null;
  made: string;
  changed: string | null;
  fingerprint: string | null;
};

type DetailsInput = {
  ticket: TicketDetail;
  lifecycle: TicketLifecycle | null;
  people: readonly Person[];
  meId: string;
  seesGithub: boolean;
  now: string;
};

function lowerFirst(text: string): string {
  return `${text.charAt(0).toLowerCase()}${text.slice(1)}`;
}

function setBy({ ticket, people, meId, now }: DetailsInput): string {
  const author = ticket.releaseTrackingBy;
  if (author == null) return 'Set by hand.';
  const person = people.find((found) => found.handle === author.handle);
  const named = person === undefined ? author.handle : firstName(person.name);
  const name = person?.id === meId ? 'you' : named;
  return `Set by ${name}, ${day(author.at, now)}.`;
}

function followedSentence(input: DetailsInput, verdict: NonNullable<TicketDetail['releaseTracked']>): string {
  const note = verdict.note?.trim().replace(/\.$/, '') ?? '';
  if (verdict.tracked) {
    if (verdict.by === 'override') return `Followed until it is live. ${setBy(input)}`;
    return note === '' ? 'Followed until it is live.' : `Followed until it is live. ${note}.`;
  }
  const closes = input.ticket.status.category === 'done' ? '' : ' A merged fix closes it.';
  if (verdict.by === 'override') return `Not followed. ${setBy(input)}${closes}`;
  const why = note === '' ? 'by a rule' : lowerFirst(note);
  return `Not followed, ${why}.${closes}`;
}

function releaseSentence(input: DetailsInput): string | null {
  const { ticket, lifecycle } = input;
  const verdict = ticket.releaseTracked;
  if (verdict == null) return null;
  const done = ticket.status.category === 'done';
  if (verdict.by === 'override' || (done && !verdict.tracked)) return followedSentence(input, verdict);
  const environments = lifecycle?.environments ?? [];
  const said = done
    ? environments.some((environment) => environment.fixed != null || environment.lapsed != null)
    : environments.some((environment) => environment.enabled);
  return said ? followedSentence(input, verdict) : null;
}

function madeBy({ ticket, people, meId, seesGithub }: DetailsInput): string {
  const author = ticket.author;
  if (author == null) return ticket.createdBy;
  if (author.kind === 'system') return 'the desk';
  if (author.kind === 'agent') return 'the AI agent';
  const person = people.find(
    (found) => found.id === author.userId || (author.kind === 'github' && found.handle === author.handle),
  );
  if (author.kind === 'github' && person === undefined) {
    return seesGithub ? (author.githubLogin ?? 'somebody on GitHub') : 'somebody on GitHub';
  }
  const name = person?.name ?? author.handle ?? 'somebody';
  const you = (person?.id ?? author.userId) === meId;
  if (author.via === 'mcp') return you ? 'your AI' : `${firstName(name)}'s AI`;
  return you ? 'you' : name;
}

export function detailsOf(input: DetailsInput): Details {
  const { ticket, now } = input;
  return {
    project: { name: ticket.project.name, to: boardOf(ticket.project.key) },
    labels: ticket.labels.map((label) => ({ name: label, to: `/board?label=${encodeURIComponent(label)}` })),
    component: ticket.component?.trim() || null,
    release: releaseSentence(input),
    made: `${exact(ticket.createdAt, now)} by ${madeBy(input)}`,
    changed: ticket.updatedAt ?? null,
    fingerprint: ticket.fingerprintRef ?? null,
  };
}

type TogetherItem = { key: string; title: string; note: string };

export type TogetherList = { id: 'same' | 'parts' | 'waits'; title: string; items: TogetherItem[] };

type Errors = { count: number; lastSeenAt: string };

function noteOf(status: string, errors: Errors | null, muted: boolean, now: string): string {
  const state = muted ? 'Muted' : status;
  if (errors === null) return state;
  return `${count(errors.count, 'error')}, last ${ago(errors.lastSeenAt, now)}. ${state}`;
}

function sameFailure(ticket: TicketDetail, now: string): TogetherList[] {
  const grouped = ticket.grouped ?? [];
  if (grouped.length === 0) return [];
  const title = `${count(grouped.length, 'ticket')} ${grouped.length === 1 ? 'has' : 'have'} the same failure`;
  const items = grouped.map((entry) => {
    const errors =
      entry.count == null || entry.lastSeenAt == null ? null : { count: entry.count, lastSeenAt: entry.lastSeenAt };
    const title = titleOf(ticket, entry.key, entry.title);
    return { key: entry.key, title, note: noteOf(entry.status.name, errors, entry.muted, now) };
  });
  return [{ id: 'same', title, items }];
}

function peerItem(ticket: TicketDetail, peer: RelationPeer, now: string): TogetherItem {
  const errors = ticket.peerErrors?.find((entry) => entry.key === peer.key) ?? null;
  const title = titleOf(ticket, peer.key, peer.title);
  return { key: peer.key, title, note: noteOf(peer.status.name, errors, errors?.muted ?? false, now) };
}

function titleOf(ticket: TicketDetail, key: string, stored: string): string {
  return ticket.peerHeadlines?.find((entry) => entry.key === key)?.headline ?? stored;
}

function parts(ticket: TicketDetail, workflow: Workflow, now: string): TogetherList[] {
  const subTickets = ticket.relations?.subTickets ?? [];
  if (subTickets.length === 0) return [];
  const unfinished = subTickets.filter((peer) => {
    const role = workflow.statuses.find((status) => status.key === peer.status.key)?.lifecycleRole;
    return peer.status.category !== 'done' && role !== 'fix_merged' && role !== 'deployed';
  });
  const noun = subTickets.length === 1 ? 'part' : 'parts';
  const verb = unfinished.length === 1 ? 'is' : 'are';
  const title = `${unfinished.length} of ${subTickets.length} ${noun} ${verb} open`;
  return [{ id: 'parts', title, items: subTickets.map((peer) => peerItem(ticket, peer, now)) }];
}

function waiting(ticket: TicketDetail, now: string): TogetherList[] {
  const closed = ticket.status.category === 'done';
  const blocks = ticket.relations?.blocks ?? [];
  const waits = closed ? blocks : blocks.filter((peer) => peer.status.category !== 'done');
  if (waits.length === 0) return [];
  const wait = waits.length === 1 ? 'waits' : 'wait';
  const title = `${count(waits.length, 'ticket')} ${closed ? 'waited' : wait} for this one`;
  return [{ id: 'waits', title, items: waits.map((peer) => peerItem(ticket, peer, now)) }];
}

export function togetherLists(ticket: TicketDetail, workflow: Workflow, now: string): TogetherList[] {
  return [...sameFailure(ticket, now), ...parts(ticket, workflow, now), ...waiting(ticket, now)];
}
