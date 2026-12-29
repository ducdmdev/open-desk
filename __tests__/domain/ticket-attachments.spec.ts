import { projects } from '@desk/database/schemas/projects.ts';
import { ticketAttachments } from '@desk/database/schemas/ticket-attachments.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import {
  ABANDONED_UPLOAD_AFTER_MS,
  type AddAttachmentInput,
  addAttachment,
  attachmentObjectKey,
  countReadyAttachments,
  createBufferGate,
  listAttachments,
  openAttachment,
  readAttachmentBytes,
  removeAttachment,
  SWEEP_BATCH,
  sweepAttachments,
} from '@desk/domain/ticket-attachments.ts';
import {
  GIF_1X1,
  HTML_DOCUMENT,
  JPEG_MINIMAL,
  PDF_MINIMAL,
  PNG_1X1,
  SVG_DOCUMENT,
  sizedPdf,
  sizedPng,
  WEBP_MINIMAL,
  ZIP_ARCHIVE,
} from '@tests/fixtures/attachment-files.ts';
import { type AttachmentDesk, withAttachmentDesk, withTransactionFaults } from '@tests/fixtures/attachment-harness.ts';
import { clockAt } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const SENTINEL = 'sentinel-file-name-7f3a';

function add(desk: AttachmentDesk, changes: Partial<AddAttachmentInput> = {}) {
  return addAttachment(desk.deps, {
    key: desk.ticketKey,
    fileName: 'shot.png',
    contentType: null,
    bytes: PNG_1X1,
    confirmNoPersonalData: true,
    actor: desk.actor,
    ...changes,
  });
}

async function rows(desk: AttachmentDesk) {
  return desk.auth.db.select().from(ticketAttachments).orderBy(ticketAttachments.createdAt, ticketAttachments.id);
}

async function historyOf(desk: AttachmentDesk, key = desk.ticketKey) {
  const [ticket] = await desk.auth.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.key, key));
  if (ticket === undefined) throw new Error('no such ticket');
  return desk.auth.db
    .select()
    .from(ticketHistory)
    .where(eq(ticketHistory.ticketId, ticket.id))
    .orderBy(ticketHistory.createdAt, ticketHistory.id);
}

async function ticketId(desk: AttachmentDesk, key = desk.ticketKey): Promise<string> {
  const [ticket] = await desk.auth.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.key, key));
  if (ticket === undefined) throw new Error('no such ticket');
  return ticket.id;
}

function created(result: Awaited<ReturnType<typeof add>>) {
  if (result.status !== 'created') throw new Error(`expected created, got ${result.status}`);
  return result.attachment;
}

const later = (desk: AttachmentDesk, hours: number) => clockAt(desk.auth.clock, desk.auth.clock.now().add({ hours }));

