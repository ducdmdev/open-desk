import type { ProjectView, PullEvidence, Ticket, Workflow } from '@web/api.ts';
import {
  applyMovedTicket,
  type BoardTickets,
  bodySearchNotice,
  describeApiError,
  isArchiveStatus,
  linkLabel,
  projectList,
  replaceTicket,
  rootCauseSegments,
  safeExternalUrl,
  statusOptions,
} from '@web/board-model.ts';
import { describe, expect, test } from 'vitest';

function status(key: string, name: string, position: number) {
  return {
    id: `s-${key}`,
    key,
    name,
    position,
    category: key === 'closed' ? ('done' as const) : ('open' as const),
    color: '#64748b',
    isInitial: key === 'backlog',
    isTerminal: key === 'closed',
  };
}

const WORKFLOW: Workflow = {
  statuses: [status('closed', 'Closed', 2), status('backlog', 'Backlog', 0), status('in-progress', 'In progress', 1)],
  transitions: [
    { id: 'a', from: 'backlog', to: 'in-progress', name: 'Start' },
    { id: 'b', from: 'backlog', to: 'closed', name: 'Close' },
    { id: 'c', from: 'in-progress', to: 'closed', name: 'Close' },
  ],
  revision: 'rev-1',
};

function ticket(key: string, statusKey: string, title = `title ${key}`): Ticket {
  const found = WORKFLOW.statuses.find((entry) => entry.key === statusKey);
  return {
    id: key,
    key,
    number: Number(key.slice(4)),
    title,
    status: { key: statusKey, name: found?.name ?? statusKey, category: 'open', color: '#64748b' },
    project: { key: 'shop', name: 'Shop' },
    severity: null,
    priority: null,
    assignee: null,
    assignees: [],
    summary: null,
    environments: [],
    evidence: null,
    suspectedRootCause: null,
    component: null,
    reproduction: null,
    suggestedFix: null,
    expectedResult: null,
    confidence: null,
    triageModel: null,
    fingerprintId: null,
    labels: [],
    regressedAt: null,
    githubIssueNumber: null,
    githubIssueUrl: null,
    source: 'error',
    githubRepo: null,
    githubLabels: [],
    closedAt: null,
    createdAt: '2026-11-13T08:00:00.000Z',
    createdBy: 'user:u1',
    updatedAt: '2026-11-13T08:00:00.000Z',
    updatedBy: 'user:u1',
  };
}

const LIFECYCLE = {
  environments: [
    { key: 'dev', name: 'Dev', fixed: true },
    { key: 'staging', name: 'Staging', fixed: false },
  ],
};

