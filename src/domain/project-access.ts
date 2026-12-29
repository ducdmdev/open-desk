import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import type { UserRole } from '@desk/database/schemas/users.ts';
import type { Principal } from '@desk/domain/auth.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import { inArray, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import type { Temporal } from 'temporal-polyfill';

export type ProjectAccess = { kind: 'all' } | { kind: 'projects'; projectIds: ReadonlySet<string> };

export type ProjectAccessPort = (principal: Principal) => Promise<ProjectAccess>;

export const SYSTEM_ACCESS: ProjectAccess = { kind: 'all' };

export const everyProject: ProjectAccessPort = async () => ({ kind: 'all' });

export type PersonAccess = (person: { userId: string; handle: string; role: UserRole }) => Promise<ProjectAccess>;

export function accessOfPeople(port: ProjectAccessPort, now: () => Temporal.Instant): PersonAccess {
  return (person) => port({ ...person, via: 'session', sessionId: 'another-person', expiresAt: now() });
}

type ProjectOwned = { projectId: AnyPgColumn };

function among(access: ProjectAccess, column: AnyPgColumn): SQL | undefined {
  return access.kind === 'all' ? undefined : inArray(column, [...access.projectIds]);
}

export function visibleTickets(access: ProjectAccess, table: ProjectOwned = tickets): SQL | undefined {
  return among(access, table.projectId);
}

export function visibleProjects(access: ProjectAccess): SQL | undefined {
  return among(access, projects.id);
}

export function visibleRecords(access: ProjectAccess, table: ProjectOwned = errorSources): SQL | undefined {
  return among(access, table.projectId);
}

export function canSee(access: ProjectAccess, projectId: string): boolean {
  return access.kind === 'all' || access.projectIds.has(projectId);
}

export function seesEveryProject(access: ProjectAccess): boolean {
  return access.kind === 'all';
}

export function ofVisibleTicket(db: DbExecutor, access: ProjectAccess, ticketId: AnyPgColumn): SQL | undefined {
  if (access.kind === 'all') return undefined;
  return inArray(ticketId, db.select({ id: tickets.id }).from(tickets).where(visibleTickets(access)));
}

export function ofVisibleSource(db: DbExecutor, access: ProjectAccess, sourceId: AnyPgColumn): SQL | undefined {
  if (access.kind === 'all') return undefined;
  return inArray(sourceId, db.select({ id: errorSources.id }).from(errorSources).where(visibleRecords(access)));
}
