import type { DateUtility } from '@desk/utilities/date.ts';
import type { Temporal } from 'temporal-polyfill';

export type MutableClock = DateUtility & { advance(ms: number): void; set(instant: Temporal.Instant): void };

export function mutableClock(base: DateUtility, start: Temporal.Instant): MutableClock {
  let current = start;
  return {
    ...base,
    now: () => current,
    nowMs: () => current.epochMilliseconds,
    nowIso: () => current.toString(),
    nowDate: () => base.toDate(current),
    advance: (ms) => {
      current = current.add({ milliseconds: ms });
    },
    set: (instant) => {
      current = instant;
    },
  };
}
