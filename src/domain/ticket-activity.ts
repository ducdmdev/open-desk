import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { releaseEnvironments } from '@desk/database/schemas/release-environments.ts';
import { triageRuns } from '@desk/database/schemas/triage-runs.ts';
import { arrivalsNaming } from '@desk/domain/environment-episodes.ts';
import { visibleRecords } from '@desk/domain/project-access.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { and, asc, count, desc, eq, gte, isNotNull, isNull, lt, max, type SQL, sql } from 'drizzle-orm';
import type { Temporal } from 'temporal-polyfill';
import { z } from 'zod';

export const ACTIVITY_DAYS = 14;
export const ACTIVITY_HOURS = ACTIVITY_DAYS * 24;
export const MAX_RELEASES = 20;
export const MAX_NAMED_VERSIONS = 1_000;
const MAX_VERSION_ROWS = 20;
const HOUR_MS = 3_600_000;
const BEFORE_FIRST_ERROR_MS = 6 * HOUR_MS;

export type ActivityDay = { day: string; count: number };
export type ActivityVersion = {
  environment: string;
  serviceVersion: string | null;
  count: number;
  lastSeenAt: string;
};
export type ActivityHours = { from: string; counts: number[] };
export type ActivityRelease = { environment: string; version: string; at: string };
export type EnvironmentTotal = { environment: string; count: number };
export type TicketActivity = {
  days: ActivityDay[];
  versions: ActivityVersion[];
  environmentTotals: EnvironmentTotal[];
  hours: ActivityHours;
  releases: ActivityRelease[];
};

export type TicketAnalysis = { model: string; finishedAt: string; confidenceReason: string | null };

type ActivityDeps = Pick<TicketDeps, 'db' | 'clock' | 'access'>;

const RunOutput = z.object({ confidenceReason: z.string().nonempty() });

const environment = sql<string>`coalesce(${errorEvents.environment}, ${errorSources.environment})`;

function ofFingerprint(deps: ActivityDeps, fingerprintId: string): SQL | undefined {
  return and(eq(errorEvents.fingerprintId, fingerprintId), isNull(errorEvents.deletedAt), visibleRecords(deps.access));
}

async function hoursOf(deps: ActivityDeps, fingerprintId: string, from: Temporal.Instant): Promise<number[]> {
  const to = from.add({ hours: ACTIVITY_HOURS });
  const hour = sql<number>`floor(extract(epoch from ${errorEvents.occurredAt}) / 3600)`.mapWith(Number);
  const rows = await deps.db
    .select({ hour, count: count() })
    .from(errorEvents)
    .innerJoin(errorSources, eq(errorSources.id, errorEvents.errorSourceId))
    .where(
      and(
        ofFingerprint(deps, fingerprintId),
        eq(errorEvents.counted, true),
        gte(errorEvents.occurredAt, deps.clock.toDate(from)),
        lt(errorEvents.occurredAt, deps.clock.toDate(to)),
      ),
    )
    .groupBy(sql`1`);
  const counted = new Map(rows.map((row) => [row.hour, row.count]));
  const first = from.epochMilliseconds / HOUR_MS;
  return Array.from({ length: ACTIVITY_HOURS }, (_, index) => counted.get(first + index) ?? 0);
}

async function mostAffected(
  deps: ActivityDeps,
  fingerprintId: string,
  since: Temporal.Instant,
): Promise<string | null> {
  const recent = sql<number>`count(*) filter (where ${gte(errorEvents.occurredAt, deps.clock.toDate(since))})`;
  const [row] = await deps.db
    .select({ environment })
    .from(errorEvents)
    .innerJoin(errorSources, eq(errorSources.id, errorEvents.errorSourceId))
    .where(and(ofFingerprint(deps, fingerprintId), eq(errorEvents.counted, true)))
    .groupBy(sql`1`)
    .orderBy(desc(recent), desc(count()), sql`1`)
    .limit(1);
  return row?.environment ?? null;
}

async function namedVersions(deps: ActivityDeps, fingerprintId: string): Promise<string[]> {
  const rows = await deps.db
    .select({ version: errorEvents.serviceVersion })
    .from(errorEvents)
    .innerJoin(errorSources, eq(errorSources.id, errorEvents.errorSourceId))
    .where(and(ofFingerprint(deps, fingerprintId), isNotNull(errorEvents.serviceVersion)))
    .groupBy(errorEvents.serviceVersion)
    .orderBy(desc(max(errorEvents.occurredAt)), asc(errorEvents.serviceVersion))
    .limit(MAX_NAMED_VERSIONS);
  return rows.flatMap((row) => row.version ?? []);
}

