import type { Workflow } from '@web/api.ts';
import { z } from 'zod';
import { ticketOf } from './pages-desk.tsx';

type Status = Workflow['statuses'][number];

const status = (key: string, name: string, position: number, fields: Partial<Status> = {}): Status => ({
  id: `s-${key}`,
  key,
  name,
  position,
  category: 'active',
  color: '#64748b',
  isInitial: false,
  isTerminal: false,
  lifecycleRole: null,
  boardVisibility: 'column',
  ...fields,
});

const MOVES = [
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
];

export function workflowFrom(statuses: Status[], moves: readonly string[] = [], revision = 'rev-1'): Workflow {
  return {
    statuses,
    transitions: moves.map((move) => {
      const [from = '', to = ''] = move.split('>');
      return { id: move, from, to, name: `${from} to ${to}` };
    }),
    revision,
    deleted: [],
  };
}

export const DESK_WORKFLOW: Workflow = workflowFrom(
  [
    status('backlog', 'Backlog', 0, { category: 'open', isInitial: true }),
    status('ready', 'To do', 1, { category: 'open', color: '#0ea5e9' }),
    status('in-progress', 'In progress', 2, { color: '#6366f1' }),
    status('in-review', 'In review', 3, { color: '#14b8a6', lifecycleRole: 'in_review' }),
    status('fix-merged', 'Fix merged', 4, { color: '#8b5cf6', lifecycleRole: 'fix_merged' }),
    status('ready-on-dev', 'Ready on dev', 5, { color: '#a855f7', lifecycleRole: 'deployed' }),
    status('ready-on-staging', 'Ready on staging', 6, { color: '#f59e0b', lifecycleRole: 'deployed' }),
    status('closed', 'Closed', 7, { category: 'done', color: '#16a34a', isTerminal: true }),
    status('archived', 'Archived', 8, {
      category: 'done',
      color: '#94a3b8',
      isTerminal: true,
      boardVisibility: 'archive',
    }),
  ],
  MOVES,
);

export function statusOf(key: string, name: string, position: number, fields: Partial<Status> = {}): Status {
  return status(key, name, position, fields);
}

export type WorkflowState = {
  workflow: Workflow;
  statusTickets: Record<string, number>;
  untracked: { key: string; status: string }[];
};

type Request = { method: string; url: URL; body: unknown; parts: string[] };

const SaveInput = z.object({
  revision: z.string(),
  statuses: z.array(
    z.object({
      key: z.string(),
      name: z.string(),
      category: z.enum(['open', 'active', 'done']),
      color: z.string(),
      isInitial: z.boolean(),
      isTerminal: z.boolean(),
      lifecycleRole: z.enum(['in_review', 'fix_merged', 'deployed', 'released']).nullish(),
      boardVisibility: z.enum(['column', 'archive']),
    }),
  ),
  transitions: z.array(z.object({ from: z.string(), to: z.string(), name: z.string().nullish() })),
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const published = ({ deleted: _deleted, ...workflow }: Workflow) => workflow;

const stale = (workflow: Workflow) =>
  json(
    {
      error: 'workflow_changed',
      workflow: published(workflow),
      changedBy: 'Farah Haddad',
      changedAt: '2026-11-25T07:00:00.000Z',
    },
    409,
  );

function saved(state: WorkflowState, body: unknown): Response {
  const input = SaveInput.parse(body);
  if (input.revision !== state.workflow.revision) return stale(state.workflow);
  const statuses = input.statuses.map((each, position) => ({
    ...each,
    id: `s-${each.key}`,
    position,
    lifecycleRole: each.lifecycleRole ?? null,
  }));
  const transitions = input.transitions.map(({ from, to, name }) => ({
    id: `${from}>${to}`,
    from,
    to,
    name: name ?? `${from} to ${to}`,
  }));
  const live = new Set(statuses.map((each) => each.key));
  const deleted = (state.workflow.deleted ?? []).filter((each) => !live.has(each.key));
  state.workflow = { statuses, transitions, revision: `${state.workflow.revision}+`, deleted };
  return json(published(state.workflow));
}

function removed(state: WorkflowState, key: string, url: URL): Response {
  if (url.searchParams.get('revision') !== state.workflow.revision) return stale(state.workflow);
  const found = state.workflow.statuses.find((each) => each.key === key);
  if (found === undefined) return json({ error: 'status_not_found' }, 404);
  const held = state.statusTickets[key] ?? 0;
  const target = url.searchParams.get('moveTo');
  if (held > 0 && target === null) return json({ error: 'move_target_required', ticketCount: held }, 409);
  if (target !== null) state.statusTickets[target] = (state.statusTickets[target] ?? 0) + held;
  delete state.statusTickets[key];
  state.workflow = {
    statuses: state.workflow.statuses.filter((each) => each.key !== key),
    transitions: state.workflow.transitions.filter((each) => each.from !== key && each.to !== key),
    revision: `${state.workflow.revision}+`,
    deleted: [...(state.workflow.deleted ?? []), { key, name: found.name }],
  };
  return json({ deleted: key, moved: held, workflow: published(state.workflow) });
}

export function workflowAnswer(state: WorkflowState, request: Request): Response {
  const [, , , part, key = ''] = request.parts;
  if (part === 'statuses' && request.method === 'DELETE') return removed(state, key, request.url);
  if (request.method === 'PUT') return saved(state, request.body);
  return json(state.workflow);
}

export function ticketCountAnswer(state: WorkflowState, url: URL): Response | null {
  if (url.searchParams.get('releaseTracked') === 'false') {
    const tickets = state.untracked.map((each, index) => ticketOf(index + 1, each.status, each.key, { key: each.key }));
    return json({ tickets, total: tickets.length, limit: 200, offset: 0 });
  }
  const status = url.searchParams.get('status');
  if (status === null) return null;
  return json({ tickets: [], total: state.statusTickets[status] ?? 0, limit: 1, offset: 0 });
}
