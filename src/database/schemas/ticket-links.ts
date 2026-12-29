import { index, integer, pgEnum, pgTable, text, timestamp, uniqueIndex } from 'drizzle-orm/pg-core';
import { tickets } from './tickets.ts';

export const ticketLinkKindEnum = pgEnum('ticket_link_kind', ['pr', 'issue', 'commit', 'trace']);
export type TicketLinkKind = (typeof ticketLinkKindEnum.enumValues)[number];

export const ticketLinks = pgTable(
  'ticket_links',
  {
    id: text('id').primaryKey(),
    ticketId: text('ticket_id')
      .notNull()
      .references(() => tickets.id),
    kind: ticketLinkKindEnum('kind').notNull(),
    url: text('url').notNull(),
    number: integer('number'),
    state: text('state'),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull(),
    createdBy: text('created_by').notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }),
    updatedBy: text('updated_by'),
    deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'date' }),
    deletedBy: text('deleted_by'),
  },
  (table) => [
    index('ticket_links_ticket_id_idx').on(table.ticketId),
    uniqueIndex('ticket_links_ticket_url_key').on(table.ticketId, table.url),
  ],
);
