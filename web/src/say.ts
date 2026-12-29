import { epochMs, formatCount } from '@web/format.ts';
import { Temporal } from 'temporal-polyfill';

const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;
const HOURS_COUNTED_AS_HOURS = 36;
const DAYS_NAMED = 7;
const COMMIT = /^[0-9a-f]{40}$/i;

export const COMMIT_SHOWN = 7;

const CLOCK = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' });
const WEEKDAY = new Intl.DateTimeFormat('en-GB', { weekday: 'long' });
const DAY = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' });
const DAY_WITH_YEAR = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

export function number(value: number): string {
  return formatCount(value);
}

export function versionSaid(version: string): string {
  return COMMIT.test(version) ? version.slice(0, COMMIT_SHOWN) : version;
}

export function glue(text: string): string {
  return text.replace(/(\d) (s|ms|min|h|d|kB|MB|GB|%|is|are|rules?)(?=\b|$)/g, '$1\u00a0$2');
}

export function count(value: number, one: string, many = `${one}s`): string {
  return `${number(value)} ${value === 1 ? one : many}`;
}

export type Shares = { one: string; many: string; both: string; all: string };

export function partOf(part: number, total: number, { one, many, both, all }: Shares): string {
  if (total === 1) return `It ${one}.`;
  if (part === total) return `${total === 2 ? both : all}.`;
  return `${count(part, one, many)}.`;
}

export function list(names: readonly string[], word: 'and' | 'or' = 'and'): string {
  if (names.length < 2) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} ${word} ${names.at(-1)}`;
}

export function besideTryAgain(reason: string): string {
  return reason.replace(/ Try again(?: in [^.]*)?\.$/, '');
}

export function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? name;
}

export function actor(name: string, via: string | null | undefined): string {
  return via === 'mcp' ? `${firstName(name)}'s AI` : name;
}

export function askAdmins(names: readonly string[]): string {
  const [first, ...rest] = names.map(firstName);
  if (first === undefined) return '';
  return rest.length > 2 ? `Ask an admin, such as ${first}.` : `Ask ${list([first, ...rest], 'or')}.`;
}

function span(minutes: number): string {
  if (minutes < MINUTES_PER_HOUR) return `${minutes} min`;
  const hours = minutes / MINUTES_PER_HOUR;
  if (hours < HOURS_COUNTED_AS_HOURS) return `${Math.round(hours)} h`;
  return `${number(Math.round(hours / HOURS_PER_DAY))} d`;
}

function minutesBetween(from: string, to: string): number {
  return Math.round((epochMs(to) - epochMs(from)) / MS_PER_MINUTE);
}

export function ago(at: string, now: string): string {
  const minutes = minutesBetween(at, now);
  return minutes < 1 ? 'just now' : `${span(minutes)} ago`;
}

export function lasts(from: string, to: string): string {
  return span(Math.max(1, minutesBetween(from, to)));
}

export function clock(at: string): string {
  return CLOCK.format(epochMs(at));
}

function dateOf(at: string): Temporal.PlainDate {
  return Temporal.Instant.from(at).toZonedDateTimeISO(Temporal.Now.timeZoneId()).toPlainDate();
}

export function day(at: string, now: string): string {
  return (dateOf(at).year === dateOf(now).year ? DAY : DAY_WITH_YEAR).format(epochMs(at));
}

export function exact(at: string, now: string): string {
  return `${day(at, now)} ${clock(at)}`;
}

export function moment(at: string, now: string): string {
  const days = dateOf(at).until(dateOf(now), { largestUnit: 'day' }).days;
  if (days <= 0) return clock(at);
  if (days === 1) return 'yesterday';
  return days < DAYS_NAMED ? WEEKDAY.format(epochMs(at)) : day(at, now);
}

export function since(at: string, now: string): string {
  return `since ${moment(at, now)}`;
}

export function daysUntil(at: string, now: string): number {
  return dateOf(now).until(dateOf(at), { largestUnit: 'day' }).days;
}

export function until(at: string, now: string): string {
  const days = daysUntil(at, now);
  if (days <= 0) return 'today';
  return days === 1 ? 'tomorrow' : `in ${number(days)} days`;
}
