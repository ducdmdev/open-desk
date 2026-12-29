import { type AnyPgColumn, index, integer, pgEnum, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { tickets } from './tickets.ts';

export const ticketFixSourceEnum = pgEnum('ticket_fix_source', [
  'close_commit',
  'cross_reference',
  'manual',
  'backport',
  'pr_link',
]);
export type TicketFixSource = (typeof ticketFixSourceEnum.enumValues)[number];

export const ticketFixes = pgTable(
  'ticket_fixes',
  {
    id: text('id').primaryKey(),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id),
    repo: text('repo').notNull(),
    prNumber: integer('pr_number').notNull(),
    mergeSha: text('merge_sha'),
    mergedAt: timestamp('merged_at', { withTimezone: true, mode: 'date' }),
    source: ticketFixSourceEnum('source').notNull(),
    backportOfFixId: text('backport_of_fix_id').references((): AnyPgColumn => ticketFixes.id),
    supersededAt: timestamp('superseded_at', { withTimezone: true, mode: 'date' }),
    supersededBy: text('superseded_by'),
    backportsCheckedAt: timestamp('backports_checked_at', { withTimezone: true, mode: 'date' }),
    excludedAt: timestamp('excluded_at', { withTimezone: true, mode: 'date' }),
    excludedBy: text('excluded_by'),
    excludedReason: text('excluded_reason'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    index('ticket_fixes_ticket_id_idx').on(table.ticketId),
    uniqueIndex('ticket_fixes_ticket_repo_pr_key').on(table.ticketId, table.repo, table.prNumber),
  ],
);
