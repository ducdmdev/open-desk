import { sql } from 'drizzle-orm';
import { boolean, integer, jsonb, numeric, pgEnum, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

export const PROJECTS_LOCK = 'desk.projects';

export const privacyProfileEnum = pgEnum('privacy_profile', ['off', 'standard', 'healthcare-de']);

export const REPO_ISSUES = ['all', 'labelled', 'off'] as const;
export type RepoIssues = (typeof REPO_ISSUES)[number];
export type LimitedRepoIssues = Exclude<RepoIssues, 'all'>;

export const projects = pgTable(
  'projects',
  {
    id: text('id').primaryKey(),
    key: text('key').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    isDefault: boolean('is_default').notNull().default(false),
    repos: text('repos').array().notNull().default(sql`'{}'::text[]`),
    repoIssues: jsonb('repo_issues').$type<Record<string, LimitedRepoIssues>>().notNull().default(sql`'{}'::jsonb`),
    issueLabels: text('issue_labels').array().notNull().default(sql`'{}'::text[]`),
    areaLabels: text('area_labels').array().notNull().default(sql`'{}'::text[]`),
    workRules: text('work_rules'),
    privacy: privacyProfileEnum('privacy').notNull().default('standard'),
    agentEnabled: boolean('agent_enabled').notNull().default(true),
    agentDailyUsdCap: numeric('agent_daily_usd_cap', { precision: 12, scale: 6, mode: 'number' }),
    revision: integer('revision').notNull().default(1),
    nextNumber: integer('next_number').notNull().default(1),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    uniqueIndex('projects_key_key').on(table.key),
    uniqueIndex('projects_live_name_key').on(sql`lower(${table.name})`).where(sql`deleted_at IS NULL`),
    uniqueIndex('projects_one_default').on(table.isDefault).where(sql`is_default AND deleted_at IS NULL`),
  ],
);
