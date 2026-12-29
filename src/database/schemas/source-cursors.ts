import { sql } from 'drizzle-orm';
import { check, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { errorSources } from './error-sources.ts';

export const sourceCursors = pgTable(
  'source_cursors',
  {
    id: text('id').primaryKey(),
    errorSourceId: text('error_source_id')
      .notNull()
      .references(() => errorSources.id),
    source: text('source').notNull(),
    watermarkAt: timestamp('watermark_at', { withTimezone: true, mode: 'date' }),
    lastRunAt: timestamp('last_run_at', { withTimezone: true, mode: 'date' }),
    lastError: text('last_error'),
    seenKeysWindow: jsonb('seen_keys_window').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    uniqueIndex('source_cursors_error_source_source_key').on(table.errorSourceId, table.source),
    check('source_cursors_source_name', sql`${table.source} ~ '^[a-z][a-z0-9_-]{0,31}$'`),
  ],
);
