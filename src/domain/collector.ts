import { type CollectorSourceRecord, collectorStates } from '@desk/database/schemas/collector-states.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import type { ErrorSourceView } from '@desk/domain/error-sources.ts';
import { findIngestErrorSource } from '@desk/domain/ingest.ts';
import { TOO_MANY_NEW_ERRORS } from '@desk/domain/new-ticket-limit.ts';
import { visibleRecords } from '@desk/domain/project-access.ts';
import { PAYLOAD_PROFILES, queryTokenInput, type SourceKind, streamNameInput } from '@desk/domain/source-kinds.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import type { PrivacyProfile } from '@desk/utilities/redact.ts';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';

export const COLLECTOR_MAX_STREAMS = 8;
export const COLLECTOR_MIN_SILENT_MS = 15 * 60_000;
export const COLLECTOR_SILENT_INTERVALS = 10;
export const COLLECTOR_MAX_SOURCE_FAILURES = 3;
export const COLLECTOR_MIN_INTERVAL_MS = 10_000;
export const COLLECTOR_MAX_INTERVAL_MS = 3_600_000;

export const HEARTBEAT_ERROR_CODE = /^[A-Za-z0-9_.:-]{1,200}$/;
const COLLECTOR_VERSION = /^[A-Za-z0-9][\w.+-]{0,63}$/;

const HeartbeatSourceSchema = z.object({
  source: streamNameInput,
  watermarkAt: z.iso.datetime({ offset: true }).nullish(),
  failures: z.number().int().nonnegative(),
  lastError: z.string().regex(HEARTBEAT_ERROR_CODE).nullish(),
});

export const HeartbeatSchema = z.object({
  errorSourceKey: z.string().nonempty().max(64),
  collectorVersion: z.string().regex(COLLECTOR_VERSION),
  environmentTag: queryTokenInput,
  payload: z.enum(PAYLOAD_PROFILES),
  intervalMs: z.number().int().min(COLLECTOR_MIN_INTERVAL_MS).max(COLLECTOR_MAX_INTERVAL_MS),
  sources: z
    .array(HeartbeatSourceSchema)
    .max(COLLECTOR_MAX_STREAMS)
    .refine((sources) => new Set(sources.map((entry) => entry.source)).size === sources.length, {
      message: 'one entry per source',
    }),
});

export type Heartbeat = z.output<typeof HeartbeatSchema>;

export type CollectorDeps = Pick<TicketDeps, 'db' | 'clock' | 'ids' | 'access'>;
export type ObservationDeps = Pick<CollectorDeps, 'db' | 'clock' | 'access'> & { observedSinceMs?: number };

export const COLLECTOR_CONFIG_FIELDS = ['environmentTag', 'payload'] as const;
export type CollectorConfigField = (typeof COLLECTOR_CONFIG_FIELDS)[number];

export type RecordHeartbeatResult =
  | { status: 'ok'; privacy: PrivacyProfile }
  | { status: 'error_source_not_found' }
  | { status: 'error_source_disabled' }
  | { status: 'error_source_broken' }
  | { status: 'config_mismatch'; fields: CollectorConfigField[] };

export async function recordHeartbeat(
  deps: CollectorDeps & { sourceKinds: readonly SourceKind[] },
  input: { errorSourceKey: string; heartbeat: Heartbeat; actor: string },
): Promise<RecordHeartbeatResult> {
  const errorSource = await findIngestErrorSource(deps.db, deps.access, input.errorSourceKey, deps.sourceKinds);
  if (errorSource === undefined) return { status: 'error_source_not_found' };
  if (!errorSource.enabled) return { status: 'error_source_disabled' };
  if (errorSource.broken) return { status: 'error_source_broken' };
  const { heartbeat } = input;
  const fields: CollectorConfigField[] = [];
  if (heartbeat.environmentTag !== errorSource.environmentTag) fields.push('environmentTag');
  if (heartbeat.payload !== (errorSource.payload ?? 'redacted')) fields.push('payload');
  if (fields.length > 0) return { status: 'config_mismatch', fields };
  const now = deps.clock.nowDate();
  const state = {
    lastSeenAt: now,
    collectorVersion: heartbeat.collectorVersion,
    intervalMs: heartbeat.intervalMs,
    sources: heartbeat.sources.map(
      (entry): CollectorSourceRecord => ({
        source: entry.source,
        watermarkAt: entry.watermarkAt == null ? null : deps.clock.parseIso(entry.watermarkAt).toString(),
        failures: entry.failures,
        lastError: entry.lastError ?? null,
      }),
    ),
  };
  await deps.db
    .insert(collectorStates)
    .values({
      id: deps.ids.generate(),
      errorSourceId: errorSource.id,
      ...state,
      createdAt: now,
      createdBy: input.actor,
    })
    .onConflictDoUpdate({
      target: collectorStates.errorSourceId,
      set: { ...state, deletedAt: null, deletedBy: null, updatedAt: now, updatedBy: input.actor },
    });
  return { status: 'ok', privacy: errorSource.privacy };
}

type CollectorStateRow = typeof collectorStates.$inferSelect;

export type CollectorStateView = {
  lastSeenAt: string;
  collectorVersion: string;
  intervalMs: number;
  sources: CollectorSourceRecord[];
};

export type CollectorSourceVerdict = { source: string; failures: number; stale: boolean; healthy: boolean };
export type CollectorVerdict = {
  healthy: boolean;
  silent: boolean;
  silentAfterMs: number;
  sources: CollectorSourceVerdict[];
};

