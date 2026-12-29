import { brokenVoice as broken } from '@tests/fixtures/voice-rules.ts';
import * as words from '@web/today-words.ts';
import { describe, expect, test } from 'vitest';

const NOW = '2026-12-25T12:00:00.000Z';
const hoursAgo = (hours: number) => new Date(Date.parse(NOW) - hours * 3_600_000).toISOString();

const seen = (count: number, lastHoursAgo: number) => ({
  count,
  firstSeenAt: hoursAgo(100),
  lastSeenAt: hoursAgo(lastHoursAgo),
});

const LATELY: readonly words.LatelyTicket[] = [
  { source: 'error', type: null, createdAt: hoursAgo(5), occurrences: null, errorsDay: null },
  { source: 'desk', type: 'bug', createdAt: hoursAgo(48), occurrences: null, errorsDay: null },
  { source: 'desk', type: 'feature', createdAt: hoursAgo(48), occurrences: null, errorsDay: null },
  { source: 'desk', type: 'task', createdAt: hoursAgo(48), occurrences: null, errorsDay: null },
  { source: 'desk', type: null, createdAt: hoursAgo(48), occurrences: null, errorsDay: null },
  { source: 'github', type: null, createdAt: hoursAgo(48), occurrences: null, errorsDay: null },
  { source: 'error', type: null, createdAt: hoursAgo(90), occurrences: seen(9, 26), errorsDay: { now: 0, before: 9 } },
  { source: 'error', type: null, createdAt: hoursAgo(90), occurrences: seen(90, 1), errorsDay: { now: 7, before: 20 } },
  { source: 'error', type: null, createdAt: hoursAgo(90), occurrences: seen(90, 1), errorsDay: { now: 30, before: 5 } },
  { source: 'error', type: null, createdAt: hoursAgo(90), occurrences: seen(1, 1), errorsDay: { now: 1, before: 0 } },
  { source: 'error', type: null, createdAt: hoursAgo(90), occurrences: seen(1204, 1), errorsDay: null },
];

const ADMINS = [[], ['Farah Khan'], ['Alice Novak', 'Farah Khan'], ['Alice', 'Farah', 'Emil', 'Dana']];

const SAMPLES: Record<string, () => string[]> = {
  lately: () => LATELY.map((ticket) => words.lately(ticket, NOW)),
  errorsIn: () => [words.errorsIn(0, 4), words.errorsIn(1, 0), words.errorsIn(1204, 4000)],
  yours: () => [words.yours(1), words.yours(5)],
  needReview: () => [words.needReview(1), words.needReview(2)],
  unassigned: () => [words.unassigned(1), words.unassigned(3)],
  withOthers: () => [words.withOthers(1), words.withOthers(9)],
  onTheWay: () => [words.onTheWay(1), words.onTheWay(4)],
  changesSince: () => [words.changesSince(1, 'yesterday'), words.changesSince(23, 'yesterday')],
  muted: () => [words.muted(1), words.muted(3)],
  openS1: () => [words.openS1(0), words.openS1(1), words.openS1(2)],
  unrated: () => [words.unrated(1), words.unrated(2)],
  moreOpen: () => [1, 2].map((value) => Object.values(words.moreOpen(value)).join(' ')),
  failedTimes: () => [words.failedTimes(1), words.failedTimes(138)],
  counted: () => [words.counted(2000, 2431)],
  throughClients: () => [words.throughClients(9)],
  showAll: () => [words.showAll(14, 'ticket')],
  showMore: () => [words.showMore(3), words.showMore(40)],
  changedTickets: () => [words.changedTickets(1), words.changedTickets(3)],
  earlier: () => [words.earlier(1), words.earlier(5)],
  tellAdmins: () => ADMINS.map((names) => words.tellAdmins(names)),
  canConnect: () => ADMINS.map((names) => words.canConnect(names)),
  s1At: () => [words.s1At(1), words.s1At(2)],
  waitingForYou: () => [
    words.waitingForYou([1]),
    words.waitingForYou([1, 0, 1]),
    words.waitingForYou([2]),
    words.waitingForYou([1, 3]),
  ],
};

describe('the sentences of Today', () => {
  test('every sentence function has samples here', () => {
    const functions = Object.entries(words)
      .filter(([, value]) => typeof value === 'function')
      .map(([name]) => name);

    expect(functions.sort()).toEqual(Object.keys(SAMPLES).sort());
  });

  test('every sample keeps the rules of the voice', () => {
    const short = Object.values(words.SHORT).flatMap((say) => [say(1), say(5)]);
    const samples = [...Object.values(SAMPLES).flatMap((sample) => sample()), ...short];

    expect(samples.flatMap(broken)).toEqual([]);
  });

  test('say what a ticket did lately', () => {
    expect(SAMPLES.lately?.()).toEqual([
      'Error, filed 5 h ago.',
      'Bug, filed 2 d ago.',
      'Feature, filed 2 d ago.',
      'Task, filed 2 d ago.',
      'Filed 2 d ago.',
      'From GitHub, 2 d ago.',
      'No error for 26 h.',
      '7 errors in 24 h, falling.',
      '30 errors in 24 h, rising.',
      '1 error in 24 h.',
      '1,204 errors in all.',
    ]);
  });

  test('say whom to tell, by first names', () => {
    expect(SAMPLES.tellAdmins?.()).toEqual([
      'Tell an admin.',
      'Tell Farah.',
      'Tell Alice or Farah.',
      'Tell an admin, such as Alice.',
    ]);
    expect(SAMPLES.canConnect?.()).toEqual([
      'An admin can do that.',
      'Farah can do that.',
      'Alice and Farah can do that.',
      'An admin, such as Alice, can do that.',
    ]);
  });

  test('count the questions only where the list can tell, else the tickets', () => {
    expect(SAMPLES.waitingForYou?.()).toEqual([
      '1 question waits for you.',
      '3 questions wait for you.',
      '1 ticket waits for your answer.',
      '2 tickets wait for your answer.',
    ]);
  });

  test('name the queues as the panel shows them, short ones for a phone', () => {
    expect([words.yours(1), words.yours(5)]).toEqual(['1 open ticket is yours', '5 open tickets are yours']);
    expect(words.SHORT.yours(5)).toBe('5 yours');
    expect(words.SHORT.needReview(2)).toBe('2 to review');
    expect(words.SHORT.unassigned(3)).toBe('3 unassigned');
    expect(words.SHORT.withOthers(9)).toBe('9 with others');
    expect(words.SHORT.onTheWay(4)).toBe('4 on the way');
    expect(words.SHORT.changes(23)).toBe('23 changes');
    expect(words.SHORT.changes(1)).toBe('1 change');
    expect(words.onTheWay(1)).toBe('1 fix is on the way');
    expect(words.changesSince(23, 'yesterday')).toBe('23 changes since yesterday');
  });
});
