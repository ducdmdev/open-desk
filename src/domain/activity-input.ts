import { z } from 'zod';

const CURSOR_LENGTH = 200;

export const activityByInput = z
  .string()
  .max(64)
  .refine((value) => value === 'me' || value === 'clients' || z.uuid().safeParse(value).success);

export const ActivityCursorInput = z
  .string()
  .max(CURSOR_LENGTH)
  .transform((value) => value.split('_'))
  .pipe(z.tuple([z.iso.datetime(), z.iso.datetime(), z.iso.datetime(), z.uuid()]))
  .transform(([since, until, lastAt, ticketId]) => ({ since, until, lastAt, ticketId }));

export type ActivityCursor = z.output<typeof ActivityCursorInput>;