describe('board model', () => {
  test.concurrent('replaces a ticket by key and keeps the order', () => {
    const moved = ticket('DESK-2', 'closed');

    const result = replaceTicket([ticket('DESK-1', 'backlog'), ticket('DESK-2', 'backlog')], moved);

    expect(result.map((entry) => [entry.key, entry.status.key])).toEqual([
      ['DESK-1', 'backlog'],
      ['DESK-2', 'closed'],
    ]);
  });

  test.concurrent('a moved ticket keeps the lifecycle the move answer does not carry', () => {
    const before = { ...ticket('DESK-2', 'backlog'), lifecycle: LIFECYCLE };

    const result = replaceTicket([before], ticket('DESK-2', 'closed'));

    expect(result[0]?.status.key).toBe('closed');
    expect(result[0]?.lifecycle).toEqual(LIFECYCLE);
  });

  test.concurrent('a lifecycle the server sends, even an empty one, replaces the old one', () => {
    const before = { ...ticket('DESK-2', 'backlog'), lifecycle: LIFECYCLE };

    expect(replaceTicket([before], { ...ticket('DESK-2', 'closed'), lifecycle: null })[0]?.lifecycle).toBeNull();
    expect(
      replaceTicket([before], { ...ticket('DESK-2', 'closed'), lifecycle: { environments: [] } })[0]?.lifecycle,
    ).toEqual({ environments: [] });
  });
  test.concurrent('a move answer alone moves the ticket and rewrites its lifecycle', () => {
    const before = { ...ticket('DESK-2', 'in-progress'), lifecycle: LIFECYCLE };
    const others = [ticket('DESK-1', 'in-progress'), before];
    const answer = {
      ...ticket('DESK-2', 'closed'),
      lifecycle: { environments: [{ key: 'dev', name: 'Dev', fixed: true }] },
    };

    const after = replaceTicket(others, answer);

    expect(after.map((entry) => [entry.key, entry.status.key])).toEqual([
      ['DESK-1', 'in-progress'],
      ['DESK-2', 'closed'],
    ]);
    expect(after[1]?.lifecycle).toEqual(answer.lifecycle);
  });

  test.concurrent('a move back that cleared the fixes empties the lifecycle', () => {
    const before = { ...ticket('DESK-2', 'closed'), lifecycle: LIFECYCLE };

    const [after] = replaceTicket([before], { ...ticket('DESK-2', 'in-progress'), lifecycle: null });

    expect(after?.status.key).toBe('in-progress');
    expect(after?.lifecycle).toBeNull();
  });

  test.concurrent('a move answer keeps what only the list reads of a ticket', () => {
    const facts = {
      headline: 'The basket could not be read',
      titleBy: 'desk' as const,
      errorsDay: { now: 138, before: 2 },
      blockedBy: ['DESK-9'],
      openQuestions: 1,
    };
    const before = { ...ticket('DESK-2', 'backlog'), ...facts };

    const [after] = replaceTicket([before], ticket('DESK-2', 'in-progress'));

    expect(after).toMatchObject({ ...facts, status: { key: 'in-progress' } });
  });

  test.concurrent('status options list every status in order and mark which ones the workflow allows', () => {
    expect(statusOptions(WORKFLOW, 'backlog')).toEqual([
      { key: 'backlog', name: 'Backlog', color: '#64748b', current: true, allowed: false },
      { key: 'in-progress', name: 'In progress', color: '#64748b', current: false, allowed: true },
      { key: 'closed', name: 'Closed', color: '#64748b', current: false, allowed: true },
    ]);
  });

  test.concurrent('root cause text renders path:line citations as code segments', () => {
    expect(rootCauseSegments('Null in apps/backend/flows/login.ts:42 when refresh.')).toEqual([
      { kind: 'text', value: 'Null in ' },
      { kind: 'code', value: 'apps/backend/flows/login.ts:42' },
      { kind: 'text', value: ' when refresh.' },
    ]);
  });

  test.concurrent(
    'a pull request or issue link reads as the repository name and #n, with the owner where two read alike',
    () => {
      const url = 'https://github.com/acme/shop/pull/812';

      expect(linkLabel({ url, number: 812 })).toBe('shop #812');
      expect(linkLabel({ url, number: 812 }, ['acme/shop', 'acme/kiosk'])).toBe('shop #812');
      expect(linkLabel({ url, number: 812 }, ['Other/Shop'])).toBe('acme/shop #812');
      expect(linkLabel({ url: 'https://github.com/acme/kiosk/issues/88', number: 88 })).toBe('kiosk #88');
      expect(linkLabel({ url: 'https://github.com/acme/shop/commit/0a1b2c3', number: null })).toBe(
        'https://github.com/acme/shop/commit/0a1b2c3',
      );
      expect(linkLabel({ url: 'https://example.com/pr/5', number: 5 })).toBe('#5');
      expect(linkLabel({ url: 'https://example.com/pr/5', number: null })).toBe('https://example.com/pr/5');
    },
  );

  test.concurrent('a refused project has its own message', () => {
    expect(describeApiError({ kind: 'request_failed', status: 400, code: 'unknown_project' })).toBe(
      'That project is gone. Reload the page.',
    );
  });

  test.concurrent('only http(s) links are rendered as hrefs', () => {
    expect(safeExternalUrl('https://github.com/acme/shop/pull/1')).toBe('https://github.com/acme/shop/pull/1');
    expect(safeExternalUrl('javascript:alert(1)')).toBeNull();
    expect(safeExternalUrl('not a url')).toBeNull();
    expect(safeExternalUrl(null)).toBeNull();
  });

  test.concurrent.each([
    ['comment_has_reply', 409, 'Somebody has answered, so your comment stays.'],
    ['not_comment_author', 403, 'Only its author can edit a comment.'],
    ['comment_not_found', 404, 'This comment is gone. Reload the page.'],
  ])('the refusal %s of a comment edit has its own message', (code, status, message) => {
    expect(describeApiError({ kind: 'request_failed', status, code })).toBe(message);
  });

  test.concurrent.each([
    [500, 'internal_error', 'The desk made a mistake. Try again.'],
    [502, 'unknown_error', 'The desk made a mistake. Try again.'],
    [500, 'toString', 'The desk made a mistake. Try again.'],
    [429, 'rate_limited', 'Too many requests. Wait a moment.'],
    [409, 'constructor', 'The desk refused this.'],
    [404, 'something_new', 'The desk refused this.'],
  ])('a %i the page has no words for shows no code, but %s says "%s"', (status, code, message) => {
    expect(describeApiError({ kind: 'request_failed', status, code })).toBe(message);
  });
});

