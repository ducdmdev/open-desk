import { firstHeartbeatAt, getCollectorStatus, type ObservationDeps } from '@desk/domain/collector.ts';
import { hasWorkingCollectorToken } from '@desk/domain/collector-tokens.ts';
import {
  type ErrorSourceHealth,
  type ErrorSourceView,
  firstReadAttempts,
  getErrorSourceCursors,
  healthOf,
  lastErrorTimes,
} from '@desk/domain/error-sources.ts';
import { sourcesAtTheirLimit, TOO_MANY_NEW_ERRORS } from '@desk/domain/new-ticket-limit.ts';
import type { SourceKind } from '@desk/domain/source-kinds.ts';
import { hasWorkingToken, tokenHolderOf, usedSources } from '@desk/domain/source-tokens.ts';

export type SourceStateDeps = ObservationDeps & {
  sourceKinds: readonly SourceKind[];
  newTicketsPerHour?: number;
};

export const SILENT_COLLECTOR = 'collector_silent';
export const STALE_READ = 'read_stale';

const COLLECTOR_CLOCK_SKEW_MS = 5 * 60_000;

export type ReadProblem = { code: string; stream: string | null; since: string; neverRead?: true };

type Clocked = Pick<SourceStateDeps, 'clock'>;

function millisOf(deps: Clocked, moment: string): number {
  return deps.clock.parseIso(moment).epochMilliseconds;
}

function reaches(deps: Clocked, watermarkAt: string | null, moment: string | null, slackMs = 0): boolean {
  return watermarkAt !== null && moment !== null && millisOf(deps, watermarkAt) >= millisOf(deps, moment) - slackMs;
}

function laterOf(deps: Clocked, left: string | null, right: string): string {
  if (left === null) return right;
  return millisOf(deps, left) > millisOf(deps, right) ? left : right;
}

async function collectorProblem(deps: SourceStateDeps, errorSource: ErrorSourceView): Promise<ReadProblem | null> {
  const { collector, health } = await getCollectorStatus(deps, errorSource);
  if (health === null || health.healthy) return null;
  if (health.silent) {
    return { code: SILENT_COLLECTOR, stream: null, since: collector?.lastSeenAt ?? errorSource.createdAt };
  }
  const failing = health.sources.find((source) => !source.healthy);
  if (failing === undefined) return null;
  const reported = collector?.sources.find((source) => source.source === failing.source);
  const problem = { code: reported?.lastError ?? STALE_READ, stream: failing.source };
  const started = await firstHeartbeatAt(deps, errorSource);
  const wasRead = (watermarkAt: string | null) => reaches(deps, watermarkAt, started, COLLECTOR_CLOCK_SKEW_MS);
  if (collector?.sources.some((source) => wasRead(source.watermarkAt)) !== true) {
    return { ...problem, since: errorSource.createdAt, neverRead: true };
  }
  const readUpTo = reported?.watermarkAt ?? null;
  return { ...problem, since: (wasRead(readUpTo) ? readUpTo : started) ?? errorSource.createdAt };
}

export async function readSourceProblem(
  deps: SourceStateDeps,
  errorSource: ErrorSourceView,
  health: ErrorSourceHealth,
): Promise<ReadProblem | null> {
  if (health === 'off' || health === 'broken') return null;
  const kind = deps.sourceKinds.find((candidate) => candidate.kind === errorSource.kind);
  if (kind?.heartbeat === true) return health === 'failing' ? collectorProblem(deps, errorSource) : null;
  if (kind?.pulls !== true) return null;
  const cursors = await getErrorSourceCursors(deps, errorSource.id);
  const failed = cursors.find((cursor) => cursor.lastError !== null && cursor.lastError !== TOO_MANY_NEW_ERRORS);
  if (failed === undefined && health !== 'failing') return null;
  const cursor = failed ?? cursors[0];
  const problem = { code: failed?.lastError ?? STALE_READ, stream: failed?.source ?? null };
  const tried = await firstReadAttempts(deps, errorSource.id);
  const read = cursors.some(
    (entry) => entry.seenKeys > 0 || reaches(deps, entry.watermarkAt, tried.get(entry.source) ?? null),
  );
  if (!read) return { ...problem, since: errorSource.createdAt, neverRead: true };
  const firstTry = tried.get(cursor?.source ?? '') ?? errorSource.createdAt;
  return { ...problem, since: laterOf(deps, cursor?.watermarkAt ?? null, firstTry) };
}

async function lacksToken(
  deps: SourceStateDeps,
  kind: SourceKind | undefined,
  errorSourceId: string,
): Promise<boolean> {
  const holder = tokenHolderOf(kind);
  if (holder === null) return false;
  const works = holder === 'source' ? hasWorkingToken : hasWorkingCollectorToken;
  return !(await works(deps, errorSourceId));
}

export async function readSourceState(
  deps: SourceStateDeps,
  errorSource: ErrorSourceView,
  scansHealthy: () => Promise<boolean | null>,
): Promise<ErrorSourceHealth> {
  if (!errorSource.enabled) return 'off';
  if (errorSource.issues !== null) return 'broken';
  const { id } = errorSource;
  const kind = deps.sourceKinds.find((candidate) => candidate.kind === errorSource.kind);
  if (await lacksToken(deps, kind, id)) return 'no_token';
  const limited = (await sourcesAtTheirLimit(deps, [id])).has(id);
  if (kind?.heartbeat === true) {
    const { collector, health } = await getCollectorStatus(deps, errorSource);
    return healthOf({ heard: collector !== null, healthy: health?.healthy ?? null, limited });
  }
  if (kind?.pulls === true) {
    const cursors = await getErrorSourceCursors(deps, id);
    const heard = cursors.some((cursor) => cursor.watermarkAt !== null);
    return healthOf({ heard, healthy: await scansHealthy(), limited });
  }
  const heard = (await usedSources(deps, [id])).has(id) || (await lastErrorTimes(deps, [id])).has(id);
  return healthOf({ heard, healthy: true, limited });
}
