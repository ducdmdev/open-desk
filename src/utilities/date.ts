import { atom } from '@pumped-fn/lite';
import { Temporal } from 'temporal-polyfill';

export type DateUtility = {
  now(): Temporal.Instant;
  nowMs(): number;
  nowIso(): string;
  nowDate(): Date;
  parseIso(value: string): Temporal.Instant;
  toDate(instant: Temporal.Instant): Date;
  fromDate(date: Date): Temporal.Instant;
  fromEpochNs(epochNanoseconds: bigint): Temporal.Instant;
};

export const dateUtility = atom({
  factory: (): DateUtility => ({
    now: () => Temporal.Now.instant(),
    nowMs: () => Temporal.Now.instant().epochMilliseconds,
    nowIso: () => Temporal.Now.instant().toString(),
    nowDate: () => new Date(Temporal.Now.instant().epochMilliseconds),
    parseIso: (value) => Temporal.Instant.from(value),
    toDate: (instant) => new Date(instant.epochMilliseconds),
    fromDate: (date) => Temporal.Instant.fromEpochMilliseconds(date.getTime()),
    fromEpochNs: (epochNanoseconds) => Temporal.Instant.fromEpochNanoseconds(epochNanoseconds),
  }),
});
