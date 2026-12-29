import { ticketAttachments } from '@desk/database/schemas/ticket-attachments.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import {
  ABANDONED_UPLOAD_AFTER_MS,
  type AddAttachmentInput,
  type AttachmentStore,
  addAttachment,
  removeAttachment,
  retryDelayMs,
  SWEEP_BATCH,
  sweepAttachments,
} from '@desk/domain/ticket-attachments.ts';
import { PNG_1X1 } from '@tests/fixtures/attachment-files.ts';
import {
  type AttachmentDesk,
  pause,
  withAttachmentDesk,
  withTransactionFaults,
  withUpdateFaults,
} from '@tests/fixtures/attachment-harness.ts';
import { clockAt } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';

const OPTIONS = {
  abandonedAfterMs: ABANDONED_UPLOAD_AFTER_MS,
  limit: SWEEP_BATCH,
};

const later = (desk: AttachmentDesk, hours: number) => clockAt(desk.auth.clock, desk.auth.clock.now().add({ hours }));

const afterMinutes = (desk: AttachmentDesk, minutes: number) =>
  clockAt(desk.auth.clock, desk.auth.clock.now().add({ minutes }));

const sweepAt = (
  desk: AttachmentDesk,
  hours: number,
  options: Partial<typeof OPTIONS> & Record<string, unknown> = {},
) => sweepAttachments({ ...desk.deps, clock: later(desk, hours) }, { ...OPTIONS, ...options });

function addInput(desk: AttachmentDesk): AddAttachmentInput {
  return {
    key: desk.ticketKey,
    fileName: 'shot.png',
    contentType: null,
    bytes: PNG_1X1,
    confirmNoPersonalData: true,
    actor: desk.actor,
  };
}

const rows = (desk: AttachmentDesk) =>
  desk.auth.db.select().from(ticketAttachments).orderBy(ticketAttachments.createdAt, ticketAttachments.id);

const history = (desk: AttachmentDesk) => desk.auth.db.select().from(ticketHistory);

async function leaveUploading(desk: AttachmentDesk, count: number): Promise<string[]> {
  for (let index = 0; index < count; index += 1) {
    const flaky = { ...desk.deps, db: withTransactionFaults(desk.deps.db, { 2: 'fail-before' }) };
    expect(await addAttachment(flaky, addInput(desk))).toEqual({ status: 'attachment_unavailable' });
  }
  return (await rows(desk)).map((row) => row.id);
}

