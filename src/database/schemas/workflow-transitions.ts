import { sql } from 'drizzle-orm';
import { check, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { workflowStatuses } from './workflow-statuses.ts';

export const workflowTransitions = pgTable(
  'workflow_transitions',
  {
    id: text('id').primaryKey(),
    fromStatusId: text('from_status_id')
      .notNull()
      .references(() => workflowStatuses.id),
    toStatusId: text('to_status_id')
      .notNull()
      .references(() => workflowStatuses.id),
    name: text('name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    uniqueIndex('workflow_transitions_from_to_key').on(table.fromStatusId, table.toStatusId),
    check('workflow_transitions_distinct_statuses', sql`${table.fromStatusId} <> ${table.toStatusId}`),
  ],
);
