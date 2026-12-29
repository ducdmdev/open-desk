import { ticketEnvironmentStates } from '@desk/database/schemas/ticket-environment-states.ts';
import { ticketFixCoverage } from '@desk/database/schemas/ticket-fix-coverage.ts';
import { type TicketFixSource, ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { listEpisodes, MAX_EPISODES } from '@desk/domain/environment-episodes.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import { parseVersion } from '@desk/domain/version.ts';
import { and, inArray, isNull } from 'drizzle-orm';

export type CoverageFix = {
  id: string;
  repo: string;
  prNumber: number;
  source: TicketFixSource;
  excluded: boolean;
};

export type CoverageLink = { fixId: string; coversFixId: string };

export type CoverageState = { environmentId: string; fixId: string; version: string; deployedAt: Date };

export type CoverageView = 'history' | 'current';

export type RunningSpan = { version: string; firstSeenAt: Date };

export type RunningSpans = ReadonlyMap<string, readonly RunningSpan[]>;

export type LapsedCoverage = { version: string; completedAt: Date; prNumber: number | null };

export type EnvironmentCoverage = {
  covered: number;
  total: number;
  complete: boolean;
  completedAt: Date | null;
  version: string | null;
  prNumber: number | null;
  lapsed: LapsedCoverage | null;
};

export type TicketCoverage = {
  required: CoverageFix[];
  environments: ReadonlyMap<string, EnvironmentCoverage>;
  fixMergedAt?: Date | null;
};

type Reach = { deployedAt: Date; version: string; fixId: string; requiredId: string };

export function isRequired(fix: Pick<CoverageFix, 'source' | 'excluded'>): boolean {
  return fix.source !== 'backport' && !fix.excluded;
}

function earlier(left: Reach, right: Reach): boolean {
  return left.deployedAt.getTime() < right.deployedAt.getTime();
}

function byReach(left: { reach: Reach; prNumber: number }, right: { reach: Reach; prNumber: number }): number {
  const difference = left.reach.deployedAt.getTime() - right.reach.deployedAt.getTime();
  return difference !== 0 ? difference : left.prNumber - right.prNumber;
}

function versionOrder(left: string, right: string): number | null {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (a === null || b === null) return null;
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

function runStartOf(spans: readonly RunningSpan[], version: string): Date | null {
  let start: Date | null = null;
  for (const span of [...spans].reverse()) {
    const order = versionOrder(span.version, version);
    if (order === null || order < 0) return start;
    start = span.firstSeenAt;
  }
  return spans.length < MAX_EPISODES ? start : null;
}

type SplitStates = { kept: CoverageState[]; dropped: CoverageState[] };

function splitByRunning(states: readonly CoverageState[], running: RunningSpans): SplitStates {
  const split: SplitStates = { kept: [], dropped: [] };
  for (const state of states) {
    const spans = running.get(state.environmentId);
    const now = spans?.at(-1);
    if (spans === undefined || now === undefined) {
      split.kept.push(state);
      continue;
    }
    const order = versionOrder(state.version, now.version);
    if ((order === null && state.version !== now.version) || (order !== null && order > 0)) {
      split.dropped.push(state);
      continue;
    }
    const since = runStartOf(spans, state.version);
    split.kept.push(
      since === null || since.getTime() <= state.deployedAt.getTime() ? state : { ...state, deployedAt: since },
    );
  }
  return split;
}

function reachedBy(
  required: readonly CoverageFix[],
  fixById: ReadonlyMap<string, CoverageFix>,
  covering: ReadonlyMap<string, readonly string[]>,
  states: readonly CoverageState[],
): Map<string, EnvironmentCoverage> {
  const reached = new Map<string, Map<string, Reach>>();
  for (const state of states) {
    for (const requiredId of covering.get(state.fixId) ?? []) {
      const reach: Reach = { deployedAt: state.deployedAt, version: state.version, fixId: state.fixId, requiredId };
      const perRequired = reached.get(state.environmentId) ?? new Map<string, Reach>();
      const known = perRequired.get(requiredId);
      if (known === undefined || earlier(reach, known)) perRequired.set(requiredId, reach);
      reached.set(state.environmentId, perRequired);
    }
  }
  const environments = new Map<string, EnvironmentCoverage>();
  for (const [environmentId, perRequired] of reached) {
    const reaches = [...perRequired.values()];
    const complete = required.length > 0 && reaches.length === required.length;
    const completing = complete
      ? reaches
          .map((reach) => ({ reach, prNumber: fixById.get(reach.requiredId)?.prNumber ?? 0 }))
          .sort(byReach)
          .at(-1)?.reach
      : undefined;
    environments.set(environmentId, {
      covered: reaches.length,
      total: required.length,
      complete,
      completedAt: completing === undefined ? null : completing.deployedAt,
      version: completing === undefined ? null : completing.version,
      prNumber: completing === undefined ? null : (fixById.get(completing.fixId)?.prNumber ?? null),
      lapsed: null,
    });
  }
  return environments;
}

function lapsedOf(dropped: readonly CoverageState[], fixById: ReadonlyMap<string, CoverageFix>): LapsedCoverage | null {
  const newest = [...dropped]
    .sort(
      (left, right) =>
        (versionOrder(left.version, right.version) ?? 0) || left.deployedAt.getTime() - right.deployedAt.getTime(),
    )
    .at(-1);
  if (newest === undefined) return null;
  return {
    version: newest.version,
    completedAt: newest.deployedAt,
    prNumber: fixById.get(newest.fixId)?.prNumber ?? null,
  };
}

export function coverageOf(input: {
  fixes: readonly CoverageFix[];
  links: readonly CoverageLink[];
  states: readonly CoverageState[];
  running?: RunningSpans;
}): TicketCoverage {
  const required = input.fixes.filter(isRequired);
  const requiredIds = new Set(required.map((fix) => fix.id));
  const fixById = new Map(input.fixes.map((fix) => [fix.id, fix]));
  const covering = new Map<string, string[]>();
  for (const fix of required) covering.set(fix.id, [fix.id]);
  for (const link of input.links) {
    if (!requiredIds.has(link.coversFixId) || !fixById.has(link.fixId)) continue;
    const covered = covering.get(link.fixId) ?? [];
    if (!covered.includes(link.coversFixId)) covered.push(link.coversFixId);
    covering.set(link.fixId, covered);
  }
  const history = reachedBy(required, fixById, covering, input.states);
  if (input.running === undefined) return { required, environments: history };
  const split = splitByRunning(input.states, input.running);
  const environments = reachedBy(required, fixById, covering, split.kept);
  for (const [environmentId, past] of history) {
    if (!past.complete || environments.get(environmentId)?.complete === true) continue;
    const lapsed = lapsedOf(
      split.dropped.filter((state) => state.environmentId === environmentId && covering.has(state.fixId)),
      fixById,
    );
    if (lapsed === null) continue;
    environments.set(environmentId, {
      covered: 0,
      total: required.length,
      complete: false,
      completedAt: null,
      version: null,
      prNumber: null,
      ...environments.get(environmentId),
      lapsed,
    });
  }
  return { required, environments };
}

export function environmentCoverage(coverage: TicketCoverage, environmentId: string): EnvironmentCoverage {
  return (
    coverage.environments.get(environmentId) ?? {
      covered: 0,
      total: coverage.required.length,
      complete: false,
      completedAt: null,
      version: null,
      prNumber: null,
      lapsed: null,
    }
  );
}

export function completeEnvironmentIds(coverage: TicketCoverage | undefined): Set<string> {
  const complete = new Set<string>();
  for (const [environmentId, environment] of coverage?.environments ?? []) {
    if (environment.complete) complete.add(environmentId);
  }
  return complete;
}

type Merged = { mergedAt: Date | null; excludedAt: Date | null; supersededAt?: Date | null };

export function newestMerge(fixes: readonly Merged[]): Date | null {
  const counting = fixes.filter((fix) => fix.excludedAt === null && fix.supersededAt == null);
  return counting.reduce<Date | null>(
    (newest, { mergedAt }) =>
      mergedAt === null || (newest !== null && newest.getTime() >= mergedAt.getTime()) ? newest : mergedAt,
    null,
  );
}

function grouped<T extends { ticketId: string }>(rows: readonly T[]): Map<string, T[]> {
  const byTicket = new Map<string, T[]>();
  for (const row of rows) byTicket.set(row.ticketId, [...(byTicket.get(row.ticketId) ?? []), row]);
  return byTicket;
}

async function loadRunning(db: DbExecutor, environmentIds: readonly string[]): Promise<RunningSpans> {
  const running = new Map<string, RunningSpan[]>();
  for (const [environmentId, episodes] of await listEpisodes(db, environmentIds)) {
    if (episodes.at(-1)?.endedAt !== null) continue;
    running.set(
      environmentId,
      episodes.map((episode) => ({ version: episode.version, firstSeenAt: episode.firstSeenAt })),
    );
  }
  return running;
}

export async function loadCoverage(
  db: DbExecutor,
  ticketIds: readonly string[],
  view: CoverageView,
): Promise<Map<string, TicketCoverage>> {
  const coverage = new Map<string, TicketCoverage>();
  if (ticketIds.length === 0) return coverage;
  const ids = [...ticketIds];
  const fixRows = await db
    .select({
      ticketId: ticketFixes.ticketId,
      id: ticketFixes.id,
      repo: ticketFixes.repo,
      prNumber: ticketFixes.prNumber,
      source: ticketFixes.source,
      excludedAt: ticketFixes.excludedAt,
      mergedAt: ticketFixes.mergedAt,
    })
    .from(ticketFixes)
    .where(and(inArray(ticketFixes.ticketId, ids), isNull(ticketFixes.deletedAt), isNull(ticketFixes.supersededAt)));
  if (fixRows.length === 0) return coverage;
  const linkRows = await db
    .select({
      ticketId: ticketFixCoverage.ticketId,
      fixId: ticketFixCoverage.fixId,
      coversFixId: ticketFixCoverage.coversFixId,
    })
    .from(ticketFixCoverage)
    .where(and(inArray(ticketFixCoverage.ticketId, ids), isNull(ticketFixCoverage.deletedAt)));
  const stateRows = await db
    .select({
      ticketId: ticketEnvironmentStates.ticketId,
      environmentId: ticketEnvironmentStates.releaseEnvironmentId,
      fixId: ticketEnvironmentStates.fixId,
      version: ticketEnvironmentStates.version,
      deployedAt: ticketEnvironmentStates.deployedAt,
    })
    .from(ticketEnvironmentStates)
    .where(and(inArray(ticketEnvironmentStates.ticketId, ids), isNull(ticketEnvironmentStates.deletedAt)));
  const running =
    view === 'current' ? await loadRunning(db, [...new Set(stateRows.map((row) => row.environmentId))]) : undefined;
  const links = grouped(linkRows);
  const states = grouped(stateRows);
  for (const [ticketId, rows] of grouped(fixRows)) {
    const found = coverageOf({
      fixes: rows.map((row) => ({
        id: row.id,
        repo: row.repo,
        prNumber: row.prNumber,
        source: row.source,
        excluded: row.excludedAt !== null,
      })),
      links: links.get(ticketId) ?? [],
      states: states.get(ticketId) ?? [],
      ...(running === undefined ? {} : { running }),
    });
    coverage.set(ticketId, { ...found, fixMergedAt: newestMerge(rows) });
  }
  return coverage;
}