const KIOSK = { key: 'kiosk', name: 'Kiosk app' };

function projectView(key: string, name: string, isDefault = false): ProjectView {
  const agent = { agentEnabled: true, agentDailyUsdCap: null };
  return {
    key,
    name,
    isDefault,
    repos: [],
    areaLabels: [],
    issueLabels: [],
    privacy: 'standard',
    ...agent,
    revision: 1,
  };
}

const ALICE = { id: 'u-alice', handle: 'alice' };
const BOB = { id: 'u-bob', handle: 'bob' };
const CAROL = { id: 'u-carol', handle: 'carol' };

function card(key: string, statusKey: string, fields: Partial<Ticket>): Ticket {
  return { ...ticket(key, statusKey), source: 'desk', project: KIOSK, ...fields };
}

function deskAuthor(person: { id: string; handle: string }): Ticket['author'] {
  return { kind: 'user', userId: person.id, handle: person.handle, githubLogin: null };
}

function issueAuthor(userId: string | null, handle: string | null, githubLogin: string): Ticket['author'] {
  return { kind: 'github', userId, handle, githubLogin };
}

describe('the author of a moved ticket', () => {
  test.concurrent.each([
    { change: 'another login', author: issueAuthor(null, ALICE.handle, 'other-login') },
    { change: 'no desk person behind the login', author: issueAuthor(null, null, 'Alice-GH') },
    { change: 'another desk person behind the login', author: issueAuthor(null, BOB.handle, 'Alice-GH') },
    { change: 'a desk author', author: deskAuthor(CAROL) },
  ])('is what the answer says: with $change it replaces the linked author', ({ author }) => {
    const before = card('DESK-42', 'backlog', { author: issueAuthor(ALICE.id, ALICE.handle, 'Alice-GH') });

    expect(replaceTicket([before], card('DESK-42', 'closed', { author }))[0]?.author).toEqual(author);
  });
});

describe('the list of projects', () => {
  const LIST = [projectView('shop', 'Shop', true), projectView('kiosk', 'Kiosk app')];

  test.concurrent('the list is read only once the resource is ready', () => {
    expect(projectList({ state: 'loading' })).toBeNull();
    expect(projectList({ state: 'error', error: { kind: 'network' } })).toBeNull();
    expect(
      projectList({
        state: 'ready',
        data: { projects: LIST },
        refreshing: false,
        refreshError: null,
      }),
    ).toEqual(LIST);
  });
});

function pull(overrides: Partial<PullEvidence> = {}): PullEvidence {
  return {
    url: 'https://github.com/acme/shop/pull/12',
    repo: 'acme/shop',
    number: 12,
    state: 'open',
    headSha: 'a'.repeat(40),
    checks: { verdict: 'success', passed: 3, failed: 0, pending: 0, fetchedAt: '2026-11-13T11:56:00.000Z' },
    reviews: { decision: 'approved', approvals: 1, changesRequested: 0, fetchedAt: '2026-11-13T11:56:00.000Z' },
    closingIssues: [],
    error: null,
    ...overrides,
  };
}

describe('the pull request of a moved ticket', () => {
  test.concurrent('stays when the move answer does not carry it, and a sent one replaces it', () => {
    const before = { ...ticket('DESK-2', 'backlog'), pullRequest: pull() };

    expect(replaceTicket([before], ticket('DESK-2', 'closed'))[0]?.pullRequest).toEqual(pull());
    expect(replaceTicket([before], { ...ticket('DESK-2', 'closed'), pullRequest: null })[0]?.pullRequest).toBeNull();
    expect(
      replaceTicket([before], { ...ticket('DESK-2', 'closed'), pullRequest: pull({ number: 13 }) })[0]?.pullRequest
        ?.number,
    ).toBe(13);
  });
});

