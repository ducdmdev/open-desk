import { releaseContainmentCache } from '@desk/database/schemas/release-containment-cache.ts';
import { actorLabel, type DbExecutor, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import { and, eq, isNull } from 'drizzle-orm';

export type ContainmentInput = { repo: string; sha: string; version: string };

export type ContainmentOutcome =
  | { status: 'contained'; cached: boolean }
  | { status: 'not_contained'; cached: boolean }
  | { status: 'tag_not_found' }
  | { status: 'rate_limited'; retryAfterMs: number }
  | { status: 'http_error'; code: number | null };

export type ContainmentCheck = (input: ContainmentInput) => Promise<ContainmentOutcome>;

export type ContainmentCacheDeps = { db: DbExecutor; clock: DateUtility; ids: IdUtility };

export function cacheRepoKey(repo: string): string {
  return repo.toLowerCase();
}

export async function readContainment(db: DbExecutor, input: ContainmentInput): Promise<boolean | null> {
  const [row] = await db
    .select({ contained: releaseContainmentCache.contained })
    .from(releaseContainmentCache)
    .where(
      and(
        eq(releaseContainmentCache.repo, cacheRepoKey(input.repo)),
        eq(releaseContainmentCache.sha, input.sha),
        eq(releaseContainmentCache.version, input.version),
        isNull(releaseContainmentCache.deletedAt),
      ),
    )
    .limit(1);
  return row === undefined ? null : row.contained;
}

export async function writeContainment(
  deps: ContainmentCacheDeps,
  input: ContainmentInput & { contained: boolean },
): Promise<void> {
  const now = deps.clock.nowDate();
  await deps.db
    .insert(releaseContainmentCache)
    .values({
      id: deps.ids.generate(),
      repo: cacheRepoKey(input.repo),
      sha: input.sha,
      version: input.version,
      contained: input.contained,
      checkedAt: now,
      createdAt: now,
      createdBy: actorLabel(SYSTEM_JOB_ACTOR),
    })
    .onConflictDoUpdate({
      target: [releaseContainmentCache.repo, releaseContainmentCache.sha, releaseContainmentCache.version],
      set: { contained: input.contained, checkedAt: now, updatedAt: now, updatedBy: actorLabel(SYSTEM_JOB_ACTOR) },
    });
}
