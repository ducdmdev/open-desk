import type { Ticket } from '@web/api.ts';
import { ago, count, firstName, lasts, list, number } from '@web/say.ts';

export type LatelyTicket = Pick<Ticket, 'source' | 'type' | 'createdAt' | 'occurrences' | 'errorsDay'>;

const RISING = 1.5;
const FALLING = 0.6;
const MORE_AT_ONCE = 20;

const KIND_WORDS = { bug: 'Bug', feature: 'Feature', task: 'Task' } as const;

function against(now: number, before: number): string {
  if (now === 0 || before === 0) return '';
  if (now >= before * RISING) return ', rising';
  return now <= before * FALLING ? ', falling' : '';
}

function filedAs({ source, type }: Pick<Ticket, 'source' | 'type'>): string {
  if (source === 'error') return 'Error, filed';
  if (source === 'github') return 'From GitHub,';
  return type == null ? 'Filed' : `${KIND_WORDS[type]}, filed`;
}

export function lately(ticket: LatelyTicket, now: string): string {
  const seen = ticket.occurrences;
  if (seen == null || seen.count === 0) return `${filedAs(ticket)} ${ago(ticket.createdAt, now)}.`;
  const day = ticket.errorsDay;
  if (day == null) return `${count(seen.count, 'error')} in all.`;
  if (day.now === 0) return `No error for ${lasts(seen.lastSeenAt, now)}.`;
  return `${count(day.now, 'error')} in 24 h${against(day.now, day.before)}.`;
}

export function errorsIn(now: number, before: number): string {
  return now === 0 ? 'No error in 24 h.' : `${count(now, 'error')} in 24 h${against(now, before)}.`;
}

export function yours(value: number): string {
  return value === 1 ? '1 open ticket is yours' : `${number(value)} open tickets are yours`;
}

export function needReview(value: number): string {
  return value === 1 ? '1 needs a review' : `${number(value)} need a review`;
}

export function unassigned(value: number): string {
  return value === 1 ? '1 is unassigned' : `${number(value)} are unassigned`;
}

export function withOthers(value: number): string {
  return value === 1 ? '1 is with others' : `${number(value)} are with others`;
}

export function onTheWay(value: number): string {
  return value === 1 ? '1 fix is on the way' : `${number(value)} fixes are on the way`;
}

export function changesSince(value: number, since: string): string {
  return `${count(value, 'change')} since ${since}`;
}

export function muted(value: number): string {
  return value === 1 ? '1 is muted' : `${number(value)} are muted`;
}

export const SHORT = {
  yours: (value: number) => `${number(value)} yours`,
  needReview: (value: number) => `${number(value)} to review`,
  unassigned: (value: number) => `${number(value)} unassigned`,
  withOthers: (value: number) => `${number(value)} with others`,
  onTheWay: (value: number) => `${number(value)} on the way`,
  changes: (value: number) => count(value, 'change'),
} as const;

export const SOURCES_UNKNOWN = 'The error sources are unknown.';
export const NO_SOURCE = 'No error source is connected.';
export const NO_TICKET_YET = 'New errors appear here.';
export const NOTHING_ARRIVED = 'No error has arrived yet.';
export const NO_OPEN_S1 = 'No S1 ticket is open.';

export function openS1(value: number): string {
  if (value === 0) return 'No S1 errors in 24 hours.';
  return value === 1 ? '1 S1 ticket is open.' : `${number(value)} S1 tickets are open.`;
}

export function unrated(value: number): string {
  return value === 1 ? '1 error has no severity.' : `${number(value)} errors have no severity.`;
}

export function moreOpen(value: number): { link: string; tail: string } {
  return { link: `${number(value)} more S1`, tail: `${value === 1 ? 'is' : 'are'} open.` };
}

export function failedTimes(value: number): string {
  return `failed ${count(value, 'time')} in 24 hours.`;
}

export function counted(shown: number, total: number): string {
  return `Counted in the latest ${number(shown)} of ${number(total)} tickets.`;
}

export function throughClients(value: number): string {
  return `${number(value)} through AI clients`;
}

export function showAll(value: number, one: string): string {
  return `Show all ${count(value, one)}`;
}

export function showMore(rest: number): string {
  return `Show ${number(Math.min(MORE_AT_ONCE, rest))} more`;
}

export function changedTickets(value: number): string {
  return value === 1 ? '1 ticket changed. Show it' : `${number(value)} tickets changed. Show them`;
}

const NAMED_ADMINS = 3;

function admins(names: readonly string[], word: 'and' | 'or'): string | null {
  const [first, ...rest] = names.map(firstName);
  if (first === undefined) return null;
  return rest.length >= NAMED_ADMINS ? `an admin, such as ${first}` : list([first, ...rest], word);
}

export function tellAdmins(names: readonly string[]): string {
  return `Tell ${admins(names, 'or') ?? 'an admin'}.`;
}

export function canConnect(names: readonly string[], deed = 'do that'): string {
  const who = admins(names, 'and');
  if (who === null) return `An admin can ${deed}.`;
  return `${who.startsWith('an admin') ? `A${who.slice(1)},` : who} can ${deed}.`;
}

export function s1At(value: number): string {
  return `${number(value)} at S1`;
}

export function waitingForYou(openOnEach: readonly number[]): string {
  const tickets = openOnEach.length;
  if (openOnEach.every((open) => open <= 1)) {
    return tickets === 1 ? '1 question waits for you.' : `${number(tickets)} questions wait for you.`;
  }
  return tickets === 1 ? '1 ticket waits for your answer.' : `${number(tickets)} tickets wait for your answer.`;
}

export const NOTHING_ELSE_CHANGED = 'Nothing else has changed.';

export function earlier(value: number): string {
  return `${count(value, 'earlier change')} not shown.`;
}
