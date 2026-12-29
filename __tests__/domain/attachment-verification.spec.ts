import { ticketAttachments } from '@desk/database/schemas/ticket-attachments.ts';
import { verifyAttachments } from '@desk/domain/attachment-verification.ts';
import { addAttachment, removeAttachment } from '@desk/domain/ticket-attachments.ts';
import { PNG_1X1, sizedPng } from '@tests/fixtures/attachment-files.ts';
import { withAttachmentDesk } from '@tests/fixtures/attachment-harness.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

describe('verifyAttachments', () => {
  test.concurrent('finds nothing wrong where every ready row has its object of the same size', async () => {
    await withAttachmentDesk(async (desk) => {
      for (const bytes of [PNG_1X1, sizedPng(2_000)]) {
        await addAttachment(desk.deps, {
          key: desk.ticketKey,
          fileName: 'shot.png',
          contentType: null,
          bytes,
          confirmNoPersonalData: true,
          actor: desk.actor,
        });
      }

      const report = await verifyAttachments({ db: desk.auth.db, store: desk.store });

      expect(report).toEqual({
        ok: true,
        ready: 2,
        objects: 2,
        pending: 0,
        missing: [],
        sizeMismatch: [],
        unreferenced: [],
      });
    });
  });

  test.concurrent('names a ready row whose object is gone and one whose object has another size', async () => {
    await withAttachmentDesk(async (desk) => {
      const added = [];
      for (const bytes of [PNG_1X1, sizedPng(2_000), sizedPng(3_000)]) {
        const result = await addAttachment(desk.deps, {
          key: desk.ticketKey,
          fileName: 'shot.png',
          contentType: null,
          bytes,
          confirmNoPersonalData: true,
          actor: desk.actor,
        });
        if (result.status !== 'created') throw new Error('seed failed');
        added.push(result.attachment.id);
      }
      const rows = await desk.auth.db.select().from(ticketAttachments);
      const keyOf = (id: string) => rows.find((row) => row.id === id)?.objectKey ?? '';
      desk.store.objects.delete(keyOf(added[0] ?? ''));
      desk.store.objects.set(keyOf(added[1] ?? ''), { bytes: sizedPng(2_001), contentType: 'image/png' });

      const report = await verifyAttachments({ db: desk.auth.db, store: desk.store });

      expect(report.ok).toBe(false);
      expect(report.missing).toEqual([added[0]]);
      expect(report.sizeMismatch).toEqual([added[1]]);
      expect(report.unreferenced).toEqual([]);
      expect(report.ready).toBe(3);
      expect(report.objects).toBe(2);
    });
  });

  test.concurrent('names an object no live row owns: no row at all, or the row of a removed attachment', async () => {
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
      const [row] = await desk.auth.db.select().from(ticketAttachments);
      await removeAttachment(desk.deps, { key: desk.ticketKey, attachmentId: added.attachment.id, actor: desk.actor });
      desk.store.objects.set(row?.objectKey ?? '', { bytes: PNG_1X1, contentType: 'image/png' });
      desk.store.objects.set('tickets/some-ticket/some-attachment', { bytes: PNG_1X1, contentType: 'image/png' });

      const report = await verifyAttachments({ db: desk.auth.db, store: desk.store });

      expect(report.ok).toBe(false);
      expect(report.unreferenced).toEqual([row?.objectKey, 'tickets/some-ticket/some-attachment'].sort());
      expect(report.missing).toEqual([]);
    });
  });

  test.concurrent('counts rows still being settled as pending and does not call them a fault', async () => {
    await withAttachmentDesk(async (desk) => {
      desk.store.failures.put.push({ error: new Error('timeout'), stored: true });
      desk.store.failures.delete.push(new Error('storage down'));
      await addAttachment(desk.deps, {
        key: desk.ticketKey,
        fileName: 'shot.png',
        contentType: null,
        bytes: PNG_1X1,
        confirmNoPersonalData: true,
        actor: desk.actor,
      });
      const kept = await addAttachment(desk.deps, {
        key: desk.ticketKey,
        fileName: 'shot.png',
        contentType: null,
        bytes: PNG_1X1,
        confirmNoPersonalData: true,
        actor: desk.actor,
      });
      if (kept.status !== 'created') throw new Error('seed failed');
      desk.store.failures.delete.push(new Error('storage down'));
      await removeAttachment(desk.deps, { key: desk.ticketKey, attachmentId: kept.attachment.id, actor: desk.actor });
      const states = (await desk.auth.db.select().from(ticketAttachments)).map((row) => row.state).sort();
      expect(states).toEqual(['deleting', 'sweeping']);

      const report = await verifyAttachments({ db: desk.auth.db, store: desk.store });

      expect(report).toMatchObject({ ok: true, ready: 0, pending: 2, missing: [], unreferenced: [] });
    });
  });

  test.concurrent('counts a failed row that still owes an object delete as pending, not as unreferenced', async () => {
    await withAttachmentDesk(async (desk) => {
      desk.store.failures.put.push({ error: new Error('timeout'), stored: false });
      await addAttachment(desk.deps, {
        key: desk.ticketKey,
        fileName: 'shot.png',
        contentType: null,
        bytes: PNG_1X1,
        confirmNoPersonalData: true,
        actor: desk.actor,
      });
      const [row] = await desk.auth.db.select().from(ticketAttachments);
      expect(row).toMatchObject({ state: 'failed' });
      desk.store.objects.set(row?.objectKey ?? '', { bytes: PNG_1X1, contentType: 'image/png' });

      const report = await verifyAttachments({ db: desk.auth.db, store: desk.store });

      expect(report).toMatchObject({ ok: true, ready: 0, pending: 1, unreferenced: [] });
    });
  });

  test.concurrent('reports a failed row whose object is still in the store as unreferenced', async () => {
    await withAttachmentDesk(async (desk) => {
      desk.store.failures.put.push({ error: new Error('timeout'), stored: true });
      desk.store.failures.delete.push(new Error('storage down'));
      await addAttachment(desk.deps, {
        key: desk.ticketKey,
        fileName: 'shot.png',
        contentType: null,
        bytes: PNG_1X1,
        confirmNoPersonalData: true,
        actor: desk.actor,
      });
      const [row] = await desk.auth.db.select().from(ticketAttachments);
      await desk.auth.db
        .update(ticketAttachments)
        .set({ state: 'failed', nextAttemptAt: null, deletedAt: desk.auth.clock.toDate(desk.auth.clock.now()) })
        .where(eq(ticketAttachments.id, row?.id ?? ''));

      const report = await verifyAttachments({ db: desk.auth.db, store: desk.store });

      expect(report.ok).toBe(false);
      expect(report.unreferenced).toEqual([row?.objectKey]);
    });
  });
});
