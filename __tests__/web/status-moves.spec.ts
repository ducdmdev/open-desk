import type { Ticket, Workflow } from '@web/api.ts';
import { archiveTarget, isArchived, movesFrom, offeredIn, returnTarget, unprovenRelease } from '@web/status-moves.ts';
import { describe, expect, test } from 'vitest';

type Role = Workflow['statuses'][number]['lifecycleRole'];

const STATUSES: readonly (readonly [string, string, 'open' | 'active' | 'done', Role, 'column' | 'archive'])[] = [
  ['backlog', 'Backlog', 'open', null, 'column'],
  ['in-progress', 'In progress', 'active', null, 'column'],
  ['fix-merged', 'Fix merged', 'active', 'fix_merged', 'column'],
  ['ready-on-dev', 'Ready on dev', 'active', 'deployed', 'column'],
  ['closed', 'Closed', 'done', null, 'column'],
  ['released', 'Released', 'done', 'released', 'archive'],
  ['archived', 'Archived', 'done', null, 'archive'],
];

const MOVES: readonly (readonly [string, string])[] = [
  ['backlog', 'in-progress'],
  ['backlog', 'closed'],
  ['in-progress', 'fix-merged'],
  ['fix-merged', 'ready-on-dev'],
  ['closed', 'backlog'],
  ['closed', 'archived'],
  ['archived', 'closed'],
];

const WORKFLOW: Workflow = {
  statuses: STATUSES.map(([key, name, category, lifecycleRole, boardVisibility], position) => ({
    id: `s-${key}`,
    key,
    name,
    position,
    category,
    color: '#64748b',
    isInitial: position === 0,
    isTerminal: category === 'done',
    lifecycleRole,
    boardVisibility,
  })),
  transitions: MOVES.map(([from, to]) => ({ id: `${from}-${to}`, from, to, name: '' })),
  revision: 'r1',
  statusProjects: { 'ready-on-dev': ['SHOP'] },
};

function ticket(status: string, over: Partial<Pick<Ticket, 'project' | 'lifecycle'>> = {}) {
  const found = WORKFLOW.statuses.find((entry) => entry.key === status);
  if (found === undefined) throw new Error(status);
  return {
    status: { key: status, name: found.name, category: found.category, color: found.color },
    project: { key: 'SHOP', name: 'Online shop' },
    ...over,
  };
}

const names = (options: readonly { name: string }[]) => options.map((option) => option.name);
const KIOSK = { key: 'KIOSK', name: 'Kiosk' };

const closing = (fixed: boolean) => ({
  environments: [{ key: 'production', name: 'Production', isClosing: true, fixed }],
});

describe('the statuses a ticket can go to', () => {
  test('are those the workflow allows from here, the others apart, never the one it is in', () => {
    const moves = movesFrom(WORKFLOW, ticket('backlog'));

    expect(names(moves.allowed)).toEqual(['In progress', 'Closed']);
    expect(names(moves.against)).toEqual(['Fix merged', 'Ready on dev']);
    expect(names(movesFrom(WORKFLOW, ticket('closed')).allowed)).toEqual(['Backlog', 'Archived']);
  });

  test('leave out the status of an environment the project of the ticket does not have', () => {
    const elsewhere = movesFrom(WORKFLOW, ticket('fix-merged', { project: KIOSK }));

    expect(names(elsewhere.allowed)).toEqual([]);
    expect(names(elsewhere.against)).not.toContain('Ready on dev');
    expect(offeredIn(WORKFLOW, 'ready-on-dev', 'SHOP')).toBe(true);
    expect(offeredIn(WORKFLOW, 'closed', 'KIOSK')).toBe(true);
    expect(offeredIn({ ...WORKFLOW, statusProjects: undefined }, 'ready-on-dev', 'KIOSK')).toBe(true);
  });

  test('put a finished ticket away and bring an archived one back', () => {
    expect(archiveTarget(WORKFLOW, ticket('closed'))).toBe('archived');
    expect(archiveTarget(WORKFLOW, ticket('backlog'))).toBeNull();
    expect(archiveTarget(WORKFLOW, ticket('archived'))).toBeNull();
    expect(isArchived(WORKFLOW, ticket('released'))).toBe(true);
    expect(returnTarget(WORKFLOW, ticket('archived'))).toBe('closed');
    expect(returnTarget(WORKFLOW, ticket('released'))).toBe('closed');
    expect(returnTarget(WORKFLOW, ticket('closed'))).toBeNull();
    const without = { ...WORKFLOW, statuses: WORKFLOW.statuses.filter((status) => status.key !== 'archived') };
    expect(archiveTarget(without, ticket('closed'))).toBeNull();
  });

  test('name the environment that does not run the fix yet, before a release is asked for', () => {
    const unproven = (fixed: boolean) =>
      unprovenRelease(WORKFLOW, ticket('fix-merged', { lifecycle: closing(fixed) }), 'released');

    expect(unproven(false)).toBe('Production does not run the fix yet.');
    expect(unproven(true)).toBeNull();
    expect(unprovenRelease(WORKFLOW, ticket('fix-merged'), 'released')).toBe('Online shop does not run the fix yet.');
    expect(unprovenRelease(WORKFLOW, ticket('fix-merged'), 'closed')).toBeNull();
  });
});
