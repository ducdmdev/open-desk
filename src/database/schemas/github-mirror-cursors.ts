import { sql } from 'drizzle-orm';
import { integer, pgEnum, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

export const githubMirrorResourceEnum = pgEnum('github_mirror_resource', ['issues', 'pulls']);
export type GithubMirrorResource = (typeof githubMirrorResourceEnum.enumValues)[number];

export const githubMirrorBootstrapStateEnum = pgEnum('github_mirror_bootstrap_state', [
  'open_pass',
  'closed_pass',
  'done',
]);
export type GithubMirrorBootstrapState = (typeof githubMirrorBootstrapStateEnum.enumValues)[number];

export const githubMirrorCursors = pgTable(
  'github_mirror_cursors',
  {
    id: text('id').primaryKey(),
    repo: text('repo').notNull(),
    resource: githubMirrorResourceEnum('resource').notNull(),
    since: timestamp('since', { withTimezone: true, mode: 'date' }),
    etag: text('etag'),
    bootstrapState: githubMirrorBootstrapStateEnum('bootstrap_state').notNull().default('open_pass'),
    bootstrapPage: integer('bootstrap_page'),
    lastRunAt: timestamp('last_run_at', { withTimezone: true, mode: 'date' }),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    uniqueIndex('github_mirror_cursors_repo_resource_key')
      .on(table.repo, table.resource)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
);
