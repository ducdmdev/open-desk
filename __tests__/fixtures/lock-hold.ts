import type { DeskTx, TicketDeps } from '@desk/domain/ticket-context.ts';
import { sql } from 'drizzle-orm';

export const LOCK_WAIT = { timeout: 20_000, interval: 50 };

type Hold = { ready: Promise<void>; release(): void; done: Promise<void> };

export async function waitingAdvisoryLocks(db: TicketDeps['db']): Promise<number> {
  const rows = await db.execute(sql`
    SELECT count(*)::int AS count FROM pg_locks
    WHERE locktype = 'advisory' AND NOT granted
      AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);
  return Number(rows[0]?.count);
}

export async function waitingLocks(db: TicketDeps['db']): Promise<number> {
  const rows = await db.execute(sql`
    SELECT count(*)::int AS count FROM pg_stat_activity
    WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()`);
  return Number(rows[0]?.count);
}

export function hold(db: TicketDeps['db'], work: (tx: DeskTx) => Promise<void>): Hold {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let entered: () => void = () => undefined;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const done = db.transaction(async (tx) => {
    await work(tx);
    entered();
    await held;
  });
  return { ready, release: () => release(), done };
}
