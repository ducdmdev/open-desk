import type { Workflow } from '@web/api.ts';

type Status = Workflow['statuses'][number];

const status = (key: string, name: string, position: number, fields: Partial<Status> = {}): Status => ({
  id: `s-${key}`,
  key,
  name,
  position,
  category: 'active',
  color: '#64748b',
  isInitial: position === 0,
  isTerminal: false,
  lifecycleRole: null,
  boardVisibility: 'column',
  ...fields,
});

export const RELEASE_WORKFLOW: Workflow = {
  statuses: [
    status('backlog', 'Backlog', 0, { category: 'open' }),
    status('fix-merged', 'Fix merged', 1, { lifecycleRole: 'fix_merged' }),
    status('ready-on-dev', 'Ready on dev', 2, { lifecycleRole: 'deployed' }),
    status('ready-on-staging', 'Ready on staging', 3, { lifecycleRole: 'deployed' }),
    status('closed', 'Closed', 4, { category: 'done', isTerminal: true }),
  ],
  transitions: [],
  revision: 'rev-release',
};
