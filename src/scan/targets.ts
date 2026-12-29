import {
  type BrokenSource,
  type FindScanTargetResult,
  findScanTarget,
  listScanTargets,
  type ScanTarget,
} from '@desk/domain/error-sources.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import type { PullSource, SourceAdapter } from '@desk/scan/adapters/adapter.ts';
import type { LogUtility } from '@desk/utilities/log.ts';

export type ScanTargets = {
  list(): Promise<ScanTarget<PullSource>[]>;
  find(key: string): Promise<FindScanTargetResult<PullSource>>;
};

export function dbScanTargets(db: DbExecutor, kinds: readonly SourceAdapter[], log?: LogUtility): ScanTargets {
  const reported = new Set<string>();
  const report = ({ key, issues }: BrokenSource): void => {
    if (reported.has(key)) return;
    reported.add(key);
    log?.warn('desk error source is broken and is not read', {
      errorSourceKey: key,
      issues: issues.map((issue) => `${issue.path.join('.')} ${issue.code}`),
    });
  };
  return {
    list: () => listScanTargets(db, SYSTEM_ACCESS, kinds, report),
    find: (key) => findScanTarget(db, key, SYSTEM_ACCESS, kinds),
  };
}

export function staticScanTargets(targets: readonly ScanTarget<PullSource>[]): ScanTargets {
  return {
    list: async () => [...targets],
    find: async (key) => {
      const target = targets.find((candidate) => candidate.key === key);
      return target === undefined ? { status: 'not_found' } : { status: 'ok', target };
    },
  };
}
