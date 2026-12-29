import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { errorSources, type IgnoredReason } from '@desk/database/schemas/error-sources.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { sourceCursors } from '@desk/database/schemas/source-cursors.ts';
import type { IgnoreTally } from '@desk/domain/ignore-tally.ts';
import type { TriageRequest } from '@desk/domain/ingest.ts';
import { TOO_MANY_NEW_ERRORS } from '@desk/domain/new-ticket-limit.ts';
import { personNamed } from '@desk/domain/person-name.ts';
import { ofVisibleSource, type ProjectAccess, visibleRecords } from '@desk/domain/project-access.ts';
import { findProjectByKey } from '@desk/domain/projects.ts';
import {
  KIND_NAME,
  type OpenSource,
  openSource,
  queryTokenInput,
  type SettingsIssue,
  type SettingsRecord,
  type SourceKind,
  sameSettings,
} from '@desk/domain/source-kinds.ts';
import { revokeAllSourceTokens } from '@desk/domain/source-tokens.ts';
import type { DbExecutor, DeskTx, TicketDeps } from '@desk/domain/ticket-context.ts';
import { allowValue } from '@desk/utilities/allowlist-formats.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { PrivacyProfile } from '@desk/utilities/redact.ts';
import { oneSpaced } from '@desk/utilities/spaces.ts';
import { and, asc, eq, inArray, isNotNull, isNull, max } from 'drizzle-orm';
import { z } from 'zod';

const ERROR_SOURCE_KEY = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const ErrorSourceFields = {
  displayName: z.string().overwrite(oneSpaced).nonempty().max(120),
  kind: z.string().regex(KIND_NAME),
  environment: queryTokenInput,
  services: z.array(queryTokenInput).max(20).nullish(),
  enabled: z.boolean().nullish(),
  settings: z.record(z.string(), z.unknown()),
};

export const ErrorSourceInputSchema = z
  .object({ key: z.string().regex(ERROR_SOURCE_KEY), ...ErrorSourceFields })
  .strict();

const revisionRead = z.number().int().min(1);

export const ErrorSourcePatchSchema = z
  .object({
    revision: revisionRead,
    displayName: ErrorSourceFields.displayName.nullish(),
    kind: ErrorSourceFields.kind.nullish(),
    environment: ErrorSourceFields.environment.nullish(),
    services: ErrorSourceFields.services,
    enabled: ErrorSourceFields.enabled,
    settings: ErrorSourceFields.settings.nullish(),
  })
  .strict()
  .refine((body) => Object.keys(body).some((field) => field !== 'revision'), { message: 'empty patch' });

export const ErrorSourceRevisionQuery = z.object({ revision: z.coerce.number().int().min(1) });

export type ErrorSourceInput = z.output<typeof ErrorSourceInputSchema>;
export type ErrorSourcePatch = Omit<z.output<typeof ErrorSourcePatchSchema>, 'revision'>;

export type ScanTarget<T extends OpenSource = OpenSource> = {
  key: string;
  services: string[];
  privacy?: PrivacyProfile;
  source: T;
};

export type ErrorSourceView = {
  id: string;
  key: string;
  project: string;
  displayName: string;
  kind: string;
  kindLabel: string | null;
  environment: string;
  services: string[];
  enabled: boolean;
  settings: SettingsRecord;
  issues: SettingsIssue[] | null;
  revision: number;
  createdAt: string;
  updatedAt: string | null;
};

export type CursorView = {
  source: string;
  watermarkAt: string | null;
  lastRunAt: string | null;
  lastError: string | null;
  seenKeys: number;
};

export type SourceReport = {
  source: string;
  status: 'ok' | 'error';
  read: number;
  skipped: number;
  sent: number;
  accepted: number;
  duplicates: number;
  ignored: number;
  rejected: number;
  failed: number;
  truncated: boolean;
  limited?: boolean;
  watermarkAt: string | null;
  error: string | null;
};

export type ErrorSourceScanReport = {
  errorSourceKey: string;
  startedAt: string;
  finishedAt: string;
  sources: SourceReport[];
  needsTriage: TriageRequest[];
};

export type ScanSourceState = {
  source: string;
  failures: number;
  nextAttemptAt: string | null;
  lastError: string | null;
};

export type ScanLoopState = {
  running: boolean;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  sources: ScanSourceState[];
};

export type ScanNowResult =
  | { status: 'ok'; report: ErrorSourceScanReport }
  | { status: 'not_found' }
  | { status: 'disabled' }
  | { status: 'not_supported'; kind: string }
  | { status: 'broken' }
  | { status: 'busy' };

