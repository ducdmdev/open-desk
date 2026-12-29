import type { DeskDb } from '@desk/database/schema.ts';
import {
  type EnvironmentReader,
  type PollResult,
  recordPoll,
  type VersionSource,
} from '@desk/domain/environment-polling.ts';
import type { ProjectAccess } from '@desk/domain/project-access.ts';
import type { ReleaseVersionHttp, ReleaseVersionRead } from '@desk/resources/release-version-http.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';

export type EnvironmentReadDeps = { db: DeskDb; clock: DateUtility; ids: IdUtility; versions: ReleaseVersionHttp };

function pollResultOf(read: ReleaseVersionRead): PollResult {
  switch (read.kind) {
    case 'version':
      return {
        version: read.version,
        error: null,
        reported: read.reported ?? { frontend: read.version, backend: null },
      };
    case 'other':
      return { version: null, error: read.code, ...(read.reported === undefined ? {} : { reported: read.reported }) };
    case 'unreachable':
      return { version: null, error: read.code, missing: read.missing };
    default:
      return read satisfies never;
  }
}

export async function readAndRecord(
  deps: EnvironmentReadDeps,
  access: ProjectAccess,
  source: VersionSource,
): Promise<{ read: ReleaseVersionRead; stored: boolean }> {
  const read = await deps.versions.read({ url: source.versionUrl, field: source.versionField });
  const { stored } = await recordPoll(
    { db: deps.db, clock: deps.clock, ids: deps.ids, access },
    {
      environmentId: source.id,
      result: pollResultOf(read),
      polled: { url: source.versionUrl, field: source.versionField },
    },
  );
  return { read, stored };
}

export function createEnvironmentReader(deps: EnvironmentReadDeps): EnvironmentReader {
  const reading = new Set<string>();
  return {
    readNow: async (access, source) => {
      if (reading.has(source.id)) return { status: 'busy' };
      reading.add(source.id);
      try {
        const { stored } = await readAndRecord(deps, access, source);
        return { status: stored ? 'read' : 'changed' };
      } finally {
        reading.delete(source.id);
      }
    },
  };
}
