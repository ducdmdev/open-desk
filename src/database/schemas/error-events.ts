import { sql } from 'drizzle-orm';
import { boolean, check, index, jsonb, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { errorSources } from './error-sources.ts';
import { errorEventKindEnum, fingerprints } from './fingerprints.ts';

export type ErrorEventFrame = {
  file: string;
  line: number | null;
  function: string | null;
  foreign?: true;
};

export const errorEvents = pgTable(
  'error_events',
  {
    id: text('id').primaryKey(),
    errorSourceId: text('error_source_id')
      .notNull()
      .references(() => errorSources.id),
    source: text('source').notNull(),
    naturalKey: text('natural_key').notNull().unique(),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }).notNull(),
    service: text('service').notNull(),
    serviceVersion: text('service_version'),
    environment: text('environment'),
    level: text('level'),
    kind: errorEventKindEnum('kind').notNull(),
    operation: text('operation'),
    errorCode: text('error_code'),
    exceptionType: text('exception_type'),
    failureKind: text('failure_kind'),
    setupStep: text('setup_step'),
    messageRedacted: text('message_redacted').notNull(),
    frames: jsonb('frames').$type<ErrorEventFrame[]>().notNull().default(sql`'[]'::jsonb`),
    traceId: text('trace_id'),
    spanId: text('span_id'),
    coveredSpanIds: text('covered_span_ids').array().notNull().default(sql`'{}'::text[]`),
    ancestorSpanIds: text('ancestor_span_ids').array().notNull().default(sql`'{}'::text[]`),
    fingerprintId: text('fingerprint_id').references(() => fingerprints.id),
    reportHash: text('report_hash'),
    counted: boolean('counted').notNull().default(true),
    rawDigest: text('raw_digest').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    index('error_events_fingerprint_occurred_idx').on(table.fingerprintId, table.occurredAt),
    index('error_events_trace_id_idx').on(table.traceId),
    index('error_events_source_occurred_idx').on(table.errorSourceId, table.occurredAt),
    check('error_events_source_name', sql`${table.source} ~ '^[a-z][a-z0-9_-]{0,31}$'`),
  ],
);
