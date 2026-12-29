import { integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { tickets } from './tickets.ts';

export const issuePublications = pgTable('issue_publications', {
  id: text('id').primaryKey(),
  ticketId: text('ticket_id')
    .notNull()
    .unique()
    .references(() => tickets.id),
  lastError: text('last_error'),
  issueNumber: integer('issue_number').notNull(),
  issueNodeId: text('issue_node_id').notNull(),
  repo: text('repo').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
  createdBy: text('created_by').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
  updatedBy: text('updated_by'),
  deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
  deletedBy: text('deleted_by'),
});
