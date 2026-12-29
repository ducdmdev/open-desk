import type { DeskDb } from '@desk/database/schema.ts';
import { episodeStartedAt } from '@desk/domain/environment-episodes.ts';
import { isPollDue, listPollTargets, type PollTarget } from '@desk/domain/environment-polling.ts';
import {
  type BackportCandidate,
  knownPullNumbers,
  listBackportCandidates,
  markBackportsChecked,
} from '@desk/domain/fix-backports.ts';
import {
  type LinkedPullCandidate,
  type LinkedPullClassifier,
  listLinkedPullCandidates,
} from '@desk/domain/fix-linked-pulls.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { loadProjectRecords, type ProjectRecord } from '@desk/domain/projects.ts';
import { type ContainmentCheck, cacheRepoKey } from '@desk/domain/release-containment.ts';
import {
  type DeploymentMode,
  listPendingChecks,
  type PendingCheck,
  type PendingScope,
  recordDeployment,
} from '@desk/domain/release-rollout.ts';
import { parseRepoSlug, type RepoRef } from '@desk/domain/repo-routing.ts';
import { SYSTEM_JOB_ACTOR, type TicketEvents } from '@desk/domain/ticket-context.ts';
import { type BackportFinder, recordFixes } from '@desk/domain/ticket-fixes.ts';
import { lifecycleOf, loadWorkflow } from '@desk/domain/workflow.ts';
import type { ReleaseTimer } from '@desk/resources/release-timer.ts';
import type { ReleaseVersionHttp, ReleaseVersionRead } from '@desk/resources/release-version-http.ts';
import { readAndRecord } from '@desk/scan/environment-read.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import { sql } from 'drizzle-orm';

export const RELEASE_WATCH_INTERVAL_MS = 60_000;
export const MAX_COMPARES_PER_TICK = 50;
export const MAX_BACKPORT_CHECKS_PER_TICK = 5;
export const MAX_LINKED_READS_PER_TICK = 10;
export const BACKPORT_RECHECK_MS = 3_600_000;
export const PENDING_CHECKS_PAGE = 200;
export const CLOSED_TICKET_WINDOW_DAYS = 90;
export const TAG_NOT_FOUND_RETRY_MS = 3_600_000;
export const LINKED_PENDING_RETRY_MS = 3_600_000;
const LINKED_CANDIDATE_OVERSHOOT = 3;

export const RELEASE_WATCH_LOCK = 'desk.release-watch';

export type ReleaseWatchDeps = {
  db: DeskDb;
  clock: DateUtility;
  ids: IdUtility;
  log: LogUtility;
  timer: ReleaseTimer;
  events: TicketEvents;
  versions: ReleaseVersionHttp;
  containment: ContainmentCheck;
  backports: BackportFinder;
  linkedPulls: LinkedPullClassifier;
  repos: { paused(repo: RepoRef): boolean };
};

export type ReleaseWatchOptions = {
  intervalMs: number;
  maxComparesPerTick: number;
  maxBackportChecksPerTick: number;
  maxLinkedReadsPerTick: number;
  backportRecheckMs: number;
};

export type ReleaseWatchReport =
  | { status: 'locked' }
  | { status: 'failed' }
  | {
      status: 'ran';
      polled: number;
      compares: number;
      statesRecorded: number;
      moved: number;
      backportChecks: number;
      backportsRecorded: number;
      linkedReads: number;
      linkedRecorded: number;
      stoppedBy: 'rate_limited' | 'http_error' | null;
      backportStoppedBy: 'rate_limited' | 'http_error' | null;
      linkedStoppedBy: 'rate_limited' | 'http_error' | null;
    };

export type ReleaseWatch = {
  start(): void;
  stop(): Promise<void>;
  tick(): Promise<ReleaseWatchReport>;
};

type Counters = {
  polled: number;
  compares: number;
  statesRecorded: number;
  moved: number;
  backportChecks: number;
  backportsRecorded: number;
  linkedReads: number;
  linkedRecorded: number;
  stoppedBy: 'rate_limited' | 'http_error' | null;
  backportStoppedBy: 'rate_limited' | 'http_error' | null;
  linkedStoppedBy: 'rate_limited' | 'http_error' | null;
};

type Lane = {
  projectId: string;
  polls: boolean;
  backports: BackportCandidate[];
  linked: LinkedPullCandidate[];
  unreadableRepos: Set<string>;
};

