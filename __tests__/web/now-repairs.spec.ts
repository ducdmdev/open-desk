import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import type { TicketActivity, TicketDetail } from '@web/api.ts';
import { moreLinks, standingOf } from '@web/now-model.ts';
import { describe, expect, test } from 'vitest';
import {
  environment,
  errorTicket,
  filedTicket,
  hoursAgo,
  lifecycle,
  link,
  NOW,
  statusOf,
  WORKFLOW,
} from './story-world.ts';

type Version = TicketActivity['versions'][number];

const version = (env: string, serviceVersion: string | null, count: number, ago: number): Version => ({
  environment: env,
  serviceVersion,
  count,
  lastSeenAt: hoursAgo(ago),
});

const failing = (versions: Version[], over: Partial<TicketDetail> = {}) =>
  errorTicket({ activity: { days: [], versions }, ...over });

const at = (ticket: TicketDetail, cycle = lifecycle(), admin = false) =>
  standingOf({ ticket, lifecycle: cycle, workflow: WORKFLOW, now: NOW, admin });

function rows(ticket: TicketDetail, cycle = lifecycle()) {
  const standing = at(ticket, cycle);
  if (standing.kind !== 'table') throw new Error(standing.kind);
  return standing.rows.map((row) => [row.name, row.version, row.fix, row.errors].filter(Boolean).join(' | '));
}

const off = (key: string) => environment(key, { enabled: false });

describe('switched off environments', () => {
  test('say that release tracking is paused, with the way to them for an admin', () => {
    const paused = lifecycle({ environments: [off('dev'), off('production')] });

    expect(at(errorTicket(), paused, true)).toMatchObject({
      kind: 'empty',
      say: 'Release tracking is paused.',
      canAdd: true,
      paused: true,
    });
    expect(at(errorTicket(), paused)).toMatchObject({ say: 'Release tracking is paused.', canAdd: false });
  });

  test('say no environments only when there is none', () => {
    expect(at(errorTicket(), lifecycle({ environments: [] }))).toMatchObject({
      say: 'No environments here. A merged fix closes the ticket.',
    });
  });

  test('stay out of the table', () => {
    const cycle = lifecycle({ environments: [off('dev'), environment('production')] });

    expect(rows(errorTicket(), cycle).map((row) => row.split(' | ')[0])).toEqual(['Production']);
  });
});

describe('errors from an environment that is no release environment', () => {
  const ticket = failing([version('production', '2.14.1', 4, 1), version('qa', '2.15.0', 2, 3)]);
  const cycle = lifecycle({ environments: [environment('production')] });

  test('have a row of their own, not followed, with the name as it came', () => {
    expect(rows(ticket, cycle)).toEqual([
      'Production | 2.14.1 | No fix | 4 errors, last 1 h ago',
      'qa | Not followed | 2 errors, last 3 h ago',
    ]);
  });

  test('keep their versions among the other versions', () => {
    expect(at(ticket, cycle)).toMatchObject({ others: [{ version: '2.15.0', environment: 'qa' }] });
  });
});

describe('a closed ticket whose release is not followed', () => {
  const unfollowed = { tracked: false, by: 'override' } as const;
  const closed = (versions: Version[]) => failing(versions, { status: statusOf('closed'), releaseTracked: unfollowed });

  test('says only where its errors are seen', () => {
    const ticket = closed([version('production', '2.14.0', 7, 30), version('qa', null, 1, 2)]);

    expect(rows(ticket)).toEqual(['Production | 7 errors, last 30 h ago', 'qa | 1 error, last 2 h ago']);
  });

  test('has no table when no error is seen', () => {
    expect(at(closed([]))).toEqual({ kind: 'quiet', say: 'Closed', at: null });
    expect(at(filedTicket({ status: statusOf('closed'), releaseTracked: unfollowed }), lifecycle())).toEqual({
      kind: 'quiet',
      say: 'Closed',
      at: null,
    });
  });
});

