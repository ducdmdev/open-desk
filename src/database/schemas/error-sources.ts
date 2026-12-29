import { sql } from 'drizzle-orm';
import { boolean, foreignKey, integer, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { projects } from './projects.ts';

export const IGNORED_REASONS = ['level', 'ignore_rule'] as const;

export type IgnoredReason = (typeof IGNORED_REASONS)[number];

export const errorSources = pgTable(
  'error_sources',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    key: text('key').notNull().unique(),
    displayName: text('display_name').notNull(),
    kind: text('kind').notNull(),
    settings: jsonb('settings').$type<Record<string, unknown>>().notNull(),
    environment: text('environment').notNull(),
    services: text('services').array().notNull().default(sql`'{}'::text[]`),
    enabled: boolean('enabled').notNull().default(true),
    revision: integer('revision').notNull().default(1),
    ignoredCount: integer('ignored_count').notNull().default(0),
    lastIgnoredAt: timestamp('last_ignored_at', { withTimezone: true, mode: 'date' }),
    lastIgnoredReason: text('last_ignored_reason').$type<IgnoredReason>(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    foreignKey({ name: 'error_sources_project_fk', columns: [table.projectId], foreignColumns: [projects.id] }),
  ],
);