describe('addAttachment', () => {
  test.concurrent(
    'stores the bytes under an id-only key, makes the row ready and records who added what in the history',
    async () => {
      await withAttachmentDesk(async (desk) => {
        const attachment = created(await add(desk, { fileName: `${SENTINEL}.png` }));
        const [row] = await rows(desk);
        const history = await historyOf(desk);
        const added = history.find((entry) => entry.field === 'attachment_added');

        expect(attachment).toMatchObject({
          fileName: `${SENTINEL}.png`,
          contentType: 'image/png',
          sizeBytes: PNG_1X1.length,
          uploadedBy: { userId: desk.userId, handle: 'alice' },
        });
        expect(row).toMatchObject({
          id: attachment.id,
          state: 'ready',
          contentType: 'image/png',
          uploadedByUserId: desk.userId,
        });
        expect(row?.objectKey).toBe(attachmentObjectKey(await ticketId(desk), attachment.id));
        expect(row?.objectKey).not.toContain(SENTINEL);
        expect(desk.store.objects.get(row?.objectKey ?? '')?.bytes).toEqual(PNG_1X1);
        expect(desk.store.objects.get(row?.objectKey ?? '')?.contentType).toBe('image/png');
        expect(added).toMatchObject({
          fromValue: null,
          toValue: { id: attachment.id, contentType: 'image/png', sizeBytes: PNG_1X1.length },
          actorKind: 'user',
          actorUserId: desk.userId,
          via: 'api',
        });
        expect(JSON.stringify(history)).not.toContain(SENTINEL);
        expect(await countReadyAttachments(desk.auth.db, await ticketId(desk))).toBe(1);
      });
    },
  );

  test.each([
    ['png', PNG_1X1, 'image/png'],
    ['jpeg', JPEG_MINIMAL, 'image/jpeg'],
    ['gif', GIF_1X1, 'image/gif'],
    ['webp', WEBP_MINIMAL, 'image/webp'],
    ['pdf', PDF_MINIMAL, 'application/pdf'],
  ])('accepts a %s and stores the type read from its bytes', async (_name, bytes, contentType) => {
    await withAttachmentDesk(async (desk) => {
      const attachment = created(await add(desk, { bytes, fileName: 'file' }));

      expect(attachment.contentType).toBe(contentType);
      expect(attachment.fileName.startsWith('file.')).toBe(true);
    });
  });

  test.concurrent(
    'names a file after a gate failure attachment-<n> with the extension of its type, counting every earlier attachment',
    async () => {
      await withAttachmentDesk(async (desk) => {
        const dated = created(await add(desk, { fileName: 'Screenshot 2026-12-14 at 10.32.11.png' }));
        const nameless = created(await add(desk, { fileName: null, bytes: PDF_MINIMAL }));
        const hostile = created(await add(desk, { fileName: '../../etc/passwd', bytes: GIF_1X1 }));
        const odd = created(await add(desk, { fileName: 'notes.svg', bytes: JPEG_MINIMAL }));

        expect(dated.fileName).toBe('attachment-1.png');
        expect(nameless.fileName).toBe('attachment-2.pdf');
        expect(hostile.fileName).toBe('passwd.gif');
        expect(odd.fileName).toBe('notes.svg.jpg');
      });
    },
  );

  test.concurrent(
    'runs the patient-data gate on the name as it was sent, before punctuation is rewritten, so a labelled name is replaced',
    async () => {
      await withAttachmentDesk(async (desk) => {
        const labelled = created(await add(desk, { fileName: 'patientname: synthetic-subject.png' }));
        const pathLabelled = created(await add(desk, { fileName: 'C:\\scans\\patientname: synthetic-subject.png' }));

        expect(labelled.fileName).toBe('attachment-1.png');
        expect(pathLabelled.fileName).toBe('attachment-2.png');
        expect(JSON.stringify(await rows(desk))).not.toContain('synthetic-subject');
        expect(JSON.stringify(await listAttachments(desk.deps, desk.ticketKey))).not.toContain('synthetic-subject');
      });
    },
  );

  test.concurrent(
    'accepts a file of exactly the largest size and refuses one byte more before reserving anything',
    async () => {
      await withAttachmentDesk(
        async (desk) => {
          const exact = created(await add(desk, { bytes: sizedPng(2_048) }));
          const callsBefore = desk.store.calls.length;
          const over = await add(desk, { bytes: sizedPng(2_049) });

          expect(exact.sizeBytes).toBe(2_048);
          expect(over).toEqual({ status: 'payload_too_large' });
          expect(desk.store.calls.length).toBe(callsBefore);
          expect(await rows(desk)).toHaveLength(1);
        },
        { maxBytes: 2_048 },
      );
    },
  );

  test.each([
    ['an empty file', new Uint8Array(0), 'attachment_empty'],
    ['an svg', SVG_DOCUMENT, 'attachment_type_refused'],
    ['html', HTML_DOCUMENT, 'attachment_type_refused'],
    ['a zip', ZIP_ARCHIVE, 'attachment_type_refused'],
    ['a truncated png', PNG_1X1.slice(0, 40), 'attachment_malformed'],
    ['a pdf without its end marker', PDF_MINIMAL.slice(0, 20), 'attachment_malformed'],
  ])('refuses %s and touches neither the table nor the store', async (_name, bytes, status) => {
    await withAttachmentDesk(async (desk) => {
      expect(await add(desk, { bytes })).toEqual({ status });
      expect(await rows(desk)).toEqual([]);
      expect(desk.store.calls).toEqual([]);
    });
  });

  test.concurrent('a png named .pdf and a png declared as another type are mismatches', async () => {
    await withAttachmentDesk(async (desk) => {
      expect(await add(desk, { fileName: 'invoice.pdf' })).toEqual({ status: 'attachment_type_mismatch' });
      expect(await add(desk, { contentType: 'image/svg+xml' })).toEqual({ status: 'attachment_type_mismatch' });
      expect(await add(desk, { contentType: 'application/octet-stream' })).toMatchObject({ status: 'created' });
      expect(desk.store.objects.size).toBe(1);
    });
  });

  test.concurrent('needs the acknowledgement that the file holds no patient data', async () => {
    await withAttachmentDesk(async (desk) => {
      expect(await add(desk, { confirmNoPersonalData: false })).toEqual({ status: 'confirmation_required' });
      expect(await rows(desk)).toEqual([]);
    });
  });

  test.concurrent('answers not found for an unknown key and for a soft-deleted ticket', async () => {
    await withAttachmentDesk(async (desk) => {
      expect(await add(desk, { key: 'DESK-99999' })).toEqual({ status: 'ticket_not_found' });
      expect(await add(desk, { key: 'not-a-key' })).toEqual({ status: 'ticket_not_found' });

      await desk.auth.db.update(tickets).set({ deletedAt: new Date() }).where(eq(tickets.key, desk.ticketKey));
      expect(await add(desk)).toEqual({ status: 'ticket_not_found' });
      expect(await listAttachments(desk.deps, desk.ticketKey)).toEqual({ status: 'ticket_not_found' });
    });
  });

  test.concurrent(
    'every surface answers attachments_disabled when the desk has no storage, and the ticket is untouched',
    async () => {
      await withAttachmentDesk(async (desk) => {
        const off = { ...desk.deps, store: null };
        const added = created(await add(desk));

        expect(
          await addAttachment(off, {
            key: desk.ticketKey,
            fileName: 'a.png',
            contentType: null,
            bytes: PNG_1X1,
            confirmNoPersonalData: true,
            actor: desk.actor,
          }),
        ).toEqual({ status: 'attachments_disabled' });
        expect(await listAttachments(off, desk.ticketKey)).toEqual({ status: 'attachments_disabled' });
        expect(await openAttachment(off, { key: desk.ticketKey, attachmentId: added.id })).toEqual({
          status: 'attachments_disabled',
        });
        expect(await removeAttachment(off, { key: desk.ticketKey, attachmentId: added.id, actor: desk.actor })).toEqual(
          {
            status: 'attachments_disabled',
          },
        );
        expect(await rows(desk)).toHaveLength(1);
      });
    },
  );
});

