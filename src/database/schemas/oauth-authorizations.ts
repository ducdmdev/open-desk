import { sql } from 'drizzle-orm';
import { boolean, index, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { oauthClients } from './oauth-clients.ts';
import { oauthGrants } from './oauth-grants.ts';
import { userRoleEnum, users } from './users.ts';

export const oauthAuthorizations = pgTable(
  'oauth_authorizations',
  {
    id: text('id').primaryKey(),
    requestHash: text('request_hash').notNull().unique(),
    bindingHash: text('binding_hash').notNull(),
    sessionId: text('session_id'),
    clientId: text('client_id')
      .notNull()
      .references(() => oauthClients.id),
    redirectUri: text('redirect_uri').notNull(),
    state: text('state'),
    askedProject: text('asked_project'),
    askedReadOnly: boolean('asked_read_only').notNull().default(false),
    codeChallenge: text('code_challenge').notNull(),
    requestExpiresAt: timestamp('request_expires_at', { withTimezone: true, mode: 'date' }).notNull(),
    decision: text('decision'),
    decidedAt: timestamp('decided_at', { withTimezone: true, mode: 'date' }),
    userId: text('user_id').references(() => users.id),
    role: userRoleEnum('role'),
    codeHash: text('code_hash').unique(),
    codeExpiresAt: timestamp('code_expires_at', { withTimezone: true, mode: 'date' }),
    codeConsumedAt: timestamp('code_consumed_at', { withTimezone: true, mode: 'date' }),
    grantId: text('grant_id').references(() => oauthGrants.id),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    index('oauth_authorizations_client_created_idx').on(table.clientId, table.createdAt),
    index('oauth_authorizations_unanswered_created_idx')
      .on(table.createdAt)
      .where(sql`${table.grantId} IS NULL AND ${table.deletedAt} IS NULL`),
  ],
);
