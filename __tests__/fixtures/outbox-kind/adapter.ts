import type { ErrorEvent } from '@desk/domain/ingest.ts';
import { pullAdapter, type SourceAdapter } from '@desk/scan/adapters/adapter.ts';
import { rawDigest, type SourceReader } from '@desk/scan/source.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { z } from 'zod';

export const OUTBOX_KIND = 'outbox';
export const OUTBOX_STREAM = 'failures';

export type OutboxRow = { id: string; at: string; service: string; operation: string; code: string; message: string };

export type OutboxTables = Map<string, OutboxRow[]>;

const OutboxSettingsSchema = z
  .object({
    table: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/),
    environmentTag: z.string().nonempty(),
  })
  .strict();

type OutboxSettings = z.output<typeof OutboxSettingsSchema>;

function eventOf(row: OutboxRow, environment: string): ErrorEvent {
  return {
    source: OUTBOX_STREAM,
    kind: 'log',
    naturalKey: `${OUTBOX_STREAM}|${row.id}`,
    rawDigest: rawDigest(row),
    occurredAt: row.at,
    service: row.service,
    environment,
    level: 'error',
    operation: row.operation,
    errorCode: row.code,
    message: row.message,
  };
}

function reading(
  clock: DateUtility,
  tables: OutboxTables,
  settings: OutboxSettings,
  services: readonly string[],
): SourceReader {
  const atNs = (row: OutboxRow) => clock.parseIso(row.at).epochNanoseconds;
  return async function* readOutbox(window) {
    const rows = tables.get(settings.table);
    if (rows === undefined) {
      yield { status: 'error', error: 'outbox_table_missing' };
      return;
    }
    const events = rows
      .filter((row) => services.length === 0 || services.includes(row.service))
      .filter((row) => atNs(row) >= window.replayFrom.epochNanoseconds && atNs(row) < window.to.epochNanoseconds)
      .map((row) => eventOf(row, settings.environmentTag));
    yield { status: 'page', events, skipped: 0, truncated: false, coveredUntil: window.to };
  };
}

export function outboxKind(tables: OutboxTables): SourceAdapter {
  return pullAdapter({
    kind: OUTBOX_KIND,
    label: 'Outbox table',
    fields: [
      { name: 'table', label: 'Table', placeholder: 'mail_failures' },
      { name: 'environmentTag', label: 'Environment tag' },
    ],
    settings: OutboxSettingsSchema,
    summary: (settings) => ({ table: settings.table }),
    environmentTag: (settings) => settings.environmentTag,
    traceViewerUrl: () => null,
    streams: () => [OUTBOX_STREAM],
    reader: (deps, target) => reading(deps.clock, tables, target.settings, target.services),
  });
}
