import { environmentVersions } from '@desk/database/schemas/environment-versions.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { type MissingField, releaseEnvironments } from '@desk/database/schemas/release-environments.ts';
import { ticketEnvironmentStates } from '@desk/database/schemas/ticket-environment-states.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { type ClosedTickets, NAMED_TICKETS } from '@desk/domain/closing-tickets.ts';
import { type Arrival, openEpisodes } from '@desk/domain/environment-episodes.ts';
import { keptFieldNames } from '@desk/domain/environment-polling.ts';
import { type ProjectAccess, visibleProjects, visibleTickets } from '@desk/domain/project-access.ts';
import {
  lastSaveOfProject,
  loadProjectRecords,
  lockProjectsExclusive,
  type ProjectStale,
} from '@desk/domain/projects.ts';
import { closeStrandedInTx, strandedByInTx } from '@desk/domain/release-follow.ts';
import { lockRulesShared } from '@desk/domain/release-tracking.ts';
import { parseRepoSlug, sameRepo } from '@desk/domain/repo-routing.ts';
import type { DbExecutor, DeskTx, StatusChangedEvent, TicketDeps } from '@desk/domain/ticket-context.ts';
import { ticketKeyOrder } from '@desk/domain/ticket-key.ts';
import { lockWorkflowExclusive, STATUS_KEY_PATTERN, type WorkflowDeps } from '@desk/domain/workflow.ts';
import { oneSpaced } from '@desk/utilities/spaces.ts';
import { and, asc, desc, eq, inArray, isNotNull, isNull, max, sql } from 'drizzle-orm';

const MAX_KEY_LENGTH = 64;
const MAX_GRACE_MS = 86_400_000;
const MIN_POLL_INTERVAL_MS = 60_000;
const MAX_POLL_INTERVAL_MS = 86_400_000;

export type ReleaseEnvironmentView = {
  id: string;
  project: string;
  key: string;
  name: string;
  position: number;
  versionUrl: string | null;
  versionField: string;
  repo: string;
  isClosing: boolean;
  statusKey: string | null;
  graceMs: number;
  pollIntervalMs: number;
  enabled: boolean;
  lastPolledAt: string | null;
  lastPollError: string | null;
  lastPollMissing: MissingField | null;
  lastVersion: string | null;
  lastGoodAt: string | null;
  runningSince: string | null;
};

export type ReleaseEnvironmentInput = {
  key: string;
  name: string;
  versionUrl: string | null;
  versionField: string;
  repo: string;
  isClosing: boolean;
  statusKey: string | null;
  graceMs: number;
  pollIntervalMs: number;
  enabled: boolean;
};

export type ReleaseEnvironmentRefusal =
  | 'invalid_key'
  | 'duplicate_key'
  | 'invalid_url'
  | 'enabled_without_url'
  | 'invalid_repo'
  | 'invalid_grace'
  | 'invalid_interval'
  | 'closing_count'
  | 'closing_has_status'
  | 'status_not_deployed';

export type ReplaceReleaseEnvironmentsResult =
  | { status: 'ok'; revision: number; environments: ReleaseEnvironmentView[]; closed: ClosedTickets }
  | ({ status: 'closes_tickets' } & ClosedTickets)
  | { status: 'invalid'; reason: ReleaseEnvironmentRefusal }
  | { status: 'repo_not_in_project'; repos: string[] }
  | ({ status: 'environment_in_use'; keys: string[] } & ClosedTickets)
  | Exclude<ProjectStale, { status: 'default_project' }>;

type EnvironmentDeps = Pick<WorkflowDeps, 'db' | 'clock' | 'access'>;

export type EnvironmentChangeDeps = WorkflowDeps & Pick<TicketDeps, 'events'>;

class ClosingUnasked extends Error {
  readonly closing: ClosedTickets;

  constructor(closing: ClosedTickets) {
    super('the save would close tickets and was not asked to');
    this.closing = closing;
  }
}

const NOT_READ_YET = {
  lastPolledAt: null,
  lastPollError: null,
  lastPollMissing: null,
  lastFrontendVersion: null,
  lastBackendVersion: null,
  lastVersion: null,
};

async function lastGoodAnswers(db: DbExecutor, environmentIds: string[]): Promise<Map<string, Date | null>> {
  if (environmentIds.length === 0) return new Map();
  const rows = await db
    .select({ id: environmentVersions.releaseEnvironmentId, at: max(environmentVersions.lastSeenAt) })
    .from(environmentVersions)
    .where(
      and(inArray(environmentVersions.releaseEnvironmentId, environmentIds), isNull(environmentVersions.deletedAt)),
    )
    .groupBy(environmentVersions.releaseEnvironmentId);
  return new Map(rows.map((row) => [row.id, row.at]));
}

