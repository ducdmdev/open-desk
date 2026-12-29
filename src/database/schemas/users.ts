import { sql } from 'drizzle-orm';
import { bigint, boolean, pgEnum, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';

export const userRoleEnum = pgEnum('user_role', ['admin', 'member', 'collector']);
export type UserRole = (typeof userRoleEnum.enumValues)[number];

export const users = pgTable(
  'users',
  {
    id: text('id').primaryKey(),
    handle: text('handle').notNull(),
    displayName: text('display_name'),
    email: text('email'),
    role: userRoleEnum('role').notNull(),
    githubLogin: text('github_login'),
    githubId: bigint('github_id', { mode: 'number' }),
    avatarUrl: text('avatar_url'),
    disabled: boolean('disabled').notNull().default(false),
    internalTeam: boolean('internal_team').notNull().default(false),
    invitedAt: timestamp('invited_at', { withTimezone: true, mode: 'date' }),
    invitedBy: text('invited_by'),
    visitLastAt: timestamp('visit_last_at', { withTimezone: true, mode: 'date' }),
    previousVisitAt: timestamp('previous_visit_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    uniqueIndex('users_handle_lower_key').on(sql`lower(${table.handle})`),
    uniqueIndex('users_github_login_lower_key').on(sql`lower(${table.githubLogin})`),
    uniqueIndex('users_github_id_key').on(table.githubId),
  ],
);
