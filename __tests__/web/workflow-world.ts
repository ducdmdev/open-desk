import type { Workflow, WorkflowStatus } from '@web/api.ts';
import { draftOf, type Facts, type Use } from '@web/workflow-model.ts';

export function status(key: string, fields: Partial<WorkflowStatus> = {}): WorkflowStatus {
  return {
    id: `s-${key}`,
    key,
    name: `${key.slice(0, 1).toUpperCase()}${key.slice(1).replaceAll('-', ' ')}`,
    position: 0,
    category: 'active',
    color: '#64748b',
    isInitial: false,
    isTerminal: false,
    lifecycleRole: null,
    boardVisibility: 'column',
    ...fields,
  };
}

export function workflow(statuses: WorkflowStatus[], moves: readonly string[] = []): Workflow {
  return {
    statuses: statuses.map((each, index) => ({ ...each, position: each.position || index })),
    transitions: moves.map((move) => {
      const [from = '', to = ''] = move.split('>');
      return { id: move, from, to, name: move };
    }),
    revision: 'rev-1',
  };
}

export const SEEDED: Workflow = workflow(
  [
    status('backlog', { category: 'open', isInitial: true }),
    status('ready', { name: 'To do', category: 'open', color: '#0ea5e9' }),
    status('in-progress', { color: '#6366f1' }),
    status('in-review', { color: '#14b8a6', lifecycleRole: 'in_review' }),
    status('fix-merged', { color: '#8b5cf6', lifecycleRole: 'fix_merged' }),
    status('ready-on-dev', { color: '#a855f7', lifecycleRole: 'deployed' }),
    status('ready-on-staging', { color: '#f59e0b', lifecycleRole: 'deployed' }),
    status('closed', { category: 'done', color: '#16a34a', isTerminal: true }),
    status('archived', { category: 'done', color: '#94a3b8', isTerminal: true, boardVisibility: 'archive' }),
  ],
  [
    'backlog>ready',
    'ready>in-progress',
    'in-progress>in-review',
    'in-review>fix-merged',
    'fix-merged>ready-on-dev',
    'ready-on-dev>ready-on-staging',
    'ready-on-staging>closed',
    'ready>backlog',
    'ready>closed',
    'closed>backlog',
    'closed>archived',
  ],
);

export function use(projectName: string, environment: string, project = projectName.toUpperCase()): Use {
  return { project, projectName, environment, environmentKey: environment.toLowerCase() };
}

export const USES: Record<string, Use[]> = {
  'ready-on-dev': [use('Online shop', 'Dev', 'SHOP')],
  'ready-on-staging': [use('Online shop', 'Staging', 'SHOP')],
};

export const FACTS: Facts = { base: draftOf(SEEDED), tickets: {}, untracked: {}, uses: USES };
