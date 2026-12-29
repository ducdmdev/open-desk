import { boolean, foreignKey, integer, pgEnum, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { projects } from './projects.ts';

export const ignoreRuleFieldEnum = pgEnum('ignore_rule_field', ['service', 'operation', 'message', 'environment']);
export type IgnoreRuleField = (typeof ignoreRuleFieldEnum.enumValues)[number];

export const ignoreRules = pgTable(
  'ignore_rules',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id'),
    field: ignoreRuleFieldEnum('field').notNull(),
    pattern: text('pattern').notNull(),
    reason: text('reason').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    droppedCount: integer('dropped_count').notNull().default(0),
    lastDroppedAt: timestamp('last_dropped_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    foreignKey({ name: 'ignore_rules_project_fk', columns: [table.projectId], foreignColumns: [projects.id] }),
  ],
);
