import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getErrorSourceCursors } from '@desk/domain/error-sources.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { collectorStateStorage } from '@desk/resources/collector-state-storage.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { dbCursorStore } from '@desk/scan/cursor.ts';
import { fileCursorStore } from '@desk/scan/file-cursor-store.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { CURSOR_CONTRACT, type CursorSubjectRun } from '@tests/fixtures/cursor-contract.ts';
import { createTestDatabase, insertErrorSource, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, test } from 'vitest';

const withDatabaseCursors: CursorSubjectRun = async (run) => {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const deps = await resolveAuthDeps(scope);
    const devId = await insertErrorSource(deps, 'dev');
    const otherId = await insertErrorSource(deps, 'other');
    const ids = new Map([
      ['dev', devId],
      ['other', otherId],
    ]);
    await run({
      clock: deps.clock,
      store: dbCursorStore(deps),
      views: async (errorSourceKey) =>
        getErrorSourceCursors({ ...deps, access: SYSTEM_ACCESS }, ids.get(errorSourceKey) ?? ''),
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
};

const withFileCursors: CursorSubjectRun = async (run) => {
  const directory = await mkdtemp(join(tmpdir(), 'desk-cursors-'));
  const scope = createScope();
  try {
    const clock = await scope.resolve(dateUtility);
    const storage = await scope.resolve(collectorStateStorage);
    const store = fileCursorStore({ storage, directory, clock });
    await run({ clock, store, views: (errorSourceKey) => store.cursorViews(errorSourceKey) });
  } finally {
    await scope.dispose();
    await rm(directory, { recursive: true, force: true });
  }
};

describe('dbCursorStore against the cursor contract', () => {
  test.concurrent.each(CURSOR_CONTRACT)('$name', ({ check }) => withDatabaseCursors(check));
});

describe('fileCursorStore against the cursor contract', () => {
  test.concurrent.each(CURSOR_CONTRACT)('$name', ({ check }) => withFileCursors(check));
});
