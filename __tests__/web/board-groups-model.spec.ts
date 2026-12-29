import type { OverviewProject, Ticket, Workflow, WorkflowStatus } from '@web/api.ts';
import { emptyBoard, foldOf, groupOfStatus, groupsOf, onBoard, trailOf } from '@web/board-groups-model.ts';
import { describe, expect, test } from 'vitest';

type StatusSpec = [
  key: string,
  category: WorkflowStatus['category'],
  role?: WorkflowStatus['lifecycleRole'],
  visibility?: WorkflowStatus['boardVisibility'],
];

function workflowOf(...specs: StatusSpec[]): Workflow {
  return {
    statuses: specs.map(([key, category, role = null, boardVisibility = 'column'], position) => ({
      id: `s-${key}`,
      key,
      name: key,
      position,
      category,
      color: '#64748b',
      isInitial: position === 0,
      isTerminal: category === 'done',
      lifecycleRole: role,
      boardVisibility,
    })),
    transitions: [],
    revision: 'rev-1',
  };
}

const SEEDED = workflowOf(
  ['backlog', 'open'],
  ['ready', 'open'],
  ['doing', 'active'],
  ['review', 'active', 'in_review'],
  ['merged', 'active', 'fix_merged'],
  ['on-dev', 'active', 'deployed'],
  ['closed', 'done'],
  ['released', 'done', 'released', 'archive'],
);

function ticket(number: number, status: string, fields: Partial<Ticket> = {}): Ticket {
  return {
    id: `t-${number}`,
    key: `SHOP-${number}`,
    number,
    title: `title ${number}`,
    status: { key: status, name: status, category: 'open', color: '#64748b' },
    project: { key: 'SHOP', name: 'Storefront' },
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
    source: 'desk',
    githubRepo: null,
    githubLabels: [],
    closedAt: null,
    createdAt: '2026-11-13T08:00:00.000Z',
    createdBy: 'user:u1',
    updatedAt: null,
    updatedBy: null,
    ...fields,
  };
}

const shown = (workflow: Workflow, tickets: readonly Ticket[], moved: string | null = null) =>
  groupsOf(workflow, tickets, moved).map((group) => [
    group.name,
    group.total,
    group.columns.map((column) => [column.status.name, column.tickets.map((entry) => entry.number)]),
  ]);

describe('the groups of the board', () => {
  test.concurrent('hold the statuses in the order of the workflow, also those without a ticket', () => {
    const tickets = [
      ticket(1, 'ready'),
      ticket(2, 'review'),
      ticket(3, 'on-dev'),
      ticket(4, 'closed'),
      ticket(5, 'ready'),
    ];

    expect(shown(SEEDED, tickets)).toEqual([
      [
        'Waiting',
        2,
        [
          ['backlog', []],
          ['ready', [1, 5]],
        ],
      ],
      [
        'In work',
        1,
        [
          ['doing', []],
          ['review', [2]],
        ],
      ],
      [
        'On the way',
        1,
        [
          ['merged', []],
          ['on-dev', [3]],
        ],
      ],
      ['Done', 1, [['closed', [4]]]],
    ]);
  });

  test.concurrent('put a status without a role by its category, and leave On the way empty then', () => {
    const plain = workflowOf(['todo', 'open'], ['doing', 'active'], ['finished', 'done']);

    expect(shown(plain, [ticket(1, 'doing')])).toEqual([
      ['Waiting', 0, [['todo', []]]],
      ['In work', 1, [['doing', [1]]]],
      ['On the way', 0, []],
      ['Done', 0, [['finished', []]]],
    ]);
  });

  test.concurrent('put a release status by its role, whatever its category says', () => {
    const [open, merged] = workflowOf(['a', 'open', 'deployed'], ['b', 'done', 'fix_merged']).statuses;

    expect([open, merged].map((status) => (status === undefined ? null : groupOfStatus(status)))).toEqual([
      'way',
      'way',
    ]);
  });

  test.concurrent('leave archive statuses and their tickets off, two of them too', () => {
    const shelved = workflowOf(
      ['todo', 'open'],
      ['closed', 'done'],
      ['archived', 'done', null, 'archive'],
      ['declined', 'done', null, 'archive'],
    );
    const tickets = [ticket(1, 'archived'), ticket(2, 'declined'), ticket(3, 'closed')];

    expect(onBoard(tickets, shelved).map((entry) => entry.number)).toEqual([3]);
    expect(shown(shelved, onBoard(tickets, shelved)).at(-1)).toEqual(['Done', 1, [['closed', [3]]]]);
  });

  test.concurrent('take a workflow of one status', () => {
    expect(shown(workflowOf(['only', 'open']), [ticket(1, 'only')])).toEqual([
      ['Waiting', 1, [['only', [1]]]],
      ['In work', 0, []],
      ['On the way', 0, []],
      ['Done', 0, []],
    ]);
  });

  test.concurrent('keep a ticket whose status is gone under Unknown status at the end of Waiting', () => {
    const tickets = [ticket(1, 'needs-info'), ticket(2, 'ready'), ticket(3, 'old-state')];

    const [waiting, ...others] = shown(SEEDED, onBoard(tickets, SEEDED));

    expect(waiting).toEqual([
      'Waiting',
      3,
      [
        ['backlog', []],
        ['ready', [2]],
        ['Unknown status', [1, 3]],
      ],
    ]);
    expect(others.flat()).not.toContain('Unknown status');
    expect(groupsOf(SEEDED, tickets, null)[0]?.columns.at(-1)?.status.color).toBeNull();
  });

  test.concurrent('leave tickets grouped under another off the board', () => {
    const tickets = [ticket(1, 'ready'), ticket(2, 'ready', { canonicalKey: 'SHOP-1', canonicalTicketId: 't-1' })];

    expect(onBoard(tickets, SEEDED).map((entry) => entry.number)).toEqual([1]);
    expect(onBoard([ticket(3, 'ready', { canonicalTicketId: 't-unseen', canonicalKey: null })], SEEDED)).toEqual([]);
  });

  test.concurrent('put the ticket somebody just moved first in its status', () => {
    const tickets = [ticket(1, 'ready'), ticket(2, 'ready'), ticket(3, 'ready')];

    expect(shown(SEEDED, tickets, 'SHOP-3')[0]?.[2]).toEqual([
      ['backlog', []],
      ['ready', [3, 1, 2]],
    ]);
  });

  test.concurrent('walk the tickets in the order they stand in', () => {
    const tickets = [ticket(1, 'closed'), ticket(2, 'gone'), ticket(3, 'backlog'), ticket(4, 'doing')];

    expect(trailOf(groupsOf(SEEDED, tickets, null))).toEqual(['SHOP-3', 'SHOP-2', 'SHOP-4', 'SHOP-1']);
  });

  test.concurrent('count the statuses of a group that hold tickets', () => {
    const tickets = [ticket(1, 'ready'), ticket(2, 'backlog'), ticket(3, 'doing')];

    expect(groupsOf(SEEDED, tickets, null).map((group) => group.busy)).toEqual([2, 1, 0, 0]);
  });

  test.concurrent('show 10 tickets of a status, 4 beside other busy ones and on a phone, then 50 more', () => {
    expect(foldOf({ busy: 1, phone: false, opened: 0 })).toBe(10);
    expect(foldOf({ busy: 2, phone: false, opened: 0 })).toBe(4);
    expect(foldOf({ busy: 1, phone: true, opened: 0 })).toBe(4);
    expect(foldOf({ busy: 1, phone: false, opened: 100 })).toBe(110);
  });
});

