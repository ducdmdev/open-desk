import { tickets } from '@desk/database/schemas/tickets.ts';
import { eq, type SQL, sql } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

export const PROJECT_KEY_BODY = '[A-Z][A-Z0-9]{1,9}';
const TYPED_PROJECT_KEY_BODY = '[A-Za-z][A-Za-z0-9]{1,9}';

export const TYPED_PROJECT_KEY_PATTERN = new RegExp(`^${TYPED_PROJECT_KEY_BODY}$`);

export const TICKET_KEY_BODY = String.raw`${PROJECT_KEY_BODY}-[1-9]\d{0,9}`;
export const TICKET_KEY_PATTERN = new RegExp(`^${TICKET_KEY_BODY}$`);

export const TICKET_KEY_ANY_CASE_BODY = String.raw`${TYPED_PROJECT_KEY_BODY}-[1-9]\d{0,9}`;
export const TICKET_KEY_ANY_CASE_PATTERN = new RegExp(`^${TICKET_KEY_ANY_CASE_BODY}$`);

export const TICKET_KEY_IN_TEXT = String.raw`(?<prefix>${TYPED_PROJECT_KEY_BODY})-(?<number>[1-9]\d{0,8})(?!\w)`;

export function formatTicketKey(projectKey: string, number: number): string {
  return `${projectKey}-${number}`;
}

export function canonicalTicketKey(input: string): string | null {
  return TICKET_KEY_PATTERN.test(input) ? input : null;
}

export function upperCaseTicketKey(input: string): string {
  return TICKET_KEY_ANY_CASE_PATTERN.test(input) ? input.toUpperCase() : input;
}

export function ticketKeyCondition(input: string): SQL {
  const canonical = canonicalTicketKey(input);
  return canonical === null ? sql`false` : eq(tickets.key, canonical);
}

export function ticketKeyOrder(columns: { key: AnyPgColumn; number: AnyPgColumn }, direction: SQL = sql`asc`): SQL[] {
  return [sql`split_part(${columns.key}, '-', 1) ${direction}`, sql`${columns.number} ${direction}`];
}