describe('the archive and release tracking on the board', () => {
  const ARCHIVE_WORKFLOW: Workflow = {
    statuses: [
      status('backlog', 'Backlog', 0),
      status('closed', 'Closed', 1),
      { ...status('released', 'Released', 2), category: 'done', boardVisibility: 'archive', lifecycleRole: 'released' },
    ],
    transitions: [],
    revision: 'rev-1',
  };

  test.concurrent('only a status set to Archive is an archive status', () => {
    expect(isArchiveStatus({ boardVisibility: 'archive' })).toBe(true);
    expect(isArchiveStatus({ boardVisibility: 'column' })).toBe(false);
    expect(isArchiveStatus({})).toBe(false);
  });

  test.concurrent('a ticket that moves into the archive leaves the board and the total goes down by one', () => {
    const board: BoardTickets = { tickets: [ticket('DESK-1', 'closed'), ticket('DESK-2', 'backlog')], total: 2 };

    const next = applyMovedTicket(ARCHIVE_WORKFLOW, board, ticket('DESK-1', 'released'));

    expect(next.tickets.map((entry) => entry.key)).toEqual(['DESK-2']);
    expect(next.total).toBe(1);
  });

  test.concurrent('a ticket the board did not hold does not lower the total when it moves into the archive', () => {
    const board: BoardTickets = { tickets: [ticket('DESK-2', 'backlog')], total: 5 };

    expect(applyMovedTicket(ARCHIVE_WORKFLOW, board, ticket('DESK-9', 'released'))).toEqual({
      tickets: board.tickets,
      total: 5,
    });
  });

  test.concurrent('the total never goes below zero', () => {
    const board: BoardTickets = { tickets: [ticket('DESK-1', 'closed')], total: 0 };

    expect(applyMovedTicket(ARCHIVE_WORKFLOW, board, ticket('DESK-1', 'released')).total).toBe(0);
  });

  test.concurrent('a ticket that moves between columns is replaced in place and the total stays', () => {
    const board: BoardTickets = { tickets: [ticket('DESK-1', 'backlog'), ticket('DESK-2', 'backlog')], total: 2 };

    const next = applyMovedTicket(ARCHIVE_WORKFLOW, board, ticket('DESK-1', 'closed'));

    expect(next.tickets.map((entry) => [entry.key, entry.status.key])).toEqual([
      ['DESK-1', 'closed'],
      ['DESK-2', 'backlog'],
    ]);
    expect(next.total).toBe(2);
  });

  test.concurrent('a status the workflow does not list is treated as a column, never as an archive', () => {
    const board: BoardTickets = { tickets: [ticket('DESK-1', 'closed')], total: 1 };

    const next = applyMovedTicket(ARCHIVE_WORKFLOW, board, ticket('DESK-1', 'needs-info'));

    expect(next.tickets.map((entry) => entry.status.key)).toEqual(['needs-info']);
    expect(next.total).toBe(1);
  });

  test.concurrent('the two release refusals of a move have their own sentence', () => {
    const refused = (code: string) => describeApiError({ kind: 'request_failed', status: 409, code });

    expect(refused('release_evidence_missing')).toBe('Not every fix is live yet. Wait for the release.');
    expect(refused('not_release_tracked')).toBe('Its release is not followed. Choose “Follow its release” first.');
  });
});

describe('a search of GitHub text', () => {
  test.concurrent.each([
    { coverage: 'complete' as const, notice: null },
    { coverage: null, notice: null },
    { coverage: undefined, notice: null },
    { coverage: 'partial' as const, notice: 'GitHub search is incomplete. Showing available matches.' },
    { coverage: 'rate_limited' as const, notice: 'GitHub search is rate-limited. Showing available matches.' },
    { coverage: 'unavailable' as const, notice: 'GitHub search is unavailable. Showing available matches.' },
    {
      coverage: 'skipped' as const,
      notice: 'GitHub issue bodies were not searched for this wording. Showing available matches.',
    },
  ])('coverage $coverage shows the notice $notice', ({ coverage, notice }) => {
    expect(bodySearchNotice(coverage)).toBe(notice);
  });
});
