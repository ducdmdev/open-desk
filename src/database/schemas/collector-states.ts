import { integer, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { errorSources } from './error-sources.ts';

export type CollectorSourceRecord = {
  source: string;
  watermarkAt: string | null;
  failures: number;
  lastError: string | null;
};

export const collectorStates = pgTable(
  'collector_states',
  {
    id: text('id').primaryKey(),
    errorSourceId: text('error_source_id')
      .notNull()
      .references(() => errorSources.id),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' }).notNull(),
    collectorVersion: text('collector_version').notNull(),
    intervalMs: integer('interval_ms').notNull(),
    sources: jsonb('sources').$type<CollectorSourceRecord[]>().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [uniqueIndex('collector_states_error_source_key').on(table.errorSourceId)],
);