describe('the attachment cap', () => {
  test.concurrent('refuses the attachment after the last slot, and a removal frees a slot', async () => {
    await withAttachmentDesk(
      async (desk) => {
        const first = created(await add(desk));
        created(await add(desk));
        expect(await add(desk)).toEqual({ status: 'attachment_limit_reached' });
        expect(await rows(desk)).toHaveLength(2);

        await removeAttachment(desk.deps, { key: desk.ticketKey, attachmentId: first.id, actor: desk.actor });
        expect(await add(desk)).toMatchObject({ status: 'created' });
      },
      { perTicket: 2 },
    );
  });

  test.concurrent(
    'eight parallel adds for three slots create three attachments and refuse the other five',
    async () => {
      await withAttachmentDesk(
        async (desk) => {
          const results = await Promise.all(
            Array.from({ length: 8 }, (_unused, index) => add(desk, { fileName: `file-${index}.png` })),
          );

          expect(results.filter((result) => result.status === 'created')).toHaveLength(3);
          expect(results.filter((result) => result.status === 'attachment_limit_reached')).toHaveLength(5);
          expect(await rows(desk)).toHaveLength(3);
          expect(desk.store.objects.size).toBe(3);
        },
        { perTicket: 3 },
      );
    },
  );

  test.concurrent('another ticket has its own slots', async () => {
    await withAttachmentDesk(
      async (desk) => {
        const other = await desk.newTicket('another ticket');
        created(await add(desk));
        expect(await add(desk)).toEqual({ status: 'attachment_limit_reached' });
        expect(await add(desk, { key: other })).toMatchObject({ status: 'created' });
      },
      { perTicket: 1 },
    );
  });
});