async function releasesAround(
  deps: ActivityDeps,
  subject: { fingerprintId: string; projectId: string },
  since: Temporal.Instant,
): Promise<ActivityRelease[]> {
  const [seen] = await deps.db
    .select({ first: fingerprints.firstSeenAt })
    .from(fingerprints)
    .where(and(eq(fingerprints.id, subject.fingerprintId), visibleRecords(deps.access, fingerprints)));
  if (seen === undefined) return [];
  const key = await mostAffected(deps, subject.fingerprintId, since);
  if (key === null) return [];
  const [release] = await deps.db
    .select({ id: releaseEnvironments.id })
    .from(releaseEnvironments)
    .where(
      and(
        eq(releaseEnvironments.projectId, subject.projectId),
        eq(releaseEnvironments.key, key),
        isNull(releaseEnvironments.deletedAt),
      ),
    );
  if (release === undefined) return [];
  const arrivals = await arrivalsNaming(deps.db, {
    environmentId: release.id,
    versions: await namedVersions(deps, subject.fingerprintId),
    since: deps.clock.toDate(deps.clock.fromDate(seen.first).subtract({ milliseconds: BEFORE_FIRST_ERROR_MS })),
    until: deps.clock.nowDate(),
    limit: MAX_RELEASES,
  });
  return arrivals.map((arrival) => ({
    environment: key,
    version: arrival.version,
    at: deps.clock.fromDate(arrival.firstSeenAt).toString(),
  }));
}

export async function loadTicketActivity(
  deps: ActivityDeps,
  subject: { fingerprintId: string; projectId: string },
): Promise<TicketActivity> {
  const { fingerprintId } = subject;
  const now = deps.clock.now();
  const first = now
    .toZonedDateTimeISO('UTC')
    .startOfDay()
    .subtract({ days: ACTIVITY_DAYS - 1 });
  const firstHour = now.round({ smallestUnit: 'hour', roundingMode: 'floor' }).subtract({ hours: ACTIVITY_HOURS - 1 });
  const counted = and(ofFingerprint(deps, fingerprintId), eq(errorEvents.counted, true));
  const day = sql<string>`to_char(${errorEvents.occurredAt} at time zone 'UTC', 'YYYY-MM-DD')`;
  const perDay = await deps.db
    .select({ day, count: count() })
    .from(errorEvents)
    .innerJoin(errorSources, eq(errorSources.id, errorEvents.errorSourceId))
    .where(and(counted, gte(errorEvents.occurredAt, deps.clock.toDate(first.toInstant()))))
    .groupBy(sql`1`);
  const versions = await deps.db
    .select({
      environment,
      serviceVersion: errorEvents.serviceVersion,
      count: count(),
      lastSeenAt: max(errorEvents.occurredAt),
    })
    .from(errorEvents)
    .innerJoin(errorSources, eq(errorSources.id, errorEvents.errorSourceId))
    .where(counted)
    .groupBy(sql`1`, errorEvents.serviceVersion)
    .orderBy(desc(max(errorEvents.occurredAt)), sql`1`)
    .limit(MAX_VERSION_ROWS);
  const environmentTotals = await deps.db
    .select({ environment, count: count() })
    .from(errorEvents)
    .innerJoin(errorSources, eq(errorSources.id, errorEvents.errorSourceId))
    .where(counted)
    .groupBy(sql`1`)
    .orderBy(sql`1`);
  const counts = await hoursOf(deps, fingerprintId, firstHour);
  const releases = await releasesAround(deps, subject, firstHour);
  const found = new Map(perDay.map((row) => [row.day, row.count]));
  return {
    days: Array.from({ length: ACTIVITY_DAYS }, (_, index) => {
      const date = first.add({ days: index }).toPlainDate().toString();
      return { day: date, count: found.get(date) ?? 0 };
    }),
    versions: versions.flatMap((row) =>
      row.lastSeenAt === null ? [] : [{ ...row, lastSeenAt: deps.clock.fromDate(row.lastSeenAt).toString() }],
    ),
    environmentTotals,
    hours: { from: firstHour.toString(), counts },
    releases,
  };
}

export async function loadTicketAnalysis(
  deps: Pick<TicketDeps, 'db' | 'clock'>,
  ticketId: string,
): Promise<TicketAnalysis | null> {
  const [run] = await deps.db
    .select({ model: triageRuns.model, finishedAt: triageRuns.finishedAt, output: triageRuns.output })
    .from(triageRuns)
    .where(and(eq(triageRuns.ticketId, ticketId), eq(triageRuns.status, 'succeeded'), isNull(triageRuns.deletedAt)))
    .orderBy(desc(triageRuns.startedAt), desc(triageRuns.id))
    .limit(1);
  if (run === undefined || run.finishedAt === null) return null;
  const output = RunOutput.safeParse(run.output);
  return {
    model: run.model,
    finishedAt: deps.clock.fromDate(run.finishedAt).toString(),
    confidenceReason: output.success ? output.data.confidenceReason : null,
  };
}