export type ScanControl = {
  scanNow(errorSourceKey: string): Promise<ScanNowResult>;
  state(errorSourceKey: string): ScanLoopState | null;
};

export const HEALTH_MAX_SOURCE_FAILURES = 3;
export const HEALTH_MIN_STALE_MS = 15 * 60_000;
export const HEALTH_STALE_SCAN_INTERVALS = 10;

export type SourceVerdict = { source: string; failures: number; stale: boolean; healthy: boolean };
export type ErrorSourceVerdict = { healthy: boolean; staleAfterMs: number | null; sources: SourceVerdict[] };

export function staleAfterMsOf(scanIntervalMs: number | undefined): number | null {
  return scanIntervalMs === undefined
    ? null
    : Math.max(HEALTH_MIN_STALE_MS, HEALTH_STALE_SCAN_INTERVALS * scanIntervalMs);
}

export function judgeErrorSourceScans(input: {
  clock: DateUtility;
  staleAfterMs: number | null;
  maxSourceFailures: number;
  target: ScanTarget;
  loop: ScanLoopState | null;
  cursors: CursorView[];
}): ErrorSourceVerdict {
  const { clock, staleAfterMs, maxSourceFailures, target, loop, cursors } = input;
  const nowMs = clock.nowMs();
  const sources = target.source.streams.map((source): SourceVerdict => {
    const failures = loop?.sources.find((candidate) => candidate.source === source)?.failures ?? 0;
    const cursor = cursors.find((candidate) => candidate.source === source);
    const watermarkAt = cursor?.watermarkAt ?? null;
    const stale =
      staleAfterMs !== null &&
      watermarkAt !== null &&
      cursor?.lastError !== TOO_MANY_NEW_ERRORS &&
      nowMs - clock.parseIso(watermarkAt).epochMilliseconds > staleAfterMs;
    return { source, failures, stale, healthy: failures < maxSourceFailures && !stale };
  });
  return { healthy: sources.every((source) => source.healthy), staleAfterMs, sources };
}

export type ErrorSourceDeps = Pick<TicketDeps, 'db' | 'clock' | 'ids' | 'access'> & {
  sourceKinds: readonly SourceKind[];
};
type ReadDeps = Pick<ErrorSourceDeps, 'db' | 'clock' | 'access' | 'sourceKinds'>;

type ErrorSourceRow = typeof errorSources.$inferSelect;

function toView(
  deps: Pick<ErrorSourceDeps, 'clock' | 'sourceKinds'>,
  row: ErrorSourceRow,
  project: string,
): ErrorSourceView {
  const opened = openSource(deps.sourceKinds, row);
  return {
    id: row.id,
    key: row.key,
    project,
    displayName: row.displayName,
    kind: row.kind,
    kindLabel: opened.status === 'ok' ? opened.source.label : null,
    environment: row.environment,
    services: row.services,
    enabled: row.enabled,
    settings: opened.status === 'ok' ? opened.source.settings : row.settings,
    issues: opened.status === 'ok' ? null : opened.issues,
    revision: row.revision,
    createdAt: deps.clock.fromDate(row.createdAt).toString(),
    updatedAt: row.updatedAt === null ? null : deps.clock.fromDate(row.updatedAt).toString(),
  };
}

const live = isNull(errorSources.deletedAt);

function sourcesWithProject(db: DbExecutor) {
  return db
    .select({ row: errorSources, project: projects.key })
    .from(errorSources)
    .innerJoin(projects, eq(projects.id, errorSources.projectId));
}

export async function listErrorSources(
  deps: ReadDeps,
  filter: { project?: string | undefined } = {},
): Promise<ErrorSourceView[]> {
  const rows = await sourcesWithProject(deps.db)
    .where(
      and(
        live,
        visibleRecords(deps.access),
        filter.project === undefined ? undefined : eq(projects.key, filter.project),
      ),
    )
    .orderBy(asc(errorSources.key));
  return rows.map(({ row, project }) => toView(deps, row, project));
}

export async function retiredSourceKeys(deps: ReadDeps, listed: readonly string[]): Promise<string[]> {
  const rows = await deps.db
    .select({ key: errorSources.key })
    .from(errorSources)
    .where(visibleRecords(deps.access))
    .orderBy(asc(errorSources.key));
  return rows.map((row) => row.key).filter((key) => !listed.includes(key));
}