describe('faults while adding', () => {
  test.concurrent('a failed PUT leaves a failed row, no object, no history and frees the slot', async () => {
    await withAttachmentDesk(
      async (desk) => {
        desk.store.failures.put.push({ error: new Error(SENTINEL), stored: false });

        expect(await add(desk)).toEqual({ status: 'attachment_storage_unavailable' });
        const [row] = await rows(desk);
        expect(row).toMatchObject({ state: 'failed' });
        expect(row?.deletedAt).not.toBeNull();
        expect(desk.store.objects.size).toBe(0);
        expect((await historyOf(desk)).map((entry) => entry.field)).toEqual(['created']);
        expect(await add(desk)).toMatchObject({ status: 'created' });
      },
      { perTicket: 1 },
    );
  });

  test.concurrent('a PUT that fails after the object was written removes the object', async () => {
    await withAttachmentDesk(async (desk) => {
      desk.store.failures.put.push({ error: new Error('timeout'), stored: true });

      expect(await add(desk)).toEqual({ status: 'attachment_storage_unavailable' });
      expect(desk.store.objects.size).toBe(0);
      expect((await rows(desk))[0]?.state).toBe('failed');
    });
  });

  test.concurrent(
    'when the clean-up delete also fails the row stays claimed for the sweep, which retries it after five minutes, not after the hour',
    async () => {
      await withAttachmentDesk(
        async (desk) => {
          desk.store.failures.put.push({ error: new Error('timeout'), stored: true });
          desk.store.failures.delete.push(new Error('storage down'));

          expect(await add(desk)).toEqual({ status: 'attachment_storage_unavailable' });
          const [stuck] = await rows(desk);
          expect(stuck).toMatchObject({ state: 'sweeping', attempts: 1 });
          expect(desk.store.objects.size).toBe(1);

          const young = await sweepAttachments(desk.deps, {
            abandonedAfterMs: ABANDONED_UPLOAD_AFTER_MS,
            limit: SWEEP_BATCH,
          });
          expect(young).toEqual({ abandoned: [], deleted: [], failed: [] });
          expect(desk.store.objects.size).toBe(1);

          const swept = await sweepAttachments(
            { ...desk.deps, clock: clockAt(desk.auth.clock, desk.auth.clock.now().add({ minutes: 6 })) },
            {
              abandonedAfterMs: ABANDONED_UPLOAD_AFTER_MS,
              limit: SWEEP_BATCH,
            },
          );
          expect(swept).toEqual({ abandoned: [stuck?.id], deleted: [], failed: [] });
          expect(desk.store.objects.size).toBe(0);
          expect((await rows(desk))[0]).toMatchObject({ state: 'failed' });
          expect(await add(desk)).toMatchObject({ status: 'created' });
        },
        { perTicket: 1 },
      );
    },
  );

  test.concurrent(
    'a lost acknowledgement of the publishing transaction still answers created, keeps the object and deletes nothing',
    async () => {
      await withAttachmentDesk(async (desk) => {
        const flaky = { ...desk.deps, db: withTransactionFaults(desk.deps.db, { 2: 'fail-after' }) };

        const result = await addAttachment(flaky, {
          key: desk.ticketKey,
          fileName: 'shot.png',
          contentType: null,
          bytes: PNG_1X1,
          confirmNoPersonalData: true,
          actor: desk.actor,
        });

        expect(result).toMatchObject({ status: 'created', attachment: { fileName: 'shot.png' } });
        expect((await rows(desk))[0]?.state).toBe('ready');
        expect(desk.store.objects.size).toBe(1);
        expect(desk.store.calls.some((call) => call.startsWith('delete'))).toBe(false);
        expect((await historyOf(desk)).filter((entry) => entry.field === 'attachment_added')).toHaveLength(1);
      });
    },
  );

  test.concurrent(
    'a publishing transaction that did not run leaves the row uploading and the object alone until the sweep',
    async () => {
      await withAttachmentDesk(async (desk) => {
        const flaky = { ...desk.deps, db: withTransactionFaults(desk.deps.db, { 2: 'fail-before' }) };

        const result = await addAttachment(flaky, {
          key: desk.ticketKey,
          fileName: 'shot.png',
          contentType: null,
          bytes: PNG_1X1,
          confirmNoPersonalData: true,
          actor: desk.actor,
        });

        expect(result).toEqual({ status: 'attachment_unavailable' });
        expect((await rows(desk))[0]?.state).toBe('uploading');
        expect(desk.store.objects.size).toBe(1);
        expect(desk.store.calls.some((call) => call.startsWith('delete'))).toBe(false);
        expect(await listAttachments(desk.deps, desk.ticketKey)).toEqual({
          status: 'ok',
          attachments: [],
          confirmationRequired: true,
        });
        expect((await historyOf(desk)).map((entry) => entry.field)).toEqual(['created']);

        const swept = await sweepAttachments(
          { ...desk.deps, clock: later(desk, 2) },
          {
            abandonedAfterMs: ABANDONED_UPLOAD_AFTER_MS,
            limit: SWEEP_BATCH,
          },
        );
        expect(swept.abandoned).toHaveLength(1);
        expect(desk.store.objects.size).toBe(0);
      });
    },
  );

  test.concurrent('the sweep never deletes the object of a row that became ready', async () => {
    await withAttachmentDesk(async (desk) => {
      const attachment = created(await add(desk));

      const swept = await sweepAttachments(
        { ...desk.deps, clock: later(desk, 48) },
        { abandonedAfterMs: ABANDONED_UPLOAD_AFTER_MS, limit: SWEEP_BATCH },
      );

      expect(swept).toEqual({ abandoned: [], deleted: [], failed: [] });
      expect(desk.store.objects.size).toBe(1);
      expect((await listAttachments(desk.deps, desk.ticketKey)).status).toBe('ok');
      expect((await rows(desk))[0]).toMatchObject({ id: attachment.id, state: 'ready' });
    });
  });
});

