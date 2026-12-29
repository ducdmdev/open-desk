import { index, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { errorSources } from './error-sources.ts';

export const sourceTokens = pgTable(
  'source_tokens',
  {
    id: text('id').primaryKey(),
    errorSourceId: text('error_source_id')
      .notNull()
      .references(() => errorSources.id),
    tokenHash: text('token_hash').notNull().unique(),
    prefix: text('prefix').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true, mode: 'date' }),
    revokedAt: timestamp('revoked_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [index('source_tokens_error_source_idx').on(table.errorSourceId)],
);
