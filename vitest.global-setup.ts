import { prepareTemplates, startPostgres } from '@tests/foundation.ts';
import type { TestProject } from 'vitest/node';

const STARTS = 3;

async function startPrepared(startsLeft: number): ReturnType<typeof startPostgres> {
  const postgres = await startPostgres();
  try {
    await prepareTemplates(postgres.adminUrl);
    return postgres;
  } catch (error) {
    await postgres.stop();
    if (startsLeft <= 1) throw error;
    return startPrepared(startsLeft - 1);
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const postgres = await startPrepared(STARTS);
  project.provide('deskAdminUrl', postgres.adminUrl);
  return postgres.stop;
}