describe('listAttachments and openAttachment', () => {
  test.concurrent('lists only the ready attachments of that ticket, oldest first', async () => {
    await withAttachmentDesk(async (desk) => {
      const other = await desk.newTicket('another ticket');
      const first = created(await add(desk, { fileName: 'first.png' }));
      const second = created(await add(desk, { fileName: 'second.pdf', bytes: PDF_MINIMAL }));
      created(await add(desk, { key: other, fileName: 'elsewhere.png' }));
      const removed = created(await add(desk, { fileName: 'removed.png' }));
      await removeAttachment(desk.deps, { key: desk.ticketKey, attachmentId: removed.id, actor: desk.actor });

      expect(await listAttachments(desk.deps, desk.ticketKey)).toEqual({
        status: 'ok',
        attachments: [first, second],
        confirmationRequired: true,
      });
      expect(await listAttachments(desk.deps, 'DESK-99999')).toEqual({ status: 'ticket_not_found' });
    });
  });

  test.concurrent('opens the bytes of a ready attachment, bound to its own ticket', async () => {
    await withAttachmentDesk(async (desk) => {
      const other = await desk.newTicket('another ticket');
      const attachment = created(await add(desk));

      const opened = await openAttachment(desk.deps, { key: desk.ticketKey, attachmentId: attachment.id });
      if (opened.status !== 'ok') throw new Error(`expected ok, got ${opened.status}`);
      expect(opened.attachment).toEqual(attachment);
      expect(opened.object.size).toBe(PNG_1X1.length);
      expect(await readAttachmentBytes(opened.object, 1_000)).toEqual(PNG_1X1);

      expect(await openAttachment(desk.deps, { key: other, attachmentId: attachment.id })).toEqual({
        status: 'attachment_not_found',
      });
      expect(await openAttachment(desk.deps, { key: desk.ticketKey, attachmentId: 'no-such-id' })).toEqual({
        status: 'attachment_not_found',
      });
      expect(await openAttachment(desk.deps, { key: 'DESK-99999', attachmentId: attachment.id })).toEqual({
        status: 'ticket_not_found',
      });
    });
  });

  test.concurrent('an attachment still uploading cannot be opened', async () => {
    await withAttachmentDesk(async (desk) => {
      const attachment = created(await add(desk));
      await desk.auth.db
        .update(ticketAttachments)
        .set({ state: 'uploading' })
        .where(eq(ticketAttachments.id, attachment.id));

      expect(await openAttachment(desk.deps, { key: desk.ticketKey, attachmentId: attachment.id })).toEqual({
        status: 'attachment_not_found',
      });
    });
  });

  test.concurrent(
    'a live row whose object is gone answers attachment_missing, and a storage outage answers attachment_storage_unavailable',
    async () => {
      await withAttachmentDesk(async (desk) => {
        const attachment = created(await add(desk));
        const key = (await rows(desk))[0]?.objectKey ?? '';

        desk.store.failures.open.push(new Error(SENTINEL));
        expect(await openAttachment(desk.deps, { key: desk.ticketKey, attachmentId: attachment.id })).toEqual({
          status: 'attachment_storage_unavailable',
        });

        desk.store.objects.delete(key);
        expect(await openAttachment(desk.deps, { key: desk.ticketKey, attachmentId: attachment.id })).toEqual({
          status: 'attachment_missing',
        });
      });
    },
  );
});

