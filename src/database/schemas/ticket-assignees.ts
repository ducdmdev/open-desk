import { sql } from 'drizzle-orm';
import { index, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { tickets } from './tickets.ts';
import { users } from './users.ts';

export const ticketAssignees = pgTable(
  'ticket_assignees',
  {
    id: text('id').primaryKey(),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id),
    userId: text('user_id')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    uniqueIndex('ticket_assignees_ticket_user_key')
      .on(table.ticketId, table.userId)
      .where(sql`${table.deletedAt} IS NULL`),
    index('ticket_assignees_user_id_idx').on(table.userId),
  ],
);
