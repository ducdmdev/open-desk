import {
  listReconcileTargets,
  loadMirrorCursor,
  type MirrorCursor,
  type MirrorCursorPatch,
  type MirrorDeps,
  type MirrorIssue,
  type MirrorIssueResult,
  type MirrorLinkCode,
  mirrorIssue,
  type ReconcileTarget,
  recordMirrorLink,
  saveMirrorCursor,
  saveMirrorCursorError,
  touchMirrorPublication,
} from '@desk/domain/issue-mirror.ts';
import { linkPull, type PullLinkState, relinkPull } from '@desk/domain/pr-links.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { ticketPrefixes } from '@desk/domain/projects.ts';
import { listOpenPullsNaming } from '@desk/domain/pull-evidence.ts';
import { parseRepoSlug, type RepoRef, repoSlug } from '@desk/domain/repo-routing.ts';
import { pullReferences, ticketReferences } from '@desk/github/pull-references.ts';
import { type GithubRepos, readableRepos } from '@desk/github/repos.ts';
import type {
  GithubAppTransport,
  GithubIssue,
  GithubListState,
  GithubPullRequest,
  GithubResult,
} from '@desk/resources/github-app-transport.ts';

const DAY_MS = 86_400_000;
const DEFERRED_CODE = 'issue_busy';
const UNAVAILABLE_CODE = 'http_503';
const PENDING_UNAVAILABLE = 'http_503_pending_retry';
const GITHUB_WEB = 'https://github.com';

export type IssueMirrorDeps = Omit<MirrorDeps, 'access'> & { repos: GithubRepos };

export type IssueMirrorOptions = {
  maxPagesPerTick: number;
  maxRewinds: number;
  closedWindowMs: number;
  overlapMs: number;
  reconcileIntervalMs: number;
  maxReconcilePerTick: number;
};

const DEFAULT_MIRROR_OPTIONS: IssueMirrorOptions = {
  maxPagesPerTick: 20,
  maxRewinds: 2,
  closedWindowMs: 90 * DAY_MS,
  overlapMs: 5 * 60_000,
  reconcileIntervalMs: DAY_MS,
  maxReconcilePerTick: 20,
};

type Failure = Exclude<GithubResult<never>, { status: 'ok' }>;

export type MirrorTally = {
  pages: number;
  created: number;
  updated: number;
  reconciled: number;
  stale: number;
  pullPages: number;
  pullsRead: number;
  pullsLinked: number;
  pullsRestated: number;
  pullsUnlinked: number;
  movedToReview: number;
  fixesMerged: number;
};

export type MirrorOutcome = { status: 'ok'; tally: MirrorTally };

export type IssueMirror = { pass(): Promise<MirrorOutcome> };

type Budget = { left: number };

type Plan = {
  state: GithubListState;
  since: Date | null;
  startPage: number;
  closedCutoff: Date | null;
  etag: string | null;
  incremental: boolean;
};

type PullPlan = {
  state: GithubListState;
  startPage: number;
  stopBefore: Date | null;
  etag: string | null;
  incremental: boolean;
};

type PassEnd =
  | { kind: 'complete'; maxUpdated: Date | null; etag: string | null }
  | { kind: 'not_modified' }
  | { kind: 'budget' }
  | { kind: 'deferred' }
  | { kind: 'failed'; failure: Failure };

type RepoRun = { readable: boolean };

function rotated<T>(items: readonly T[], from: number): T[] {
  const start = items.length === 0 ? 0 : from % items.length;
  return [...items.slice(start), ...items.slice(0, start)];
}

function lowered(value: string): string {
  return value.toLowerCase();
}

function failureCode(failure: Failure): string {
  if (failure.status === 'rate_limited') return 'rate_limited';
  return failure.code === null ? 'http_network' : `http_${failure.code}`;
}

