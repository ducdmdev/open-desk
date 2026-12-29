import { type ApiClient, type ApiResult, type BoardData, listAllTickets } from '@web/api.ts';
import type { BoardList } from '@web/board-list.ts';

export async function loadToday(
  api: ApiClient,
  lists: BoardList,
  project: string | null,
): Promise<ApiResult<BoardData>> {
  const board = await lists.load(project);
  if (!board.ok || board.data.total <= board.data.tickets.length) return board;
  const { tickets, workflow } = board.data;
  const statuses = workflow.statuses
    .filter((status) => status.category !== 'done' && status.boardVisibility !== 'archive')
    .map((status) => status.key);
  const [urgent, own] = await Promise.all([
    listAllTickets(api, project, { severity: 'S1', statuses }),
    listAllTickets(api, project, { assignee: 'me', statuses }),
  ]);
  if (!urgent.ok) return urgent;
  if (!own.ok) return own;
  const held = new Set(tickets.map((ticket) => ticket.key));
  const older = new Map(
    [...urgent.data.tickets, ...own.data.tickets].flatMap((ticket) =>
      held.has(ticket.key) ? [] : [[ticket.key, ticket] as const],
    ),
  );
  return { ok: true, data: { ...board.data, tickets: [...tickets, ...older.values()], loaded: tickets.length } };
}
