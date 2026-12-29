import { sql } from 'drizzle-orm';
import { check, foreignKey, index, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { releaseEnvironments } from './release-environments.ts';

export const environmentEpisodes = pgTable(
  'environment_episodes',
  {
    id: text('id').primaryKey(),
    releaseEnvironmentId: text('release_environment_id').notNull(),
    version: text('version').notNull(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true, mode: 'date' }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' }).notNull(),
    endedAt: timestamp('ended_at', { withTimezone: true, mode: 'date' }),
    endedByEpisodeId: text('ended_by_episode_id'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    index('environment_episodes_environment_first_seen_idx').on(table.releaseEnvironmentId, table.firstSeenAt),
    uniqueIndex('environment_episodes_one_open_key')
      .on(table.releaseEnvironmentId)
      .where(sql`ended_at IS NULL AND deleted_at IS NULL`),
    foreignKey({
      name: 'environment_episodes_release_environment_fk',
      columns: [table.releaseEnvironmentId],
      foreignColumns: [releaseEnvironments.id],
    }),
    foreignKey({
      name: 'environment_episodes_ended_by_episode_fk',
      columns: [table.endedByEpisodeId],
      foreignColumns: [table.id],
    }),
    check('environment_episodes_seen_in_order', sql`${table.lastSeenAt} >= ${table.firstSeenAt}`),
    check(
      'environment_episodes_successor_needs_end',
      sql`${table.endedByEpisodeId} IS NULL OR ${table.endedAt} IS NOT NULL`,
    ),
  ],
);
