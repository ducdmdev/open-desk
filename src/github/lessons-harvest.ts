import {
  type ClosedErrorTicket,
  dropGroupedLessons,
  type LessonDeps,
  type LessonFix,
  predictionFor,
  ticketsToHarvest,
  upsertLesson,
} from '@desk/domain/lessons.ts';
import { privacyOfTicket } from '@desk/domain/privacy.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { parseRepoSlug, type RepoRef, repoSlug, sameRepo } from '@desk/domain/repo-routing.ts';
import { liveFixes, requiredFixes, type TicketFixView } from '@desk/domain/ticket-fixes.ts';
import type { GithubRepos } from '@desk/github/repos.ts';
import type { GithubResult } from '@desk/resources/github-app-transport.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import type { RedactUtility } from '@desk/utilities/redact.ts';

type Failure = Exclude<GithubResult<never>, { status: 'ok' }>;

export type LessonHarvestDeps = Omit<LessonDeps, 'access'> & {
  redact: Pick<RedactUtility, 'forProfile'>;
  repos: GithubRepos;
  log: LogUtility;
};

export type LessonHarvestOptions = { maxTicketsPerPass: number; maxFixesPerTicket: number };

export type HarvestOutcome = { status: 'ok'; harvested: number } | Failure;

export type LessonHarvester = { pass(): Promise<HarvestOutcome> };

const DEFAULT_OPTIONS: LessonHarvestOptions = { maxTicketsPerPass: 20, maxFixesPerTicket: 5 };

function isGone(failure: Failure): boolean {
  return failure.status === 'http_error' && failure.code === 404;
}

function latestMerged(fixes: readonly TicketFixView[]): TicketFixView | undefined {
  return fixes.reduce<TicketFixView | undefined>(
    (latest, fix) => ((fix.mergedAt?.getTime() ?? 0) >= (latest?.mergedAt?.getTime() ?? 0) ? fix : latest),
    undefined,
  );
}

type Skipped = 'waiting' | 'harvested' | 'skipped';

export function createLessonHarvester(
  ports: LessonHarvestDeps,
  input: Partial<LessonHarvestOptions> = {},
): LessonHarvester {
  const deps = { ...ports, access: SYSTEM_ACCESS };
  const options = { ...DEFAULT_OPTIONS, ...input };

  const readableRepo = (slug: string, listed: readonly RepoRef[]): RepoRef | null =>
    listed.find((repo) => sameRepo(repoSlug(repo), slug)) ?? null;

  const changedPaths = async (
    fixes: readonly TicketFixView[],
    listed: readonly RepoRef[],
  ): Promise<GithubResult<string[]>> => {
    const paths = new Set<string>();
    for (const fix of fixes) {
      const repo = readableRepo(fix.repo, listed);
      if (repo === null) continue;
      const files = await deps.repos.transport(repo).listPullRequestFiles(fix.prNumber);
      if (files.status === 'ok') for (const path of files.data) paths.add(path);
      else if (!isGone(files)) return files;
    }
    return { status: 'ok', data: [...paths] };
  };

  const titleOf = async (repo: RepoRef | null, prNumber: number): Promise<GithubResult<string | null>> => {
    if (repo === null) return { status: 'ok', data: null };
    const pull = await deps.repos.transport(repo).getPullRequest(prNumber);
    if (pull.status !== 'ok') return isGone(pull) ? { status: 'ok', data: null } : pull;
    return { status: 'ok', data: pull.data.title.trim() };
  };

  const keptTitle = async (ticketId: string, title: string | null): Promise<string | null> => {
    if (title === null || title === '') return null;
    const rules = deps.redact.forProfile(await privacyOfTicket(deps.db, deps.access, { id: ticketId }));
    return rules.keptTitle(title);
  };

  const harvestOne = async (
    ticket: ClosedErrorTicket,
    listed: readonly RepoRef[],
    unreadable: Set<string>,
  ): Promise<Failure | Skipped> => {
    const predicted = await predictionFor(deps.db, ticket.ticketId);
    if (predicted === null) return 'skipped';
    const fixes = requiredFixes(await liveFixes(deps.db, ticket.ticketId));
    const recent = fixes.slice(-options.maxFixesPerTicket);
    const needed = recent.flatMap((fix) => readableRepo(fix.repo, listed) ?? []);
    if (needed.some((repo) => unreadable.has(repoSlug(repo).toLowerCase()) || deps.repos.paused(repo))) {
      return 'waiting';
    }
    const primary = latestMerged(fixes);
    let fix: LessonFix | null = null;
    if (primary !== undefined && parseRepoSlug(primary.repo) !== null) {
      const giveUp = (failure: Failure): Failure => {
        for (const repo of needed) unreadable.add(repoSlug(repo).toLowerCase());
        return failure;
      };
      const paths = await changedPaths(recent, listed);
      if (paths.status !== 'ok') return giveUp(paths);
      const title = await titleOf(readableRepo(primary.repo, listed), primary.prNumber);
      if (title.status !== 'ok') return giveUp(title);
      fix = {
        prNumber: primary.prNumber,
        prTitle: await keptTitle(ticket.ticketId, title.data),
        mergedSha: primary.mergeSha,
        paths: paths.data,
      };
    }
    const fixed = new Set(fix?.paths ?? []);
    const lesson = await upsertLesson(deps, {
      ticketId: ticket.ticketId,
      closedAt: ticket.closedAt,
      triageRunId: predicted.triageRunId,
      prediction: predicted.prediction,
      verifiedPaths: predicted.prediction.framePaths.filter((path) => fixed.has(path)),
      fix,
    });
    deps.log.info('desk lessons: ticket harvested', {
      ticketKey: ticket.ticketKey,
      verdict: lesson.computedVerdict,
    });
    return 'harvested';
  };

  return {
    async pass() {
      const dropped = await dropGroupedLessons(deps);
      if (dropped > 0) deps.log.info('desk lessons: grouped tickets dropped', { count: dropped });
      const listed = await deps.repos.list();
      const unreadable = new Set<string>();
      let failure: Failure | null = null;
      let harvested = 0;
      for (const ticket of await ticketsToHarvest(deps.db, deps.access)) {
        if (harvested >= options.maxTicketsPerPass) break;
        try {
          const outcome = await harvestOne(ticket, listed, unreadable);
          if (outcome === 'harvested') harvested += 1;
          else if (outcome !== 'skipped' && outcome !== 'waiting') failure ??= outcome;
        } catch (error) {
          deps.log.error('desk lessons harvest threw', {
            'error.source': 'lessons.harvest',
            ticketKey: ticket.ticketKey,
            'exception.type': error instanceof Error ? error.name : 'non-error',
          });
        }
      }
      if (failure !== null) return failure;
      return { status: 'ok', harvested };
    },
  };
}
