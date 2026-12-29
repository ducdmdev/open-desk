import { index, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { ticketFixes } from './ticket-fixes.ts';
import { tickets } from './tickets.ts';

export const ticketFixCoverage = pgTable(
  'ticket_fix_coverage',
  {
    id: text('id').primaryKey(),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id),
    fixId: text('fix_id')
      .notNull()
      .references(() => ticketFixes.id),
    coversFixId: text('covers_fix_id')
      .notNull()
      .references(() => ticketFixes.id),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    index('ticket_fix_coverage_ticket_id_idx').on(table.ticketId),
    uniqueIndex('ticket_fix_coverage_fix_covers_key').on(table.fixId, table.coversFixId),
  ],
);
