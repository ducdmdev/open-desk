import type { Archived, Ticket, Workflow, WorkflowStatus } from '@web/api.ts';
import {
  ARCHIVE_STEP,
  archiveNote,
  archiveReply,
  archiveSearch,
  broughtBack,
  broughtBackTo,
  closedOnBoard,
  endingOf,
  errorsLine,
  NO_WAY,
  readArchiveAddress,
  shelfOf,
  shownOfOldPage,
  sourceOfKind,
} from '@web/archive-model.ts';
import { describe, expect, test } from 'vitest';

const NOW = '2026-12-15T12:00:00.000Z';

function status(key: string, fields: Partial<WorkflowStatus> = {}): WorkflowStatus {
  return {
    id: `s-${key}`,
    key,
    name: key,
    position: 1,
    category: 'done',
    color: '#64748b',
    isInitial: false,
    isTerminal: false,
    lifecycleRole: null,
    boardVisibility: 'column',
    ...fields,
  };
}

const workflowOf = (...statuses: WorkflowStatus[]): Workflow => ({ revision: 'r', statuses, transitions: [] });

const BOARD = workflowOf(
  status('backlog', { category: 'open', position: 0 }),
  status('wont-fix', { name: 'Will not fix', position: 1, isTerminal: false }),
  status('closed', { name: 'Closed', position: 2, isTerminal: true }),
  status('released', { name: 'Released', position: 3, lifecycleRole: 'released', boardVisibility: 'archive' }),
  status('archived', { name: 'Archived', position: 4, boardVisibility: 'archive' }),
);

function ticket(number: number, fields: Partial<Ticket> = {}): Ticket {
  return {
    id: `t-${number}`,
    key: `SHOP-${number}`,
    number,
    title: `title ${number}`,
    status: { key: 'closed', name: 'Closed', category: 'done', color: '#64748b' },
    project: { key: 'SHOP', name: 'Online shop' },
    assignees: [],
    environments: [],
    labels: [],
    githubLabels: [],
    source: 'desk',
    closedAt: '2026-12-12T12:00:00.000Z',
    createdAt: '2026-11-13T08:00:00.000Z',
    createdBy: 'user:u1',
    ...fields,
  };
}

const params = (search: string) => new URLSearchParams(search);

describe('the address of the archive', () => {
  test.concurrent('holds the words, the kind and the project, and nothing else', () => {
    expect(readArchiveAddress(params('?project=SHOP'))).toEqual({ words: '', kind: 'all', search: false });
    expect(readArchiveAddress(params('?words=voucher&kind=issue'))).toEqual({
      words: 'voucher',
      kind: 'issue',
      search: false,
    });
    expect(readArchiveAddress(params('?words=voucher&search=1')).search).toBe(true);
    expect(readArchiveAddress(params('?kind=nonsense&search=1'))).toEqual({ words: '', kind: 'all', search: false });
    expect(archiveSearch({ words: 'a b', kind: 'error', search: true }, 'all')).toBe(
      '?project=all&kind=error&words=a+b&search=1',
    );
    expect(archiveSearch({ words: '  ', kind: 'all', search: true }, null)).toBe('');
  });

  test.concurrent('old links open the same list: text with the GitHub issues, source as a kind, a page', () => {
    expect(readArchiveAddress(params('?text=voucher'))).toEqual({ words: 'voucher', kind: 'all', search: true });
    expect(readArchiveAddress(params('?source=github')).kind).toBe('issue');
    expect(readArchiveAddress(params('?source=desk')).kind).toBe('filed');
    expect(readArchiveAddress(params('?source=error')).kind).toBe('error');
    expect(shownOfOldPage(params('?page=3'))).toBe(150);
    expect(shownOfOldPage(params('?page=1'))).toBe(ARCHIVE_STEP);
    expect(shownOfOldPage(params('?page=x'))).toBe(ARCHIVE_STEP);
    expect([sourceOfKind('all'), sourceOfKind('issue'), sourceOfKind('filed')]).toEqual([null, 'github', 'desk']);
  });
});

