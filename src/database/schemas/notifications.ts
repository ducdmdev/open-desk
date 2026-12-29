import { sql } from 'drizzle-orm';
import { check, index, pgEnum, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { historyViaEnum } from './ticket-history.ts';
import { tickets } from './tickets.ts';
import { users } from './users.ts';

export const notificationKindEnum = pgEnum('notification_kind', [
  'assigned',
  'commented',
  'moved',
  'asked',
  'answered',
  'attached',
  'reopened',
  'released',
]);
export type NotificationKind = (typeof notificationKindEnum.enumValues)[number];

export const notifications = pgTable(
  'notifications',
  {
    id: text('id').primaryKey(),
    recipientUserId: text('recipient_user_id')
      .notNull()
      .references(() => users.id),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id),
    actorUserId: text('actor_user_id').references(() => users.id),
    kind: notificationKindEnum('kind').notNull(),
    statusName: text('status_name'),
    environmentName: text('environment_name'),
    via: historyViaEnum('via'),
    readAt: timestamp('read_at', { withTimezone: true, mode: 'date' }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    index('notifications_unread_idx')
      .on(table.recipientUserId, table.createdAt, table.id)
      .where(sql`${table.readAt} IS NULL AND ${table.deletedAt} IS NULL`),
    index('notifications_read_idx')
      .on(table.recipientUserId, table.createdAt, table.id)
      .where(sql`${table.readAt} IS NOT NULL AND ${table.deletedAt} IS NULL`),
    check(
      'notifications_actor_unless_the_desk',
      sql`${table.actorUserId} IS NOT NULL OR ${table.kind}::text IN ('reopened', 'released')`,
    ),
  ],
);
