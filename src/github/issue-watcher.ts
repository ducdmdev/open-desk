import type { DeskDb } from '@desk/database/schema.ts';
import type { SyncNowResult } from '@desk/domain/issues.ts';
import type { ProjectAccess } from '@desk/domain/project-access.ts';
import { parseRepoSlug, type RepoRef, repoSlug, sameRepo } from '@desk/domain/repo-routing.ts';
import type { TicketEvents } from '@desk/domain/ticket-context.ts';
import type { LessonHarvester } from '@desk/github/lessons-harvest.ts';
import type { IssueMirror } from '@desk/github/mirror.ts';
import type { PullEvidenceRefresher } from '@desk/github/pull-evidence.ts';
import { type GithubRepos, readableRepos } from '@desk/github/repos.ts';
import { findSyncTarget, listSyncTargets, markSyncAttempted, type SyncTarget, syncIssue } from '@desk/github/sync.ts';
import type { GithubResult } from '@desk/resources/github-app-transport.ts';
import type { IssueTimer } from '@desk/resources/issue-timer.ts';
import { causeCode } from '@desk/utilities/cause-code.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import type { RedactUtility } from '@desk/utilities/redact.ts';

export type IssueWatcherDeps = {
  db: DeskDb;
  clock: DateUtility;
  ids: IdUtility;
  redact: RedactUtility;
  repos: GithubRepos;
  timer: IssueTimer;
  log: LogUtility;
  lessons?: LessonHarvester;
  mirror?: IssueMirror;
  evidence?: PullEvidenceRefresher;
  events?: TicketEvents;
};

export type IssueWatcherOptions = {
  tickMs: number;
  syncIntervalMs: number | null;
  mirrorIntervalMs: number | null;
  evidenceIntervalMs: number | null;
  maxSyncPerTick: number;
};

export type WatcherMetrics = {
  synced: number;
  notModified: number;
  lastError: string | null;
  lastTickAt: string | null;
  lastSyncAt: string | null;
};

export type IssueWatcher = {
  start(): void;
  stop(): Promise<void>;
  tick(): Promise<void>;
  syncNow(access: ProjectAccess, key: string): Promise<SyncNowResult>;
  metrics(): WatcherMetrics;
};

const DEFAULT_OPTIONS: Omit<IssueWatcherOptions, 'tickMs'> = {
  syncIntervalMs: null,
  mirrorIntervalMs: null,
  evidenceIntervalMs: null,
  maxSyncPerTick: 100,
};

type Failure = Exclude<GithubResult<never>, { status: 'ok' }>;
const TRANSIENT_FAILURES_BEFORE_ERROR = 3;

function failureCode(failure: Failure, repo?: RepoRef): string {
  if (failure.status === 'rate_limited') return 'rate_limited';
  if (failure.code === null) return 'http_network';
  const unreachable = repo !== undefined && (failure.code === 403 || failure.code === 404);
  return unreachable ? `http_${failure.code} (${repoSlug(repo)})` : `http_${failure.code}`;
}

function isTransientFailure(failure: Failure): boolean {
  if (failure.status !== 'http_error') return false;
  return failure.code === null || failure.code === 408 || failure.code === 429 || failure.code >= 500;
}