function runningSinceOf(row: typeof releaseEnvironments.$inferSelect, open: Arrival | undefined): Date | null {
  const known = row.enabled && row.lastPollError === null;
  return known && open !== undefined && open.version === row.lastVersion ? open.firstSeenAt : null;
}

async function loadEnvironments(
  db: DbExecutor,
  deps: Pick<WorkflowDeps, 'clock' | 'access'>,
  projectId: string | undefined,
): Promise<ReleaseEnvironmentView[]> {
  const rows = await db
    .select({
      row: releaseEnvironments,
      project: projects.key,
      privacy: projects.privacy,
      statusKey: workflowStatuses.key,
    })
    .from(releaseEnvironments)
    .innerJoin(projects, eq(projects.id, releaseEnvironments.projectId))
    .leftJoin(
      workflowStatuses,
      and(eq(workflowStatuses.id, releaseEnvironments.statusId), isNull(workflowStatuses.deletedAt)),
    )
    .where(
      and(
        isNull(releaseEnvironments.deletedAt),
        isNull(projects.deletedAt),
        visibleProjects(deps.access),
        projectId === undefined ? undefined : eq(releaseEnvironments.projectId, projectId),
      ),
    )
    .orderBy(
      desc(projects.isDefault),
      asc(sql`lower(${projects.name})`),
      asc(projects.key),
      asc(releaseEnvironments.position),
      asc(releaseEnvironments.key),
    );
  const ids = rows.map(({ row }) => row.id);
  const [answered, open] = await Promise.all([lastGoodAnswers(db, ids), openEpisodes(db, ids)]);
  const iso = (value: Date | null) => (value === null ? null : deps.clock.fromDate(value).toString());
  return rows.map(({ row, project, privacy, statusKey }) => ({
    id: row.id,
    project,
    key: row.key,
    name: row.name,
    position: row.position,
    versionUrl: row.versionUrl,
    versionField: row.versionField,
    repo: row.repo,
    isClosing: row.isClosing,
    statusKey,
    graceMs: row.graceMs,
    pollIntervalMs: row.pollIntervalMs,
    enabled: row.enabled,
    lastPolledAt: iso(row.lastPolledAt),
    lastPollError: row.lastPollError,
    lastPollMissing: row.lastPollMissing === null ? null : keptFieldNames(row.lastPollMissing, privacy),
    lastVersion: row.lastVersion,
    lastGoodAt: row.lastVersion === null ? null : iso(answered.get(row.id) ?? null),
    runningSince: iso(runningSinceOf(row, open.get(row.id))),
  }));
}

export async function listReleaseEnvironments(
  deps: EnvironmentDeps,
  projectId?: string,
): Promise<ReleaseEnvironmentView[]> {
  return loadEnvironments(deps.db, deps, projectId);
}

export async function projectsByEnvironmentStatus(
  deps: Pick<EnvironmentDeps, 'db' | 'access'>,
): Promise<Map<string, string[]>> {
  const rows = await deps.db
    .selectDistinct({ statusId: releaseEnvironments.statusId, project: projects.key })
    .from(releaseEnvironments)
    .innerJoin(projects, eq(projects.id, releaseEnvironments.projectId))
    .where(
      and(
        isNull(releaseEnvironments.deletedAt),
        isNull(projects.deletedAt),
        isNotNull(releaseEnvironments.statusId),
        visibleProjects(deps.access),
      ),
    )
    .orderBy(asc(projects.key));
  const found = new Map<string, string[]>();
  for (const { statusId, project } of rows) {
    if (statusId !== null) found.set(statusId, [...(found.get(statusId) ?? []), project]);
  }
  return found;
}

export async function projectEnvironments(
  deps: EnvironmentDeps,
  projectKey: string,
): Promise<{ revision: number; environments: ReleaseEnvironmentView[] } | null> {
  const project = (await loadProjectRecords(deps.db, deps.access)).find((candidate) => candidate.key === projectKey);
  if (project === undefined) return null;
  return { revision: project.revision, environments: await loadEnvironments(deps.db, deps, project.id) };
}

export function environmentOfSource(
  environments: readonly ReleaseEnvironmentView[],
  name: string,
): ReleaseEnvironmentView | null {
  return environments.find((environment) => environment.enabled && environment.key === name) ?? null;
}

function isPlainHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.username === '' && url.password === '';
  } catch {
    return false;
  }
}

function isWholeNumberWithin(value: number, min: number, max: number): boolean {
  return Number.isInteger(value) && value >= min && value <= max;
}

export type ReleaseEnvironmentProblem = { index: number; reason: ReleaseEnvironmentRefusal };

