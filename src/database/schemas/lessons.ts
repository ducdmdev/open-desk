import { sql } from 'drizzle-orm';
import { index, integer, pgEnum, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { tickets } from './tickets.ts';
import { triageRuns } from './triage-runs.ts';

export const lessonVerdictEnum = pgEnum('lesson_verdict', [
  'confirmed',
  'partial',
  'missed',
  'no_fix_pr',
  'no_prediction',
]);
export type LessonVerdict = (typeof lessonVerdictEnum.enumValues)[number];

export const lessonFeedbackEnum = pgEnum('lesson_feedback', ['correct', 'partly', 'wrong']);
export type LessonFeedback = (typeof lessonFeedbackEnum.enumValues)[number];

export const lessons = pgTable(
  'lessons',
  {
    id: text('id').primaryKey(),
    ticketId: text('ticket_id')
      .notNull()
      .unique()
      .references(() => tickets.id),
    closedAt: timestamp('closed_at', { withTimezone: true, mode: 'date' }).notNull(),
    fingerprintRef: text('fingerprint_ref'),
    service: text('service'),
    operation: text('operation'),
    errorCode: text('error_code'),
    exceptionType: text('exception_type'),
    component: text('component'),
    productArea: text('product_area'),
    triageRunId: text('triage_run_id').references(() => triageRuns.id),
    predictedPaths: text('predicted_paths').array().notNull().default(sql`'{}'::text[]`),
    predictedArea: text('predicted_area'),
    predictedSeverity: text('predicted_severity'),
    predictedConfidence: text('predicted_confidence'),
    fixPrNumber: integer('fix_pr_number'),
    fixPrTitle: text('fix_pr_title'),
    fixMergedSha: text('fix_merged_sha'),
    fixPaths: text('fix_paths').array().notNull().default(sql`'{}'::text[]`),
    computedVerdict: lessonVerdictEnum('computed_verdict').notNull(),
    humanVerdict: lessonFeedbackEnum('human_verdict'),
    humanNote: text('human_note'),
    humanBy: text('human_by'),
    humanAt: timestamp('human_at', { withTimezone: true, mode: 'date' }),
    verdict: lessonVerdictEnum('verdict').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    index('lessons_error_code_idx').on(table.errorCode),
    index('lessons_operation_idx').on(table.operation),
    index('lessons_product_area_idx').on(table.productArea),
    index('lessons_closed_at_idx').on(table.closedAt),
  ],
);
