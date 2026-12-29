import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { sourceCursors } from '@desk/database/schemas/source-cursors.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import type { Instant } from '@desk/scan/source.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import { textDigest } from '@desk/utilities/storable-text.ts';
import { and, eq, isNull, sql } from 'drizzle-orm';

export type CursorState = { watermarkAt: Instant | null; seenKeys: string[] };

export type CursorAdvance = { watermarkAt: Instant | null; seenKeys: string[]; at: Instant };

export type CursorStore = {
  load(errorSourceKey: string, source: string): Promise<CursorState>;
  advance(errorSourceKey: string, source: string, input: CursorAdvance): Promise<void>;
  recordError(errorSourceKey: string, source: string, input: { error: string; at: Instant }): Promise<void>;
};

const SEEN_KEY_TIME = /^(\d{1,16}):/;
const ACTOR = 'scanner';

export function seenKey(clock: DateUtility, event: { naturalKey: string; occurredAt: string }): string {
  return `${clock.parseIso(event.occurredAt).epochMilliseconds}:${textDigest(event.naturalKey).slice(0, 24)}`;
}

export function pruneSeenKeys(keys: readonly string[], cutoffMs: number, cap: number): string[] {
  const kept = keys.filter((key) => {
    const match = SEEN_KEY_TIME.exec(key);
    return match !== null && Number(match[1]) >= cutoffMs;
  });
  return kept.slice(Math.max(0, kept.length - cap));
}

export function dbCursorStore(deps: { db: DbExecutor; clock: DateUtility; ids: IdUtility }): CursorStore {
  const errorSourceId = async (errorSourceKey: string): Promise<string> => {
    const [row] = await deps.db
      .select({ id: errorSources.id })
      .from(errorSources)
      .where(and(eq(errorSources.key, errorSourceKey), isNull(errorSources.deletedAt)))
      .limit(1);
    if (row === undefined) throw new Error('error_source_not_found');
    return row.id;
  };

  const upsert = async (
    errorSourceKey: string,
    source: string,
    at: Instant,
    values: { watermarkAt?: Date | null; seenKeys?: string[]; lastError: string | null },
  ): Promise<void> => {
    const id = await errorSourceId(errorSourceKey);
    const now = deps.clock.toDate(at);
    const watermarkAt = values.watermarkAt ?? null;
    await deps.db
      .insert(sourceCursors)
      .values({
        id: deps.ids.generate(),
        errorSourceId: id,
        source,
        watermarkAt,
        lastRunAt: now,
        lastError: values.lastError,
        seenKeysWindow: values.seenKeys ?? [],
        createdAt: now,
        createdBy: ACTOR,
      })
      .onConflictDoUpdate({
        target: [sourceCursors.errorSourceId, sourceCursors.source],
        set: {
          watermarkAt: sql`greatest(${sourceCursors.watermarkAt}, excluded.watermark_at)`,
          lastRunAt: now,
          lastError: values.lastError,
          ...(values.seenKeys === undefined ? {} : { seenKeysWindow: values.seenKeys }),
          updatedAt: now,
          updatedBy: ACTOR,
        },
      });
  };

  return {
    load: async (errorSourceKey, source) => {
      const id = await errorSourceId(errorSourceKey);
      const [row] = await deps.db
        .select({ watermarkAt: sourceCursors.watermarkAt, seenKeys: sourceCursors.seenKeysWindow })
        .from(sourceCursors)
        .where(and(eq(sourceCursors.errorSourceId, id), eq(sourceCursors.source, source)))
        .limit(1);
      if (row === undefined) return { watermarkAt: null, seenKeys: [] };
      return {
        watermarkAt: row.watermarkAt === null ? null : deps.clock.fromDate(row.watermarkAt),
        seenKeys: row.seenKeys,
      };
    },
    advance: async (errorSourceKey, source, input) => {
      await upsert(errorSourceKey, source, input.at, {
        watermarkAt: input.watermarkAt === null ? null : deps.clock.toDate(input.watermarkAt),
        seenKeys: input.seenKeys,
        lastError: null,
      });
    },
    recordError: async (errorSourceKey, source, input) => {
      await upsert(errorSourceKey, source, input.at, { lastError: input.error.slice(0, 200) });
    },
  };
}
