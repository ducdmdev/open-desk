import { ticketAttachments } from '@desk/database/schemas/ticket-attachments.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';

export type StoredObjectInfo = { key: string; size: number };

export type AttachmentInventory = { list(): AsyncIterable<StoredObjectInfo> };

export type AttachmentVerification = {
  ok: boolean;
  ready: number;
  objects: number;
  pending: number;
  missing: string[];
  sizeMismatch: string[];
  unreferenced: string[];
};

const PENDING_STATES = new Set(['uploading', 'deleting', 'sweeping']);

export async function verifyAttachments(deps: {
  db: DbExecutor;
  store: AttachmentInventory;
}): Promise<AttachmentVerification> {
  const rows = await deps.db
    .select({
      id: ticketAttachments.id,
      objectKey: ticketAttachments.objectKey,
      state: ticketAttachments.state,
      sizeBytes: ticketAttachments.sizeBytes,
      nextAttemptAt: ticketAttachments.nextAttemptAt,
    })
    .from(ticketAttachments);
  const objects = new Map<string, number>();
  for await (const object of deps.store.list()) objects.set(object.key, object.size);

  const owned = new Set<string>();
  const report: AttachmentVerification = {
    ok: true,
    ready: 0,
    objects: objects.size,
    pending: 0,
    missing: [],
    sizeMismatch: [],
    unreferenced: [],
  };
  for (const row of rows) {
    if (PENDING_STATES.has(row.state) || (row.state === 'failed' && row.nextAttemptAt !== null)) {
      report.pending += 1;
      owned.add(row.objectKey);
    } else if (row.state === 'ready') {
      report.ready += 1;
      owned.add(row.objectKey);
      const size = objects.get(row.objectKey);
      if (size === undefined) report.missing.push(row.id);
      else if (size !== row.sizeBytes) report.sizeMismatch.push(row.id);
    }
  }
  report.unreferenced = [...objects.keys()].filter((key) => !owned.has(key)).sort();
  report.missing.sort();
  report.sizeMismatch.sort();
  report.ok = report.missing.length === 0 && report.sizeMismatch.length === 0 && report.unreferenced.length === 0;
  return report;
}
