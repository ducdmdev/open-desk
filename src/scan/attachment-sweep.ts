import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import {
  ABANDONED_UPLOAD_AFTER_MS,
  type AttachmentDeps,
  SWEEP_BATCH,
  type SweepOutcome,
  sweepAttachments,
} from '@desk/domain/ticket-attachments.ts';
import type { WatchTimer } from '@desk/resources/watch-timer.ts';
import type { LogUtility } from '@desk/utilities/log.ts';

export const ATTACHMENT_SWEEP_INTERVAL_MS = 300_000;

export type AttachmentSweepDeps = Pick<AttachmentDeps, 'db' | 'clock' | 'store'> & {
  log: LogUtility;
  timer: WatchTimer;
};

export type AttachmentSweep = {
  start(): void;
  stop(): Promise<void>;
  tick(): Promise<SweepOutcome | null>;
};

export const SWEEP_OPTIONS = {
  abandonedAfterMs: ABANDONED_UPLOAD_AFTER_MS,
  limit: SWEEP_BATCH,
} as const;

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'non-error thrown';
}

export function createAttachmentSweep(deps: AttachmentSweepDeps, options: { intervalMs: number }): AttachmentSweep {
  let current: Promise<SweepOutcome | null> | null = null;
  let cancelTimer: (() => void) | null = null;
  let stopped = true;

  const sweep = async (): Promise<SweepOutcome | null> => {
    try {
      const outcome = await sweepAttachments({ ...deps, access: SYSTEM_ACCESS }, SWEEP_OPTIONS);
      if (outcome.abandoned.length > 0 || outcome.deleted.length > 0) {
        deps.log.info('desk attachment sweep finished objects', {
          abandonedUploads: outcome.abandoned,
          removedAttachments: outcome.deleted,
        });
      }
      if (outcome.failed.length > 0) {
        deps.log.warn('desk attachment sweep could not delete objects, will retry', { attachments: outcome.failed });
      }
      return outcome;
    } catch (error) {
      deps.log.error('desk attachment sweep failed', {
        'error.source': 'attachments.sweep',
        code: 'attachment_sweep_failed',
        'exception.type': errorName(error),
      });
      return null;
    }
  };

  const tick = (): Promise<SweepOutcome | null> => {
    if (current !== null) return current;
    const run = sweep().finally(() => {
      current = null;
    });
    current = run;
    return run;
  };

  const schedule = (): void => {
    if (stopped) return;
    cancelTimer = deps.timer.after(options.intervalMs, () => {
      cancelTimer = null;
      void tick().then(schedule);
    });
  };

  return {
    tick,
    start: () => {
      stopped = false;
      schedule();
    },
    stop: async () => {
      stopped = true;
      cancelTimer?.();
      cancelTimer = null;
      if (current !== null) await current;
    },
  };
}