describe('an object whose size is not the size of its row', () => {
  test.concurrent.each([
    ['shorter', PNG_1X1.slice(0, PNG_1X1.length - 1)],
    ['longer', sizedPng(PNG_1X1.length + 12)],
  ])('a %s object answers attachment_integrity before any byte is handed out', async (_name, bytes) => {
    await withAttachmentDesk(async (desk) => {
      const attachment = created(await add(desk));
      const key = (await rows(desk))[0]?.objectKey ?? '';
      desk.store.objects.set(key, { bytes, contentType: 'image/png' });

      expect(await openAttachment(desk.deps, { key: desk.ticketKey, attachmentId: attachment.id })).toEqual({
        status: 'attachment_integrity',
      });
    });
  });
});

describe('removeAttachment', () => {
  test.concurrent(
    'deletes the object, clears the file name, soft-deletes the row and records who removed it',
    async () => {
      await withAttachmentDesk(async (desk) => {
        const attachment = created(await add(desk, { fileName: `${SENTINEL}.png` }));

        const removed = await removeAttachment(desk.deps, {
          key: desk.ticketKey,
          attachmentId: attachment.id,
          actor: desk.otherActor,
        });
        const [row] = await rows(desk);
        const history = await historyOf(desk);

        expect(removed).toEqual({
          status: 'removed',
          attachment: { id: attachment.id, contentType: 'image/png', sizeBytes: PNG_1X1.length },
        });
        expect(row).toMatchObject({ state: 'deleted', fileName: null });
        expect(row?.deletedAt).not.toBeNull();
        expect(desk.store.objects.size).toBe(0);
        expect(history.find((entry) => entry.field === 'attachment_removed')).toMatchObject({
          fromValue: { id: attachment.id, contentType: 'image/png', sizeBytes: PNG_1X1.length },
          toValue: null,
          actorUserId: desk.otherUserId,
        });
        expect(JSON.stringify(history)).not.toContain(SENTINEL);
        expect(JSON.stringify(await rows(desk))).not.toContain(SENTINEL);
        expect(await listAttachments(desk.deps, desk.ticketKey)).toEqual({
          status: 'ok',
          attachments: [],
          confirmationRequired: true,
        });
      });
    },
  );

  test.concurrent(
    'removing twice, removing through another ticket and removing an unknown id are all attachment_not_found',
    async () => {
      await withAttachmentDesk(async (desk) => {
        const other = await desk.newTicket('another ticket');
        const attachment = created(await add(desk));

        expect(
          await removeAttachment(desk.deps, { key: other, attachmentId: attachment.id, actor: desk.actor }),
        ).toEqual({ status: 'attachment_not_found' });
        expect(
          await removeAttachment(desk.deps, { key: desk.ticketKey, attachmentId: 'no-such-id', actor: desk.actor }),
        ).toEqual({ status: 'attachment_not_found' });
        expect(
          await removeAttachment(desk.deps, { key: 'DESK-99999', attachmentId: attachment.id, actor: desk.actor }),
        ).toEqual({ status: 'ticket_not_found' });
        expect(
          (await removeAttachment(desk.deps, { key: desk.ticketKey, attachmentId: attachment.id, actor: desk.actor }))
            .status,
        ).toBe('removed');
        expect(
          await removeAttachment(desk.deps, { key: desk.ticketKey, attachmentId: attachment.id, actor: desk.actor }),
        ).toEqual({ status: 'attachment_not_found' });
        expect((await historyOf(desk)).filter((entry) => entry.field === 'attachment_removed')).toHaveLength(1);
      });
    },
  );

  test.concurrent(
    'a failed object delete still removes the attachment from view, keeps the row deleting and the sweep retries it',
    async () => {
      await withAttachmentDesk(async (desk) => {
        const attachment = created(await add(desk));
        desk.store.failures.delete.push(new Error(SENTINEL));

        const removed = await removeAttachment(desk.deps, {
          key: desk.ticketKey,
          attachmentId: attachment.id,
          actor: desk.actor,
        });
        expect(removed.status).toBe('removed');
        expect((await rows(desk))[0]).toMatchObject({ state: 'deleting', fileName: null });
        expect(desk.store.objects.size).toBe(1);
        expect(await listAttachments(desk.deps, desk.ticketKey)).toEqual({
          status: 'ok',
          attachments: [],
          confirmationRequired: true,
        });
        expect(await openAttachment(desk.deps, { key: desk.ticketKey, attachmentId: attachment.id })).toEqual({
          status: 'attachment_not_found',
        });

        const options = {
          abandonedAfterMs: ABANDONED_UPLOAD_AFTER_MS,
          limit: SWEEP_BATCH,
        };
        expect(await sweepAttachments(desk.deps, options)).toEqual({ abandoned: [], deleted: [], failed: [] });

        desk.store.failures.delete.push(new Error('still down'));
        const failing = await sweepAttachments({ ...desk.deps, clock: later(desk, 1) }, options);
        expect(failing).toEqual({ abandoned: [], deleted: [], failed: [attachment.id] });
        expect((await rows(desk))[0]).toMatchObject({ state: 'deleting', attempts: 2 });

        expect(await sweepAttachments({ ...desk.deps, clock: later(desk, 1) }, options)).toEqual({
          abandoned: [],
          deleted: [],
          failed: [],
        });

        const retried = await sweepAttachments({ ...desk.deps, clock: later(desk, 2) }, options);
        expect(retried).toEqual({ abandoned: [], deleted: [attachment.id], failed: [] });
        expect(desk.store.objects.size).toBe(0);
        expect((await rows(desk))[0]).toMatchObject({ state: 'deleted' });
        expect((await historyOf(desk)).filter((entry) => entry.field === 'attachment_removed')).toHaveLength(1);
      });
    },
  );

  test.concurrent('the sweep does nothing without storage', async () => {
    await withAttachmentDesk(async (desk) => {
      expect(
        await sweepAttachments({ ...desk.deps, store: null }, { abandonedAfterMs: 0, limit: SWEEP_BATCH }),
      ).toEqual({ abandoned: [], deleted: [], failed: [] });
    });
  });
});

