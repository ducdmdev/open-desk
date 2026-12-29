import { projects } from '@desk/database/schemas/projects.ts';
import { releaseEnvironments } from '@desk/database/schemas/release-environments.ts';
import { type JsonValue, ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { visibleProjects, visibleTickets } from '@desk/domain/project-access.ts';
import { PROJECT_HISTORY_FIELD } from '@desk/domain/projects.ts';
import { ENVIRONMENT_STATE_HISTORY_FIELD, RELEASE_COMPLETED_FIELD } from '@desk/domain/release-rollout.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { ticketKeyCondition } from '@desk/domain/ticket-key.ts';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';

export type Place = { name: string; project: string | null; closing: boolean };

type PlaceDeps = Pick<TicketDeps, 'db' | 'clock' | 'access'>;

type Entry = { id: string; field: string; to: JsonValue; createdAt: string };

type Move = { id: string; from: string; at: number };

const SIGHTINGS: ReadonlySet<string> = new Set([ENVIRONMENT_STATE_HISTORY_FIELD, RELEASE_COMPLETED_FIELD]);

function environmentIn(value: JsonValue): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return typeof value.environment === 'string' ? value.environment : null;
}

async function movesOf(deps: PlaceDeps, ticketId: string): Promise<Move[]> {
  const rows = await deps.db
    .select({ id: ticketHistory.id, from: ticketHistory.fromValue, at: ticketHistory.createdAt })
    .from(ticketHistory)
    .where(and(eq(ticketHistory.ticketId, ticketId), eq(ticketHistory.field, PROJECT_HISTORY_FIELD)))
    .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id));
  return rows.flatMap(({ id, from, at }) => (typeof from === 'string' ? [{ id, from, at: at.getTime() }] : []));
}

async function environmentsOf(deps: PlaceDeps, keys: readonly string[]) {
  return deps.db
    .select({
      project: projects.key,
      projectName: projects.name,
      key: releaseEnvironments.key,
      name: releaseEnvironments.name,
      closing: releaseEnvironments.isClosing,
      deletedAt: releaseEnvironments.deletedAt,
    })
    .from(releaseEnvironments)
    .innerJoin(projects, eq(projects.id, releaseEnvironments.projectId))
    .where(and(inArray(projects.key, [...keys]), visibleProjects(deps.access)))
    .orderBy(sql`${releaseEnvironments.deletedAt} desc nulls first`);
}

async function namesOf(deps: PlaceDeps, keys: readonly string[]) {
  const rows = await deps.db
    .select({ key: projects.key, name: projects.name })
    .from(projects)
    .where(and(inArray(projects.key, [...keys]), visibleProjects(deps.access)));
  return new Map(rows.map((row) => [row.key, row.name]));
}

export async function withPlaces<E extends Entry>(
  deps: PlaceDeps,
  key: string,
  entries: E[],
): Promise<(E & { place?: Place })[]> {
  if (!entries.some((entry) => SIGHTINGS.has(entry.field))) return entries;
  const [ticket] = await deps.db
    .select({ id: tickets.id, project: projects.key })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(and(ticketKeyCondition(key), isNull(tickets.deletedAt), visibleTickets(deps.access)));
  if (ticket === undefined) return entries;
  const moves = await movesOf(deps, ticket.id);
  const keys = [...new Set([ticket.project, ...moves.map((move) => move.from)])];
  const [environments, names] = await Promise.all([environmentsOf(deps, keys), namesOf(deps, keys)]);
  return entries.map((entry) => {
    const environment = SIGHTINGS.has(entry.field) ? environmentIn(entry.to) : null;
    if (environment === null) return entry;
    const at = deps.clock.parseIso(entry.createdAt).epochMilliseconds;
    const later = moves.find((move) => move.at > at || (move.at === at && move.id > entry.id));
    const project = later?.from ?? ticket.project;
    const found = environments.find((row) => row.project === project && row.key === environment);
    if (project === ticket.project && found !== undefined && found.deletedAt === null) return entry;
    const elsewhere = project === ticket.project ? null : (names.get(project) ?? null);
    const place = { name: found?.name ?? environment, project: elsewhere, closing: found?.closing ?? false };
    return { ...entry, place };
  });
}
