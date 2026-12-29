import { pullLines } from '@web/story-pulls.ts';
import { describe, expect, test } from 'vitest';
import { evidence, fix, hoursAgo, link, NOW, pullUrl } from './story-world.ts';

const lines = (links = [link(1)], fixes = [fix(1)]) => pullLines({ history: [], links, fixes, now: NOW });

describe('the pull requests of a ticket', () => {
  test('are named with their repository once they span several', () => {
    const other = fix(2, { repo: 'acme/kiosk', url: pullUrl(2, 'acme/kiosk') });

    expect(lines([], [fix(1), fix(3)]).map((line) => line.reference)).toEqual(['#1', '#3']);
    expect(lines([], [fix(1), other]).map((line) => line.reference)).toEqual(['shop #1', 'kiosk #2']);
  });

  test('say since when a fix no longer counts, and why a person or the desk took it out', () => {
    const excluded = (reason: string, bySystem: boolean) => ({
      required: false,
      excluded: { at: hoursAgo(2), reason, bySystem },
    });
    const out = lines(
      [],
      [
        fix(1, { supersededAt: '2026-12-22T10:00:00Z' }),
        fix(2, excluded('only mentions the issue', false)),
        fix(3, excluded('unreadable', true)),
        fix(4, excluded('', false)),
      ],
    ).map((line) => line.out);

    expect(out).toEqual([
      'Does not count since 22 Dec.',
      'Does not count. Only mentions the issue.',
      'Does not count. It could not be read.',
      'Does not count.',
    ]);
  });

  test('say all the pull requests a backport covers', () => {
    const covering = fix(9, { source: 'cross_reference', covers: [3, 4] });

    expect(lines([], [covering])[0]?.found).toBe('Linked from the issue. Covers #3 and #4.');
  });

  test('never give a script for an address, and keep an unlinked one with its reason', () => {
    const [unsafe] = lines([link(5, { url: 'javascript:alert(1)' })], []);
    const [unlinked] = lines([link(6, { state: 'unlinked' })], []);

    expect(unsafe?.url).toBeNull();
    expect(unlinked?.out).toBe('Does not count. No longer linked.');
  });

  test('say how the checks and the review stand, and why they could not be read', () => {
    const read = (over: Parameters<typeof evidence>[1]) => {
      const [line] = lines([link(8, { evidence: evidence(8, over) })], []);
      return [line?.checks?.text, line?.checks?.tone, line?.review?.text, line?.review?.tone, line?.stale];
    };

    expect(
      read({
        checks: { verdict: 'pending', passed: 1, failed: 0, pending: 2 },
        reviews: { decision: 'changes_requested', approvals: 0, changesRequested: 1 },
      }),
    ).toEqual(['2 checks running', 'calm', 'Changes requested', 'warn', null]);
    expect(read({ reviews: { decision: 'approved', approvals: 1, changesRequested: 0 } })).toEqual([
      'Checks passed',
      'good',
      'Approved',
      'good',
      null,
    ]);
    expect(read({ staleSince: hoursAgo(3), staleReason: 'reviews_rate_limited' })[4]).toBe(
      'Last read 3 h ago, GitHub limits how often',
    );
    expect(read({ staleSince: hoursAgo(3), staleReason: 'checks_denied' })[4]).toBe(
      'Last read 3 h ago, the desk may not read',
    );
    const checks = { verdict: 'unknown' as const, passed: 0, failed: 0, pending: 0 };
    const reviews = { decision: 'unknown' as const, approvals: 0, changesRequested: 0 };
    expect(read({ checks, error: 'checks_denied' })).toEqual([
      undefined,
      undefined,
      'No review yet',
      'calm',
      'Checks not read, the desk may not read',
    ]);
    expect(read({ reviews, error: 'reviews_http_500' })[4]).toBe('Review not read, GitHub did not answer');
    expect(read({ checks, reviews, error: 'checks_http_404' })[4]).toBe('Checks and review not read, the read failed');
    expect(read({ checks, reviews })).toEqual(['Checks unknown', 'calm', 'Review unknown', 'calm', null]);
  });

  test('show their checks and review only while open', () => {
    const merged = link(7, { state: 'merged', evidence: null });

    expect(lines([merged], [])[0]).toMatchObject({ checks: null, review: null, closes: null, stale: null });
  });
});
