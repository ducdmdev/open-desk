import { saysTimesIn } from './zoned-times.ts';

saysTimesIn('Pacific/Auckland', {
  since: 'since 11:30',
  visit: '11:30',
  midnight: '2026-12-24T11:00:00Z',
  weekAgo: '2026-12-18T11:00:00Z',
});
