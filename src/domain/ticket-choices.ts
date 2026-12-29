import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { ticketAssignees } from '@desk/database/schemas/ticket-assignees.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { amongMany } from '@desk/domain/among-many.ts';
import { visibleRecords } from '@desk/domain/project-access.ts';
import { loadTrackingRules, type TrackingRule } from '@desk/domain/release-tracking.ts';
import { loadAuthorViews } from '@desk/domain/ticket-author.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { textSearch } from '@desk/domain/ticket-search.ts';
import { hasAssignee, listFilters, mutedError, searchedTitle, type TicketListQuery } from '@desk/domain/tickets.ts';
import { and, count, eq, isNotNull, isNull, ne, type SQL, sql } from 'drizzle-orm';

export type TicketChoices = {
  severity: Record<string, number>;
  priority: Record<string, number>;
  kind: { error: number; bug: number; issue: number; filed: number };
  who: { nobody: number; people: Record<string, number> };
  by: Record<string, number>;
  label: { name: string; count: number }[];
  environment: { project: string; values: string[]; count: number }[];
  muted: number;
};

type Under = (own: Partial<TicketListQuery>) => SQL | undefined;

async function foundByWords(
  deps: TicketDeps,
  query: TicketListQuery,
  rules: readonly TrackingRule[],
): Promise<SQL | undefined> {
  const githubVisible = query.githubVisible === true;
  const title = searchedTitle(githubVisible);
  const search = query.text === undefined ? null : await textSearch(deps.db, query.text, { title, githubVisible });
  if (search === null) return undefined;
  const { sort, direction, limit, offset, project } = query;
  const where = listFilters(deps, { sort, direction, limit, offset, project, boardVisibility: 'column' }, rules);
  const ofFingerprint = and(eq(fingerprints.id, tickets.fingerprintId), visibleRecords(deps.access, fingerprints));
  const rows = await deps.db
    .select({ id: tickets.id })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .leftJoin(fingerprints, ofFingerprint)
    .innerJoinLateral(search.join, sql`true`)
    .where(and(where, search.matches));
  return amongMany(
    tickets.id,
    rows.map((row) => row.id),
  );
}

async function byLevel(
  deps: TicketDeps,
  column: typeof tickets.severity | typeof tickets.priority,
  where: SQL | undefined,
) {
  const rows = await deps.db
    .select({ value: column, n: count() })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(and(where, isNotNull(column)))
    .groupBy(column);
  return Object.fromEntries(rows.flatMap((row) => (row.value === null ? [] : [[row.value, row.n]])));
}

async function byKind(deps: TicketDeps, where: SQL | undefined): Promise<TicketChoices['kind']> {
  const rows = await deps.db
    .select({ source: tickets.source, type: tickets.type, n: count() })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(where)
    .groupBy(tickets.source, tickets.type);
  const found = { error: 0, bug: 0, issue: 0, filed: 0 };
  for (const row of rows) {
    if (row.source === 'error') found.error += row.n;
    if (row.source === 'github') found.issue += row.n;
    if (row.source === 'desk') found.filed += row.n;
    if (row.source === 'desk' && row.type === 'bug') found.bug += row.n;
  }
  return found;
}

async function byHolder(deps: TicketDeps, where: SQL | undefined): Promise<TicketChoices['who']> {
  const held = await deps.db
    .select({ id: ticketAssignees.userId, n: count() })
    .from(ticketAssignees)
    .innerJoin(tickets, eq(tickets.id, ticketAssignees.ticketId))
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(and(where, isNull(ticketAssignees.deletedAt)))
    .groupBy(ticketAssignees.userId);
  const [open] = await deps.db
    .select({ n: count() })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(and(where, sql`not ${hasAssignee()}`, ne(workflowStatuses.category, 'done')));
  return { nobody: open?.n ?? 0, people: Object.fromEntries(held.map((row) => [row.id, row.n])) };
}

async function byAuthor(deps: TicketDeps, where: SQL | undefined): Promise<TicketChoices['by']> {
  const login = sql<string | null>`lower(${tickets.githubAuthorLogin})`;
  const rows = await deps.db
    .select({ createdBy: tickets.createdBy, githubAuthorLogin: login, n: count() })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(where)
    .groupBy(tickets.createdBy, login);
  const authors = await loadAuthorViews(
    deps.db,
    rows.map((row, index) => ({ ...row, id: String(index) })),
  );
  const found = new Map<string, number>();
  for (const [index, row] of rows.entries()) {
    const userId = authors.get(String(index))?.userId;
    if (userId != null) found.set(userId, (found.get(userId) ?? 0) + row.n);
  }
  return Object.fromEntries(found);
}

async function byLabel(deps: TicketDeps, where: SQL | undefined): Promise<TicketChoices['label']> {
  const entry = sql`unnest(${tickets.labels}) as entry(value)`;
  return deps.db
    .select({
      name: sql<string>`min(entry.value)`,
      count: sql<number>`count(distinct ${tickets.id})`.mapWith(Number),
    })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .innerJoinLateral(entry, sql`true`)
    .where(where)
    .groupBy(sql`lower(entry.value)`)
    .orderBy(sql`lower(entry.value)`);
}

async function byPlace(deps: TicketDeps, where: SQL | undefined): Promise<TicketChoices['environment']> {
  return deps.db
    .select({ project: projects.key, values: tickets.environments, count: count() })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(and(where, sql`cardinality(${tickets.environments}) > 0`))
    .groupBy(projects.key, tickets.environments);
}

async function muted(deps: TicketDeps, where: SQL | undefined): Promise<number> {
  const [found] = await deps.db
    .select({ n: count() })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(and(where, mutedError()));
  return found?.n ?? 0;
}

export async function ticketChoices(deps: TicketDeps, query: TicketListQuery): Promise<TicketChoices> {
  const rules = await loadTrackingRules(deps.db);
  const words = await foundByWords(deps, query, rules);
  const under: Under = (own) =>
    and(
      listFilters(deps, { ...query, ...own, boardVisibility: 'column', boardView: true }, rules),
      isNull(tickets.canonicalTicketId),
      words,
    );
  return {
    severity: await byLevel(deps, tickets.severity, under({ severities: undefined })),
    priority: await byLevel(deps, tickets.priority, under({ priorities: undefined })),
    kind: await byKind(deps, under({ source: undefined, type: undefined })),
    who: await byHolder(deps, under({ assigneeUserId: undefined, unassignedOpen: undefined })),
    by: await byAuthor(deps, under({ authorUserId: undefined })),
    label: await byLabel(deps, under({ label: undefined })),
    environment: await byPlace(deps, under({ environment: undefined, places: undefined })),
    muted: await muted(deps, under({ muted: undefined })),
  };
}
