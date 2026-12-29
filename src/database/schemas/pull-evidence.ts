import { sql } from 'drizzle-orm';
import { index, integer, jsonb, pgEnum, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

export const pullRequestStateEnum = pgEnum('pull_request_state', ['draft', 'open', 'merged', 'closed']);
export type PullRequestState = (typeof pullRequestStateEnum.enumValues)[number];

export const pullCiVerdictEnum = pgEnum('pull_ci_verdict', ['success', 'failure', 'pending', 'none']);
export type PullCiVerdict = (typeof pullCiVerdictEnum.enumValues)[number];

export const pullReviewDecisionEnum = pgEnum('pull_review_decision', ['approved', 'changes_requested', 'none']);
export type PullReviewDecision = (typeof pullReviewDecisionEnum.enumValues)[number];

export type PullIssueRef = { repo: string; number: number };

export type PullTicketRef = { key: string; fixing: boolean };

export const pullEvidence = pgTable(
  'pull_evidence',
  {
    id: text('id').primaryKey(),
    repo: text('repo').notNull(),
    number: integer('number').notNull(),
    url: text('url').notNull(),
    state: pullRequestStateEnum('state').notNull(),
    headSha: text('head_sha').notNull(),
    title: text('title'),
    authorLogin: text('author_login'),
    pullFetchedAt: timestamp('pull_fetched_at', { withTimezone: true, mode: 'date' }),
    failingChecks: jsonb('failing_checks').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    referencedIssues: jsonb('referenced_issues').$type<PullIssueRef[]>().notNull().default(sql`'[]'::jsonb`),
    referencedTickets: jsonb('referenced_tickets').$type<PullTicketRef[]>().notNull().default(sql`'[]'::jsonb`),
    closingIssues: jsonb('closing_issues').$type<PullIssueRef[]>().notNull().default(sql`'[]'::jsonb`),
    closingFetchedAt: timestamp('closing_fetched_at', { withTimezone: true, mode: 'date' }),
    ciVerdict: pullCiVerdictEnum('ci_verdict'),
    ciPassed: integer('ci_passed'),
    ciFailed: integer('ci_failed'),
    ciPending: integer('ci_pending'),
    ciFetchedAt: timestamp('ci_fetched_at', { withTimezone: true, mode: 'date' }),
    reviewDecision: pullReviewDecisionEnum('review_decision'),
    reviewApprovals: integer('review_approvals'),
    reviewChangesRequested: integer('review_changes_requested'),
    reviewFetchedAt: timestamp('review_fetched_at', { withTimezone: true, mode: 'date' }),
    refreshedAt: timestamp('refreshed_at', { withTimezone: true, mode: 'date' }),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    uniqueIndex('pull_evidence_repo_number_key').on(table.repo, table.number).where(sql`${table.deletedAt} IS NULL`),
    index('pull_evidence_url_idx').on(table.url),
    index('pull_evidence_refresh_idx')
      .on(table.refreshedAt)
      .where(sql`${table.deletedAt} IS NULL AND ${table.state} IN ('draft', 'open')`),
  ],
);