describe('a sweep and an upload that publishes late', () => {
  test.concurrent(
    'a PUT that completes after the sweep retired its row is discarded by the uploader and never published',
    async () => {
      await withAttachmentDesk(async (desk) => {
        const midPut = pause();
        const slow: AttachmentStore = {
          open: (key) => desk.store.open(key),
          delete: (key) => desk.store.delete(key),
          async put(key, bytes, contentType) {
            await midPut.wait();
            await desk.store.put(key, bytes, contentType);
          },
        };
        const adding = addAttachment({ ...desk.deps, store: slow }, addInput(desk));
        await midPut.reached;

        const swept = await sweepAt(desk, 2);
        expect(swept.abandoned).toHaveLength(1);
        expect(desk.store.objects.size).toBe(0);

        midPut.release();
        expect(await adding).toEqual({ status: 'attachment_unavailable' });
        expect(desk.store.objects.size).toBe(0);
        expect((await rows(desk)).map((row) => row.state)).toEqual(['failed']);
        expect((await history(desk)).filter((entry) => entry.field === 'attachment_added')).toEqual([]);
      });
    },
  );

  test.concurrent(
    'a sweep that claimed the row but could not delete yet makes the late publish refuse, and the uploader removes its object',
    async () => {
      await withAttachmentDesk(async (desk) => {
        const midPut = pause();
        const slow: AttachmentStore = {
          open: (key) => desk.store.open(key),
          delete: (key) => desk.store.delete(key),
          async put(key, bytes, contentType) {
            await midPut.wait();
            await desk.store.put(key, bytes, contentType);
          },
        };
        const adding = addAttachment({ ...desk.deps, store: slow }, addInput(desk));
        await midPut.reached;

        desk.store.failures.delete.push(new Error('storage down'));
        const swept = await sweepAt(desk, 2);
        const [claimed] = await rows(desk);
        expect(swept).toEqual({ abandoned: [], deleted: [], failed: [claimed?.id] });
        expect(claimed).toMatchObject({ state: 'sweeping', attempts: 1 });

        midPut.release();
        expect(await adding).toEqual({ status: 'attachment_unavailable' });
        expect(desk.store.objects.size).toBe(0);
        expect((await rows(desk)).map((row) => row.state)).toEqual(['sweeping']);
        expect((await history(desk)).filter((entry) => entry.field === 'attachment_added')).toEqual([]);

        expect(await sweepAt(desk, 3)).toEqual({ abandoned: [claimed?.id], deleted: [], failed: [] });
        expect((await rows(desk)).map((row) => row.state)).toEqual(['failed']);
      });
    },
  );

  test.concurrent('a claim that does not commit never reaches the object store', async () => {
    await withAttachmentDesk(async (desk) => {
      const [id] = await leaveUploading(desk, 1);
      expect(desk.store.objects.size).toBe(1);

      const swept = await sweepAttachments(
        { ...desk.deps, db: withTransactionFaults(desk.deps.db, { 1: 'rolled-back' }), clock: later(desk, 2) },
        OPTIONS,
      );

      expect(swept).toEqual({ abandoned: [], deleted: [], failed: [id] });
      expect(desk.store.calls.filter((call) => call.startsWith('delete'))).toEqual([]);
      expect(desk.store.objects.size).toBe(1);
      expect((await rows(desk)).map((row) => row.state)).toEqual(['uploading']);

      expect(await sweepAt(desk, 2)).toEqual({ abandoned: [id], deleted: [], failed: [] });
      expect(desk.store.objects.size).toBe(0);
    });
  });

  test.concurrent('an uncommitted claim on a removal is reported as a failure only, never as deleted', async () => {
    await withAttachmentDesk(async (desk) => {
      const added = await addAttachment(desk.deps, addInput(desk));
      if (added.status !== 'created') throw new Error('seed failed');
      desk.store.failures.delete.push(new Error('storage down'));
      await removeAttachment(desk.deps, { key: desk.ticketKey, attachmentId: added.attachment.id, actor: desk.actor });
      desk.store.calls.length = 0;

      const swept = await sweepAttachments(
        { ...desk.deps, db: withTransactionFaults(desk.deps.db, { 1: 'rolled-back' }), clock: later(desk, 1) },
        OPTIONS,
      );

      expect(swept).toEqual({ abandoned: [], deleted: [], failed: [added.attachment.id] });
      expect(desk.store.calls).toEqual([]);
      expect(await sweepAt(desk, 1)).toEqual({ abandoned: [], deleted: [added.attachment.id], failed: [] });
    });
  });

  test.concurrent(
    'when the delete worked but its row could not be finished the object is gone, the id is a failure and the next sweep finishes it',
    async () => {
      await withAttachmentDesk(async (desk) => {
        const added = await addAttachment(desk.deps, addInput(desk));
        if (added.status !== 'created') throw new Error('seed failed');
        desk.store.failures.delete.push(new Error('storage down'));
        await removeAttachment(desk.deps, {
          key: desk.ticketKey,
          attachmentId: added.attachment.id,
          actor: desk.actor,
        });

        const swept = await sweepAttachments(
          { ...desk.deps, db: withUpdateFaults(desk.deps.db, [1]), clock: later(desk, 1) },
          OPTIONS,
        );

        expect(swept).toEqual({ abandoned: [], deleted: [], failed: [added.attachment.id] });
        expect(desk.store.objects.size).toBe(0);
        expect((await rows(desk)).map((row) => row.state)).toEqual(['deleting']);

        expect(await sweepAt(desk, 2)).toEqual({ abandoned: [], deleted: [added.attachment.id], failed: [] });
        expect((await rows(desk)).map((row) => row.state)).toEqual(['deleted']);
      });
    },
  );
});

