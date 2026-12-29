import { apiTokens } from '@desk/database/schemas/api-tokens.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { oauthGrants } from '@desk/database/schemas/oauth-grants.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { settings } from '@desk/database/schemas/settings.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { SEEDED_PROJECT_KEY } from '@desk/database/seed.ts';
import { type FirstTicket, firstErrorTicket } from '@desk/domain/first-errors.ts';
import { visibleRecords, visibleTickets } from '@desk/domain/project-access.ts';
import { listProjects, type ProjectView } from '@desk/domain/projects.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { and, asc, eq, gt, isNotNull, isNull, ne, or } from 'drizzle-orm';
import { z } from 'zod';

const SETTING_KEY = 'setup';

const SetupSetting = z.object({ closed: z.boolean() });

export type SetupState = {
  project: { key: string; name: string } | null;
  source: { project: string; key: string; kind: string } | null;
  firstTicket: FirstTicket | null;
  closed: boolean;
  admins: string[];
  aiClientUsed: boolean;
  have: { repositories: string[]; people: boolean; aiClient: boolean; tickets: boolean };
};

type SetupDeps = Pick<TicketDeps, 'db' | 'clock' | 'access'>;

function untouched(project: ProjectView): boolean {
  return project.key === SEEDED_PROJECT_KEY && project.revision === 1;
}

async function firstSource(deps: SetupDeps): Promise<SetupState['source']> {
  const [found] = await deps.db
    .select({ project: projects.key, key: errorSources.key, kind: errorSources.kind })
    .from(errorSources)
    .innerJoin(projects, eq(projects.id, errorSources.projectId))
    .where(and(isNull(errorSources.deletedAt), visibleRecords(deps.access)))
    .orderBy(asc(errorSources.createdAt), asc(errorSources.id))
    .limit(1);
  return found ?? null;
}

async function setupClosed(deps: SetupDeps): Promise<boolean> {
  const [row] = await deps.db
    .select({ value: settings.value })
    .from(settings)
    .where(and(eq(settings.key, SETTING_KEY), isNull(settings.deletedAt)))
    .limit(1);
  const stored = SetupSetting.safeParse(row?.value);
  return stored.success && stored.data.closed;
}

async function adminNames(deps: SetupDeps): Promise<string[]> {
  const rows = await deps.db
    .select({ handle: users.handle, displayName: users.displayName })
    .from(users)
    .where(and(eq(users.role, 'admin'), eq(users.disabled, false), isNull(users.deletedAt)))
    .orderBy(asc(users.handle))
    .limit(10);
  return rows.map((row) => row.displayName ?? row.handle);
}

async function moreThanOnePerson(deps: SetupDeps): Promise<boolean> {
  const rows = await deps.db
    .select({ id: users.id })
    .from(users)
    .where(and(ne(users.role, 'collector'), eq(users.disabled, false), isNull(users.deletedAt)))
    .limit(2);
  return rows.length > 1;
}

export async function aiClientUsed(deps: Pick<TicketDeps, 'db' | 'clock'>, userId: string | null): Promise<boolean> {
  const signedIn = and(
    isNotNull(apiTokens.oauthGrantId),
    isNull(oauthGrants.revokedAt),
    gt(oauthGrants.expiresAt, deps.clock.nowDate()),
  );
  const [found] = await deps.db
    .select({ id: apiTokens.id })
    .from(apiTokens)
    .innerJoin(users, eq(users.id, apiTokens.userId))
    .leftJoin(oauthGrants, eq(oauthGrants.id, apiTokens.oauthGrantId))
    .where(
      and(
        ne(users.role, 'collector'),
        isNull(apiTokens.errorSourceId),
        or(isNotNull(apiTokens.lastUsedAt), signedIn),
        userId === null ? undefined : eq(apiTokens.userId, userId),
      ),
    )
    .limit(1);
  return found !== undefined;
}

async function anyTicket(deps: SetupDeps): Promise<boolean> {
  const [found] = await deps.db
    .select({ id: tickets.id })
    .from(tickets)
    .where(and(isNull(tickets.deletedAt), visibleTickets(deps.access)))
    .limit(1);
  return found !== undefined;
}

export async function loadSetup(deps: SetupDeps, userId: string | null): Promise<SetupState> {
  const listed = await listProjects(deps);
  const named = listed.filter((project) => !untouched(project));
  const project = named.find((candidate) => candidate.isDefault) ?? named[0] ?? null;
  return {
    project: project === null ? null : { key: project.key, name: project.name },
    source: await firstSource(deps),
    firstTicket: await firstErrorTicket(deps),
    closed: await setupClosed(deps),
    admins: await adminNames(deps),
    aiClientUsed: userId === null ? false : await aiClientUsed(deps, userId),
    have: {
      repositories: listed.filter((candidate) => candidate.repos.length > 0).map((candidate) => candidate.key),
      people: await moreThanOnePerson(deps),
      aiClient: await aiClientUsed(deps, null),
      tickets: await anyTicket(deps),
    },
  };
}

export async function closeSetup(deps: Pick<TicketDeps, 'db' | 'clock'>, actor: string): Promise<void> {
  const now = deps.clock.nowDate();
  const value = { closed: true };
  await deps.db
    .insert(settings)
    .values({ key: SETTING_KEY, value, createdAt: now, createdBy: actor })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value, updatedAt: now, updatedBy: actor, deletedAt: null, deletedBy: null },
    });
}
