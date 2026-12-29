import type { Ticket, Workflow, WorkflowStatus } from '@web/api.ts';
import { type StatusOption, statusOptions } from '@web/board-model.ts';

export type MovingTicket = Pick<Ticket, 'status' | 'project' | 'lifecycle'>;

type Moves = { allowed: StatusOption[]; against: StatusOption[] };

export function offeredIn(workflow: Workflow, status: string, project: string): boolean {
  const projects = workflow.statusProjects?.[status];
  return projects === undefined || projects.includes(project);
}

function statusOf(workflow: Workflow, key: string): WorkflowStatus | undefined {
  return workflow.statuses.find((status) => status.key === key);
}

export function movesFrom(workflow: Workflow, ticket: MovingTicket): Moves {
  const options = statusOptions(workflow, ticket.status.key).filter(
    (option) => !option.current && offeredIn(workflow, option.key, ticket.project.key),
  );
  return {
    allowed: options.filter((option) => option.allowed),
    against: options.filter(
      (option) => !option.allowed && statusOf(workflow, option.key)?.boardVisibility !== 'archive',
    ),
  };
}

export function isArchived(workflow: Workflow, ticket: Pick<Ticket, 'status'>): boolean {
  return statusOf(workflow, ticket.status.key)?.boardVisibility === 'archive';
}

function firstAllowed(workflow: Workflow, from: string, targets: readonly WorkflowStatus[]): string | null {
  const allowed = new Set(workflow.transitions.filter((move) => move.from === from).map((move) => move.to));
  const ordered = [...targets].sort((left, right) => left.position - right.position);
  return (ordered.find((status) => allowed.has(status.key)) ?? ordered[0])?.key ?? null;
}

export function archiveTarget(workflow: Workflow, ticket: Pick<Ticket, 'status'>): string | null {
  if (ticket.status.category !== 'done' || isArchived(workflow, ticket)) return null;
  const shelves = workflow.statuses.filter(
    (status) => status.boardVisibility === 'archive' && status.lifecycleRole == null,
  );
  return firstAllowed(workflow, ticket.status.key, shelves);
}

export function returnTarget(workflow: Workflow, ticket: Pick<Ticket, 'status'>): string | null {
  if (!isArchived(workflow, ticket)) return null;
  const finished = workflow.statuses.filter(
    (status) => status.category === 'done' && status.boardVisibility !== 'archive',
  );
  return firstAllowed(workflow, ticket.status.key, finished);
}

export function unprovenRelease(
  workflow: Workflow,
  ticket: Pick<Ticket, 'lifecycle' | 'project'>,
  to: string,
): string | null {
  if (statusOf(workflow, to)?.lifecycleRole !== 'released') return null;
  const closing = ticket.lifecycle?.environments.find((environment) => environment.isClosing === true);
  if (closing?.fixed === true) return null;
  return `${closing?.name ?? ticket.project.name} does not run the fix yet.`;
}
