import { projects } from '@desk/database/schemas/projects.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { type ProjectAccess, SYSTEM_ACCESS, visibleProjects, visibleTickets } from '@desk/domain/project-access.ts';
import { loadProjectRecords } from '@desk/domain/projects.ts';
import { issuesOf } from '@desk/domain/repo-routing.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import { PRIVACY_PROFILES, type PrivacyProfile } from '@desk/utilities/redact.ts';
import { and, eq, inArray, isNull } from 'drizzle-orm';

export type TicketRef = { id: string } | { key: string };

export async function privacyOfTicket(
  db: DbExecutor,
  access: ProjectAccess,
  ticket: TicketRef,
): Promise<PrivacyProfile | null> {
  const [row] = await db
    .select({ privacy: projects.privacy })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(and('id' in ticket ? eq(tickets.id, ticket.id) : eq(tickets.key, ticket.key), visibleTickets(access)))
    .limit(1);
  return row?.privacy ?? null;
}

export async function privaciesOfTickets(
  db: DbExecutor,
  access: ProjectAccess,
  ticketIds: readonly string[],
): Promise<Map<string, PrivacyProfile>> {
  const rows = await db
    .select({ id: tickets.id, privacy: projects.privacy })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(and(inArray(tickets.id, [...ticketIds]), visibleTickets(access)));
  return new Map(rows.map((row) => [row.id, row.privacy]));
}

export async function privacyOfProject(
  db: DbExecutor,
  access: ProjectAccess,
  projectKey: string | null,
): Promise<PrivacyProfile | null> {
  const [row] = await db
    .select({ privacy: projects.privacy })
    .from(projects)
    .where(
      and(
        projectKey === null ? eq(projects.isDefault, true) : eq(projects.key, projectKey),
        isNull(projects.deletedAt),
        visibleProjects(access),
      ),
    )
    .limit(1);
  return row?.privacy ?? null;
}

export async function privacyOfRepo(db: DbExecutor, repo: string): Promise<PrivacyProfile | null> {
  const listing = (await loadProjectRecords(db, SYSTEM_ACCESS)).filter(
    (project) => issuesOf(project.repos, repo) !== null,
  );
  const strictestFirst = [...PRIVACY_PROFILES].reverse();
  return strictestFirst.find((profile) => listing.some((project) => project.privacy === profile)) ?? null;
}

export async function privaciesOfProjects(
  db: DbExecutor,
  access: ProjectAccess,
  projectKey: string | null,
): Promise<PrivacyProfile[]> {
  const found = await loadProjectRecords(db, access);
  return found.filter((record) => projectKey === null || record.key === projectKey).map((record) => record.privacy);
}