export async function getErrorSource(deps: ReadDeps, key: string): Promise<ErrorSourceView | null> {
  const [found] = await sourcesWithProject(deps.db)
    .where(and(eq(errorSources.key, key), live, visibleRecords(deps.access)))
    .limit(1);
  return found === undefined ? null : toView(deps, found.row, found.project);
}

export type IgnoredReports = { count: number; lastAt: string; reason: IgnoredReason };

export async function ignoredReports(
  deps: Pick<ErrorSourceDeps, 'db' | 'clock' | 'access'> & { ignoreTally?: IgnoreTally | undefined },
  errorSourceIds: readonly string[],
): Promise<Map<string, IgnoredReports>> {
  if (errorSourceIds.length === 0) return new Map();
  await deps.ignoreTally?.flush(deps.db);
  const rows = await deps.db
    .select({
      id: errorSources.id,
      count: errorSources.ignoredCount,
      at: errorSources.lastIgnoredAt,
      reason: errorSources.lastIgnoredReason,
    })
    .from(errorSources)
    .where(and(inArray(errorSources.id, [...errorSourceIds]), visibleRecords(deps.access)));
  return new Map(
    rows.flatMap(({ id, count, at, reason }) =>
      at === null || reason === null ? [] : [[id, { count, lastAt: deps.clock.fromDate(at).toString(), reason }]],
    ),
  );
}

export async function lastErrorTimes(
  deps: Pick<ErrorSourceDeps, 'db' | 'clock' | 'access'>,
  errorSourceIds: readonly string[],
): Promise<Map<string, string>> {
  if (errorSourceIds.length === 0) return new Map();
  const rows = await deps.db
    .select({ id: errorEvents.errorSourceId, at: max(errorEvents.occurredAt) })
    .from(errorEvents)
    .where(
      and(
        inArray(errorEvents.errorSourceId, [...errorSourceIds]),
        isNull(errorEvents.deletedAt),
        ofVisibleSource(deps.db, deps.access, errorEvents.errorSourceId),
      ),
    )
    .groupBy(errorEvents.errorSourceId);
  return new Map(rows.flatMap((row) => (row.at === null ? [] : [[row.id, deps.clock.fromDate(row.at).toString()]])));
}

export type ErrorSourceHealth =
  | 'off'
  | 'waiting'
  | 'healthy'
  | 'failing'
  | 'limited'
  | 'unknown'
  | 'broken'
  | 'no_token';

export function healthOf(input: { heard: boolean; healthy: boolean | null; limited: boolean }): ErrorSourceHealth {
  if (input.healthy === false) return 'failing';
  if (input.limited) return 'limited';
  if (input.healthy === null) return 'unknown';
  return input.heard ? 'healthy' : 'waiting';
}

export type CreateErrorSourceResult =
  | { status: 'created'; errorSource: ErrorSourceView }
  | { status: 'invalid_settings'; issues: SettingsIssue[] }
  | { status: 'project_not_found' }
  | { status: 'key_taken' }
  | { status: 'key_retired' };

export async function createErrorSource(
  deps: ErrorSourceDeps,
  input: { project: string; input: ErrorSourceInput; actor: string },
): Promise<CreateErrorSourceResult> {
  const opened = openSource(deps.sourceKinds, input.input);
  if (opened.status === 'broken') return { status: 'invalid_settings', issues: opened.issues };
  const { key, displayName, kind, environment, services, enabled } = input.input;
  return deps.db.transaction(async (tx): Promise<CreateErrorSourceResult> => {
    const project = await findProjectByKey(tx, input.project, deps.access);
    if (project === null) return { status: 'project_not_found' };
    const [row] = await tx
      .insert(errorSources)
      .values({
        id: deps.ids.generate(),
        projectId: project.id,
        key,
        displayName: oneSpaced(displayName),
        kind,
        environment,
        settings: opened.source.settings,
        services: services ?? [],
        enabled: enabled ?? true,
        createdAt: deps.clock.nowDate(),
        createdBy: input.actor,
      })
      .onConflictDoNothing({ target: errorSources.key })
      .returning();
    if (row !== undefined) return { status: 'created', errorSource: toView(deps, row, project.key) };
    const [removed] = await tx
      .select({ id: errorSources.id })
      .from(errorSources)
      .where(and(eq(errorSources.key, key), isNotNull(errorSources.deletedAt), visibleRecords(deps.access)));
    return { status: removed === undefined ? 'key_taken' : 'key_retired' };
  });
}

export type ErrorSourceStale = {
  status: 'error_source_changed';
  errorSource: ErrorSourceView;
  changedBy: string | null;
  changedAt: string;
};