export function createIssueWatcher(
  deps: IssueWatcherDeps,
  input: Partial<IssueWatcherOptions> & { tickMs: number },
): IssueWatcher {
  const options: IssueWatcherOptions = { ...DEFAULT_OPTIONS, ...input };
  const metrics: WatcherMetrics = {
    synced: 0,
    notModified: 0,
    lastError: null,
    lastTickAt: null,
    lastSyncAt: null,
  };
  let lastSyncAtMs: number | null = null;
  let lastMirrorAtMs: number | null = null;
  let lastEvidenceAtMs: number | null = null;
  let lastLessonsAtMs: number | null = null;
  let lessonsFailures = 0;
  let running: Promise<void> | null = null;
  let started = false;
  let cancelTimer: (() => void) | null = null;

  const syncFailures = new Map<string, number>();

  const syncOne = async (target: SyncTarget, repo: RepoRef): Promise<SyncNowResult> => {
    const outcome = await syncIssue(
      {
        db: deps.db,
        clock: deps.clock,
        ids: deps.ids,
        transport: deps.repos.transport(repo),
        repo,
        redact: deps.redact,
        log: deps.log,
        events: deps.events,
      },
      target,
    );
    if (outcome.status === 'not_modified') {
      syncFailures.delete(target.ticketId);
      metrics.notModified += 1;
      return outcome;
    }
    if (outcome.status === 'synced') {
      syncFailures.delete(target.ticketId);
      metrics.synced += 1;
      if (outcome.mirrored !== 'unchanged') {
        deps.log.info('desk issue sync mirrored a change', {
          ticketKey: target.ticketKey,
          issueNumber: target.issueNumber,
          mirrored: outcome.mirrored,
        });
      }
      return { status: 'synced', issueState: outcome.issueState };
    }
    metrics.lastError = `sync_${failureCode(outcome, repo)}`;
    const syncFailure = {
      ticketKey: target.ticketKey,
      issueNumber: target.issueNumber,
      code: failureCode(outcome, repo),
    };
    if (outcome.status === 'rate_limited') {
      deps.log.warn('desk issue sync is rate limited', syncFailure);
      return outcome;
    }
    const failures = (syncFailures.get(target.ticketId) ?? 0) + 1;
    syncFailures.set(target.ticketId, failures);
    const counted = { ...syncFailure, failures };
    if (isTransientFailure(outcome) && failures < TRANSIENT_FAILURES_BEFORE_ERROR)
      deps.log.warn('desk issue sync will retry', counted);
    else deps.log.error('desk issue sync failed', { ...counted, 'error.source': 'issue.sync' });
    return outcome;
  };

  const syncThrew = (target: SyncTarget, error: unknown): void => {
    const failures = (syncFailures.get(target.ticketId) ?? 0) + 1;
    syncFailures.set(target.ticketId, failures);
    metrics.lastError = 'sync_internal_error';
    const dbCode = causeCode(error);
    deps.log.error('desk issue sync threw', {
      'error.source': 'issue.sync',
      ticketKey: target.ticketKey,
      issueNumber: target.issueNumber,
      code: 'internal_error',
      failures,
      'exception.type': error instanceof Error ? error.name : 'non-error',
      ...(dbCode === null ? {} : { dbCode }),
    });
  };

  const syncPass = async (): Promise<void> => {
    const interval = options.syncIntervalMs;
    if (interval === null) return;
    if (lastSyncAtMs !== null && deps.clock.nowMs() - lastSyncAtMs < interval) return;
    lastSyncAtMs = deps.clock.nowMs();
    metrics.lastSyncAt = deps.clock.nowIso();
    const thrown: SyncTarget[] = [];
    try {
      const repos = (await readableRepos(deps.repos, 'issues')).map(repoSlug);
      for (const target of await listSyncTargets(deps.db, options.maxSyncPerTick, repos)) {
        const repo = parseRepoSlug(target.repo);
        if (repo === null || deps.repos.paused(repo)) continue;
        try {
          await syncOne(target, repo);
        } catch (error) {
          syncThrew(target, error);
          thrown.push(target);
        }
      }
    } finally {
      for (const target of thrown) await markSyncAttempted(deps, target.ticketId);
    }
  };

  const mirrorPass = async (): Promise<void> => {
    const interval = options.mirrorIntervalMs;
    if (deps.mirror === undefined || interval === null) return;
    if (lastMirrorAtMs !== null && deps.clock.nowMs() - lastMirrorAtMs < interval) return;
    lastMirrorAtMs = deps.clock.nowMs();
    try {
      await deps.mirror.pass();
    } catch (error) {
      deps.log.error('desk mirror pass threw', {
        'error.source': 'github.mirror',
        'exception.type': error instanceof Error ? error.name : 'non-error',
      });
    }
  };

  const evidencePass = async (): Promise<void> => {
    const interval = options.evidenceIntervalMs;
    if (deps.evidence === undefined || interval === null) return;
    if (lastEvidenceAtMs !== null && deps.clock.nowMs() - lastEvidenceAtMs < interval) return;
    lastEvidenceAtMs = deps.clock.nowMs();
    try {
      await deps.evidence.pass();
    } catch (error) {
      deps.log.error('desk pull evidence pass threw', {
        'error.source': 'github.pull-evidence',
        'exception.type': error instanceof Error ? error.name : 'non-error',
      });
    }
  };

  const lessonsPass = async (): Promise<void> => {
    const interval = options.syncIntervalMs;
    if (deps.lessons === undefined || interval === null) return;
    if (lastLessonsAtMs !== null && deps.clock.nowMs() - lastLessonsAtMs < interval) return;
    lastLessonsAtMs = deps.clock.nowMs();
    const outcome = await deps.lessons.pass();
    if (outcome.status === 'ok') {
      lessonsFailures = 0;
      return;
    }
    metrics.lastError = `lessons_${failureCode(outcome)}`;
    const harvestFailure = { code: failureCode(outcome) };
    if (outcome.status === 'rate_limited') {
      deps.log.warn('desk lessons harvest is rate limited', harvestFailure);
      return;
    }
    lessonsFailures += 1;
    const counted = { ...harvestFailure, failures: lessonsFailures };
    if (isTransientFailure(outcome) && lessonsFailures < TRANSIENT_FAILURES_BEFORE_ERROR)
      deps.log.warn('desk lessons harvest will retry', counted);
    else deps.log.error('desk lessons harvest failed', { ...counted, 'error.source': 'lessons.harvest' });
  };

  const work = async (): Promise<void> => {
    metrics.lastTickAt = deps.clock.nowIso();
    await mirrorPass();
    await evidencePass();
    await syncPass();
    await lessonsPass();
  };

  const exclusive = async <T>(run: () => Promise<T>): Promise<T> => {
    while (running !== null) await running.catch(() => undefined);
    const result = run();
    running = result.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await result;
    } finally {
      running = null;
    }
  };

  const tick = (): Promise<void> => {
    if (running === null) {
      running = work().finally(() => {
        running = null;
      });
    }
    return running;
  };

  const schedule = (ms: number): void => {
    cancelTimer?.();
    if (!started) return;
    cancelTimer = deps.timer.after(ms, () => {
      cancelTimer = null;
      void tick()
        .catch((error: unknown) => {
          const dbCode = causeCode(error);
          deps.log.error('desk issue publisher tick failed', {
            'error.source': 'issue.publisher-tick',
            'exception.type': error instanceof Error ? error.name : 'non-error',
            ...(dbCode === null ? {} : { dbCode }),
          });
        })
        .finally(() => schedule(options.tickMs));
    });
  };

  return {
    start() {
      if (started) return;
      started = true;
      schedule(0);
    },
    async stop() {
      started = false;
      cancelTimer?.();
      cancelTimer = null;
      await running;
    },
    tick,
    async syncNow(access, key) {
      return exclusive(async (): Promise<SyncNowResult> => {
        const target = await findSyncTarget(deps.db, access, key);
        if (target === null) return { status: 'not_found' };
        const repo = (await deps.repos.list('issues')).find((listed) => sameRepo(repoSlug(listed), target.repo));
        if (repo === undefined) return { status: 'not_found' };
        return syncOne(target, repo);
      });
    },
    metrics: () => ({ ...metrics }),
  };
}
