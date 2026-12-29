import { sql } from 'drizzle-orm';
import { type AnyPgColumn, check, index, pgEnum, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { tickets } from './tickets.ts';
import { users } from './users.ts';

export const commentAuthorKindEnum = pgEnum('comment_author_kind', ['user', 'agent', 'github', 'system']);
export type CommentAuthorKind = (typeof commentAuthorKindEnum.enumValues)[number];

export const ticketCommentKindEnum = pgEnum('ticket_comment_kind', ['comment', 'feedback', 'question']);
export type TicketCommentKind = (typeof ticketCommentKindEnum.enumValues)[number];

export const ticketComments = pgTable(
  'ticket_comments',
  {
    id: text('id').primaryKey(),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id),
    authorKind: commentAuthorKindEnum('author_kind').notNull(),
    authorUserId: text('author_user_id').references(() => users.id),
    body: text('body').notNull(),
    kind: ticketCommentKindEnum('kind').notNull(),
    askedUserId: text('asked_user_id').references(() => users.id),
    answersCommentId: text('answers_comment_id').references((): AnyPgColumn => ticketComments.id),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    index('ticket_comments_ticket_id_idx').on(table.ticketId),
    index('ticket_comments_deleted_idx').on(table.id).where(sql`${table.deletedAt} IS NOT NULL`),
    index('ticket_comments_kind_idx').on(table.kind, table.ticketId),
    index('ticket_comments_answers_idx').on(table.answersCommentId).where(sql`${table.answersCommentId} IS NOT NULL`),
    check(
      'ticket_comments_user_author_has_id',
      sql`${table.authorKind} <> 'user' OR ${table.authorUserId} IS NOT NULL`,
    ),
    check(
      'ticket_comments_only_a_question_asks',
      sql`${table.askedUserId} IS NULL OR ${table.kind}::text = 'question'`,
    ),
  ],
);
