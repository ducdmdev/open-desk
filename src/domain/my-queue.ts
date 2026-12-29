import { loadQuestionQueue, type QuestionQueue } from '@desk/domain/questions.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { MAX_TICKET_PAGE, pageTicketViews, type TicketListQuery, type TicketView } from '@desk/domain/tickets.ts';

export const MY_QUEUE_DEFAULT_LIMIT = 25;
export const MY_QUEUE_MAX_LIMIT = MAX_TICKET_PAGE;

export type QueueTicket = Pick<
  TicketView,
  | 'key'
  | 'project'
  | 'title'
  | 'type'
  | 'source'
  | 'status'
  | 'severity'
  | 'priority'
  | 'assignee'
  | 'assignees'
  | 'githubIssueUrl'
  | 'createdAt'
  | 'updatedAt'
>;

export type QueueList = { total: number; tickets: QueueTicket[] };

export type MyQueue = { limit: number; assigned: QueueList; filedByMe: QueueList; questions: QuestionQueue };

const OPEN_NEWEST_FIRST = { state: 'open', sort: 'updated', direction: 'desc', offset: 0 } as const satisfies Omit<
  TicketListQuery,
  'limit'
>;

function queueTicket(ticket: TicketView): QueueTicket {
  return {
    key: ticket.key,
    project: ticket.project,
    title: ticket.title,
    type: ticket.type,
    source: ticket.source,
    status: ticket.status,
    severity: ticket.severity,
    priority: ticket.priority,
    assignee: ticket.assignee,
    assignees: ticket.assignees,
    githubIssueUrl: ticket.githubIssueUrl,
    createdAt: ticket.createdAt,
    updatedAt: ticket.updatedAt,
  };
}

export async function loadMyQueue(
  deps: TicketDeps,
  input: { userId: string; limit: number; project?: string | undefined },
): Promise<MyQueue> {
  const listed = { ...OPEN_NEWEST_FIRST, ...(input.project === undefined ? {} : { project: input.project }) };
  return deps.db.transaction(
    async (tx): Promise<MyQueue> => {
      const scoped: TicketDeps = { ...deps, db: tx };
      const assigned = await pageTicketViews(scoped, {
        ...listed,
        limit: input.limit,
        assigneeUserId: input.userId,
      });
      const filedByMe = await pageTicketViews(scoped, {
        ...listed,
        limit: input.limit,
        createdByUserId: input.userId,
        excludeAssigneeUserId: input.userId,
      });
      const questions = await loadQuestionQueue(scoped, {
        userId: input.userId,
        limit: assigned.limit,
        project: input.project,
      });
      return {
        limit: assigned.limit,
        assigned: { total: assigned.total, tickets: assigned.views.map(queueTicket) },
        filedByMe: { total: filedByMe.total, tickets: filedByMe.views.map(queueTicket) },
        questions,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