describe('readAttachmentBytes and createBufferGate', () => {
  test.concurrent('reads a stream within the bound and refuses one over it', async () => {
    await withAttachmentDesk(async (desk) => {
      desk.store.objects.set('k', { bytes: sizedPdf(200), contentType: 'application/pdf' });
      const open = async () => (await desk.store.open('k')) ?? { stream: new ReadableStream<Uint8Array>(), size: 0 };

      expect((await readAttachmentBytes(await open(), 200))?.byteLength).toBe(200);
      expect(await readAttachmentBytes(await open(), 199)).toBeNull();
      expect(await readAttachmentBytes({ ...(await open()), size: 1 }, 199)).toBeNull();
    });
  });

  test.concurrent('the gate runs up to its limit at once and answers busy for the next', async () => {
    const gate = createBufferGate(2);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    const running = [gate.run(() => held), gate.run(() => held)];
    expect(await gate.run(async () => 'third')).toEqual({ status: 'busy' });
    release();
    expect((await Promise.all(running)).map((outcome) => outcome.status)).toEqual(['ran', 'ran']);
    expect(await gate.run(async () => 'after')).toEqual({ status: 'ran', value: 'after' });
  });
});

describe('attachments under the privacy profile of the project', () => {
  test.concurrent.each([
    ['off', false, ['Erika Mustermann.png', 'DE89370400440532013000.png', 'attachment-3.png']],
    ['standard', false, ['Erika Mustermann.png', 'attachment-2.png', 'attachment-3.png']],
    ['healthcare-de', true, ['attachment-1.png', 'attachment-2.png', 'attachment-3.png']],
  ] as const)('%s asks for the confirmation: %s', async (privacy, confirmation, names) => {
    await withAttachmentDesk(async (desk) => {
      await desk.deps.db.update(projects).set({ privacy });

      expect((await add(desk, { confirmNoPersonalData: false })).status).toBe(
        confirmation ? 'confirmation_required' : 'created',
      );
      await desk.deps.db.delete(ticketAttachments);
      const stored: string[] = [];
      for (const fileName of ['Erika Mustermann.png', 'DE89370400440532013000.png', 'password=hunter2.png']) {
        stored.push(created(await add(desk, { fileName })).fileName);
      }

      expect(stored).toEqual(names);
      expect(await listAttachments(desk.deps, desk.ticketKey)).toMatchObject({ confirmationRequired: confirmation });
    });
  });
});