describe('an object that lands after its row was retired', () => {
  test.concurrent(
    'a PUT that timed out and lands after the clean-up stays owed to the sweep until a later delete',
    async () => {
      await withAttachmentDesk(async (desk) => {
        const landings: (() => void)[] = [];
        const timingOut: AttachmentStore = {
          open: (key) => desk.store.open(key),
          delete: (key) => desk.store.delete(key),
          async put(key, bytes, contentType) {
            landings.push(() => {
              desk.store.objects.set(key, { bytes: Uint8Array.from(bytes), contentType });
            });
            throw new Error('request timed out');
          },
        };

        expect(await addAttachment({ ...desk.deps, store: timingOut }, addInput(desk))).toEqual({
          status: 'attachment_storage_unavailable',
        });
        const [retired] = await rows(desk);
        expect(retired).toMatchObject({ state: 'failed' });
        expect(desk.store.objects.size).toBe(0);

        for (const land of landings) land();
        expect(desk.store.objects.size).toBe(1);

        const early = await sweepAttachments({ ...desk.deps, clock: afterMinutes(desk, 1) }, OPTIONS);
        expect(early).toEqual({ abandoned: [], deleted: [], failed: [] });
        expect(desk.store.objects.size).toBe(1);

        const swept = await sweepAttachments({ ...desk.deps, clock: afterMinutes(desk, 6) }, OPTIONS);
        expect(swept).toEqual({ abandoned: [retired?.id], deleted: [], failed: [] });
        expect(desk.store.objects.size).toBe(0);
        expect((await rows(desk))[0]).toMatchObject({ state: 'failed', nextAttemptAt: null });

        expect(await sweepAt(desk, 2)).toEqual({ abandoned: [], deleted: [], failed: [] });
      });
    },
  );

  test.concurrent(
    'a late PUT whose one-shot clean-up delete fails stays owed to the sweep, which retries until the delete is confirmed',
    async () => {
      await withAttachmentDesk(async (desk) => {
        const midPut = pause();
        const slow: AttachmentStore = {
          open: (key) => desk.store.open(key),
          delete: (key) => desk.store.delete(key),
          async put(key, bytes, contentType) {
            await midPut.wait();
            await desk.store.put(key, bytes, contentType);
          },
        };
        const adding = addAttachment({ ...desk.deps, store: slow }, addInput(desk));
        await midPut.reached;

        const first = await sweepAt(desk, 2);
        expect(first.abandoned).toHaveLength(1);
        expect((await rows(desk)).map((row) => row.state)).toEqual(['failed']);

        desk.store.failures.delete.push(new Error('storage down'));
        midPut.release();
        expect(await adding).toEqual({ status: 'attachment_unavailable' });
        const [orphaned] = await rows(desk);
        expect(orphaned).toMatchObject({ state: 'failed', attempts: 1 });
        expect(orphaned?.nextAttemptAt).not.toBeNull();
        expect(desk.store.objects.size).toBe(1);

        desk.store.failures.delete.push(new Error('storage still down'));
        expect(await sweepAt(desk, 2)).toEqual({ abandoned: [], deleted: [], failed: [orphaned?.id] });
        expect(desk.store.objects.size).toBe(1);
        expect((await rows(desk))[0]).toMatchObject({ state: 'failed', attempts: 2 });

        expect(await sweepAt(desk, 3)).toEqual({ abandoned: [orphaned?.id], deleted: [], failed: [] });
        expect(desk.store.objects.size).toBe(0);
        expect((await rows(desk))[0]).toMatchObject({ state: 'failed', nextAttemptAt: null });
        expect((await history(desk)).filter((entry) => entry.field === 'attachment_added')).toEqual([]);
      });
    },
  );
});

