import { errorSources, type IgnoredReason } from '@desk/database/schemas/error-sources.ts';
import { ignoreRules } from '@desk/database/schemas/ignore-rules.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import { eq, sql } from 'drizzle-orm';

export const IGNORE_TALLY_WRITE_EVERY_MS = 5_000;

export type Ignored = {
  rules?: ReadonlyMap<string, number>;
  source: { id: string; count: number; reason: IgnoredReason };
};

export type IgnoreTally = {
  add(db: DbExecutor, ignored: Ignored, at: Date): Promise<void>;
  flush(db: DbExecutor): Promise<void>;
};

type Waiting<N> = { count: number; at: Date; note: N };

type Counter<N> = {
  add(db: DbExecutor, id: string, entry: Waiting<N>): Promise<void>;
  flush(db: DbExecutor): Promise<void>;
};

function counter<N>(
  everyMs: number,
  store: (db: DbExecutor, id: string, entry: Waiting<N>) => Promise<unknown>,
): Counter<N> {
  const waiting = new Map<string, Waiting<N>>();
  const writtenAt = new Map<string, number>();

  const keep = (id: string, entry: Waiting<N>) => {
    const earlier = waiting.get(id);
    const latest = earlier !== undefined && earlier.at > entry.at ? earlier : entry;
    waiting.set(id, { ...latest, count: (earlier?.count ?? 0) + entry.count });
  };

  const write = async (db: DbExecutor, id: string): Promise<void> => {
    const entry = waiting.get(id);
    if (entry === undefined) return;
    waiting.delete(id);
    writtenAt.set(id, entry.at.getTime());
    try {
      await store(db, id, entry);
    } catch (error) {
      keep(id, entry);
      writtenAt.delete(id);
      throw error;
    }
  };

  return {
    add: async (db, id, entry) => {
      keep(id, entry);
      const last = writtenAt.get(id);
      if (last === undefined || entry.at.getTime() - last >= everyMs) await write(db, id);
    },
    flush: async (db) => {
      for (const id of [...waiting.keys()]) await write(db, id);
    },
  };
}

export function createIgnoreTally(everyMs: number = IGNORE_TALLY_WRITE_EVERY_MS): IgnoreTally {
  const byRule = counter<null>(everyMs, (db, ruleId, entry) =>
    db
      .update(ignoreRules)
      .set({
        droppedCount: sql`${ignoreRules.droppedCount} + ${entry.count}`,
        lastDroppedAt: sql`greatest(${ignoreRules.lastDroppedAt}, ${entry.at.toISOString()}::timestamptz)`,
      })
      .where(eq(ignoreRules.id, ruleId)),
  );
  const bySource = counter<IgnoredReason>(everyMs, (db, sourceId, entry) => {
    const at = entry.at.toISOString();
    return db
      .update(errorSources)
      .set({
        ignoredCount: sql`${errorSources.ignoredCount} + ${entry.count}`,
        lastIgnoredAt: sql`greatest(${errorSources.lastIgnoredAt}, ${at}::timestamptz)`,
        lastIgnoredReason: sql`case when ${errorSources.lastIgnoredAt} > ${at}::timestamptz then ${errorSources.lastIgnoredReason} else ${entry.note} end`,
      })
      .where(eq(errorSources.id, sourceId));
  });

  return {
    add: async (db, { rules, source }, at) => {
      for (const [ruleId, count] of rules ?? []) await byRule.add(db, ruleId, { count, at, note: null });
      await bySource.add(db, source.id, { count: source.count, at, note: source.reason });
    },
    flush: async (db) => {
      await byRule.flush(db);
      await bySource.flush(db);
    },
  };
}