export type UpdateErrorSourceResult =
  | { status: 'updated'; errorSource: ErrorSourceView }
  | { status: 'invalid_settings'; issues: SettingsIssue[] }
  | { status: 'not_found' }
  | ErrorSourceStale;

export type DeleteErrorSourceResult = { status: 'deleted' } | { status: 'not_found' } | ErrorSourceStale;

async function lockedSource(tx: DeskTx, access: ProjectAccess, input: { project: string; key: string }) {
  const [found] = await sourcesWithProject(tx)
    .where(
      and(
        eq(errorSources.key, input.key),
        eq(projects.key, input.project),
        isNull(projects.deletedAt),
        live,
        visibleRecords(access),
      ),
    )
    .limit(1)
    .for('no key update', { of: errorSources });
  return found;
}

async function changedSince(
  tx: DeskTx,
  deps: Pick<ErrorSourceDeps, 'clock' | 'sourceKinds'>,
  row: ErrorSourceRow,
  project: string,
): Promise<ErrorSourceStale> {
  return {
    status: 'error_source_changed',
    errorSource: toView(deps, row, project),
    changedBy: await personNamed(tx, row.updatedBy ?? row.createdBy),
    changedAt: deps.clock.fromDate(row.updatedAt ?? row.createdAt).toString(),
  };
}

function sameSource(row: ErrorSourceRow, next: ReturnType<typeof patched>): boolean {
  return (
    row.displayName === next.displayName &&
    row.kind === next.kind &&
    row.environment === next.environment &&
    row.enabled === next.enabled &&
    sameSettings(row.services, next.services) &&
    sameSettings(row.settings, next.settings)
  );
}

function patched(row: ErrorSourceRow, patch: ErrorSourcePatch) {
  return {
    displayName: patch.displayName == null ? row.displayName : oneSpaced(patch.displayName),
    kind: patch.kind ?? row.kind,
    settings: patch.settings ?? row.settings,
    environment: patch.environment ?? row.environment,
    services: patch.services === undefined ? row.services : (patch.services ?? []),
    enabled: patch.enabled ?? row.enabled,
  };
}

export async function updateErrorSource(
  deps: ErrorSourceDeps,
  input: { project: string; key: string; revision: number; patch: ErrorSourcePatch; actor: string },
): Promise<UpdateErrorSourceResult> {
  return deps.db.transaction(async (tx): Promise<UpdateErrorSourceResult> => {
    const found = await lockedSource(tx, deps.access, input);
    if (found === undefined) return { status: 'not_found' };
    const { row } = found;
    if (row.revision !== input.revision) return changedSince(tx, deps, row, found.project);
    const { patch } = input;
    const next = patched(row, patch);
    if (patch.kind != null || patch.settings != null) {
      const opened = openSource(deps.sourceKinds, next);
      if (opened.status === 'broken') return { status: 'invalid_settings', issues: opened.issues };
      next.settings = opened.source.settings;
    }
    if (sameSource(row, next)) return { status: 'updated', errorSource: toView(deps, row, found.project) };
    const [updated] = await tx
      .update(errorSources)
      .set({ ...next, revision: row.revision + 1, updatedAt: deps.clock.nowDate(), updatedBy: input.actor })
      .where(eq(errorSources.id, row.id))
      .returning();
    if (updated === undefined) throw new Error('error source vanished inside its transaction');
    if (updated.kind !== row.kind) {
      await revokeAllSourceTokens(tx, { errorSourceId: row.id, at: deps.clock.nowDate(), actor: input.actor });
    }
    return { status: 'updated', errorSource: toView(deps, updated, found.project) };
  });
}

export async function deleteErrorSource(
  deps: ErrorSourceDeps,
  input: { project: string; key: string; revision: number; actor: string },
): Promise<DeleteErrorSourceResult> {
  return deps.db.transaction(async (tx): Promise<DeleteErrorSourceResult> => {
    const found = await lockedSource(tx, deps.access, input);
    if (found === undefined) return { status: 'not_found' };
    const { row } = found;
    if (row.revision !== input.revision) return changedSince(tx, deps, row, found.project);
    const now = deps.clock.nowDate();
    await tx
      .update(errorSources)
      .set({
        deletedAt: now,
        deletedBy: input.actor,
        revision: row.revision + 1,
        updatedAt: now,
        updatedBy: input.actor,
      })
      .where(eq(errorSources.id, row.id));
    await revokeAllSourceTokens(tx, { errorSourceId: row.id, at: now, actor: input.actor });
    return { status: 'deleted' };
  });
}

