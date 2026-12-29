import { randomInt } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DbExecutor, DeskTx } from '@desk/domain/ticket-context.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import { PgTransaction } from 'drizzle-orm/pg-core';

export const MAX_TRANSACTION_RETRIES = 3;
export const TRANSACTION_RUN_AGAIN = 'desk ran a transaction again after a conflict';
const MAX_WAIT_MS = 50;
const CONFLICT_STATES: ReadonlySet<string> = new Set(['40P01', '40001']);

function conflictState(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if ('code' in current && typeof current.code === 'string' && CONFLICT_STATES.has(current.code)) {
      return current.code;
    }
    current = current.cause;
  }
  return null;
}

export async function inRetriedTransaction<T>(
  db: DbExecutor,
  work: (tx: DeskTx) => Promise<T>,
  log?: LogUtility,
): Promise<T> {
  if (db instanceof PgTransaction) return db.transaction(work);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await db.transaction(work);
    } catch (error) {
      const code = conflictState(error);
      if (code === null || attempt > MAX_TRANSACTION_RETRIES) throw error;
      log?.warn(TRANSACTION_RUN_AGAIN, { code, attempt });
      await sleep(randomInt(1, MAX_WAIT_MS));
    }
  }
}
