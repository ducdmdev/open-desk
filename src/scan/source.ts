import type { ErrorEvent } from '@desk/domain/ingest.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { textDigest } from '@desk/utilities/storable-text.ts';

export type Instant = ReturnType<DateUtility['now']>;

export type ScanWindow = { replayFrom: Instant; from: Instant; to: Instant };

export type SourcePage =
  | { status: 'page'; events: ErrorEvent[]; skipped: number; truncated: boolean; coveredUntil: Instant | null }
  | { status: 'error'; error: string };

export type SourceReader = (window: ScanWindow) => AsyncGenerator<SourcePage>;

export type ScanLimits = {
  overlapMs: number;
  backfillMs: number;
  maxCatchUpMs: number;
  seenKeysCap: number;
};

export const DEFAULT_SCAN_LIMITS: ScanLimits = {
  overlapMs: 2 * 60_000,
  backfillMs: 24 * 3_600_000,
  maxCatchUpMs: 7 * 86_400_000,
  seenKeysCap: 5_000,
};

export function floorToMillisecond(clock: DateUtility, instant: Instant): Instant {
  return clock.fromEpochNs(BigInt(instant.epochMilliseconds) * 1_000_000n);
}

export function compareOrdered<T extends string | bigint | number>(a: T, b: T): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => compareOrdered(a, b))
        .map(([key, nested]) => [key, canonical(nested)]),
    );
  }
  return value;
}

export function rawDigest(value: unknown): string {
  return textDigest(JSON.stringify(canonical(value)));
}
