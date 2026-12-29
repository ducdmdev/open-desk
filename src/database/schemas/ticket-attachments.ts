import { sql } from 'drizzle-orm';
import { check, index, integer, pgEnum, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { tickets } from './tickets.ts';
import { users } from './users.ts';

export const ticketAttachmentStateEnum = pgEnum('ticket_attachment_state', [
  'uploading',
  'ready',
  'deleting',
  'sweeping',
  'deleted',
  'failed',
]);
export type TicketAttachmentState = (typeof ticketAttachmentStateEnum.enumValues)[number];

export const ticketAttachments = pgTable(
  'ticket_attachments',
  {
    id: text('id').primaryKey(),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id),
    objectKey: text('object_key').notNull(),
    fileName: text('file_name'),
    contentType: text('content_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    state: ticketAttachmentStateEnum('state').notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true, mode: 'date' }),
    uploadedByUserId: text('uploaded_by_user_id')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    uniqueIndex('ticket_attachments_object_key_key').on(table.objectKey),
    index('ticket_attachments_ticket_id_idx').on(table.ticketId),
    index('ticket_attachments_live_ticket_idx').on(table.ticketId).where(sql`${table.state} IN ('uploading', 'ready')`),
    index('ticket_attachments_pending_idx')
      .on(table.state, table.createdAt)
      .where(sql`${table.state} IN ('uploading', 'deleting', 'sweeping')`),
    check('ticket_attachments_size_positive', sql`${table.sizeBytes} > 0`),
    check('ticket_attachments_attempts_not_negative', sql`${table.attempts} >= 0`),
    check(
      'ticket_attachments_content_type',
      sql`${table.contentType} IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'text/markdown', 'text/html', 'application/a2ui+json')`,
    ),
    check(
      'ticket_attachments_deleted_has_time',
      sql`${table.state} NOT IN ('deleted', 'failed') OR ${table.deletedAt} IS NOT NULL`,
    ),
  ],
);
