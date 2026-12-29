import { foreignKey, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { releaseEnvironments } from './release-environments.ts';

export const environmentVersions = pgTable(
  'environment_versions',
  {
    id: text('id').primaryKey(),
    releaseEnvironmentId: text('release_environment_id').notNull(),
    version: text('version').notNull(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true, mode: 'date' }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    uniqueIndex('environment_versions_environment_version_key').on(table.releaseEnvironmentId, table.version),
    foreignKey({
      name: 'environment_versions_release_environment_fk',
      columns: [table.releaseEnvironmentId],
      foreignColumns: [releaseEnvironments.id],
    }),
  ],
);