export type CollectorJudgement = {
  nowMs: number;
  errorSourceCreatedAtMs: number;
  observedSinceMs: number | null;
  state: {
    lastSeenAtMs: number;
    intervalMs: number;
    sources: { source: string; failures: number; watermarkAtMs: number | null; lastError?: string | null }[];
  } | null;
};

export function judgeCollector(input: CollectorJudgement): CollectorVerdict {
  const { nowMs, state } = input;
  const silentAfterMs = Math.max(COLLECTOR_MIN_SILENT_MS, COLLECTOR_SILENT_INTERVALS * (state?.intervalMs ?? 0));
  const observedSinceMs = input.observedSinceMs ?? 0;
  const heardAtMs = Math.max(input.errorSourceCreatedAtMs, observedSinceMs, state?.lastSeenAtMs ?? 0);
  const silent = nowMs - heardAtMs > silentAfterMs;
  const sources = (state?.sources ?? []).map((entry): CollectorSourceVerdict => {
    const stale =
      entry.lastError !== TOO_MANY_NEW_ERRORS &&
      entry.watermarkAtMs !== null &&
      nowMs - Math.max(entry.watermarkAtMs, observedSinceMs) > silentAfterMs;
    return {
      source: entry.source,
      failures: entry.failures,
      stale,
      healthy: entry.failures < COLLECTOR_MAX_SOURCE_FAILURES && !stale,
    };
  });
  return { healthy: !silent && sources.every((entry) => entry.healthy), silent, silentAfterMs, sources };
}

function judgementOf(
  deps: Pick<ObservationDeps, 'clock' | 'observedSinceMs'>,
  errorSourceCreatedAtMs: number,
  row: CollectorStateRow | null,
): CollectorJudgement {
  const { clock } = deps;
  return {
    nowMs: clock.nowMs(),
    errorSourceCreatedAtMs,
    observedSinceMs: deps.observedSinceMs ?? null,
    state:
      row === null
        ? null
        : {
            lastSeenAtMs: row.lastSeenAt.getTime(),
            intervalMs: row.intervalMs,
            sources: row.sources.map((entry) => ({
              source: entry.source,
              failures: entry.failures,
              watermarkAtMs: entry.watermarkAt === null ? null : clock.parseIso(entry.watermarkAt).epochMilliseconds,
              lastError: entry.lastError,
            })),
          },
  };
}

export type WatchedCollector = { key: string; verdict: CollectorVerdict; lastSeenAt: string | null };

export async function listWatchedCollectors(
  deps: ObservationDeps & { sourceKinds: readonly SourceKind[] },
): Promise<WatchedCollector[]> {
  const heartbeating = deps.sourceKinds.filter((kind) => kind.heartbeat).map((kind) => kind.kind);
  const rows = await deps.db
    .select({ key: errorSources.key, createdAt: errorSources.createdAt, state: collectorStates })
    .from(errorSources)
    .leftJoin(
      collectorStates,
      and(eq(collectorStates.errorSourceId, errorSources.id), isNull(collectorStates.deletedAt)),
    )
    .where(
      and(
        isNull(errorSources.deletedAt),
        eq(errorSources.enabled, true),
        inArray(errorSources.kind, heartbeating),
        visibleRecords(deps.access),
      ),
    )
    .orderBy(asc(errorSources.key));
  return rows.map((row) => ({
    key: row.key,
    verdict: judgeCollector(judgementOf(deps, row.createdAt.getTime(), row.state)),
    lastSeenAt: row.state === null ? null : deps.clock.fromDate(row.state.lastSeenAt).toString(),
  }));
}

export type CollectorStatus = { collector: CollectorStateView | null; health: CollectorVerdict | null };

export async function firstHeartbeatAt(
  deps: ObservationDeps,
  errorSource: Pick<ErrorSourceView, 'key'>,
): Promise<string | null> {
  const [row] = await deps.db
    .select({ at: collectorStates.createdAt })
    .from(collectorStates)
    .innerJoin(errorSources, eq(errorSources.id, collectorStates.errorSourceId))
    .where(and(eq(errorSources.key, errorSource.key), isNull(collectorStates.deletedAt), visibleRecords(deps.access)))
    .limit(1);
  return row === undefined ? null : deps.clock.fromDate(row.at).toString();
}

export async function getCollectorStatus(
  deps: ObservationDeps,
  errorSource: Pick<ErrorSourceView, 'key' | 'enabled' | 'createdAt'>,
): Promise<CollectorStatus> {
  const [row] = await deps.db
    .select({ state: collectorStates })
    .from(collectorStates)
    .innerJoin(errorSources, eq(errorSources.id, collectorStates.errorSourceId))
    .where(and(eq(errorSources.key, errorSource.key), isNull(collectorStates.deletedAt), visibleRecords(deps.access)))
    .limit(1);
  const state = row?.state ?? null;
  return {
    collector:
      state === null
        ? null
        : {
            lastSeenAt: deps.clock.fromDate(state.lastSeenAt).toString(),
            collectorVersion: state.collectorVersion,
            intervalMs: state.intervalMs,
            sources: state.sources,
          },
    health: errorSource.enabled
      ? judgeCollector(judgementOf(deps, deps.clock.parseIso(errorSource.createdAt).epochMilliseconds, state))
      : null,
  };
}
