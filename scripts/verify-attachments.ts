import { deskConfig, loadDeskConfig } from '@desk/config.ts';
import { verifyAttachments } from '@desk/domain/attachment-verification.ts';
import { attachmentStorage } from '@desk/resources/attachment-store.ts';
import { deskDb } from '@desk/resources/drizzle.ts';
import { createScope } from '@pumped-fn/lite';

if (import.meta.main) {
  let scope: ReturnType<typeof createScope> | undefined;
  try {
    scope = createScope({ tags: [deskConfig(loadDeskConfig(process.env))] });
    const store = await scope.resolve(attachmentStorage);
    if (store === null) {
      console.error('attachments are not configured: DESK_S3_* is not set');
      process.exitCode = 1;
    } else {
      const report = await verifyAttachments({ db: await scope.resolve(deskDb), store });
      console.log(JSON.stringify(report));
      if (!report.ok) process.exitCode = 1;
    }
  } catch (error) {
    console.error(`attachment verification could not run: ${error instanceof Error ? error.name : 'unknown error'}`);
    process.exitCode = 2;
  } finally {
    await scope?.dispose();
  }
}