function wasUnavailable(lastError: string | null): boolean {
  return lastError === PENDING_UNAVAILABLE || lastError === UNAVAILABLE_CODE;
}

function loggedCode(lastError: string): string {
  return lastError === PENDING_UNAVAILABLE ? UNAVAILABLE_CODE : lastError;
}

function linkCodeOf(failure: Failure): MirrorLinkCode | null {
  if (failure.status !== 'http_error' || failure.code === null) return null;
  if (failure.code === 404 || failure.code === 410) return 'issue_gone';
  return failure.code >= 300 && failure.code < 400 ? 'issue_moved' : null;
}

export function createIssueMirror(ports: IssueMirrorDeps, input: Partial<IssueMirrorOptions> = {}): IssueMirror {
  const deps = { ...ports, access: SYSTEM_ACCESS };
  const options: IssueMirrorOptions = { ...DEFAULT_MIRROR_OPTIONS, ...input };
  const clock = deps.clock;
  let issuesFrom = 0;
  let pullsFrom = 0;
  let pullsStarved = false;

  const minus = (date: Date, ms: number): Date => clock.toDate(clock.fromDate(date).subtract({ milliseconds: ms }));
  const iso = (date: Date): string => clock.fromDate(date).toString({ smallestUnit: 'second' });
  const epochOf = (value: string): number => clock.parseIso(value).epochMilliseconds;

  const toMirrorIssue = (item: GithubIssue): MirrorIssue => ({
    number: item.number,
    nodeId: item.nodeId,
    url: item.url,
    state: item.state,
    title: item.title,
    labels: item.labels,
    authorLogin: item.authorLogin,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    closedAt: item.closedAt,
  });

  const resumePage = (cursor: MirrorCursor, budget: Budget): number => {
    const next = cursor.bootstrapPage ?? 1;
    return budget.left >= 2 ? Math.max(1, next - 1) : next;
  };

  const planOf = (cursor: MirrorCursor, budget: Budget): Plan => {
    switch (cursor.bootstrapState) {
      case 'open_pass':
        return {
          state: 'open',
          since: null,
          startPage: resumePage(cursor, budget),
          closedCutoff: null,
          etag: null,
          incremental: false,
        };
      case 'closed_pass': {
        const from = minus(cursor.createdAt, options.closedWindowMs);
        return {
          state: 'closed',
          since: from,
          startPage: resumePage(cursor, budget),
          closedCutoff: from,
          etag: null,
          incremental: false,
        };
      }
      case 'done':
        return {
          state: 'all',
          since: minus(cursor.since ?? cursor.createdAt, options.overlapMs),
          startPage: 1,
          closedCutoff: minus(clock.nowDate(), options.closedWindowMs),
          etag: cursor.etag,
          incremental: true,
        };
      default:
        return cursor.bootstrapState satisfies never;
    }
  };

  const linkWaitingPulls = async (repo: string, number: number, tally: MirrorTally): Promise<void> => {
    for (const pull of await listOpenPullsNaming(deps.db, { repo, number })) {
      const result = await relinkPull(deps, pull);
      tally.pullsLinked += result.linked;
      tally.pullsRestated += result.restated;
      tally.pullsUnlinked += result.unlinked;
      tally.movedToReview += result.moved;
    }
  };

  const processPage = async (
    repo: string,
    plan: Plan,
    items: readonly GithubIssue[],
    tally: MirrorTally,
  ): Promise<'ok' | 'deferred'> => {
    const latest = new Map<number, GithubIssue>();
    for (const item of items) {
      if (item.isPullRequest) continue;
      const previous = latest.get(item.number);
      if (previous === undefined || epochOf(item.updatedAt) >= epochOf(previous.updatedAt))
        latest.set(item.number, item);
    }
    for (const item of latest.values()) {
      const result: MirrorIssueResult = await mirrorIssue(deps, {
        repo,
        issue: toMirrorIssue(item),
        mode: 'import',
        closedCutoff: plan.closedCutoff,
      });
      if (result === 'deferred') return 'deferred';
      if (result === 'created') {
        tally.created += 1;
        await linkWaitingPulls(repo, item.number, tally);
      }
      if (result === 'updated') tally.updated += 1;
    }
    return 'ok';
  };

  type RepoContext = { repo: string; transport: GithubAppTransport; readable: boolean };

  const runPass = async (
    context: RepoContext,
    cursor: MirrorCursor,
    plan: Plan,
    budget: Budget,
    tally: MirrorTally,
  ): Promise<PassEnd> => {
    let page = plan.startPage;
    let rewinds = 0;
    let rewindTo: number | null = null;
    let maxUpdated: Date | null = null;
    let first: { etag: string | null; hasNext: boolean } | null = null;
    const seen = new Map<number, { updatedAt: string; page: number }>();
    for (;;) {
      if (budget.left <= 0) return { kind: 'budget' };
      budget.left -= 1;
      tally.pages += 1;
      const read = await context.transport.listIssues({
        state: plan.state,
        since: plan.since === null ? null : iso(plan.since),
        page,
        etag: first === null ? plan.etag : null,
      });
      if (read.status !== 'ok') return { kind: 'failed', failure: read };
      context.readable = true;
      if (read.data.kind === 'not_modified') return { kind: 'not_modified' };
      const { items, hasNext, etag } = read.data;
      first ??= { etag, hasNext };
      if ((await processPage(context.repo, plan, items, tally)) === 'deferred') return { kind: 'deferred' };
      for (const item of items) {
        const earlier = seen.get(item.number);
        if (earlier !== undefined && earlier.updatedAt !== item.updatedAt) {
          rewindTo = Math.min(rewindTo ?? earlier.page, earlier.page);
        }
        seen.set(item.number, { updatedAt: item.updatedAt, page });
        const updatedAt = clock.toDate(clock.parseIso(item.updatedAt));
        if (maxUpdated === null || updatedAt.getTime() > maxUpdated.getTime()) maxUpdated = updatedAt;
      }
      if (hasNext) {
        const progress: MirrorCursorPatch = plan.incremental
          ? { since: laterOf(cursor.since, maxUpdated) }
          : { bootstrapPage: page + 1 };
        await saveMirrorCursor(deps, cursor.id, { ...progress, lastRunAt: clock.nowDate() });
        page += 1;
        continue;
      }
      if (rewindTo !== null && rewinds < options.maxRewinds) {
        rewinds += 1;
        page = rewindTo;
        rewindTo = null;
        continue;
      }
      return { kind: 'complete', maxUpdated, etag: first.hasNext ? null : first.etag };
    }
  };

  const laterOf = (left: Date | null, right: Date | null): Date | null => {
    if (left === null) return right;
    if (right === null) return left;
    return right.getTime() > left.getTime() ? right : left;
  };

  const completionPatch = (
    cursor: MirrorCursor,
    plan: Pick<Plan, 'incremental'>,
    end: Extract<PassEnd, { kind: 'complete' }>,
  ): MirrorCursorPatch => {
    if (plan.incremental) {
      return { since: laterOf(cursor.since ?? cursor.createdAt, end.maxUpdated), etag: end.etag, bootstrapPage: null };
    }
    if (cursor.bootstrapState === 'open_pass') {
      const state = cursor.since === null ? 'closed_pass' : 'done';
      return { bootstrapState: state, bootstrapPage: null, etag: null };
    }
    return { bootstrapState: 'done', bootstrapPage: null, since: cursor.createdAt, etag: null };
  };

  const logUnreadable = (level: 'warn' | 'error', repo: string, code: string, pulls: boolean): void => {
    deps.log[level](
      pulls
        ? 'desk mirror could not read the pull requests of a repository'
        : 'desk mirror could not read a repository',
      { 'error.source': 'github.mirror', repo, code },
    );
  };

  const noteFailure = async (repo: string, cursor: MirrorCursor, failure: Failure, pulls = false): Promise<void> => {
    const code = failureCode(failure);
    if (code === UNAVAILABLE_CODE) {
      const again = wasUnavailable(cursor.lastError);
      const lastError = again ? UNAVAILABLE_CODE : PENDING_UNAVAILABLE;
      await saveMirrorCursorError(deps, cursor, lastError, () => {
        if (lastError !== cursor.lastError) logUnreadable(again ? 'error' : 'warn', repo, code, pulls);
      });
      return;
    }
    if (code !== cursor.lastError) {
      if (failure.status === 'rate_limited') {
        deps.log.warn(pulls ? 'desk mirror is rate limited reading pull requests' : 'desk mirror is rate limited', {
          repo,
          code,
        });
      } else {
        logUnreadable('error', repo, code, pulls);
      }
    }
    await saveMirrorCursor(deps, cursor.id, { lastRunAt: clock.nowDate(), lastError: code });
  };

  const stoppedByBudget = async (cursor: MirrorCursor, readPages: boolean): Promise<void> => {
    await saveMirrorCursor(deps, cursor.id, {
      lastRunAt: clock.nowDate(),
      ...(readPages && wasUnavailable(cursor.lastError) ? { lastError: null } : {}),
    });
  };

  const mirrorRepo = async (repo: RepoRef, budget: Budget, tally: MirrorTally): Promise<RepoRun> => {
    const slug = repoSlug(repo);
    const context: RepoContext = { repo: slug, transport: deps.repos.transport(repo), readable: false };
    let cursor = await loadMirrorCursor(deps, slug, 'issues');
    try {
      for (;;) {
        const plan = planOf(cursor, budget);
        const granted = budget.left;
        const end = await runPass(context, cursor, plan, budget, tally);
        const now = clock.nowDate();
        switch (end.kind) {
          case 'failed':
            await noteFailure(slug, cursor, end.failure);
            return { readable: context.readable };
          case 'deferred':
            deps.log.info('desk mirror found an issue another transaction holds; it tries again', { repo: slug });
            await saveMirrorCursor(deps, cursor.id, { lastRunAt: now, lastError: DEFERRED_CODE });
            return { readable: context.readable };
          case 'budget':
            await stoppedByBudget(cursor, budget.left < granted);
            return { readable: context.readable };
          case 'not_modified':
            await saveMirrorCursor(deps, cursor.id, { lastRunAt: now, lastError: null });
            return { readable: context.readable };
          case 'complete': {
            await saveMirrorCursor(deps, cursor.id, {
              ...completionPatch(cursor, plan, end),
              lastRunAt: now,
              lastError: null,
            });
            if (cursor.lastError !== null && cursor.lastError !== DEFERRED_CODE) {
              deps.log.info('desk mirror read a repository again', {
                repo: slug,
                code: loggedCode(cursor.lastError),
              });
            }
            if (plan.incremental || plan.state !== 'open') return { readable: context.readable };
            cursor = await loadMirrorCursor(deps, slug, 'issues');
            break;
          }
          default:
            return end satisfies never;
        }
      }
    } catch (error) {
      deps.log.error('desk mirror threw', {
        'error.source': 'github.mirror',
        repo: slug,
        'exception.type': error instanceof Error ? error.name : 'non-error',
      });
      await saveMirrorCursor(deps, cursor.id, { lastRunAt: clock.nowDate(), lastError: 'internal_error' }).catch(
        () => undefined,
      );
      return { readable: context.readable };
    }
  };

  const pullStateOf = (pull: GithubPullRequest): Exclude<PullLinkState, 'unlinked'> => {
    if (pull.state === 'open') return pull.draft ? 'draft' : 'open';
    return pull.merged ? 'merged' : 'closed';
  };

  const planOfPulls = (cursor: MirrorCursor): PullPlan => {
    switch (cursor.bootstrapState) {
      case 'open_pass':
        return {
          state: 'open',
          startPage: cursor.bootstrapPage ?? 1,
          stopBefore: null,
          etag: null,
          incremental: false,
        };
      case 'closed_pass':
        return {
          state: 'closed',
          startPage: cursor.bootstrapPage ?? 1,
          stopBefore: minus(cursor.createdAt, options.closedWindowMs),
          etag: null,
          incremental: false,
        };
      case 'done':
        return {
          state: 'all',
          startPage: 1,
          stopBefore: minus(cursor.since ?? cursor.createdAt, options.overlapMs),
          etag: cursor.etag,
          incremental: true,
        };
      default:
        return cursor.bootstrapState satisfies never;
    }
  };

  const mergedAtOf = (pull: GithubPullRequest): Date | null => {
    if (pull.mergedAt === null) return null;
    try {
      return clock.toDate(clock.parseIso(pull.mergedAt));
    } catch {
      return null;
    }
  };

  const linkOne = async (
    repo: string,
    pull: GithubPullRequest,
    prefixes: ReadonlySet<string>,
    tally: MirrorTally,
  ): Promise<void> => {
    const result = await linkPull(deps, {
      repo,
      number: pull.number,
      url: `${GITHUB_WEB}/${repo}/pull/${pull.number}`,
      state: pullStateOf(pull),
      headSha: pull.headSha,
      targets: pullReferences({ body: pull.body, headRef: pull.headRef }).map((reference) => ({
        repo: reference.repo ?? repo,
        number: reference.number,
      })),
      ticketRefs: ticketReferences({ title: pull.title, body: pull.body, headRef: pull.headRef }, prefixes),
      merge: pull.merged ? { mergeSha: pull.mergeCommitSha, mergedAt: mergedAtOf(pull) } : null,
      title: pull.title,
      authorLogin: pull.author,
    });
    tally.pullsRead += 1;
    tally.pullsLinked += result.linked;
    tally.pullsRestated += result.restated;
    tally.pullsUnlinked += result.unlinked;
    tally.movedToReview += result.moved;
    tally.fixesMerged += result.merged;
  };

  const runPullPass = async (
    context: RepoContext,
    cursor: MirrorCursor,
    plan: PullPlan,
    prefixes: ReadonlySet<string>,
    budget: Budget,
    tally: MirrorTally,
  ): Promise<Exclude<PassEnd, { kind: 'deferred' }>> => {
    let page = plan.startPage;
    let maxUpdated: Date | null = null;
    let first: { etag: string | null } | null = null;
    for (;;) {
      if (budget.left <= 0) return { kind: 'budget' };
      budget.left -= 1;
      tally.pullPages += 1;
      const read = await context.transport.listPulls({
        state: plan.state,
        page,
        etag: first === null ? plan.etag : null,
      });
      if (read.status !== 'ok') return { kind: 'failed', failure: read };
      if (read.data.kind === 'not_modified') return { kind: 'not_modified' };
      const { items, hasNext, etag } = read.data;
      first ??= { etag };
      let reached = false;
      for (const item of items) {
        const updatedAt = clock.toDate(clock.parseIso(item.updatedAt));
        if (plan.stopBefore !== null && updatedAt.getTime() < plan.stopBefore.getTime()) {
          reached = true;
          break;
        }
        await linkOne(context.repo, item, prefixes, tally);
        if (maxUpdated === null || updatedAt.getTime() > maxUpdated.getTime()) maxUpdated = updatedAt;
      }
      if (reached || !hasNext) return { kind: 'complete', maxUpdated, etag: first.etag };
      if (!plan.incremental) {
        await saveMirrorCursor(deps, cursor.id, { bootstrapPage: page + 1, lastRunAt: clock.nowDate() });
      }
      page += 1;
    }
  };

  const mirrorRepoPulls = async (
    repo: RepoRef,
    takesIssues: boolean,
    prefixes: ReadonlySet<string>,
    budget: Budget,
    tally: MirrorTally,
  ): Promise<void> => {
    const slug = repoSlug(repo);
    const context: RepoContext = { repo: slug, transport: deps.repos.transport(repo), readable: false };
    let cursor: MirrorCursor | null = null;
    try {
      if (takesIssues && (await loadMirrorCursor(deps, slug, 'issues')).bootstrapState !== 'done') return;
      cursor = await loadMirrorCursor(deps, slug, 'pulls');
      for (;;) {
        const plan = planOfPulls(cursor);
        const granted = budget.left;
        const end = await runPullPass(context, cursor, plan, prefixes, budget, tally);
        const now = clock.nowDate();
        switch (end.kind) {
          case 'failed':
            await noteFailure(slug, cursor, end.failure, true);
            return;
          case 'budget':
            await stoppedByBudget(cursor, budget.left < granted);
            return;
          case 'not_modified':
            await saveMirrorCursor(deps, cursor.id, { lastRunAt: now, lastError: null });
            return;
          case 'complete': {
            await saveMirrorCursor(deps, cursor.id, {
              ...completionPatch(cursor, plan, end),
              lastRunAt: now,
              lastError: null,
            });
            if (cursor.lastError !== null) {
              deps.log.info('desk mirror read the pull requests of a repository again', {
                repo: slug,
                code: loggedCode(cursor.lastError),
              });
            }
            if (plan.incremental || plan.state !== 'open') return;
            cursor = await loadMirrorCursor(deps, slug, 'pulls');
            break;
          }
          default:
            return end satisfies never;
        }
      }
    } catch (error) {
      deps.log.error('desk mirror threw while linking pull requests', {
        'error.source': 'github.mirror',
        repo: slug,
        'exception.type': error instanceof Error ? error.name : 'non-error',
      });
      if (cursor !== null) {
        await saveMirrorCursor(deps, cursor.id, { lastRunAt: clock.nowDate(), lastError: 'internal_error' }).catch(
          () => undefined,
        );
      }
    }
  };

  const forEachRepo = async (
    repos: readonly RepoRef[],
    from: number,
    shared: Budget,
    step: (repo: RepoRef, share: Budget) => Promise<void>,
  ): Promise<number> => {
    let visited = 0;
    for (const [index, repo] of rotated(repos, from).entries()) {
      if (shared.left <= 0) break;
      visited += 1;
      if (deps.repos.paused(repo)) continue;
      const share: Budget = {
        left: Math.min(shared.left, Math.max(1, Math.ceil(shared.left / (repos.length - index)))),
      };
      const granted = share.left;
      await step(repo, share);
      shared.left -= granted - share.left;
    }
    return repos.length === 0 ? 0 : (from + visited) % repos.length;
  };

  const reconcileOne = async (
    target: ReconcileTarget,
    repo: RepoRef,
    halted: Set<string>,
    tally: MirrorTally,
  ): Promise<void> => {
    const key = lowered(target.repo);
    const read = await deps.repos.transport(repo).getIssue(target.issueNumber, { etag: target.etag });
    if (read.status === 'rate_limited') {
      halted.add(key);
      deps.log.warn('desk mirror is rate limited', { repo: target.repo, code: 'rate_limited' });
      return;
    }
    tally.reconciled += 1;
    if (read.status === 'http_error') {
      const code = linkCodeOf(read);
      if (code === null) {
        halted.add(key);
        deps.log.warn('desk mirror could not re-read an issue', { repo: target.repo, code: failureCode(read) });
        return;
      }
      if (await recordMirrorLink(deps, target, code)) {
        tally.stale += 1;
        deps.log.info('desk mirror found that a mirrored issue is gone', {
          repo: target.repo,
          issueNumber: target.issueNumber,
          ticketKey: target.ticketKey,
          code,
        });
      }
      return;
    }
    if (read.data.kind === 'not_modified') {
      await recordMirrorLink(deps, target, null);
      return;
    }
    const { issue } = read.data;
    if (!lowered(issue.url).includes(`/${key}/`)) {
      if (await recordMirrorLink(deps, target, 'issue_moved')) tally.stale += 1;
      return;
    }
    await mirrorIssue(deps, {
      repo: target.repo,
      issue: toMirrorIssue(issue),
      mode: 'update_only',
      closedCutoff: null,
    });
    await touchMirrorPublication(deps, target.publicationId);
  };

  const reconcile = async (readable: ReadonlySet<string>, tally: MirrorTally): Promise<void> => {
    const dueBefore = minus(clock.nowDate(), options.reconcileIntervalMs);
    const targets = await listReconcileTargets(deps.db, deps.access, {
      dueBefore,
      limit: options.maxReconcilePerTick,
      repos: [...readable],
    });
    const halted = new Set<string>();
    for (const target of targets) {
      const repo = parseRepoSlug(target.repo);
      if (repo === null || halted.has(lowered(target.repo)) || deps.repos.paused(repo)) continue;
      try {
        await reconcileOne(target, repo, halted, tally);
      } catch (error) {
        deps.log.error('desk mirror reconcile threw', {
          'error.source': 'github.mirror',
          repo: target.repo,
          issueNumber: target.issueNumber,
          'exception.type': error instanceof Error ? error.name : 'non-error',
        });
        await touchMirrorPublication(deps, target.publicationId).catch(() => undefined);
      }
    }
  };

  return {
    async pass() {
      const repos = await readableRepos(deps.repos);
      const issueRepos = await readableRepos(deps.repos, 'issues');
      const withIssues = new Set(issueRepos.map((repo) => lowered(repoSlug(repo))));
      const tally: MirrorTally = {
        pages: 0,
        created: 0,
        updated: 0,
        reconciled: 0,
        stale: 0,
        pullPages: 0,
        pullsRead: 0,
        pullsLinked: 0,
        pullsRestated: 0,
        pullsUnlinked: 0,
        movedToReview: 0,
        fixesMerged: 0,
      };
      const readable = new Set<string>();
      const reserve = pullsStarved ? Math.floor(options.maxPagesPerTick / 2) : 0;
      const issueBudget: Budget = { left: options.maxPagesPerTick - reserve };
      issuesFrom = await forEachRepo(issueRepos, issuesFrom, issueBudget, async (repo, share) => {
        const run = await mirrorRepo(repo, share, tally);
        if (run.readable) readable.add(lowered(repoSlug(repo)));
      });
      const prefixes = await ticketPrefixes(deps.db);
      const pullBudget: Budget = { left: issueBudget.left + reserve };
      pullsStarved = repos.length > 0 && pullBudget.left === 0;
      pullsFrom = await forEachRepo(repos, pullsFrom, pullBudget, (repo, share) =>
        mirrorRepoPulls(repo, withIssues.has(lowered(repoSlug(repo))), prefixes, share, tally),
      );
      await reconcile(readable, tally).catch((error: unknown) => {
        deps.log.error('desk mirror reconcile threw', {
          'error.source': 'github.mirror',
          'exception.type': error instanceof Error ? error.name : 'non-error',
        });
      });
      if (tally.created > 0) deps.log.info('desk mirror created tickets for GitHub issues', { created: tally.created });
      if (tally.pullsLinked + tally.pullsRestated + tally.pullsUnlinked > 0) {
        deps.log.info('desk mirror linked pull requests to tickets', {
          linked: tally.pullsLinked,
          restated: tally.pullsRestated,
          unlinked: tally.pullsUnlinked,
          movedToReview: tally.movedToReview,
          fixesMerged: tally.fixesMerged,
        });
      }
      return { status: 'ok', tally };
    },
  };
}