describe('the statuses of the archive', () => {
  test.concurrent('putting away goes to the shelf, bringing back to the last closed column', () => {
    expect(shelfOf(BOARD)?.key).toBe('archived');
    expect(broughtBackTo(BOARD)?.key).toBe('closed');
    expect(shelfOf(workflowOf(status('released', { lifecycleRole: 'released', boardVisibility: 'archive' })))).toBe(
      null,
    );
    expect(broughtBackTo(workflowOf(status('a', { isTerminal: false })))?.key).toBe('a');
  });

  test.concurrent('closed tickets on the board are offered, of the project and kind, the last changed first', () => {
    const list = [
      ticket(1, { updatedAt: '2026-12-01T00:00:00.000Z' }),
      ticket(2, { updatedAt: '2026-12-02T00:00:00.000Z', source: 'error' }),
      ticket(3, { status: { key: 'archived', name: 'Archived', category: 'done', color: '#64748b' } }),
      ticket(4, { status: { key: 'backlog', name: 'Backlog', category: 'open', color: '#64748b' } }),
      ticket(5, { project: { key: 'KIOSK', name: 'Kiosk' } }),
      ticket(6, { canonicalKey: 'SHOP-1' }),
    ];
    const keys = (project: string | null, kind: 'all' | 'error') =>
      closedOnBoard(list, BOARD, { project, kind }).map((entry) => entry.key);

    expect(keys(null, 'all')).toEqual(['SHOP-2', 'SHOP-1', 'SHOP-5']);
    expect(keys('SHOP', 'all')).toEqual(['SHOP-2', 'SHOP-1']);
    expect(keys(null, 'error')).toEqual(['SHOP-2']);
  });

  test.concurrent('the panel says how tickets get there, or that nothing leads there', () => {
    expect(archiveNote({ workflow: workflowOf(status('closed')), closed: 3, total: 0 })).toBe(NO_WAY);
    expect(archiveNote({ workflow: BOARD, closed: 3, total: 38 })).toBe('3 closed tickets can go here.');
    expect(archiveNote({ workflow: BOARD, closed: 1, total: 0 })).toBe('1 closed ticket can go here.');
    expect(archiveNote({ workflow: BOARD, closed: 0, total: 38 })).toBeNull();
    expect(archiveNote({ workflow: BOARD, closed: 0, total: 0 })).toBe('Closed tickets can go here.');
    expect(archiveNote({ workflow: BOARD, closed: 0, total: 0, kind: 'issue' })).toBeNull();
    const released = workflowOf(
      status('released', { name: 'Released', lifecycleRole: 'released', boardVisibility: 'archive' }),
    );
    expect(archiveNote({ workflow: released, closed: 2, total: 0 })).toBe(
      'Released gets tickets when their fix is live.',
    );
  });
});

describe('how a ticket ended', () => {
  const reader = { handle: 'alice', names: new Map([['bob', 'Bob Miller']]), now: NOW };
  const live = (fixedAt: string): Partial<Ticket> => ({
    lifecycle: {
      environments: [
        { key: 'dev', name: 'Dev', isClosing: false, fixed: true },
        { key: 'production', name: 'Production', isClosing: true, fixed: true, fixedAt, fixedVersion: '2.14.0' },
      ],
    },
  });

  test.concurrent('says since when the fix is live and whether the error stayed away', () => {
    const seen = (lastSeenAt: string) => ({ count: 26, firstSeenAt: lastSeenAt, lastSeenAt });
    const at = new Date('2026-12-12T12:20:00.000Z');
    const clock = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    const day = at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
    const since = `Fix live since ${day}, ${clock}, with 2.14.0.`;

    expect(
      endingOf(ticket(1, { ...live(at.toISOString()), occurrences: seen('2026-12-11T00:00:00.000Z') }), reader),
    ).toEqual({ text: since, silent: true });
    expect(
      endingOf(ticket(1, { ...live(at.toISOString()), occurrences: seen('2026-12-14T00:00:00.000Z') }), reader),
    ).toEqual({ text: since, silent: false });
    expect(endingOf(ticket(1, live(at.toISOString())), reader)).toEqual({ text: since, silent: false });
  });

  test.concurrent.each([
    [{ kind: 'user', handle: 'bob', via: 'ui' }, 'Bob closed it 3 d ago.'],
    [{ kind: 'user', handle: 'bob', via: 'mcp' }, "Bob's AI closed it 3 d ago."],
    [
      { kind: 'user', handle: 'bob', via: 'mcp', withoutComment: true },
      "Bob's AI closed it, without a comment, 3 d ago.",
    ],
    [{ kind: 'user', handle: 'alice', via: 'ui' }, 'You closed it 3 d ago.'],
    [{ kind: 'user', handle: 'alice', via: 'mcp' }, 'Your AI closed it 3 d ago.'],
    [{ kind: 'user', handle: 'carol', via: 'ui' }, 'carol closed it 3 d ago.'],
    [{ kind: 'github', handle: null, via: 'github' }, 'GitHub closed it 3 d ago.'],
    [{ kind: 'agent', handle: null, via: 'job' }, 'The AI agent closed it 3 d ago.'],
    [{ kind: 'system', handle: null, via: 'job' }, 'The desk closed it 3 d ago.'],
  ] as const)('says who closed it: %o', (closedBy, said) => {
    expect(endingOf(ticket(1, { closedBy }), reader)).toEqual({ text: said, silent: false });
  });

  test.concurrent('says only that it is closed when it does not know more', () => {
    expect(endingOf(ticket(1, { closedBy: null }), reader).text).toBe('Closed.');
    expect(endingOf(ticket(1, { closedBy: { kind: 'user', handle: 'bob' }, closedAt: null }), reader).text).toBe(
      'Closed.',
    );
  });

  test.concurrent('counts the errors and when the last one came', () => {
    const occurrences = { count: 26, firstSeenAt: NOW, lastSeenAt: '2026-12-14T03:00:00.000Z' };

    expect(errorsLine(ticket(1, { occurrences }), NOW)).toBe('26 errors, last 33 h ago');
    expect(errorsLine(ticket(1), NOW)).toBeNull();
    expect(errorsLine(ticket(1, { occurrences: { ...occurrences, count: 0 } }), NOW)).toBeNull();
  });
});

