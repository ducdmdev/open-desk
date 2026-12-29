import { users } from '@desk/database/schemas/users.ts';
import type { HumanRole } from '@desk/domain/auth.ts';
import { liveHuman, namedHuman } from '@desk/domain/ticket-assignees.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { escapeLike } from '@desk/domain/tickets.ts';
import { and, asc, count, ilike, or, sql } from 'drizzle-orm';

export const PEOPLE_DEFAULT_LIMIT = 50;
export const PEOPLE_MAX_LIMIT = 200;
export const PEOPLE_TEXT_MAX_LENGTH = 100;

export type PersonView = { id: string; handle: string; displayName: string | null; role: HumanRole; lockedOut?: true };

export type PeoplePage = { people: PersonView[]; total: number; limit: number };

export async function listPeople(
  deps: Pick<TicketDeps, 'db'>,
  query: { text: string | null; limit: number; withLockedOut?: boolean },
): Promise<PeoplePage> {
  const limit = Math.min(Math.max(Math.trunc(query.limit), 1), PEOPLE_MAX_LIMIT);
  const text = query.text?.trim() ?? '';
  const pattern = `%${escapeLike(text)}%`;
  const where = and(
    query.withLockedOut === true ? namedHuman : liveHuman,
    text === '' ? undefined : or(ilike(users.handle, pattern), ilike(users.displayName, pattern)),
  );
  const rows = await deps.db
    .select({
      id: users.id,
      handle: users.handle,
      displayName: users.displayName,
      role: users.role,
      disabled: users.disabled,
    })
    .from(users)
    .where(where)
    .orderBy(asc(users.disabled), asc(sql`lower(${users.handle})`), asc(users.id))
    .limit(limit);
  const [total] = await deps.db.select({ n: count() }).from(users).where(where);
  return {
    people: rows.flatMap(({ id, handle, displayName, role, disabled }) =>
      role === 'collector'
        ? []
        : [{ id, handle, displayName, role, ...(disabled ? { lockedOut: true as const } : {}) }],
    ),
    total: total?.n ?? 0,
    limit,
  };
}
