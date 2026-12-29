import { index, integer, jsonb, numeric, pgEnum, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { fingerprints } from './fingerprints.ts';
import { projects } from './projects.ts';
import type { JsonValue } from './ticket-history.ts';
import { tickets } from './tickets.ts';

export const triageTriggerEnum = pgEnum('triage_trigger', ['new', 'regression', 'manual']);
export type TriageTrigger = (typeof triageTriggerEnum.enumValues)[number];

export const triageRunStatusEnum = pgEnum('triage_run_status', [
  'running',
  'succeeded',
  'failed',
  'skipped_budget',
  'timed_out',
  'skipped',
]);
export type TriageRunStatus = (typeof triageRunStatusEnum.enumValues)[number];

export const triageRuns = pgTable(
  'triage_runs',
  {
    id: text('id').primaryKey(),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id),
    fingerprintId: text('fingerprint_id').references(() => fingerprints.id),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    trigger: triageTriggerEnum('trigger').notNull(),
    model: text('model').notNull(),
    status: triageRunStatusEnum('status').notNull(),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    cacheReadTokens: integer('cache_read_tokens').notNull().default(0),
    cacheWriteTokens: integer('cache_write_tokens').notNull().default(0),
    costUsd: numeric('cost_usd', { precision: 12, scale: 6, mode: 'number' }).notNull().default(0),
    toolCalls: integer('tool_calls').notNull().default(0),
    durationMs: integer('duration_ms'),
    error: text('error'),
    output: jsonb('output').$type<JsonValue>(),
    startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }).notNull(),
    finishedAt: timestamp('finished_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    index('triage_runs_ticket_id_idx').on(table.ticketId),
    index('triage_runs_started_at_idx').on(table.startedAt),
  ],
);
