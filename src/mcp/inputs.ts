import { ERROR_REF_PATTERN } from '@desk/domain/errors.ts';
import { isoInstantInput, projectKeyInput, ticketKeyInput } from '@desk/domain/ticket-input.ts';
import type { Connection } from '@desk/mcp/connection.ts';
import { z } from 'zod';

export function toolInput<T extends z.ZodType>(schema: T): T {
  return schema.meta({ $schema: undefined });
}

export const instantInput = isoInstantInput.meta({ pattern: undefined });

export function ticketKeyField({ exampleKey }: Pick<Connection, 'exampleKey'>) {
  return ticketKeyInput.describe(`Ticket key, e.g. ${exampleKey}`);
}

export function errorRefField({ exampleKey }: Pick<Connection, 'exampleKey'>) {
  return z
    .string()
    .regex(ERROR_REF_PATTERN)
    .describe(
      `Error ticket key (e.g. ${exampleKey}) or fingerprint ref ed-<16 hex>; ambiguous_ref if two projects share it`,
    );
}

export function projectField({ exampleProject }: Pick<Connection, 'exampleProject'>) {
  return projectKeyInput.nullish().describe(`Only this project, e.g. ${exampleProject}`);
}
