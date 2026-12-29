import { pgEnum, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { tickets } from './tickets.ts';

export const githubIssueStateEnum = pgEnum('github_issue_state', ['open', 'closed']);
export type GithubIssueState = (typeof githubIssueStateEnum.enumValues)[number];

export const githubSyncState = pgTable('github_sync_state', {
  id: text('id').primaryKey(),
  ticketId: text('ticket_id')
    .notNull()
    .unique()
    .references(() => tickets.id),
  issueNodeId: text('issue_node_id').notNull().unique(),
  lastPulledAt: timestamp('last_pulled_at', { withTimezone: true, mode: 'date' }),
  etag: text('etag'),
  lastSeenIssueState: githubIssueStateEnum('last_seen_issue_state'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
  createdBy: text('created_by').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
  updatedBy: text('updated_by'),
  deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
  deletedBy: text('deleted_by'),
});