export function environmentProblems(environments: readonly ReleaseEnvironmentInput[]): ReleaseEnvironmentProblem[] {
  const where = (
    reason: ReleaseEnvironmentRefusal,
    offends: (environment: ReleaseEnvironmentInput, index: number) => boolean,
  ): ReleaseEnvironmentProblem[] =>
    environments.flatMap((environment, index) => (offends(environment, index) ? [{ index, reason }] : []));
  const closing = where('closing_count', (environment) => environment.isClosing);
  const anyEnabled = environments.some((environment) => environment.enabled);
  const unclosed = anyEnabled && environments[closing[0]?.index ?? -1]?.enabled !== true;
  const firstEnabled = environments.findIndex((environment) => environment.enabled);
  return [
    ...where(
      'invalid_key',
      (environment) => environment.key.length > MAX_KEY_LENGTH || !STATUS_KEY_PATTERN.test(environment.key),
    ),
    ...where('duplicate_key', (environment, index) =>
      environments.slice(0, index).some((earlier) => earlier.key === environment.key),
    ),
    ...where(
      'invalid_url',
      (environment) => environment.versionUrl !== null && !isPlainHttpUrl(environment.versionUrl),
    ),
    ...where('enabled_without_url', (environment) => environment.enabled && environment.versionUrl === null),
    ...where(
      'invalid_repo',
      (environment) => (environment.enabled || environment.repo !== '') && parseRepoSlug(environment.repo) === null,
    ),
    ...where('invalid_grace', (environment) => !isWholeNumberWithin(environment.graceMs, 0, MAX_GRACE_MS)),
    ...where(
      'invalid_interval',
      (environment) => !isWholeNumberWithin(environment.pollIntervalMs, MIN_POLL_INTERVAL_MS, MAX_POLL_INTERVAL_MS),
    ),
    ...closing.slice(1),
    ...(unclosed && closing.length <= 1
      ? [{ index: closing[0]?.index ?? firstEnabled, reason: 'closing_count' as const }]
      : []),
    ...where('closing_has_status', (environment) => environment.isClosing && environment.statusKey !== null),
  ];
}

function reposOutside(environments: readonly ReleaseEnvironmentInput[], held: readonly string[]): string[] {
  const used = environments.map((environment) => environment.repo).filter((repo) => repo !== '');
  return [...new Set(used.filter((repo) => !held.some((candidate) => sameRepo(candidate, repo))))];
}

async function ticketsWithFixesIn(
  tx: DeskTx,
  access: ProjectAccess,
  environmentIds: readonly string[],
): Promise<ClosedTickets> {
  const recorded = tx
    .select({ id: ticketEnvironmentStates.ticketId })
    .from(ticketEnvironmentStates)
    .where(
      and(
        isNull(ticketEnvironmentStates.deletedAt),
        inArray(ticketEnvironmentStates.releaseEnvironmentId, [...environmentIds]),
      ),
    );
  const held = await tx
    .select({ key: tickets.key })
    .from(tickets)
    .where(and(inArray(tickets.id, recorded), isNull(tickets.deletedAt), visibleTickets(access)))
    .orderBy(...ticketKeyOrder(tickets));
  return { count: held.length, tickets: held.slice(0, NAMED_TICKETS).map((ticket) => ticket.key) };
}

