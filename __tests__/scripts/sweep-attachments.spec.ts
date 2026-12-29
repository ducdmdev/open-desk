import { ticketAttachments } from '@desk/database/schemas/ticket-attachments.ts';
import { addAttachment, removeAttachment } from '@desk/domain/ticket-attachments.ts';
import { runAttachmentSweep } from '@scripts/sweep-attachments.ts';
import { PNG_1X1 } from '@tests/fixtures/attachment-files.ts';
import { withAttachmentDesk } from '@tests/fixtures/attachment-harness.ts';
import { describe, expect, test } from 'vitest';

const NOW = { abandonedAfterMs: 0 };

describe('runAttachmentSweep', () => {
  test.concurrent(
    'finishes an abandoned upload and a stuck removal at once and reports their ids and the passes it made',
    async () => {
      await withAttachmentDesk(async (desk) => {
        const input = {
          key: desk.ticketKey,
          fileName: 'shot.png',
          contentType: null,
          bytes: PNG_1X1,
          confirmNoPersonalData: true,
          actor: desk.actor,
        };
        desk.store.failures.put.push({ error: new Error('timeout'), stored: true });
        desk.store.failures.delete.push(new Error('storage down'));
        await addAttachment(desk.deps, input);
        const kept = await addAttachment(desk.deps, input);
        if (kept.status !== 'created') throw new Error('seed failed');
        desk.store.failures.delete.push(new Error('storage down'));
        await removeAttachment(desk.deps, { key: desk.ticketKey, attachmentId: kept.attachment.id, actor: desk.actor });
        const states = async () => (await desk.auth.db.select().from(ticketAttachments)).map((row) => row.state).sort();
        expect(await states()).toEqual(['deleting', 'sweeping']);

        const report = await runAttachmentSweep({ db: desk.auth.db, clock: desk.auth.clock, store: desk.store }, NOW);

        expect(report.abandoned).toHaveLength(1);
        expect(report.deleted).toEqual([kept.attachment.id]);
        expect(report.failed).toEqual([]);
        expect(report.passes).toBe(2);
        expect(await states()).toEqual(['deleted', 'failed']);
        expect(desk.store.objects.size).toBe(0);
      });
    },
  );

  test.concurrent('reports an object it could not delete and leaves its row for the next run', async () => {
    await withAttachmentDesk(async (desk) => {
      const added = await addAttachment(desk.deps, {
        key: desk.ticketKey,
        fileName: 'shot.png',
        contentType: null,
        bytes: PNG_1X1,
        confirmNoPersonalData: true,
        actor: desk.actor,
      });
      if (added.status !== 'created') throw new Error('seed failed');
      desk.store.failures.delete.push(new Error('storage down'), new Error('storage down'));
      await removeAttachment(desk.deps, { key: desk.ticketKey, attachmentId: added.attachment.id, actor: desk.actor });

      const report = await runAttachmentSweep({ db: desk.auth.db, clock: desk.auth.clock, store: desk.store }, NOW);

      expect(report).toEqual({ abandoned: [], deleted: [], failed: [added.attachment.id], passes: 2 });
      expect((await desk.auth.db.select().from(ticketAttachments))[0]?.state).toBe('deleting');
    });
  });
});
