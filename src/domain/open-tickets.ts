import { projects } from '@desk/database/schemas/projects.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { visibleTickets } from '@desk/domain/project-access.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { and, count, eq, isNull, ne } from 'drizzle-orm';

export async function openTicketCounts(deps: Pick<TicketDeps, 'db' | 'access'>): Promise<Map<string, number>> {
  const rows = await deps.db
    .select({ project: projects.key, open: count() })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(
      and(
        isNull(tickets.deletedAt),
        isNull(tickets.canonicalTicketId),
        ne(workflowStatuses.category, 'done'),
        visibleTickets(deps.access),
      ),
    )
    .groupBy(projects.key);
  return new Map(rows.map((row) => [row.project, row.open]));
}
