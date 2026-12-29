import { parsedUrl, type SourceField } from '@desk/domain/source-kinds.ts';
import { z } from 'zod';

const MAX_ORIGINS = 20;

function webOrigin(value: string): string | null {
  const url = parsedUrl(value);
  if (url === null || value.includes('*') || !['http:', 'https:'].includes(url.protocol)) return null;
  const extras = [url.username, url.password, url.search, url.hash];
  return url.pathname === '/' && extras.every((part) => part === '') ? url.origin : null;
}

function listed(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
}

const originList = z
  .array(z.string().trim().max(300))
  .max(MAX_ORIGINS)
  .refine((values) => values.every((value) => webOrigin(value) !== null), { message: 'not_a_web_origin' })
  .transform((values) => [...new Set(values.flatMap((value) => webOrigin(value) ?? []))]);

export const OriginsSettingsSchema = z.object({ origins: z.preprocess(listed, originList.nullish()) }).strict();

export type OriginsSettings = z.output<typeof OriginsSettingsSchema>;

export const ORIGINS_FIELDS: readonly SourceField[] = [
  {
    name: 'origins',
    label: 'Web pages that may send',
    advanced: true,
    hint: 'For errors from browsers. Anyone can read the token there. It only reports errors.',
    placeholder: 'https://shop.example.com',
  },
];

export const originsKind = {
  fields: ORIGINS_FIELDS,
  settings: OriginsSettingsSchema,
  summary: ({ origins }: OriginsSettings) => ({ browsers: (origins?.length ?? 0) > 0 }),
  environmentTag: () => null,
  traceViewerUrl: () => null,
  allowedOrigins: ({ origins }: OriginsSettings) => origins ?? [],
};
