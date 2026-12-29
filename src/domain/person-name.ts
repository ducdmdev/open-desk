import { users } from '@desk/database/schemas/users.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { eq } from 'drizzle-orm';

export async function personNamed(db: DbExecutor, actor: string): Promise<string | null> {
  const [person] = await db
    .select({ handle: users.handle, displayName: users.displayName })
    .from(users)
    .where(eq(users.id, actor))
    .limit(1);
  return person === undefined ? null : person.displayName?.trim() || person.handle;
}

export type LastSave = { changedBy: string | null; changedAt: string | null };

export type SaveStamps = { createdAt: Date; createdBy: string; updatedAt: Date | null; updatedBy: string | null };

export async function lastSaveNamed(
  db: DbExecutor,
  clock: DateUtility,
  row: SaveStamps | undefined,
): Promise<LastSave> {
  if (row === undefined) return { changedBy: null, changedAt: null };
  return {
    changedBy: await personNamed(db, row.updatedBy ?? row.createdBy),
    changedAt: clock.fromDate(row.updatedAt ?? row.createdAt).toString(),
  };
}
