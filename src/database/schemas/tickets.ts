import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import { fingerprints } from './fingerprints.ts';
import { projects } from './projects.ts';
import { users } from './users.ts';
import { workflowStatuses } from './workflow-statuses.ts';

export const ticketSeverityEnum = pgEnum('ticket_severity', ['S1', 'S2', 'S3', 'S4']);
export type TicketSeverity = (typeof ticketSeverityEnum.enumValues)[number];

export const ticketPriorityEnum = pgEnum('ticket_priority', ['P1', 'P2', 'P3', 'P4']);
export type TicketPriority = (typeof ticketPriorityEnum.enumValues)[number];

export const ticketSourceEnum = pgEnum('ticket_source', ['error', 'github', 'desk']);
export type TicketSource = (typeof ticketSourceEnum.enumValues)[number];

export const ticketTypeEnum = pgEnum('ticket_type', ['bug', 'feature', 'task']);
export type TicketType = (typeof ticketTypeEnum.enumValues)[number];

export const releaseTrackingEnum = pgEnum('release_tracking', ['auto', 'tracked', 'untracked']);
export type ReleaseTracking = (typeof releaseTrackingEnum.enumValues)[number];

export const triageConfidenceEnum = pgEnum('triage_confidence', ['high', 'medium', 'low']);
export type TriageConfidence = (typeof triageConfidenceEnum.enumValues)[number];

export type TicketEvidence = {
  excerpt: string;
  errorCode: string | null;
  exceptionType: string | null;
  traceIds: string[];
};

export const tickets = pgTable(
  'tickets',
  {
    id: text('id').primaryKey(),
    number: integer('number').notNull(),
    key: text('key').notNull().unique(),
    title: text('title').notNull(),
    statusId: text('status_id')
      .notNull()
      .references(() => workflowStatuses.id),
    statusSince: timestamp('status_since', { withTimezone: true, mode: 'date' }).notNull(),
    severity: ticketSeverityEnum('severity'),
    priority: ticketPriorityEnum('priority'),
    assigneeUserId: text('assignee_user_id').references(() => users.id),
    summary: text('summary'),
    environments: text('environments').array().notNull().default(sql`'{}'::text[]`),
    evidence: jsonb('evidence').$type<TicketEvidence>(),
    suspectedRootCause: text('suspected_root_cause'),
    component: text('component'),
    reproduction: text('reproduction'),
    suggestedFix: text('suggested_fix'),
    expectedResult: text('expected_result'),
    acceptanceCriteria: text('acceptance_criteria'),
    type: ticketTypeEnum('type'),
    confidence: triageConfidenceEnum('confidence'),
    triageModel: text('triage_model'),
    fingerprintId: text('fingerprint_id')
      .unique()
      .references(() => fingerprints.id),
    canonicalTicketId: text('canonical_ticket_id').references((): AnyPgColumn => tickets.id),
    labels: text('labels').array().notNull().default(sql`'{}'::text[]`),
    regressedAt: timestamp('regressed_at', { withTimezone: true, mode: 'date' }),
    githubIssueNumber: integer('github_issue_number'),
    githubIssueUrl: text('github_issue_url'),
    source: ticketSourceEnum('source').notNull(),
    githubRepo: text('github_repo'),
    githubLabels: text('github_labels').array().notNull().default(sql`'{}'::text[]`),
    githubAuthorLogin: text('github_author_login'),
    correlationCheckedAt: timestamp('correlation_checked_at', { withTimezone: true, mode: 'date' }),
    assigneesRevision: integer('assignees_revision').notNull().default(0),
    githubUpdatedAt: timestamp('github_updated_at', { withTimezone: true, mode: 'date' }),
    githubCreatedAt: timestamp('github_created_at', { withTimezone: true, mode: 'date' }),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id),
    releaseTracking: releaseTrackingEnum('release_tracking').notNull().default('auto'),
    closedAt: timestamp('closed_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    index('tickets_status_id_idx').on(table.statusId),
    index('tickets_canonical_ticket_id_idx').on(table.canonicalTicketId),
    index('tickets_project_id_idx').on(table.projectId),
    uniqueIndex('tickets_github_repo_issue_number_key')
      .on(table.githubRepo, table.githubIssueNumber)
      .where(
        sql`${table.githubIssueNumber} IS NOT NULL AND ${table.canonicalTicketId} IS NULL AND ${table.deletedAt} IS NULL`,
      ),
  ],
);