describe('rows whose delete keeps failing', () => {
  test.concurrent('do not keep the sweep from the rows behind them', async () => {
    await withAttachmentDesk(
      async (desk) => {
        const ids = await leaveUploading(desk, 5);
        const stuck = new Set(ids.slice(0, 3));
        const picky: AttachmentStore = {
          open: (key) => desk.store.open(key),
          put: (key, bytes, contentType) => desk.store.put(key, bytes, contentType),
          async delete(key) {
            if ([...stuck].some((id) => key.endsWith(id))) throw new Error('storage refuses this key');
            await desk.store.delete(key);
          },
        };
        const sweep = () =>
          sweepAttachments({ ...desk.deps, store: picky, clock: later(desk, 2) }, { ...OPTIONS, limit: 3 });

        const first = await sweep();
        expect(first).toEqual({ abandoned: [], deleted: [], failed: ids.slice(0, 3) });

        const second = await sweep();
        expect(second).toEqual({ abandoned: ids.slice(3), deleted: [], failed: [] });
        expect(desk.store.objects.size).toBe(3);
        expect((await rows(desk)).map((row) => row.state)).toEqual([
          'sweeping',
          'sweeping',
          'sweeping',
          'failed',
          'failed',
        ]);
      },
      { perTicket: 10 },
    );
  });

  test.concurrent('do not starve newer rows when they are due again at every pass', async () => {
    await withAttachmentDesk(
      async (desk) => {
        const ids = await leaveUploading(desk, 5);
        const stuck = new Set(ids.slice(0, 3));
        const picky: AttachmentStore = {
          open: (key) => desk.store.open(key),
          put: (key, bytes, contentType) => desk.store.put(key, bytes, contentType),
          async delete(key) {
            if ([...stuck].some((id) => key.endsWith(id))) throw new Error('storage refuses this key');
            await desk.store.delete(key);
          },
        };
        const sweep = (minutesAfterTwoHours: number) =>
          sweepAttachments(
            { ...desk.deps, store: picky, clock: afterMinutes(desk, 120 + minutesAfterTwoHours) },
            { ...OPTIONS, limit: 3 },
          );

        expect(await sweep(0)).toEqual({ abandoned: [], deleted: [], failed: ids.slice(0, 3) });
        expect(await sweep(5)).toEqual({ abandoned: ids.slice(3), deleted: [], failed: ids.slice(0, 1) });
        expect(await sweep(10)).toEqual({ abandoned: [], deleted: [], failed: ids.slice(1, 3) });
        expect((await rows(desk)).map((row) => row.state)).toEqual([
          'sweeping',
          'sweeping',
          'sweeping',
          'failed',
          'failed',
        ]);
      },
      { perTicket: 10 },
    );
  });

  test.concurrent('are retried after a delay that doubles, from the time of the failure, up to a cap', async () => {
    await withAttachmentDesk(async (desk) => {
      const [id] = await leaveUploading(desk, 1);
      const nextAfter = async (hours: number) => {
        desk.store.failures.delete.push(new Error('storage down'));
        const clock = later(desk, hours);
        await sweepAttachments({ ...desk.deps, clock }, OPTIONS);
        const [row] = await rows(desk);
        return {
          attempts: row?.attempts,
          waitedMs: (row?.nextAttemptAt?.getTime() ?? 0) - clock.nowDate().getTime(),
        };
      };
      expect(await nextAfter(2)).toEqual({ attempts: 1, waitedMs: 300_000 });
      expect(await sweepAt(desk, 2)).toEqual({ abandoned: [], deleted: [], failed: [] });
      expect(await nextAfter(3)).toEqual({ attempts: 2, waitedMs: 600_000 });
      expect(await nextAfter(4)).toEqual({ attempts: 3, waitedMs: 1_200_000 });
      expect((await rows(desk))[0]).toMatchObject({ id, state: 'sweeping' });
    });
  });

  test.concurrent('retryDelayMs doubles from five minutes and stops at an hour', () => {
    expect([1, 2, 3, 4, 5, 6, 40].map(retryDelayMs)).toEqual([
      300_000, 600_000, 1_200_000, 2_400_000, 3_600_000, 3_600_000, 3_600_000,
    ]);
  });

  test.concurrent('an operator sweep can ignore the schedule and skip the ids it already tried', async () => {
    await withAttachmentDesk(
      async (desk) => {
        const ids = await leaveUploading(desk, 2);
        desk.store.failures.delete.push(new Error('storage down'), new Error('storage down'));
        const failing = await sweepAt(desk, 2);
        expect(failing.failed).toEqual(ids);

        expect(await sweepAt(desk, 2)).toEqual({ abandoned: [], deleted: [], failed: [] });
        const [first] = ids;
        const forced = await sweepAt(desk, 2, { ignoreSchedule: true, exclude: first === undefined ? [] : [first] });
        expect(forced).toEqual({ abandoned: ids.slice(1), deleted: [], failed: [] });
      },
      { perTicket: 5 },
    );
  });
});
