import { sql } from 'drizzle-orm';
import { boolean, check, foreignKey, integer, jsonb, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { projects } from './projects.ts';
import { workflowStatuses } from './workflow-statuses.ts';

export type MissingField = { field: string; present: boolean; found: string[]; more: boolean };

export const releaseEnvironments = pgTable(
  'release_environments',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    key: text('key').notNull(),
    name: text('name').notNull(),
    position: integer('position').notNull(),
    versionUrl: text('version_url'),
    versionField: text('version_field').notNull(),
    repo: text('repo').notNull(),
    isClosing: boolean('is_closing').notNull().default(false),
    statusId: text('status_id'),
    graceMs: integer('grace_ms').notNull(),
    pollIntervalMs: integer('poll_interval_ms').notNull(),
    enabled: boolean('enabled').notNull().default(false),
    lastPolledAt: timestamp('last_polled_at', { withTimezone: true, mode: 'date' }),
    lastPollError: text('last_poll_error'),
    lastPollMissing: jsonb('last_poll_missing').$type<MissingField>(),
    lastVersion: text('last_version'),
    lastFrontendVersion: text('last_frontend_version'),
    lastBackendVersion: text('last_backend_version'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    uniqueIndex('release_environments_live_project_key_key')
      .on(table.projectId, table.key)
      .where(sql`deleted_at IS NULL`),
    uniqueIndex('release_environments_single_closing_key')
      .on(table.projectId)
      .where(sql`is_closing AND deleted_at IS NULL`),
    foreignKey({
      name: 'release_environments_project_fk',
      columns: [table.projectId],
      foreignColumns: [projects.id],
    }),
    foreignKey({
      name: 'release_environments_status_fk',
      columns: [table.statusId],
      foreignColumns: [workflowStatuses.id],
    }),
    check(
      'release_environments_closing_has_no_status',
      sql`NOT (${table.isClosing} AND ${table.statusId} IS NOT NULL)`,
    ),
  ],
);
