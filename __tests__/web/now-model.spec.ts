import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import type { TicketActivity, TicketDetail } from '@web/api.ts';
import { hiddenLinksLine, moreLinks, standingOf } from '@web/now-model.ts';
import { describe, expect, test } from 'vitest';
import {
  environment,
  errorTicket,
  filedTicket,
  fix,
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

const fixed = (versionName: string) => ({ version: versionName, deployedAt: hoursAgo(5), prNumber: 7 });

describe('which version runs where', () => {
  test('one row each, the closing one first, with the errors of the version that runs there', () => {
    const ticket = failing([
      version('production', '2.14.1', 138, 0.05),
      version('production', '2.14.0', 89, 50),
      version('dev', 'v2.15.0', 3, 9),
    ]);
    const cycle = lifecycle({
      environments: [environment('dev', { runningVersion: '2.15.0' }), environment('production')],
    });

    expect(rows(ticket, cycle)).toEqual([
      'Production | 2.14.1 | No fix | 138 errors, last 3 min ago',
      'Dev | 2.15.0 | No fix | 3 errors, last 9 h ago',
    ]);
  });

  test('keeps environments at one position in the order of their keys, closing ones first', () => {
    const cycle = lifecycle({
      environments: [
        environment('b', { position: 1, isClosing: false }),
        environment('a', { position: 1, isClosing: false }),
        environment('z', { position: 0, isClosing: true }),
      ],
    });

    expect(rows(errorTicket(), cycle).map((row) => row.split(' | ')[0])).toEqual(['z', 'a', 'b']);
  });

  test('says an unknown version, and no error where none came', () => {
    const cycle = lifecycle({ environments: [environment('staging', { runningVersion: null })] });

    expect(rows(failing([]), cycle)).toEqual(['Staging | Version unknown | No fix | No error']);
  });

  test('says since when an environment has the fix, and how many of several', () => {
    const cycle = lifecycle({
      fixes: [fix(1), fix(2)],
      environments: [
        environment('dev', { fixed: fixed('2.15.0'), coverage: { covered: 2, total: 2 } }),
        environment('staging', { coverage: { covered: 1, total: 2 } }),
        environment('production'),
      ],
    });

    expect(rows(errorTicket({ occurrences: null }), cycle)).toEqual([
      'Production | 2.14.1 | No fix yet',
      'Staging | 2.14.1 | 1 of 2 fixes',
      'Dev | 2.14.1 | Fixed since 2.15.0',
    ]);
  });

  test('says no fix yet while a merged fix is on its way, and came back once it did', () => {
    const merged = errorTicket({ occurrences: null, status: statusOf('fix-merged') });
    const back = failing([version('production', '2.14.1', 12, 1)], { regressedAt: hoursAgo(30) });
    const cycle = lifecycle({ environments: [environment('production')] });

    expect(rows(merged, { ...cycle, fixes: [fix(7)] })).toEqual(['Production | 2.14.1 | No fix yet']);
    expect(rows(back, cycle)).toEqual(['Production | 2.14.1 | Came back | 12 errors, last 1 h ago']);
  });

  test('says came back where the running version fails again after the fix', () => {
    const back = (errorsAgo: number) =>
      failing([version('production', '2.14.1', 29, errorsAgo)], { regressedAt: hoursAgo(30) });
    const cycle = lifecycle({ environments: [environment('production', { fixed: fixed('2.14.0') })] });

    expect(rows(back(1), cycle)).toEqual(['Production | 2.14.1 | Came back | 29 errors, last 1 h ago']);
    expect(rows(back(10), cycle)).toEqual(['Production | 2.14.1 | Fixed since 2.14.0 | 29 errors, last 10 h ago']);
  });

  test('folds the other versions, also of environments the project does not have', () => {
    const ticket = failing([version('production', '2.14.0', 89, 50), version('qa', null, 2, 100)]);
    const standing = at(ticket, lifecycle({ environments: [environment('production')] }));

    expect(standing).toMatchObject({
      kind: 'table',
      others: [
        { version: '2.14.0', environment: 'Production', count: '89 errors', last: 'last 2 d ago' },
        { version: 'Version unknown', environment: 'qa', count: '2 errors', last: 'last 4 d ago' },
      ],
    });
  });

  test('says that there are no environments, to admins with a way to add them', () => {
    const none = lifecycle({ environments: [] });

    expect(at(errorTicket(), none, true)).toEqual({
      kind: 'empty',
      say: 'No environments here. A merged fix closes the ticket.',
      canAdd: true,
      others: [],
    });
    const seen = failing([version('production', '2.14.1', 12, 1)]);
    expect(at(seen, none)).toMatchObject({ others: [{ version: '2.14.1', environment: 'production' }] });
    expect(at(errorTicket(), none)).toMatchObject({ canAdd: false });
    expect(at(errorTicket(), lifecycle({ configured: false }))).toMatchObject({
      say: 'The workflow follows no release. A merged fix closes it.',
      canAdd: false,
    });
  });

  test('has nothing to say for work without an error or a merged fix', () => {
    const work = filedTicket({ updatedAt: hoursAgo(3) });

    expect(at(work)).toEqual({ kind: 'quiet', say: 'Last changed', at: hoursAgo(3) });
    expect(at(filedTicket({ status: statusOf('closed') }))).toEqual({ kind: 'quiet', say: 'Closed', at: null });
    expect(at(work, lifecycle({ fixes: [fix(7)] })).kind).toBe('table');
  });
});

describe('the other links', () => {
  const links = [
    { id: 'l1', kind: 'issue' as const, url: 'https://github.com/acme/shop/issues/1698', number: 1698, createdAt: NOW },
    { id: 'l2', kind: 'commit' as const, url: 'https://github.com/acme/shop/commit/8c1f2ab9d0', createdAt: NOW },
    { id: 'l3', kind: 'trace' as const, url: 'https://traces.example.com/trace/abcdef1234567890', createdAt: NOW },
    link(7),
  ];

  test('name issues, commits and traces, and offer the further trace ids to copy', () => {
    const ticket = errorTicket({
      links,
      evidence: { excerpt: '', traceIds: ['first0000', 'second111'] },
    });

    expect(moreLinks(ticket)).toEqual([
      { id: 'l1', label: 'shop #1698', url: 'https://github.com/acme/shop/issues/1698', trace: null },
      { id: 'l2', label: 'acme/shop@8c1f2ab', url: 'https://github.com/acme/shop/commit/8c1f2ab9d0', trace: null },
      { id: 'l3', label: 'Trace abcdef12', url: 'https://traces.example.com/trace/abcdef1234567890', trace: null },
      { id: 'second111', label: 'Trace second11', url: null, trace: 'second111' },
    ]);
  });

  test('leave out the issue the ticket was made from, keep one an error ticket only points at', () => {
    const issue = { githubIssueUrl: 'https://github.com/acme/shop/issues/1698', links };

    expect(moreLinks(filedTicket({ ...issue, source: 'github' })).map((entry) => entry.id)).toEqual(['l2', 'l3']);
    expect(moreLinks(errorTicket(issue)).map((entry) => entry.id)).toContain('l1');
  });

  test('never give a script for an address', () => {
    const bad = errorTicket({ links: [{ id: 'x', kind: 'trace', url: 'javascript:alert(1)', createdAt: NOW }] });

    expect(moreLinks(bad)[0]).toMatchObject({ url: null });
  });

  test('count the links hidden from the reader in words', () => {
    expect(hiddenLinksLine(1)).toBe('1 GitHub link is hidden from you. An admin can change that.');
    expect(hiddenLinksLine(2)).toBe('2 GitHub links are hidden from you. An admin can change that.');
    expect(brokenVoice(hiddenLinksLine(2))).toEqual([]);
  });
});
