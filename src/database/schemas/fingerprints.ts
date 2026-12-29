import { sql } from 'drizzle-orm';
import {
  boolean,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { errorSources } from './error-sources.ts';
import { projects } from './projects.ts';

export const errorEventKindEnum = pgEnum('error_event_kind', ['log', 'span']);
export type ErrorEventKind = (typeof errorEventKindEnum.enumValues)[number];

export type FingerprintKeyParts = {
  service: string;
  kind: ErrorEventKind;
  codeOrType: string | null;
  operation: string | null;
  failureKind?: string | null;
  messageTemplate: string;
};

export const fingerprints = pgTable(
  'fingerprints',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    hash: text('hash').notNull(),
    keyParts: jsonb('key_parts').$type<FingerprintKeyParts>().notNull(),
    errorCode: text('error_code'),
    exceptionType: text('exception_type'),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true, mode: 'date' }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' }).notNull(),
    count: integer('count').notNull().default(0),
    environments: text('environments').array().notNull().default(sql`'{}'::text[]`),
    sampleTraceIds: text('sample_trace_ids').array().notNull().default(sql`'{}'::text[]`),
    muted: boolean('muted').notNull().default(false),
    ticketSourceId: text('ticket_source_id'),
    ticketOpenedAt: timestamp('ticket_opened_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    uniqueIndex('fingerprints_project_hash_key').on(table.projectId, table.hash),
    foreignKey({ name: 'fingerprints_project_fk', columns: [table.projectId], foreignColumns: [projects.id] }),
    index('fingerprints_ticket_source_idx').on(table.ticketSourceId, table.ticketOpenedAt),
    foreignKey({
      name: 'fingerprints_ticket_source_fk',
      columns: [table.ticketSourceId],
      foreignColumns: [errorSources.id],
    }),
  ],
);
