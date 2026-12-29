import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { ofVisibleSource, type ProjectAccess, visibleTickets } from '@desk/domain/project-access.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import { and, asc, countDistinct, eq, isNull } from 'drizzle-orm';

export type FirstTicket = { key: string; title: string; project: string };

export type SourceTickets = { ticketCount: number; firstTicket: FirstTicket | null };

type FirstErrorDeps = { db: DbExecutor; access: ProjectAccess };

function reported(deps: FirstErrorDeps, errorSourceId: string | null) {
  return and(
    errorSourceId === null ? undefined : eq(errorEvents.errorSourceId, errorSourceId),
    isNull(errorEvents.deletedAt),
    isNull(tickets.deletedAt),
    visibleTickets(deps.access),
    ofVisibleSource(deps.db, deps.access, errorEvents.errorSourceId),
  );
}

async function earliest(deps: FirstErrorDeps, errorSourceId: string | null): Promise<FirstTicket | null> {
  const [first] = await deps.db
    .select({ key: tickets.key, title: tickets.title, project: projects.key })
    .from(errorEvents)
    .innerJoin(tickets, eq(tickets.fingerprintId, errorEvents.fingerprintId))
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(reported(deps, errorSourceId))
    .orderBy(asc(errorEvents.createdAt), asc(errorEvents.id))
    .limit(1);
  return first ?? null;
}

export async function firstErrorTicket(deps: FirstErrorDeps): Promise<FirstTicket | null> {
  return earliest(deps, null);
}

export async function sourceTickets(deps: FirstErrorDeps, errorSourceId: string): Promise<SourceTickets> {
  const [counted] = await deps.db
    .select({ tickets: countDistinct(tickets.id) })
    .from(errorEvents)
    .innerJoin(tickets, eq(tickets.fingerprintId, errorEvents.fingerprintId))
    .where(reported(deps, errorSourceId));
  return { ticketCount: counted?.tickets ?? 0, firstTicket: await earliest(deps, errorSourceId) };
}
