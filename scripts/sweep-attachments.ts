import { deskConfig, loadDeskConfig } from '@desk/config.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import {
  ABANDONED_UPLOAD_AFTER_MS,
  SWEEP_BATCH,
  type SweepOutcome,
  sweepAttachments,
} from '@desk/domain/ticket-attachments.ts';
import { attachmentStorage } from '@desk/resources/attachment-store.ts';
import { deskDb } from '@desk/resources/drizzle.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { createScope } from '@pumped-fn/lite';

const MAX_PASSES = 100;

export type SweepReport = SweepOutcome & { passes: number };

export async function runAttachmentSweep(
  deps: Omit<Parameters<typeof sweepAttachments>[0], 'access'>,
  options: { abandonedAfterMs: number },
): Promise<SweepReport> {
  const report: SweepReport = { abandoned: [], deleted: [], failed: [], passes: 0 };
  for (let pass = 0; pass < MAX_PASSES; pass += 1) {
    const outcome = await sweepAttachments(
      { ...deps, access: SYSTEM_ACCESS },
      {
        ...options,
        limit: SWEEP_BATCH,
        ignoreSchedule: true,
        exclude: report.failed,
      },
    );
    report.passes += 1;
    report.abandoned.push(...outcome.abandoned);
    report.deleted.push(...outcome.deleted);
    report.failed.push(...outcome.failed);
    if (outcome.abandoned.length === 0 && outcome.deleted.length === 0 && outcome.failed.length === 0) break;
  }
  return report;
}

if (import.meta.main) {
  const config = loadDeskConfig(process.env);
  const scope = createScope({ tags: [deskConfig(config)] });
  try {
    const store = await scope.resolve(attachmentStorage);
    if (store === null) {
      console.error('attachments are not configured: DESK_S3_* is not set');
      process.exitCode = 1;
    } else {
      const report = await runAttachmentSweep(
        { db: await scope.resolve(deskDb), clock: await scope.resolve(dateUtility), store },
        { abandonedAfterMs: ABANDONED_UPLOAD_AFTER_MS },
      );
      console.log(JSON.stringify(report));
      if (report.failed.length > 0) process.exitCode = 1;
    }
  } finally {
    await scope.dispose();
  }
}
