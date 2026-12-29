import { sql } from 'drizzle-orm';
import { integer, pgEnum, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { ticketSourceEnum, ticketTypeEnum } from './tickets.ts';

export const releaseTrackingOutcomeEnum = pgEnum('release_tracking_outcome', ['tracked', 'untracked']);
export type ReleaseTrackingOutcome = (typeof releaseTrackingOutcomeEnum.enumValues)[number];

export const releaseTrackingRules = pgTable(
  'release_tracking_rules',
  {
    id: text('id').primaryKey(),
    position: integer('position').notNull(),
    outcome: releaseTrackingOutcomeEnum('outcome').notNull(),
    labels: text('labels').array().notNull().default(sql`'{}'::text[]`),
    sources: ticketSourceEnum('sources').array().notNull().default(sql`'{}'::ticket_source[]`),
    types: ticketTypeEnum('types').array().notNull().default(sql`'{}'::ticket_type[]`),
    repos: text('repos').array().notNull().default(sql`'{}'::text[]`),
    note: text('note'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    uniqueIndex('release_tracking_rules_live_position_key').on(table.position).where(sql`deleted_at IS NULL`),
  ],
);
