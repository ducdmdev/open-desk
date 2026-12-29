import { boolean, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

export const releaseContainmentCache = pgTable(
  'release_containment_cache',
  {
    id: text('id').primaryKey(),
    repo: text('repo').notNull(),
    sha: text('sha').notNull(),
    version: text('version').notNull(),
    contained: boolean('contained').notNull(),
    checkedAt: timestamp('checked_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [uniqueIndex('release_containment_cache_repo_sha_version_key').on(table.repo, table.sha, table.version)],
);
