import type { TicketActor, TicketDeps } from '@desk/domain/ticket-context.ts';
import { type MoveTicketResult, moveTicket } from '@desk/domain/tickets.ts';
import { loadWorkflow, shelfStatusOf, type WorkflowStatusView } from '@desk/domain/workflow.ts';

export const ARCHIVE_LIMIT = 200;

export type ArchiveRow =
  | { key: string; outcome: 'archived' | 'already_archived' | 'not_closed' | 'not_allowed'; from: string }
  | { key: string; outcome: 'not_found' };

export type ArchiveResult = { status: 'no_archive_status' } | { status: 'done'; to: string; results: ArchiveRow[] };

function refusedRow(key: string, from: string, statuses: readonly WorkflowStatusView[]): ArchiveRow {
  const status = statuses.find((candidate) => candidate.key === from);
  if (status?.boardVisibility === 'archive') return { key, outcome: 'already_archived', from };
  return { key, outcome: status?.category === 'done' ? 'not_allowed' : 'not_closed', from };
}

function rowOf(
  key: string,
  result: MoveTicketResult,
  shelf: string,
  statuses: readonly WorkflowStatusView[],
): ArchiveRow {
  switch (result.status) {
    case 'moved':
      return { key, outcome: 'archived', from: result.event.from.key };
    case 'unchanged':
      return { key, outcome: 'already_archived', from: shelf };
    case 'transition_not_allowed':
      return refusedRow(key, result.from, statuses);
    case 'not_found':
    case 'status_not_found':
      return { key, outcome: 'not_found' };
    case 'nothing_to_take_back':
    case 'force_not_permitted':
    case 'not_release_tracked':
    case 'release_evidence_missing':
      throw new Error(`archiving was refused with ${result.status}`);
    default:
      return result satisfies never;
  }
}

export async function archiveTickets(
  deps: TicketDeps,
  input: { keys: readonly string[]; actor: TicketActor },
): Promise<ArchiveResult> {
  const { statuses } = await loadWorkflow(deps.db);
  const shelf = shelfStatusOf(statuses);
  if (shelf === null) return { status: 'no_archive_status' };
  const results: ArchiveRow[] = [];
  for (const key of new Set(input.keys)) {
    const moved = await moveTicket(deps, {
      key,
      to: shelf.key,
      force: false,
      comment: null,
      actor: input.actor,
      closedOnly: true,
    });
    results.push(rowOf(key, moved, shelf.key, statuses));
  }
  return { status: 'done', to: shelf.key, results };
}
