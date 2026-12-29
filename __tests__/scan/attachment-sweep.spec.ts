import { ticketAttachments } from '@desk/database/schemas/ticket-attachments.ts';
import { addAttachment, removeAttachment } from '@desk/domain/ticket-attachments.ts';
import type { WatchTimer } from '@desk/resources/watch-timer.ts';
import { ATTACHMENT_SWEEP_INTERVAL_MS, createAttachmentSweep } from '@desk/scan/attachment-sweep.ts';
import { PNG_1X1 } from '@tests/fixtures/attachment-files.ts';
import { withAttachmentDesk } from '@tests/fixtures/attachment-harness.ts';
import { recordingLog } from '@tests/fixtures/log.ts';
import { clockAt } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';

function manualTimer(): { timer: WatchTimer; pending: { ms: number; run: () => void }[] } {
  const pending: { ms: number; run: () => void }[] = [];
  return {
    pending,
    timer: {
      after: (ms, run) => {
        const remove = () => {
          const index = pending.indexOf(entry);
          if (index >= 0) pending.splice(index, 1);
        };
        const entry = {
          ms,
          run: () => {
            remove();
            run();
          },
        };
        pending.push(entry);
        return remove;
      },
    },
  };
}

describe('createAttachmentSweep', () => {
  test.concurrent('finishes a stuck deletion, logs the attachment id only, and schedules the next tick', async () => {
    await withAttachmentDesk(async (desk) => {
      const added = await addAttachment(desk.deps, {
        key: desk.ticketKey,
        fileName: 'sentinel-name.png',
        contentType: null,
        bytes: PNG_1X1,
        confirmNoPersonalData: true,
        actor: desk.actor,
      });
      if (added.status !== 'created') throw new Error('seed failed');
      desk.store.failures.delete.push(new Error('storage down'));
      await removeAttachment(desk.deps, { key: desk.ticketKey, attachmentId: added.attachment.id, actor: desk.actor });
      const recorded = recordingLog();
      const timers = manualTimer();
      const sweep = createAttachmentSweep(
        {
          db: desk.auth.db,
          clock: clockAt(desk.auth.clock, desk.auth.clock.now().add({ hours: 1 })),
          store: desk.store,
          log: recorded.log,
          timer: timers.timer,
        },
        { intervalMs: ATTACHMENT_SWEEP_INTERVAL_MS },
      );

      sweep.start();
      expect(timers.pending.map((entry) => entry.ms)).toEqual([ATTACHMENT_SWEEP_INTERVAL_MS]);
      timers.pending[0]?.run();
      await sweep.tick();
      await sweep.stop();

      const [row] = await desk.auth.db.select().from(ticketAttachments);
      expect(row?.state).toBe('deleted');
      expect(desk.store.objects.size).toBe(0);
      expect(recorded.lines.map((line) => [line.level, line.attributes])).toContainEqual([
        'info',
        { abandonedUploads: [], removedAttachments: [added.attachment.id] },
      ]);
      expect(JSON.stringify(recorded.lines)).not.toContain('sentinel-name');
      expect(timers.pending).toHaveLength(0);
    });
  });

  test.concurrent('a database failure is one error line with the exception type and no message', async () => {
    await withAttachmentDesk(async (desk) => {
      const recorded = recordingLog();
      const broken = new Proxy(desk.auth.db, {
        get(target, property) {
          if (property === 'select') {
            return () => {
              throw new Error('password=hunter2 in the message');
            };
          }
          return Reflect.get(target, property, target);
        },
      });
      const sweep = createAttachmentSweep(
        { db: broken, clock: desk.auth.clock, store: desk.store, log: recorded.log, timer: manualTimer().timer },
        { intervalMs: ATTACHMENT_SWEEP_INTERVAL_MS },
      );

      expect(await sweep.tick()).toBeNull();
      expect(recorded.lines).toEqual([
        {
          level: 'error',
          msg: 'desk attachment sweep failed',
          attributes: {
            'error.source': 'attachments.sweep',
            code: 'attachment_sweep_failed',
            'exception.type': 'Error',
          },
        },
      ]);
    });
  });
});