type Tick = { counters: Counters; configured: boolean };

function fairShares(total: number, demands: readonly number[], first: number): number[] {
  const shares = demands.map(() => 0);
  let left = Math.min(
    total,
    demands.reduce((sum, demand) => sum + demand, 0),
  );
  for (let turn = first; left > 0; turn += 1) {
    const at = turn % demands.length;
    const share = shares[at] ?? 0;
    if (share >= (demands[at] ?? 0)) continue;
    shares[at] = share + 1;
    left -= 1;
  }
  return shares;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'non-error thrown';
}

export function createReleaseWatch(deps: ReleaseWatchDeps, options: ReleaseWatchOptions): ReleaseWatch {
  const failingPolls = new Map<string, string>();
  const missingTags = new Set<string>();
  const tagNotFoundUntil = new Map<string, { repoKey: string; sha: string; version: string; untilMs: number }>();
  const linkedPendingUntil = new Map<string, number>();
  let ticks = 0;
  let current: Promise<ReleaseWatchReport> | null = null;
  let cancelTimer: (() => void) | null = null;
  let stopped = true;

  const trackPoll = (target: PollTarget, read: ReleaseVersionRead): void => {
    const named = { project: target.project, environment: target.key };
    if (read.kind === 'version') {
      if (failingPolls.delete(target.id)) {
        deps.log.info('desk release environment version poll recovered', named);
      }
      if (target.lastVersion !== read.version) {
        deps.log.info('desk release environment runs a new version', { ...named, version: read.version });
      }
      return;
    }
    if (failingPolls.get(target.id) === read.code) return;
    failingPolls.set(target.id, read.code);
    deps.log.warn('desk release environment version poll failed', { ...named, code: read.code });
  };

  const paused = (slug: string): boolean => {
    const repo = parseRepoSlug(slug);
    return repo === null || deps.repos.paused(repo);
  };

  const pollDue = async (projectId: string, counters: Counters): Promise<void> => {
    for (const target of await listPollTargets(deps.db, SYSTEM_ACCESS, projectId)) {
      if (!isPollDue(deps.clock, target)) continue;
      try {
        const { read, stored } = await readAndRecord(deps, SYSTEM_ACCESS, target);
        if (!stored) continue;
        counters.polled += 1;
        trackPoll(target, read);
      } catch (error) {
        deps.log.error('desk release environment poll could not be stored', {
          'error.source': 'release.watch',
          'exception.type': errorName(error),
          project: target.project,
          environment: target.key,
        });
      }
    }
  };

  const checkBackports = async (lane: Lane, share: number, tick: Tick): Promise<void> => {
    const { counters } = tick;
    const failed = new Set<string>();
    let checked = 0;
    for (const candidate of lane.backports) {
      if (checked >= share) return;
      if (failed.has(cacheRepoKey(candidate.repo)) || paused(candidate.repo)) continue;
      const found = await deps.backports({
        repo: candidate.repo,
        prNumber: candidate.prNumber,
        excludedPulls: await knownPullNumbers(deps.db, {
          ticketId: candidate.ticketId,
          repo: candidate.repo,
          fixId: candidate.fixId,
        }),
      });
      if (found.status !== 'ok') {
        counters.backportStoppedBy ??= found.status;
        failed.add(cacheRepoKey(candidate.repo));
        deps.log.warn('desk backport search failed; it is retried on the next tick', { code: found.status });
        continue;
      }
      checked += 1;
      counters.backportChecks += 1;
      if (found.data.length > 0) {
        const recorded = await recordFixes(deps, {
          ticketId: candidate.ticketId,
          repo: candidate.repo,
          fixes: found.data.map((pull) => ({
            prNumber: pull.prNumber,
            mergeSha: pull.mergeSha,
            mergedAt: pull.mergedAt,
            source: 'backport' as const,
            backportOfPr: candidate.prNumber,
          })),
          actor: SYSTEM_JOB_ACTOR,
        });
        if (recorded.status === 'untracked') continue;
        counters.backportsRecorded += recorded.added.length + recorded.linked;
      }
      await markBackportsChecked(deps, candidate.fixId);
    }
  };

  const linkedKey = (candidate: LinkedPullCandidate): string =>
    `${candidate.ticketId}|${cacheRepoKey(candidate.repo)}|${candidate.prNumber}`;

  const completeFixSets = async (lane: Lane, share: number, tick: Tick): Promise<void> => {
    const { counters } = tick;
    const now = deps.clock.nowMs();
    const failed = new Set<string>();
    let reads = 0;
    for (const candidate of lane.linked) {
      if (reads >= share) return;
      if (failed.has(cacheRepoKey(candidate.repo)) || paused(candidate.repo)) continue;
      const verdict = await deps.linkedPulls({ repo: candidate.repo, prNumber: candidate.prNumber });
      if (verdict.status === 'rate_limited' || verdict.status === 'http_error') {
        counters.linkedStoppedBy ??= verdict.status;
        failed.add(cacheRepoKey(candidate.repo));
        deps.log.warn('desk linked pull request read failed; it is retried on the next tick', {
          code: verdict.status,
        });
        continue;
      }
      reads += 1;
      counters.linkedReads += 1;
      if (verdict.status === 'pending') {
        linkedPendingUntil.set(linkedKey(candidate), now + LINKED_PENDING_RETRY_MS);
        continue;
      }
      const recorded = await recordFixes(deps, {
        ticketId: candidate.ticketId,
        repo: candidate.repo,
        fixes: [
          {
            prNumber: verdict.prNumber,
            mergeSha: verdict.mergeSha,
            mergedAt: verdict.mergedAt,
            source: 'pr_link',
            backportOfPr: null,
            ...(verdict.status === 'excluded' ? { excludedReason: verdict.reason } : {}),
          },
        ],
        actor: SYSTEM_JOB_ACTOR,
      });
      if (recorded.status === 'recorded') counters.linkedRecorded += recorded.added.length;
    }
  };

  const backoffKey = (repo: string, sha: string, version: string): string => `${cacheRepoKey(repo)}|${sha}|${version}`;

  const backedOff = (repo: string, sha: string, version: string): boolean => {
    const entry = tagNotFoundUntil.get(backoffKey(repo, sha, version));
    return entry !== undefined && entry.untilMs > deps.clock.nowMs();
  };

  const backedOffShas = (repo: string, version: string): string[] => {
    const repoKey = cacheRepoKey(repo);
    const now = deps.clock.nowMs();
    const shas: string[] = [];
    for (const [key, entry] of tagNotFoundUntil) {
      if (entry.untilMs <= now) tagNotFoundUntil.delete(key);
      else if (entry.repoKey === repoKey && entry.version === version) shas.push(entry.sha);
    }
    return shas;
  };

  const recordFound = async (
    target: PollTarget,
    version: string,
    found: ReadonlyMap<string, PendingCheck[]>,
    pass: { mode: DeploymentMode; closedOnly: boolean },
    counters: Counters,
  ): Promise<void> => {
    const deployedAt = (await episodeStartedAt(deps.db, { environmentId: target.id, version })) ?? deps.clock.nowDate();
    for (const [ticketId, checks] of found) {
      try {
        const outcome = await recordDeployment(
          { ...deps, access: SYSTEM_ACCESS },
          {
            ticketId,
            environmentId: target.id,
            version,
            deployedAt,
            fixIds: checks.map((check) => check.fixId),
            ...pass,
          },
        );
        if (outcome.status !== 'recorded') continue;
        counters.statesRecorded += outcome.statesRecorded;
        if (outcome.movedTo !== null) counters.moved += 1;
        if (outcome.event !== null) await deps.events.emitStatusChanged(outcome.event);
      } catch (error) {
        deps.log.error('desk release rollout could not be recorded for a ticket', {
          'error.source': 'release.watch',
          'exception.type': errorName(error),
          project: target.project,
          environment: target.key,
        });
      }
    }
  };

  const compareScope = async (
    lane: Lane,
    target: PollTarget,
    version: string,
    scope: PendingScope,
    mode: DeploymentMode,
    budget: number,
    tick: Tick,
  ): Promise<number> => {
    const { counters } = tick;
    let remaining = budget;
    const pending = await listPendingChecks(deps.db, SYSTEM_ACCESS, {
      environmentId: target.id,
      repo: target.repo,
      version,
      limit: PENDING_CHECKS_PAGE,
      scope,
      excludedShas: backedOffShas(target.repo, version),
    });
    const found = new Map<string, PendingCheck[]>();
    for (const check of pending) {
      if (remaining <= 0 || paused(target.repo)) break;
      if (backedOff(target.repo, check.mergeSha, version)) continue;
      const outcome = await deps.containment({ repo: target.repo, sha: check.mergeSha, version });
      if (outcome.status === 'rate_limited' || outcome.status === 'http_error') {
        counters.stoppedBy ??= outcome.status;
        lane.unreadableRepos.add(cacheRepoKey(target.repo));
        deps.log.warn('desk release containment check failed; it is retried on the next tick', {
          project: target.project,
          environment: target.key,
          code: outcome.status,
        });
        break;
      }
      if (outcome.status === 'tag_not_found') {
        remaining -= 1;
        counters.compares += 1;
        tagNotFoundUntil.set(backoffKey(target.repo, check.mergeSha, version), {
          repoKey: cacheRepoKey(target.repo),
          sha: check.mergeSha,
          version,
          untilMs: deps.clock.nowMs() + TAG_NOT_FOUND_RETRY_MS,
        });
        const tag = `${target.id}:${version}`;
        if (!missingTags.has(tag)) {
          missingTags.add(tag);
          deps.log.warn('desk release tag of the version an environment runs was not found', {
            project: target.project,
            environment: target.key,
            version,
          });
        }
        continue;
      }
      if (!outcome.cached) {
        remaining -= 1;
        counters.compares += 1;
      }
      if (outcome.status === 'contained') found.set(check.ticketId, [...(found.get(check.ticketId) ?? []), check]);
    }
    await recordFound(target, version, found, { mode, closedOnly: scope.kind === 'closed_recent' }, counters);
    return remaining;
  };

  const compareEnvironment = async (
    lane: Lane,
    target: PollTarget,
    version: string,
    budget: number,
    tick: Tick,
  ): Promise<number> => {
    const closedSince = deps.clock.toDate(deps.clock.now().subtract({ hours: 24 * CLOSED_TICKET_WINDOW_DAYS }));
    const passes: { scope: PendingScope; mode: DeploymentMode }[] = [
      { scope: { kind: 'lifecycle' }, mode: 'apply' },
      { scope: { kind: 'closed_recent', closedSince }, mode: 'record_only' },
    ];
    let remaining = budget;
    for (const pass of passes) {
      if (remaining <= 0 || lane.unreadableRepos.has(cacheRepoKey(target.repo))) break;
      remaining = await compareScope(lane, target, version, pass.scope, pass.mode, remaining, tick);
    }
    return remaining;
  };

  const compareRepo = async (
    lane: Lane,
    targets: readonly PollTarget[],
    budget: number,
    tick: Tick,
  ): Promise<number> => {
    let remaining = budget;
    for (const target of targets) {
      if (remaining <= 0) break;
      if (target.lastVersion === null || target.lastPollError !== null) continue;
      if (lane.unreadableRepos.has(cacheRepoKey(target.repo)) || paused(target.repo)) continue;
      remaining = await compareEnvironment(lane, target, target.lastVersion, remaining, tick);
    }
    return remaining;
  };

  const compareProject = async (lane: Lane, budget: number, turn: number, tick: Tick): Promise<boolean> => {
    const targets = await listPollTargets(deps.db, SYSTEM_ACCESS, lane.projectId);
    const listed = [...new Set(targets.map((target) => cacheRepoKey(target.repo)))];
    const first = turn % Math.max(1, listed.length);
    const repos = [...listed.slice(first), ...listed.slice(0, first)];
    let remaining = budget;
    let usedUp = false;
    for (const [index, repo] of repos.entries()) {
      if (remaining <= 0) break;
      const share = Math.ceil(remaining / (repos.length - index));
      const own = targets.filter((target) => cacheRepoKey(target.repo) === repo);
      const left = await compareRepo(lane, own, share, tick);
      usedUp ||= left <= 0;
      remaining -= share - left;
    }
    return usedUp || remaining <= 0;
  };

  const laneOf = async (
    project: ProjectRecord,
    polls: boolean,
    configured: boolean,
    repos: readonly string[],
  ): Promise<Lane> => {
    const lane: Lane = { projectId: project.id, polls, backports: [], linked: [], unreadableRepos: new Set() };
    if (!configured) return lane;
    const now = deps.clock.nowMs();
    const backports = await listBackportCandidates(deps.db, SYSTEM_ACCESS, {
      projectId: project.id,
      checkedBefore: deps.clock.toDate(deps.clock.now().subtract({ milliseconds: options.backportRecheckMs })),
      limit: options.maxBackportChecksPerTick,
      repos,
    });
    const linked = await listLinkedPullCandidates(deps.db, SYSTEM_ACCESS, {
      projectId: project.id,
      closedSince: deps.clock.toDate(deps.clock.now().subtract({ hours: 24 * CLOSED_TICKET_WINDOW_DAYS })),
      limit: options.maxLinkedReadsPerTick * LINKED_CANDIDATE_OVERSHOOT,
      repos,
    });
    return {
      ...lane,
      backports,
      linked: linked.filter((candidate) => (linkedPendingUntil.get(linkedKey(candidate)) ?? 0) <= now),
    };
  };

  const loadLanes = async (configured: boolean): Promise<Lane[]> => {
    const polled = new Set((await listPollTargets(deps.db, SYSTEM_ACCESS)).map((target) => target.project));
    const lanes: Lane[] = [];
    const projects = await loadProjectRecords(deps.db, SYSTEM_ACCESS);
    const listed = new Set(projects.flatMap((project) => project.repos.map((setting) => setting.repo)));
    const readable = [...listed].filter((repo) => !paused(repo));
    for (const project of projects) {
      lanes.push(await laneOf(project, polled.has(project.key), configured, readable));
    }
    return lanes.filter((lane) => lane.polls || lane.backports.length > 0 || lane.linked.length > 0);
  };

  const runProjects = async (tick: Tick, turn: number): Promise<void> => {
    const lanes = await loadLanes(tick.configured);
    const failures: unknown[] = [];
    const isolated = async (work: () => Promise<boolean>): Promise<boolean> => {
      try {
        return await work();
      } catch (error) {
        failures.push(error);
        return false;
      }
    };
    const max = options.maxComparesPerTick;
    const backportShares = fairShares(
      options.maxBackportChecksPerTick,
      lanes.map((lane) => lane.backports.length),
      turn,
    );
    const linkedShares = fairShares(
      options.maxLinkedReadsPerTick,
      lanes.map((lane) => lane.linked.length),
      turn,
    );
    const compareShares = fairShares(
      max,
      lanes.map((lane) => (lane.polls ? max : 0)),
      turn,
    );
    const first = await Promise.all(
      lanes.map((lane, at) =>
        isolated(async () => {
          await pollDue(lane.projectId, tick.counters);
          if (!tick.configured) return false;
          await checkBackports(lane, backportShares[at] ?? 0, tick);
          await completeFixSets(lane, linkedShares[at] ?? 0, tick);
          return compareProject(lane, compareShares[at] ?? 0, turn, tick);
        }),
      ),
    );
    let waiting = lanes.filter((_, at) => first[at] === true);
    while (waiting.length > 0 && tick.counters.compares < max) {
      const left = max - tick.counters.compares;
      const shares = fairShares(
        left,
        waiting.map(() => left),
        turn,
      );
      const again = await Promise.all(
        waiting.map((lane, at) => isolated(() => compareProject(lane, shares[at] ?? 0, turn, tick))),
      );
      waiting = waiting.filter((_, at) => again[at] === true);
    }
    if (failures.length > 0) throw failures[0];
  };

  const run = async (): Promise<ReleaseWatchReport> => {
    const counters: Counters = {
      polled: 0,
      compares: 0,
      statesRecorded: 0,
      moved: 0,
      backportChecks: 0,
      backportsRecorded: 0,
      linkedReads: 0,
      linkedRecorded: 0,
      stoppedBy: null,
      backportStoppedBy: null,
      linkedStoppedBy: null,
    };
    const turn = ticks;
    ticks += 1;
    const configured = lifecycleOf(await loadWorkflow(deps.db), []).configured;
    await runProjects({ counters, configured }, turn);
    return { status: 'ran', ...counters };
  };

  const inspect = async (): Promise<ReleaseWatchReport> => {
    try {
      return await deps.db.transaction(async (holder): Promise<ReleaseWatchReport> => {
        const rows = await holder.execute(
          sql`select pg_try_advisory_xact_lock(hashtext(${RELEASE_WATCH_LOCK})) as locked`,
        );
        if (rows[0]?.locked !== true) return { status: 'locked' };
        return run();
      });
    } catch (error) {
      deps.log.error('desk release watch tick failed', {
        'error.source': 'release.watch',
        'exception.type': errorName(error),
      });
      return { status: 'failed' };
    }
  };

  const tick = (): Promise<ReleaseWatchReport> => {
    if (current !== null) return current;
    const running = inspect().finally(() => {
      current = null;
    });
    current = running;
    return running;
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