describe('the time of the last error', () => {
  test('is kept for its exact words', () => {
    const standing = at(failing([version('production', '2.14.1', 3, 0.35)]), lifecycle());
    const row = standing.kind === 'table' ? standing.rows.find((found) => found.key === 'production') : undefined;

    expect(row?.lastAt).toBe(hoursAgo(0.35));
  });
});

describe('a GitHub issue among the other links', () => {
  const issue = (repo: string, number: number) =>
    link(number, { kind: 'issue', url: `https://github.com/${repo}/issues/${number}` });
  const kiosk = { key: 'KIOSK', name: 'Store kiosk' };

  test('carries the name of its repository, never of the project', () => {
    const ticket = errorTicket({ project: kiosk, links: [issue('acme/shop', 1705)] });

    expect(moreLinks(ticket).map((found) => found.label)).toEqual(['shop #1705']);
  });

  test('carries the owner where two owners would read alike', () => {
    const ticket = errorTicket({
      project: kiosk,
      links: [issue('acme/shop', 1705), link(12, { url: 'https://github.com/other/shop/pull/12' })],
    });

    expect(moreLinks(ticket).map((found) => found.label)).toEqual(['acme/shop #1705']);
  });
});

describe('an environment whose errors are of another version than the one that runs', () => {
  const production = lifecycle({ environments: [environment('production')] });
  const totals = (count: number) => [{ environment: 'production', count }];
  const counted = (versions: Version[], count: number) =>
    errorTicket({ activity: { days: [], versions, environmentTotals: totals(count) } });

  test('says none with the running version, and which version the errors have', () => {
    const ticket = counted([version('production', '1.8.3', 17, 3)], 17);

    expect(rows(ticket, production)).toEqual(['Production | 2.14.1 | No fix | None with 2.14.1, 17 with 1.8.3']);
  });

  test('names a whole commit by its first 7 characters, running and seen', () => {
    const commit = '4f9c2a7d1e8b3c6f5a0d9e2b7c4a1f8e6d3b5c9a';
    const seen = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    const cycle = lifecycle({ environments: [environment('production', { runningVersion: commit })] });
    const ticket = counted([version('production', seen, 17, 3)], 17);

    expect(rows(ticket, cycle)).toEqual([`Production | ${commit} | No fix | None with 4f9c2a7, 17 with a1b2c3d`]);
    const live = environment('production', { fixed: { version: commit, deployedAt: hoursAgo(5), prNumber: 7 } });
    expect(rows(errorTicket({ occurrences: null }), lifecycle({ environments: [live] }))).toEqual([
      'Production | 2.14.1 | Fixed since 4f9c2a7',
    ]);
  });

  test.each([
    ['several other versions', [version('production', '1.8.3', 10, 3), version('production', '1.8.2', 7, 30)], 17],
    ['more than the list names', [version('production', '1.8.3', 10, 3)], 17],
  ])('says other versions for %s', (_what, versions, count) => {
    expect(rows(counted(versions, count), production)).toEqual([
      'Production | 2.14.1 | No fix | None with 2.14.1, 17 with other versions',
    ]);
  });

  test('says an unknown version, and no error only where none came', () => {
    expect(rows(counted([version('production', null, 2, 3)], 2), production)).toEqual([
      'Production | 2.14.1 | No fix | None with 2.14.1, 2 without a version',
    ]);
    expect(rows(counted([version('staging', '1.8.3', 2, 3)], 0), production)).toEqual([
      'Production | 2.14.1 | No fix | No error',
      'staging | Not followed | 2 errors, last 3 h ago',
    ]);
  });

  test('says that errors came where the list names no version of that environment', () => {
    const cut = counted([version('staging', '1.8.3', 2, 3)], 4);

    expect(rows(cut, production)[0]).toBe('Production | 2.14.1 | No fix | None with 2.14.1, 4 with other versions');
  });

  test('speaks as the desk does', () => {
    const [row] = rows(counted([version('production', '1.8.3', 17, 3)], 17), production);

    expect(brokenVoice(row?.split(' | ').at(-1) ?? '')).toEqual([]);
  });
});
