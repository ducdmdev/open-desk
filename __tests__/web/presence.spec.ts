import { AWAY_AFTER_MS, createPresence } from '@web/presence.ts';
import { describe, expect, test } from 'vitest';

describe('whether a person is at the page', () => {
  test('is so from the start and after every touch, for 5 minutes', () => {
    let now = 1_000;
    const presence = createPresence(() => now);
    const states: boolean[] = [];

    states.push(presence.away());
    now += AWAY_AFTER_MS - 1;
    states.push(presence.away());
    now += 1;
    states.push(presence.away());
    presence.touched();
    states.push(presence.away());
    now += AWAY_AFTER_MS;
    states.push(presence.away());

    expect(states).toEqual([false, false, true, false, true]);
    expect(AWAY_AFTER_MS).toBe(5 * 60_000);
  });
});
