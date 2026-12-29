import { foreignKey, index, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { releaseEnvironments } from './release-environments.ts';
import { ticketFixes } from './ticket-fixes.ts';
import { tickets } from './tickets.ts';

export const ticketEnvironmentStates = pgTable(
  'ticket_environment_states',
  {
    id: text('id').primaryKey(),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id),
    releaseEnvironmentId: text('release_environment_id').notNull(),
    fixId: text('fix_id')
      .notNull()
      .references(() => ticketFixes.id),
    version: text('version').notNull(),
    deployedAt: timestamp('deployed_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    index('ticket_environment_states_ticket_id_idx').on(table.ticketId),
    uniqueIndex('ticket_environment_states_ticket_env_fix_key').on(
      table.ticketId,
      table.releaseEnvironmentId,
      table.fixId,
    ),
    foreignKey({
      name: 'ticket_environment_states_release_environment_fk',
      columns: [table.releaseEnvironmentId],
      foreignColumns: [releaseEnvironments.id],
    }),
  ],
);
