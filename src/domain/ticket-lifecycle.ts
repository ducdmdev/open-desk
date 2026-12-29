import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { ticketFixCoverage } from '@desk/database/schemas/ticket-fix-coverage.ts';
import { type TicketFixSource, ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import {
  type EnvironmentCoverage,
  environmentCoverage,
  loadCoverage,
  newestMerge,
  type TicketCoverage,
} from '@desk/domain/fix-coverage.ts';
import { type ProjectAccess, visibleTickets } from '@desk/domain/project-access.ts';
import { projectIdOfTicket } from '@desk/domain/projects.ts';
import { listReleaseEnvironments, type ReleaseEnvironmentView } from '@desk/domain/release-environments.ts';
import { sameRepo } from '@desk/domain/repo-routing.ts';
import { actorLabel, type DbExecutor, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { isRequiredFix } from '@desk/domain/ticket-fixes.ts';
import { TICKET_KEY_PATTERN, ticketKeyCondition } from '@desk/domain/ticket-key.ts';
import { lifecycleOf, loadWorkflow, type WorkflowLifecycle } from '@desk/domain/workflow.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { and, asc, eq, inArray, isNull, max } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

const GITHUB_WEB = 'https://github.com';

export type LifecycleFixView = {
  repo: string;
  prNumber: number;
  url: string;
  source: TicketFixSource;
  mergedAt: string | null;
  backportOfPrNumber: number | null;
  covers: number[];
  required: boolean;
  excluded: { at: string; reason: string; bySystem: boolean } | null;
  supersededAt: string | null;
};

export type LifecycleCoverageView = { covered: number; total: number };

export type LifecycleEnvironmentView = {
  key: string;
  name: string;
  position: number;
  isClosing: boolean;
  enabled: boolean;
  runningVersion: string | null;
  runningSince: string | null;
  fixed: { version: string; deployedAt: string; prNumber: number | null } | null;
  lapsed: { version: string; deployedAt: string; prNumber: number | null } | null;
  coverage: LifecycleCoverageView;
  lastSeenAt: string | null;
};

export type TicketLifecycleView = {
  configured: boolean;
  fixes: LifecycleFixView[];
  fixesHidden: boolean;
  fixMergedAt: string | null;
  environments: LifecycleEnvironmentView[];
};

export type LifecycleSummary = {
  fixMergedAt: string | null;
  environments: {
    key: string;
    name: string;
    statusKey: string | null;
    isClosing: boolean;
    runningVersion: string | null;
    runningSince: string | null;
    fixed: boolean;
    lapsed: boolean;
    covered: number;
    total: number;
    fixedAt?: string;
    fixedVersion?: string;
  }[];
};

type LifecycleDeps = { db: DbExecutor; clock: DateUtility; access: ProjectAccess };

const coveredFix = alias(ticketFixes, 'covered_fix');

function isoOrNull(clock: DateUtility, value: Date | null): string | null {
  return value === null ? null : clock.fromDate(value).toString();
}

export async function lifecycleConfigured(db: DbExecutor): Promise<boolean> {
  const [row] = await db
    .select({ id: workflowStatuses.id })
    .from(workflowStatuses)
    .where(and(eq(workflowStatuses.lifecycleRole, 'fix_merged'), isNull(workflowStatuses.deletedAt)))
    .limit(1);
  return row !== undefined;
}

async function lastSeenBySourceEnvironment(
  db: DbExecutor,
  fingerprintId: string,
  projectId: string,
): Promise<Map<string, Date>> {
  const rows = await db
    .select({ environment: errorSources.environment, lastSeenAt: max(errorEvents.occurredAt) })
    .from(errorEvents)
    .innerJoin(errorSources, eq(errorSources.id, errorEvents.errorSourceId))
    .innerJoin(fingerprints, eq(fingerprints.id, errorEvents.fingerprintId))
    .where(
      and(
        eq(errorEvents.fingerprintId, fingerprintId),
        eq(fingerprints.projectId, projectId),
        isNull(errorEvents.deletedAt),
      ),
    )
    .groupBy(errorSources.environment);
  const seen = new Map<string, Date>();
  for (const row of rows) if (row.lastSeenAt !== null) seen.set(row.environment, row.lastSeenAt);
  return seen;
}

export async function ticketLifecycle(deps: LifecycleDeps, ticketId: string): Promise<TicketLifecycleView> {
  const { db, clock } = deps;
  const [ticket] = await db
    .select({ fingerprintId: tickets.fingerprintId, projectId: tickets.projectId })
    .from(tickets)
    .where(eq(tickets.id, ticketId))
    .limit(1);
  const configured = await lifecycleConfigured(db);
  const environments = ticket === undefined ? [] : await listReleaseEnvironments(deps, ticket.projectId);
  const fixRows = await db
    .select()
    .from(ticketFixes)
    .where(and(eq(ticketFixes.ticketId, ticketId), isNull(ticketFixes.deletedAt)))
    .orderBy(asc(ticketFixes.createdAt), asc(ticketFixes.prNumber));
  const coverRows = await db
    .select({ fixId: ticketFixCoverage.fixId, prNumber: coveredFix.prNumber })
    .from(ticketFixCoverage)
    .innerJoin(coveredFix, eq(coveredFix.id, ticketFixCoverage.coversFixId))
    .where(and(eq(ticketFixCoverage.ticketId, ticketId), isNull(ticketFixCoverage.deletedAt)))
    .orderBy(asc(ticketFixCoverage.createdAt), asc(coveredFix.prNumber));
  const coverage = (await loadCoverage(db, [ticketId], 'current')).get(ticketId);
  const systemActor = actorLabel(SYSTEM_JOB_ACTOR);
  const seen =
    ticket?.fingerprintId == null
      ? new Map<string, Date>()
      : await lastSeenBySourceEnvironment(db, ticket.fingerprintId, ticket.projectId);
  return {
    configured,
    fixesHidden: false,
    fixMergedAt: isoOrNull(clock, newestMerge(fixRows)),
    fixes: fixRows.map((fix) => {
      const covers = coverRows.filter((row) => row.fixId === fix.id).map((row) => row.prNumber);
      return {
        repo: fix.repo,
        prNumber: fix.prNumber,
        url: `${GITHUB_WEB}/${fix.repo}/pull/${fix.prNumber}`,
        source: fix.source,
        mergedAt: isoOrNull(clock, fix.mergedAt),
        backportOfPrNumber: covers[0] ?? null,
        covers,
        required: fix.supersededAt === null && isRequiredFix(fix),
        excluded:
          fix.excludedAt === null
            ? null
            : {
                at: clock.fromDate(fix.excludedAt).toString(),
                reason: fix.excludedReason ?? '',
                bySystem: fix.excludedBy === systemActor,
              },
        supersededAt: isoOrNull(clock, fix.supersededAt),
      };
    }),
    environments: environments.map((environment) => {
      const reached = coverage === undefined ? null : environmentCoverage(coverage, environment.id);
      const lastSeenAt = seen.get(environment.key) ?? null;
      return {
        key: environment.key,
        name: environment.name,
        position: environment.position,
        isClosing: environment.isClosing,
        enabled: environment.enabled,
        runningVersion: environment.lastVersion,
        runningSince: environment.runningSince,
        fixed:
          reached === null || !reached.complete || reached.completedAt === null || reached.version === null
            ? null
            : {
                version: reached.version,
                deployedAt: clock.fromDate(reached.completedAt).toString(),
                prNumber: reached.prNumber ?? 0,
              },
        lapsed:
          reached?.lapsed == null
            ? null
            : {
                version: reached.lapsed.version,
                deployedAt: clock.fromDate(reached.lapsed.completedAt).toString(),
                prNumber: reached.lapsed.prNumber ?? 0,
              },
        coverage: { covered: reached?.covered ?? 0, total: reached?.total ?? 0 },
        lastSeenAt: isoOrNull(clock, lastSeenAt),
      };
    }),
  };
}

export async function ticketLifecycleByKey(deps: LifecycleDeps, key: string): Promise<TicketLifecycleView | null> {
  if (!TICKET_KEY_PATTERN.test(key)) return null;
  const [row] = await deps.db
    .select({ id: tickets.id })
    .from(tickets)
    .where(and(ticketKeyCondition(key), isNull(tickets.deletedAt), visibleTickets(deps.access)))
    .limit(1);
  return row === undefined ? null : ticketLifecycle(deps, row.id);
}

type Summarized = Pick<
  ReleaseEnvironmentView,
  'id' | 'key' | 'name' | 'statusKey' | 'isClosing' | 'lastVersion' | 'runningSince'
>;

function runsSince(clock: DateUtility, reached: EnvironmentCoverage) {
  if (!reached.complete || reached.completedAt === null || reached.version === null) return {};
  return { fixedAt: clock.fromDate(reached.completedAt).toString(), fixedVersion: reached.version };
}

export function summarizeCoverage(
  clock: DateUtility,
  coverage: TicketCoverage,
  environments: readonly Summarized[],
): LifecycleSummary {
  return {
    fixMergedAt: isoOrNull(clock, coverage.fixMergedAt ?? null),
    environments: environments.map((environment) => {
      const reached = environmentCoverage(coverage, environment.id);
      return {
        key: environment.key,
        name: environment.name,
        statusKey: environment.statusKey,
        isClosing: environment.isClosing,
        runningVersion: environment.lastVersion,
        runningSince: environment.runningSince,
        fixed: reached.complete,
        lapsed: reached.lapsed !== null,
        covered: reached.covered,
        total: reached.total,
        ...runsSince(clock, reached),
      };
    }),
  };
}

export async function lifecycleSummaries(
  deps: LifecycleDeps,
  ticketIds: readonly string[],
): Promise<Map<string, LifecycleSummary>> {
  const summaries = new Map<string, LifecycleSummary>();
  if (ticketIds.length === 0 || !(await lifecycleConfigured(deps.db))) return summaries;
  const covered = await loadCoverage(deps.db, ticketIds, 'current');
  if (covered.size === 0) return summaries;
  const owners = await deps.db
    .select({ id: tickets.id, projectId: tickets.projectId, category: workflowStatuses.category })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(and(inArray(tickets.id, [...covered.keys()]), visibleTickets(deps.access)));
  const environmentsOf = new Map<string, ReleaseEnvironmentView[]>();
  for (const projectId of new Set(owners.map((owner) => owner.projectId))) {
    environmentsOf.set(projectId, await listReleaseEnvironments(deps, projectId));
  }
  const ownerOf = new Map(owners.map((owner) => [owner.id, owner]));
  for (const [ticketId, coverage] of covered) {
    const owner = ownerOf.get(ticketId);
    if (owner === undefined) continue;
    const environments = environmentsOf.get(owner.projectId) ?? [];
    const on = new Set(environments.flatMap((environment) => (environment.enabled ? [environment.key] : [])));
    const closed = owner.category === 'done';
    const summary = summarizeCoverage(deps.clock, coverage, environments);
    const happened = summary.environments.filter(
      (entry) => on.has(entry.key) || entry.fixed || (closed && entry.lapsed),
    );
    summaries.set(ticketId, { ...summary, environments: happened });
  }
  return summaries;
}

export async function lifecycleForRepo(
  deps: LifecycleDeps,
  input: { ticketId: string; repo: string; tracked: boolean },
): Promise<WorkflowLifecycle> {
  const projectId = await projectIdOfTicket(deps.db, input.ticketId);
  const environments = await listReleaseEnvironments(deps, projectId);
  const lifecycle = lifecycleOf(await loadWorkflow(deps.db), environments);
  const released =
    input.tracked && environments.some((environment) => environment.enabled && sameRepo(environment.repo, input.repo));
  return released ? lifecycle : { ...lifecycle, fixMerged: null, configured: false };
}