function project(key: string, name: string, sources: number): OverviewProject {
  return {
    key,
    name,
    isDefault: false,
    agentEnabled: true,
    openTickets: 0,
    sources: Array.from({ length: sources }, (_, index) => ({
      key: `src-${index}`,
      displayName: 'Logs',
      kind: 'http',
      enabled: true,
      health: 'healthy' as const,
      pulls: false,
      heartbeat: false,
    })),
    repositories: 0,
    repoStates: [],
  };
}

describe('a board without tickets', () => {
  const projects = [project('SHOP', 'Storefront', 1), project('KIOSK', 'Kiosk app', 0)];
  const admins = ['Farah Haddad'];

  test.concurrent('says that no source is connected, and links the key of the project, not its name', () => {
    expect(emptyBoard({ admin: true, project: 'KIOSK', projects, admins })).toEqual({
      says: 'No tickets here yet. No error source is connected.',
      connect: '/settings/projects/KIOSK/sources',
    });
  });

  test.concurrent('tells a member who can connect one, and gives no way to do it', () => {
    expect(emptyBoard({ admin: false, project: 'KIOSK', projects, admins })).toEqual({
      says: 'No tickets here yet. No error source is connected. Farah can do that.',
      connect: null,
    });
    expect(emptyBoard({ admin: false, project: 'KIOSK', projects, admins: [] }).says).toBe(
      'No tickets here yet. No error source is connected. An admin can do that.',
    );
  });

  test.concurrent('says nothing about sources where one is connected or the desk does not know', () => {
    for (const given of [
      { project: 'SHOP', projects },
      { project: null, projects },
      { project: 'KIOSK', projects: null },
      { project: 'GONE', projects },
    ]) {
      expect(emptyBoard({ admin: true, admins, ...given })).toEqual({ says: 'No tickets here yet.', connect: null });
    }
  });

  test.concurrent('leads an admin of a desk without any source to the list of projects', () => {
    const none = [project('SHOP', 'Storefront', 0), project('KIOSK', 'Kiosk app', 0)];

    expect(emptyBoard({ admin: true, project: null, projects: none, admins }).connect).toBe('/settings/projects');
    expect(emptyBoard({ admin: true, project: null, projects: [project('SHOP', 'x', 0)], admins }).connect).toBe(
      '/settings/projects/SHOP/sources',
    );
  });
});
