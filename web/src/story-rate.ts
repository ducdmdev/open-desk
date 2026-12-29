import type { TicketActivity } from '@web/api.ts';
import { epochMs, formatCount } from '@web/format.ts';
import { versionSaid } from '@web/say.ts';
import { Temporal } from 'temporal-polyfill';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const BEFORE_MS = 3 * DAY_MS;
const CAUSE_MS = 6 * HOUR_MS;
const QUIET_PROOF_MS = 12 * HOUR_MS;
const CHART_DAYS = 14;
const LEAST_A_DAY = 3;
const WORSE = 1.6;
const BETTER = 0.5;

export type Hours = NonNullable<TicketActivity['hours']>;

export type Release = NonNullable<TicketActivity['releases']>[number];

export type RateChange = { version: string; at: string; before: number; after: number };

export type ChartDay = { day: string; count: number; release: string | null };

export type StoryChart = { days: ChartDay[]; peak: number; total: number };

function byArrival(releases: readonly Release[]): Release[] {
  return [...releases].sort((left, right) => epochMs(left.at) - epochMs(right.at));
}

export function errorsBetween(hours: Hours, from: number, to: number, now: number): number {
  const start = epochMs(hours.from);
  return hours.counts.reduce((sum, count, index) => {
    const middle = Math.min(start + index * HOUR_MS + HOUR_MS / 2, now - 1);
    return middle >= from && middle < to ? sum + count : sum;
  }, 0);
}

export function causeOf(releases: readonly Release[], first: string): Release | null {
  const at = epochMs(first);
  const near = byArrival(releases).filter((release) => {
    const since = at - epochMs(release.at);
    return since >= 0 && since <= CAUSE_MS;
  });
  return near.at(-1) ?? null;
}

const perDay = (count: number, ms: number): number => (count * DAY_MS) / Math.max(HOUR_MS, ms);

function worthSaying(before: number, after: number, lasted: number): boolean {
  if (before < LEAST_A_DAY && after < LEAST_A_DAY) return false;
  if (after > before * WORSE) return true;
  return after < before * BETTER && lasted >= QUIET_PROOF_MS;
}

export function rateChanges(hours: Hours, releases: readonly Release[], first: string, now: string): RateChange[] {
  const start = epochMs(hours.from);
  const end = epochMs(now);
  const firstAt = epochMs(first);
  const sorted = byArrival(releases);
  return sorted.flatMap((release, index) => {
    const at = epochMs(release.at);
    if (at <= firstAt + CAUSE_MS) return [];
    const earlier = Math.max(firstAt, at - BEFORE_MS, start);
    const next = sorted[index + 1];
    const until = next === undefined ? end : epochMs(next.at);
    if (earlier >= at || until <= at) return [];
    const before = perDay(errorsBetween(hours, earlier, at, end), at - earlier);
    const after = perDay(errorsBetween(hours, at, until, end), until - at);
    if (!worthSaying(before, after, until - at)) return [];
    return [{ version: release.version, at: release.at, before, after }];
  });
}

function rateWord(value: number): string {
  if (value < BETTER) return '0';
  if (value < 10) return String(Math.max(1, Math.round(value)));
  return formatCount(Math.round(value / 5) * 5);
}

export function rateTitle({ version, before, after }: RateChange): string {
  const since = `since ${versionSaid(version)}`;
  if (after < BETTER) return `Silent ${since}`;
  const change = after > before ? 'Worse' : 'Better';
  return `${change} ${since}: ${rateWord(after)} a day, ${rateWord(before)} before`;
}

export function chartOf(hours: Hours, releases: readonly Release[], now: string, timeZone: string): StoryChart | null {
  const today = Temporal.Instant.from(now).toZonedDateTimeISO(timeZone).toPlainDate();
  const end = epochMs(now);
  const sorted = byArrival(releases);
  const days = Array.from({ length: CHART_DAYS }, (_, index) => {
    const date = today.subtract({ days: CHART_DAYS - 1 - index });
    const from = date.toZonedDateTime(timeZone).epochMilliseconds;
    const to = date.add({ days: 1 }).toZonedDateTime(timeZone).epochMilliseconds;
    const arrived = sorted.filter((release) => epochMs(release.at) >= from && epochMs(release.at) < to);
    return {
      day: date.toString(),
      count: errorsBetween(hours, from, to, end),
      release: arrived.at(-1)?.version ?? null,
    };
  });
  const total = days.reduce((sum, day) => sum + day.count, 0);
  if (total === 0) return null;
  return { days, total, peak: Math.max(...days.map((day) => day.count)) };
}
