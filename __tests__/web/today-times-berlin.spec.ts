import { saysTimesIn } from './zoned-times.ts';

saysTimesIn('Europe/Berlin', {
  since: 'since yesterday',
  visit: 'yesterday evening',
  midnight: '2026-12-24T23:00:00Z',
  weekAgo: '2026-12-18T23:00:00Z',
});