export async function getErrorSourceCursors(
  deps: Pick<ErrorSourceDeps, 'db' | 'clock' | 'access'>,
  errorSourceId: string,
): Promise<CursorView[]> {
  const rows = await deps.db
    .select()
    .from(sourceCursors)
    .where(
      and(
        eq(sourceCursors.errorSourceId, errorSourceId),
        isNull(sourceCursors.deletedAt),
        ofVisibleSource(deps.db, deps.access, sourceCursors.errorSourceId),
      ),
    )
    .orderBy(asc(sourceCursors.source));
  const iso = (value: Date | null) => (value === null ? null : deps.clock.fromDate(value).toString());
  return rows.map((row) => ({
    source: row.source,
    watermarkAt: iso(row.watermarkAt),
    lastRunAt: iso(row.lastRunAt),
    lastError: row.lastError,
    seenKeys: row.seenKeysWindow.length,
  }));
}

export async function firstReadAttempts(
  deps: Pick<ErrorSourceDeps, 'db' | 'clock' | 'access'>,
  errorSourceId: string,
): Promise<Map<string, string>> {
  const rows = await deps.db
    .select({ source: sourceCursors.source, at: sourceCursors.createdAt })
    .from(sourceCursors)
    .where(
      and(
        eq(sourceCursors.errorSourceId, errorSourceId),
        isNull(sourceCursors.deletedAt),
        ofVisibleSource(deps.db, deps.access, sourceCursors.errorSourceId),
      ),
    );
  return new Map(rows.map((row) => [row.source, deps.clock.fromDate(row.at).toString()]));
}

export type BrokenSource = { key: string; issues: SettingsIssue[] };

type TargetRow = { source: ErrorSourceRow; privacy: PrivacyProfile };

function toTarget<T extends OpenSource>({ source: row, privacy }: TargetRow, source: T): ScanTarget<T> {
  return { privacy, key: row.key, services: row.services, source };
}

export async function listScanTargets<T extends OpenSource>(
  db: DbExecutor,
  access: ProjectAccess,
  kinds: readonly SourceKind<T>[],
  onBroken?: (broken: BrokenSource) => void,
): Promise<ScanTarget<T>[]> {
  const rows = await db
    .select({ source: errorSources, privacy: projects.privacy })
    .from(errorSources)
    .innerJoin(projects, eq(projects.id, errorSources.projectId))
    .where(and(live, eq(errorSources.enabled, true), visibleRecords(access)))
    .orderBy(asc(errorSources.key));
  return rows.flatMap((row) => {
    const opened = openSource(kinds, row.source);
    if (opened.status === 'broken') {
      onBroken?.({ key: row.source.key, issues: opened.issues });
      return [];
    }
    return opened.source.streams.length === 0 ? [] : [toTarget(row, opened.source)];
  });
}

export type FindScanTargetResult<T extends OpenSource = OpenSource> =
  | { status: 'ok'; target: ScanTarget<T> }
  | { status: 'not_found' }
  | { status: 'disabled' }
  | { status: 'not_supported'; kind: string }
  | { status: 'broken' };

export async function findScanTarget<T extends OpenSource>(
  db: DbExecutor,
  key: string,
  access: ProjectAccess,
  kinds: readonly SourceKind<T>[],
): Promise<FindScanTargetResult<T>> {
  const [found] = await db
    .select({ source: errorSources, privacy: projects.privacy })
    .from(errorSources)
    .innerJoin(projects, eq(projects.id, errorSources.projectId))
    .where(and(eq(errorSources.key, key), live, visibleRecords(access)))
    .limit(1);
  if (found === undefined) return { status: 'not_found' };
  const opened = openSource(kinds, found.source);
  if (opened.status === 'broken') return { status: 'broken' };
  if (opened.source.streams.length === 0) return { status: 'not_supported', kind: found.source.kind };
  if (!found.source.enabled) return { status: 'disabled' };
  return { status: 'ok', target: toTarget(found, opened.source) };
}

export function readsService(services: readonly string[], service: string): boolean {
  return services.length > 0 ? services.includes(service) : allowValue('service', service) !== null;
}

export async function knownServices(db: DbExecutor, access: ProjectAccess): Promise<{ has(service: string): boolean }> {
  const rows = await db
    .select({ services: errorSources.services })
    .from(errorSources)
    .where(and(isNull(errorSources.deletedAt), visibleRecords(access)));
  const listed = new Set(rows.flatMap((row) => row.services));
  const readsEverything = rows.some((row) => row.services.length === 0);
  return { has: (service) => readsEverything || listed.has(service) };
}
