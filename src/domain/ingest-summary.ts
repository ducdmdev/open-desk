import { type ErrorEventKind, errorEventKindEnum } from '@desk/database/schemas/fingerprints.ts';
import { type SQL, type SQLWrapper, sql } from 'drizzle-orm';

export type IngestOrigin = { kind: ErrorEventKind; service: string; environment: string; pushed: boolean };

export function ingestSummary({ kind, service, environment, pushed }: IngestOrigin): string {
  return pushed
    ? `Created by ingest from an error that ${service} sent over HTTP push on ${environment}.`
    : `Created by ingest from a ${kind} error in ${service} on ${environment}.`;
}

const ANY_NAME = { service: '_%', environment: '_%' };

const SHAPES: readonly string[] = [
  ...errorEventKindEnum.enumValues.map((kind) => ingestSummary({ ...ANY_NAME, kind, pushed: false })),
  ingestSummary({ ...ANY_NAME, kind: 'log', pushed: true }),
];

export function isIngestSummary(summary: SQLWrapper): SQL {
  const spaces = sql`octet_length(${summary}) - octet_length(replace(${summary}, ' ', ''))`;
  const shaped = SHAPES.map((shape) => sql`(${summary} like ${shape} and ${spaces} = ${shape.split(' ').length - 1})`);
  const oneLine = sql`strpos(${summary}, chr(9)) = 0 and strpos(${summary}, chr(10)) = 0 and strpos(${summary}, chr(13)) = 0`;
  return sql`((${sql.join(shaped, sql` or `)}) and ${oneLine})`;
}
