import { sql } from 'drizzle-orm';
import { boolean, integer, pgEnum, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

export const workflowCategoryEnum = pgEnum('workflow_category', ['open', 'active', 'done']);
export type WorkflowCategory = (typeof workflowCategoryEnum.enumValues)[number];

export const workflowLifecycleRoleEnum = pgEnum('workflow_lifecycle_role', [
  'fix_merged',
  'deployed',
  'in_review',
  'released',
]);
export type WorkflowLifecycleRole = (typeof workflowLifecycleRoleEnum.enumValues)[number];

export const boardVisibilityEnum = pgEnum('board_visibility', ['column', 'archive']);
export type BoardVisibility = (typeof boardVisibilityEnum.enumValues)[number];

export const workflowStatuses = pgTable(
  'workflow_statuses',
  {
    id: text('id').primaryKey(),
    key: text('key').notNull().unique(),
    name: text('name').notNull(),
    position: integer('position').notNull(),
    category: workflowCategoryEnum('category').notNull(),
    color: text('color').notNull(),
    isInitial: boolean('is_initial').notNull().default(false),
    isTerminal: boolean('is_terminal').notNull().default(false),
    lifecycleRole: workflowLifecycleRoleEnum('lifecycle_role'),
    boardVisibility: boardVisibilityEnum('board_visibility').notNull().default('column'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    uniqueIndex('workflow_statuses_single_initial_key')
      .on(table.isInitial)
      .where(sql`is_initial AND deleted_at IS NULL`),
    uniqueIndex('workflow_statuses_single_fix_merged_key')
      .on(table.lifecycleRole)
      .where(sql`lifecycle_role = 'fix_merged' AND deleted_at IS NULL`),
  ],
);
