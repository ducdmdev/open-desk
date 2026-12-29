import { sql } from 'drizzle-orm';
import { check, index, pgEnum, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { tickets } from './tickets.ts';

export const ticketRelationKindEnum = pgEnum('ticket_relation_kind', ['parent', 'blocked_by']);
export type TicketRelationKind = (typeof ticketRelationKindEnum.enumValues)[number];

export const ticketRelations = pgTable(
  'ticket_relations',
  {
    id: text('id').primaryKey(),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id),
    relatedTicketId: text('related_ticket_id')
      .notNull()
      .references(() => tickets.id),
    kind: ticketRelationKindEnum('kind').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    check('ticket_relations_not_self', sql`${table.ticketId} <> ${table.relatedTicketId}`),
    uniqueIndex('ticket_relations_edge_key')
      .on(table.kind, table.ticketId, table.relatedTicketId)
      .where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex('ticket_relations_one_parent_key')
      .on(table.ticketId)
      .where(sql`${table.kind} = 'parent' AND ${table.deletedAt} IS NULL`),
    index('ticket_relations_ticket_idx').on(table.ticketId).where(sql`${table.deletedAt} IS NULL`),
    index('ticket_relations_related_idx').on(table.relatedTicketId).where(sql`${table.deletedAt} IS NULL`),
  ],
);