describe('what the bar says after archiving', () => {
  const names = (key: string) => ({ closed: 'Closed', archived: 'Archived', progress: 'In progress' })[key] ?? key;
  const reply = (...results: Archived['results']) => archiveReply({ to: 'archived', results }, names);

  test.concurrent('how many went, and which stayed and why', () => {
    expect(reply({ key: 'SHOP-1', outcome: 'archived', from: 'closed' })).toEqual({
      said: 'SHOP-1 archived.',
      moved: [{ key: 'SHOP-1', from: 'closed' }],
    });
    expect(
      reply(
        { key: 'SHOP-1', outcome: 'archived', from: 'closed' },
        { key: 'SHOP-2', outcome: 'archived', from: 'closed' },
        { key: 'SHOP-3', outcome: 'not_allowed', from: 'progress' },
      ).said,
    ).toBe('2 tickets archived. SHOP-3 stays: In progress does not lead to Archived.');
    expect(reply({ key: 'SHOP-3', outcome: 'not_closed', from: 'progress' }).said).toBe(
      'SHOP-3 stays: it is open again.',
    );
    expect(reply({ key: 'SHOP-9', outcome: 'not_found' }).said).toBe('SHOP-9 is gone.');
    expect(
      reply({ key: 'SHOP-3', outcome: 'not_closed', from: 'progress' }, { key: 'SHOP-9', outcome: 'not_found' }).said,
    ).toBe('2 tickets stay on the board.');
    expect(reply({ key: 'SHOP-1', outcome: 'already_archived', from: 'archived' })).toEqual({
      said: 'Archived already.',
      moved: [],
    });
  });

  test.concurrent('what came back with Undo, and what somebody changed since', () => {
    expect(broughtBack(['SHOP-1'], 'Closed', [])).toBe('SHOP-1 is back in Closed.');
    expect(broughtBack(['SHOP-1', 'SHOP-2'], null, [])).toBe('2 tickets are back.');
    expect(broughtBack(['SHOP-1'], null, ['SHOP-2'])).toBe('SHOP-1 is back. SHOP-2 changed since. It stays.');
    expect(broughtBack([], null, ['SHOP-2', 'SHOP-3'])).toBe('2 changed since. They stay.');
    const why = 'The desk does not answer.';
    expect(broughtBack([], null, [], { keys: ['SHOP-2'], why })).toBe('SHOP-2 is not back. The desk does not answer.');
    expect(broughtBack(['SHOP-1'], null, ['SHOP-3'], { keys: ['SHOP-2', 'SHOP-4'], why })).toBe(
      'SHOP-1 is back. SHOP-3 changed since. It stays. 2 tickets are not back. The desk does not answer.',
    );
  });
});
