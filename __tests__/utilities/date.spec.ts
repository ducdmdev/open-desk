import { dateUtility } from '@desk/utilities/date.ts';
import { createScope } from '@pumped-fn/lite';
import { describe, expect, test } from 'vitest';

describe('dateUtility Date bridge', () => {
  test.concurrent('round-trips an instant through a Date at millisecond precision', async () => {
    const scope = createScope({});
    try {
      const clock = await scope.resolve(dateUtility);

      const date = clock.toDate(clock.parseIso('2026-11-13T08:00:00.123Z'));

      expect({ ms: date.getTime(), back: clock.fromDate(date).toString() }).toEqual({
        ms: 1_794_556_800_123,
        back: '2026-11-13T08:00:00.123Z',
      });
    } finally {
      void scope.dispose();
    }
  });

  test.concurrent('drops sub-millisecond precision when bridging to Date', async () => {
    const scope = createScope({});
    try {
      const clock = await scope.resolve(dateUtility);

      const date = clock.toDate(clock.parseIso('2026-11-13T08:00:00.123456789Z'));

      expect(clock.fromDate(date).toString()).toBe('2026-11-13T08:00:00.123Z');
    } finally {
      void scope.dispose();
    }
  });

  test.concurrent('builds an instant from epoch nanoseconds without rounding', async () => {
    const scope = createScope({});
    try {
      const clock = await scope.resolve(dateUtility);

      expect(clock.fromEpochNs(1_794_556_800_123_456_789n).toString()).toBe('2026-11-13T08:00:00.123456789Z');
    } finally {
      void scope.dispose();
    }
  });
});
