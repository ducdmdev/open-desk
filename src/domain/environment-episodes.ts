import { environmentEpisodes } from '@desk/database/schemas/environment-episodes.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import { and, asc, desc, eq, gte, inArray, isNull, lte, sql } from 'drizzle-orm';

export const MAX_EPISODES = 1_000;

export type EpisodeView = {
  id: string;
  environmentId: string;
  version: string;
  firstSeenAt: Date;
  lastSeenAt: Date;
  endedAt: Date | null;
  endedByEpisodeId: string | null;
};

export async function noteEpisode(
  db: DbExecutor,
  deps: { ids: IdUtility },
  input: { environmentId: string; version: string; now: Date; by: string },
): Promise<void> {
  const { environmentId, version, now, by } = input;
  const [open] = await db
    .select()
    .from(environmentEpisodes)
    .where(
      and(
        eq(environmentEpisodes.releaseEnvironmentId, environmentId),
        isNull(environmentEpisodes.endedAt),
        isNull(environmentEpisodes.deletedAt),
      ),
    )
    .limit(1)
    .for('update');
  if (open?.version === version) {
    await db
      .update(environmentEpisodes)
      .set({ lastSeenAt: now, updatedAt: now, updatedBy: by })
      .where(eq(environmentEpisodes.id, open.id));
    return;
  }
  if (open !== undefined) {
    await db
      .update(environmentEpisodes)
      .set({ endedAt: now, updatedAt: now, updatedBy: by })
      .where(eq(environmentEpisodes.id, open.id));
  }
  const id = deps.ids.generate();
  await db.insert(environmentEpisodes).values({
    id,
    releaseEnvironmentId: environmentId,
    version,
    firstSeenAt: now,
    lastSeenAt: now,
    createdAt: now,
    createdBy: by,
  });
  if (open !== undefined) {
    await db.update(environmentEpisodes).set({ endedByEpisodeId: id }).where(eq(environmentEpisodes.id, open.id));
  }
}

export async function listEpisodes(
  db: DbExecutor,
  environmentIds: readonly string[],
): Promise<Map<string, EpisodeView[]>> {
  const episodes = new Map<string, EpisodeView[]>();
  if (environmentIds.length === 0) return episodes;
  const ranked = db
    .select({
      id: environmentEpisodes.id,
      environmentId: environmentEpisodes.releaseEnvironmentId,
      version: environmentEpisodes.version,
      firstSeenAt: environmentEpisodes.firstSeenAt,
      lastSeenAt: environmentEpisodes.lastSeenAt,
      endedAt: environmentEpisodes.endedAt,
      endedByEpisodeId: environmentEpisodes.endedByEpisodeId,
      place: sql<number>`row_number() over (partition by ${environmentEpisodes.releaseEnvironmentId}
        order by ${environmentEpisodes.endedAt} is null desc, ${environmentEpisodes.firstSeenAt} desc,
        ${environmentEpisodes.version} desc)`.as('place'),
    })
    .from(environmentEpisodes)
    .where(
      and(
        inArray(environmentEpisodes.releaseEnvironmentId, [...environmentIds]),
        isNull(environmentEpisodes.deletedAt),
      ),
    )
    .as('ranked');
  const rows = await db
    .select()
    .from(ranked)
    .where(lte(ranked.place, MAX_EPISODES))
    .orderBy(asc(ranked.environmentId), sql`${ranked.endedAt} IS NULL`, asc(ranked.firstSeenAt), asc(ranked.version));
  for (const { place: _place, ...row } of rows) {
    episodes.set(row.environmentId, [...(episodes.get(row.environmentId) ?? []), row]);
  }
  return episodes;
}

export type Arrival = { version: string; firstSeenAt: Date };

export async function openEpisodes(db: DbExecutor, environmentIds: readonly string[]): Promise<Map<string, Arrival>> {
  if (environmentIds.length === 0) return new Map();
  const rows = await db
    .select({
      environmentId: environmentEpisodes.releaseEnvironmentId,
      version: environmentEpisodes.version,
      firstSeenAt: environmentEpisodes.firstSeenAt,
    })
    .from(environmentEpisodes)
    .where(
      and(
        inArray(environmentEpisodes.releaseEnvironmentId, [...environmentIds]),
        isNull(environmentEpisodes.endedAt),
        isNull(environmentEpisodes.deletedAt),
      ),
    );
  return new Map(rows.map(({ environmentId, ...arrival }) => [environmentId, arrival]));
}

export function comparableVersion(version: string): string {
  return version.replace(/^[vV](?=\d)/, '');
}

export async function arrivalsNaming(
  db: DbExecutor,
  input: { environmentId: string; versions: readonly string[]; since: Date; until: Date; limit: number },
): Promise<Arrival[]> {
  if (input.versions.length === 0) return [];
  const rows = await db
    .select({ version: environmentEpisodes.version, firstSeenAt: environmentEpisodes.firstSeenAt })
    .from(environmentEpisodes)
    .where(
      and(
        eq(environmentEpisodes.releaseEnvironmentId, input.environmentId),
        isNull(environmentEpisodes.deletedAt),
        gte(environmentEpisodes.firstSeenAt, input.since),
        lte(environmentEpisodes.firstSeenAt, input.until),
        inArray(
          sql<string>`regexp_replace(${environmentEpisodes.version}, '^[vV](?=[0-9])', '')`,
          input.versions.map(comparableVersion),
        ),
      ),
    )
    .orderBy(desc(environmentEpisodes.firstSeenAt), desc(environmentEpisodes.version))
    .limit(input.limit);
  return rows.reverse();
}

export async function episodeStartedAt(
  db: DbExecutor,
  input: { environmentId: string; version: string },
): Promise<Date | null> {
  const [row] = await db
    .select({ firstSeenAt: environmentEpisodes.firstSeenAt })
    .from(environmentEpisodes)
    .where(
      and(
        eq(environmentEpisodes.releaseEnvironmentId, input.environmentId),
        eq(environmentEpisodes.version, input.version),
        isNull(environmentEpisodes.deletedAt),
      ),
    )
    .orderBy(desc(environmentEpisodes.firstSeenAt))
    .limit(1);
  return row?.firstSeenAt ?? null;
}
