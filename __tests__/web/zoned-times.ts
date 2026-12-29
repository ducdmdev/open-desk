import { expect, test } from 'vitest';

const NOW = '2026-12-25T09:00:00.000Z';
const VISIT = '2026-12-24T22:30:00.000Z';

type ZonedWords = { since: string; visit: string; midnight: string; weekAgo: string };

export function saysTimesIn(zone: string, words: ZonedWords): void {
  test(`says yesterday and since midnight as a reader in ${zone} counts them`, async () => {
    process.env.TZ = zone;
    const [model, say] = await Promise.all([import('@web/today-model.ts'), import('@web/say.ts')]);

    expect(say.since(VISIT, NOW)).toBe(words.since);
    expect(model.spanName('visit', VISIT, NOW)).toBe(words.visit);
    expect(model.spanSince('today', NOW, zone)).toBe(words.midnight);
    expect(model.spanSince('week', NOW, zone)).toBe(words.weekAgo);
    expect(model.spanSince('visit', NOW, zone)).toBeNull();
  });
}