export async function replaceReleaseEnvironments(
  deps: EnvironmentChangeDeps,
  input: {
    project: string;
    revision: number;
    environments: readonly ReleaseEnvironmentInput[];
    actor: string;
    closeTickets: boolean;
  },
): Promise<ReplaceReleaseEnvironmentsResult> {
  const { environments, actor } = input;
  const refusal = environmentProblems(environments)[0]?.reason;
  if (refusal !== undefined) return { status: 'invalid', reason: refusal };

  const moved: StatusChangedEvent[] = [];
  const write = async (tx: DeskTx): Promise<ReplaceReleaseEnvironmentsResult> => {
    await lockWorkflowExclusive(tx);
    await lockRulesShared(tx);
    await lockProjectsExclusive(tx);
    const record = (await loadProjectRecords(tx, deps.access)).find((candidate) => candidate.key === input.project);
    if (record === undefined) return { status: 'project_not_found' };
    const { id: projectId, ...project } = record;
    if (project.revision !== input.revision) {
      return { status: 'project_changed', project, ...(await lastSaveOfProject(tx, deps.clock, projectId)) };
    }
    const strangers = reposOutside(
      environments,
      project.repos.map((setting) => setting.repo),
    );
    if (strangers.length > 0) return { status: 'repo_not_in_project', repos: strangers };

    const deployed = await tx
      .select({ id: workflowStatuses.id, key: workflowStatuses.key })
      .from(workflowStatuses)
      .where(and(eq(workflowStatuses.lifecycleRole, 'deployed'), isNull(workflowStatuses.deletedAt)));
    const statusIdOf = new Map(deployed.map((row) => [row.key, row.id]));
    if (environments.some((environment) => environment.statusKey !== null && !statusIdOf.has(environment.statusKey))) {
      return { status: 'invalid', reason: 'status_not_deployed' };
    }

    const existing = await tx.select().from(releaseEnvironments).where(eq(releaseEnvironments.projectId, projectId));
    const requested = new Set(environments.map((environment) => environment.key));
    const removed = existing
      .filter((row) => row.deletedAt === null && !requested.has(row.key))
      .sort((left, right) => left.position - right.position);

    if (removed.length > 0) {
      const withStates = await tx
        .select({ id: ticketEnvironmentStates.releaseEnvironmentId })
        .from(ticketEnvironmentStates)
        .where(
          and(
            isNull(ticketEnvironmentStates.deletedAt),
            inArray(
              ticketEnvironmentStates.releaseEnvironmentId,
              removed.map((row) => row.id),
            ),
          ),
        );
      const inUse = new Set(withStates.map((row) => row.id));
      const held = removed.filter((row) => inUse.has(row.id));
      if (held.length > 0) {
        const tickets = await ticketsWithFixesIn(
          tx,
          deps.access,
          held.map((row) => row.id),
        );
        return { status: 'environment_in_use', keys: held.map((row) => row.key), ...tickets };
      }
    }

    const now = deps.clock.nowDate();
    const by = actor;
    const before = await loadEnvironments(tx, deps, projectId);
    if (removed.length > 0) {
      await tx
        .update(releaseEnvironments)
        .set({ deletedAt: now, deletedBy: by, updatedAt: now, updatedBy: by })
        .where(
          inArray(
            releaseEnvironments.id,
            removed.map((row) => row.id),
          ),
        );
    }
    const closingKey = environments.find((environment) => environment.isClosing)?.key ?? null;
    const staleClosing = existing
      .filter((row) => row.deletedAt === null && row.isClosing && row.key !== closingKey && requested.has(row.key))
      .map((row) => row.id);
    if (staleClosing.length > 0) {
      await tx
        .update(releaseEnvironments)
        .set({ isClosing: false, updatedAt: now, updatedBy: by })
        .where(inArray(releaseEnvironments.id, staleClosing));
    }
    const rowOf = new Map<string, (typeof existing)[number]>();
    for (const row of existing) {
      const known = rowOf.get(row.key);
      if (known === undefined || (known.deletedAt !== null && row.deletedAt === null)) rowOf.set(row.key, row);
    }
    for (const [position, environment] of environments.entries()) {
      const fields = {
        name: oneSpaced(environment.name),
        position,
        versionUrl: environment.versionUrl,
        versionField: environment.versionField,
        repo: environment.repo,
        isClosing: environment.isClosing,
        statusId: environment.statusKey === null ? null : (statusIdOf.get(environment.statusKey) ?? null),
        graceMs: environment.graceMs,
        pollIntervalMs: environment.pollIntervalMs,
        enabled: environment.enabled,
      };
      const row = rowOf.get(environment.key);
      if (row === undefined) {
        await tx.insert(releaseEnvironments).values({
          id: deps.ids.generate(),
          projectId,
          key: environment.key,
          ...fields,
          createdAt: now,
          createdBy: by,
        });
      } else {
        const readElsewhere =
          row.versionUrl !== environment.versionUrl || row.versionField !== environment.versionField;
        await tx
          .update(releaseEnvironments)
          .set({
            ...fields,
            ...(readElsewhere ? NOT_READ_YET : {}),
            deletedAt: null,
            deletedBy: null,
            updatedAt: now,
            updatedBy: by,
          })
          .where(eq(releaseEnvironments.id, row.id));
      }
    }
    const revision = project.revision + 1;
    await tx.update(projects).set({ revision, updatedAt: now, updatedBy: by }).where(eq(projects.id, projectId));
    const stranded = await strandedByInTx(tx, deps, { projectId, before });
    const closed = {
      count: stranded.length,
      tickets: stranded.slice(0, NAMED_TICKETS).map(({ ticket }) => ticket.key),
    };
    if (closed.count > 0 && !input.closeTickets) throw new ClosingUnasked(closed);
    moved.push(...(await closeStrandedInTx(tx, deps, { projectId, stranded, changedBy: actor })));
    return { status: 'ok', revision, environments: await loadEnvironments(tx, deps, projectId), closed };
  };
  let result: ReplaceReleaseEnvironmentsResult;
  try {
    result = await deps.db.transaction(write);
  } catch (error) {
    if (!(error instanceof ClosingUnasked)) throw error;
    return { status: 'closes_tickets', ...error.closing };
  }
  for (const event of moved) await deps.events.emitStatusChanged(event);
  return result;
}
