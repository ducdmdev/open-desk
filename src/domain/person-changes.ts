import { type HistoryVia, type JsonValue, ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { users } from '@desk/database/schemas/users.ts';
import { amongMany } from '@desk/domain/among-many.ts';
import { PROJECT_HISTORY_FIELD } from '@desk/domain/projects.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import { and, desc, eq, inArray } from 'drizzle-orm';

export type PersonChange = { by: string | null; via: HistoryVia };

export const PROJECT_MOVE_VIA: HistoryVia = 'job';

export type ProjectChoice = PersonChange;

export async function personChanges<F extends string>(
  db: DbExecutor,
  ticketId: string,
  fields: readonly F[],
): Promise<Map<F, PersonChange>> {
  const latest = await db
    .selectDistinctOn([ticketHistory.field], {
      field: ticketHistory.field,
      kind: ticketHistory.actorKind,
      via: ticketHistory.via,
      handle: users.handle,
    })
    .from(ticketHistory)
    .leftJoin(users, eq(users.id, ticketHistory.actorUserId))
    .where(and(eq(ticketHistory.ticketId, ticketId), inArray(ticketHistory.field, [...fields])))
    .orderBy(ticketHistory.field, desc(ticketHistory.createdAt), desc(ticketHistory.id));
  return new Map(
    fields.flatMap((field) => {
      const row = latest.find((candidate) => candidate.field === field);
      return row?.kind === 'user' ? [[field, { by: row.handle, via: row.via }] as const] : [];
    }),
  );
}

export async function personChangedLabels(
  db: DbExecutor,
  ticketId: string,
  among: readonly string[],
): Promise<PersonChange | null> {
  const wanted = new Set(among.map((label) => label.toLowerCase()));
  const picked = (value: JsonValue): string =>
    JSON.stringify(
      Array.isArray(value) ? value.filter((label) => typeof label === 'string' && wanted.has(label.toLowerCase())) : [],
    );
  const rows = await db
    .select({
      kind: ticketHistory.actorKind,
      via: ticketHistory.via,
      handle: users.handle,
      from: ticketHistory.fromValue,
      to: ticketHistory.toValue,
    })
    .from(ticketHistory)
    .leftJoin(users, eq(users.id, ticketHistory.actorUserId))
    .where(and(eq(ticketHistory.ticketId, ticketId), eq(ticketHistory.field, 'labels')))
    .orderBy(desc(ticketHistory.createdAt), desc(ticketHistory.id));
  const latest = rows.find((row) => picked(row.from) !== picked(row.to));
  return latest?.kind === 'user' ? { by: latest.handle, via: latest.via } : null;
}

export async function personChosenProjects(
  db: DbExecutor,
  ticketIds: readonly string[],
): Promise<Map<string, ProjectChoice>> {
  if (ticketIds.length === 0) return new Map();
  const latest = await db
    .selectDistinctOn([ticketHistory.ticketId], {
      ticketId: ticketHistory.ticketId,
      kind: ticketHistory.actorKind,
      via: ticketHistory.via,
      handle: users.handle,
    })
    .from(ticketHistory)
    .leftJoin(users, eq(users.id, ticketHistory.actorUserId))
    .where(and(amongMany(ticketHistory.ticketId, ticketIds), eq(ticketHistory.field, PROJECT_HISTORY_FIELD)))
    .orderBy(ticketHistory.ticketId, desc(ticketHistory.createdAt), desc(ticketHistory.id));
  return new Map(
    latest
      .filter((row) => row.kind === 'user' && row.via !== PROJECT_MOVE_VIA)
      .map((row) => [row.ticketId, { by: row.handle, via: row.via }] as const),
  );
}
