import { sql } from 'drizzle-orm';
import { boolean, check, index, jsonb, pgEnum, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { tickets } from './tickets.ts';
import { users } from './users.ts';

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export const historyActorKindEnum = pgEnum('history_actor_kind', ['user', 'system', 'agent', 'github']);
export type HistoryActorKind = (typeof historyActorKindEnum.enumValues)[number];

export const historyViaEnum = pgEnum('history_via', ['ui', 'mcp', 'api', 'job', 'github']);
export type HistoryVia = (typeof historyViaEnum.enumValues)[number];

export const ticketHistory = pgTable(
  'ticket_history',
  {
    id: text('id').primaryKey(),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id),
    actorKind: historyActorKindEnum('actor_kind').notNull(),
    actorUserId: text('actor_user_id').references(() => users.id),
    field: text('field').notNull(),
    fromValue: jsonb('from_value').$type<JsonValue>(),
    toValue: jsonb('to_value').$type<JsonValue>(),
    via: historyViaEnum('via').notNull(),
    forced: boolean('forced').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
  },
  (table) => [
    index('ticket_history_ticket_created_idx').on(table.ticketId, table.createdAt),
    index('ticket_history_created_idx').on(table.createdAt, table.ticketId),
    index('ticket_history_title_writer_idx')
      .on(table.ticketId, table.createdAt)
      .where(sql`${table.field} in ('title', 'created')`),
    check('ticket_history_user_actor_has_id', sql`${table.actorKind} <> 'user' OR ${table.actorUserId} IS NOT NULL`),
  ],
);
