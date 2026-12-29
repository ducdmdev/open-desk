import type { DeskDb } from '@desk/database/schema.ts';
import { relinkPull } from '@desk/domain/pr-links.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import {
  listRefreshTargets,
  markPullDue,
  type PullChecks,
  type PullRefreshResult,
  type PullRefreshTarget,
  type PullReviews,
  type PullTextRead,
  sameIssueRefs,
  saveRefresh,
} from '@desk/domain/pull-evidence.ts';
import { parseRepoSlug, repoSlug } from '@desk/domain/repo-routing.ts';
import { type GithubRepos, readableRepos } from '@desk/github/repos.ts';
import type { GithubChecksRead, GithubResult } from '@desk/resources/github-app-transport.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import type { LogUtility } from '@desk/utilities/log.ts';

export type PullEvidenceDeps = {
  db: DeskDb;
  clock: DateUtility;
  ids: IdUtility;
  log: LogUtility;
  repos: GithubRepos;
};

export type PullEvidenceOptions = { maxPullsPerTick: number; refreshIntervalMs: number };

const DEFAULT_PULL_EVIDENCE_OPTIONS: PullEvidenceOptions = { maxPullsPerTick: 20, refreshIntervalMs: 5 * 60_000 };

export type PullEvidenceTally = {
  refreshed: number;
  headMoved: number;
  failed: number;
  relinked: number;
  movedToReview: number;
};

export type PullEvidenceOutcome = { status: 'ok'; tally: PullEvidenceTally };

export type PullEvidenceRefresher = { pass(): Promise<PullEvidenceOutcome> };

type Failure = Exclude<GithubResult<never>, { status: 'ok' }>;

type ChecksGap = { code: 'checks_denied'; request: Extract<GithubChecksRead, { kind: 'denied' }>['request'] };

type Attempt = {
  limited: boolean;
  error: string | null;
  gap: ChecksGap | null;
};

function failureCode(failure: Failure): string {
  if (failure.status === 'rate_limited') return 'rate_limited';
  return failure.code === null ? 'http_network' : `http_${failure.code}`;
}

function isGone(failure: Failure): boolean {
  return failure.status === 'http_error' && (failure.code === 404 || failure.code === 410);
}

export function createPullEvidenceRefresher(
  deps: PullEvidenceDeps,
  input: Partial<PullEvidenceOptions> = {},
): PullEvidenceRefresher {
  const options: PullEvidenceOptions = { ...DEFAULT_PULL_EVIDENCE_OPTIONS, ...input };

  const refreshOne = async (target: PullRefreshTarget, tally: PullEvidenceTally): Promise<boolean> => {
    const repo = parseRepoSlug(target.repo);
    if (repo === null || deps.repos.paused(repo)) return false;
    const transport = deps.repos.transport(repo);
    const attempt: Attempt = { limited: false, error: null, gap: null };
    const read = async <T>(section: string, run: () => Promise<GithubResult<T>>): Promise<T | null> => {
      if (attempt.limited) return null;
      const result = await run();
      if (result.status === 'ok') return result.data;
      if (result.status === 'rate_limited') attempt.limited = true;
      attempt.error ??= `${section}_${failureCode(result)}`;
      return null;
    };
    const readText = async (): Promise<PullTextRead | null> => {
      if (!target.unread) return null;
      return read('pull', async (): Promise<GithubResult<PullTextRead>> => {
        const answer = await transport.getPullRequest(target.number);
        if (answer.status === 'ok') {
          return { status: 'ok', data: { title: answer.data.title, authorLogin: answer.data.author } };
        }
        if (!target.open && isGone(answer)) return { status: 'ok', data: { title: null, authorLogin: null } };
        return answer;
      });
    };
    const readChecks = async (): Promise<PullChecks | null> => {
      const answer = await read('checks', () => transport.getCommitChecks(target.headSha));
      if (answer === null) return null;
      switch (answer.kind) {
        case 'counted': {
          const { kind: _kind, ...checks } = answer;
          return checks;
        }
        case 'denied':
          attempt.gap = { code: 'checks_denied', request: answer.request };
          return null;
        default:
          return answer satisfies never;
      }
    };
    const pull = await readText();
    const followed = target.open && target.linked;
    const checks = followed ? await readChecks() : null;
    const reviews: PullReviews | null = followed
      ? await read('reviews', () => transport.getPullReviews(target.number))
      : null;
    const closing = target.open ? await read('closing', () => transport.listClosingIssues(target.number)) : null;
    const error = attempt.error ?? attempt.gap?.code ?? null;
    const result: PullRefreshResult = {
      pull,
      checks,
      reviews,
      closingIssues: closing,
      error,
      complete: !attempt.limited,
    };
    const saved = await saveRefresh(deps, target, result);
    if (!saved) tally.headMoved += 1;
    else if (error === null) tally.refreshed += 1;
    else tally.failed += 1;
    if (saved && error !== null && error !== target.lastError) {
      if (attempt.error === null) {
        deps.log.warn(
          'desk cannot read the CI results of a pull request without the Checks and Commit statuses permissions',
          {
            repo: target.repo,
            ...attempt.gap,
          },
        );
      } else {
        deps.log.error('desk could not refresh the evidence of a pull request', {
          'error.source': 'github.pull-evidence',
          repo: target.repo,
          code: attempt.error,
        });
      }
    }
    if (saved && closing !== null && !sameIssueRefs(closing, target.closingIssues)) {
      const linked = await relinkPull({ ...deps, access: SYSTEM_ACCESS }, { repo: target.repo, number: target.number });
      tally.relinked += linked.linked + linked.restated + linked.unlinked;
      tally.movedToReview += linked.moved;
      if (!target.linked && linked.linked > 0 && !attempt.limited) await markPullDue(deps, target.id);
    }
    return attempt.limited;
  };

  return {
    async pass() {
      const repos = (await readableRepos(deps.repos)).map((repo) => repoSlug(repo));
      const dueBefore = deps.clock.toDate(deps.clock.now().subtract({ milliseconds: options.refreshIntervalMs }));
      const targets = await listRefreshTargets(deps.db, SYSTEM_ACCESS, {
        dueBefore,
        limit: options.maxPullsPerTick,
        repos,
      });
      const tally: PullEvidenceTally = { refreshed: 0, headMoved: 0, failed: 0, relinked: 0, movedToReview: 0 };
      for (const target of targets) {
        try {
          if (await refreshOne(target, tally)) {
            deps.log.warn('desk pull evidence is rate limited', { repo: target.repo, code: 'rate_limited' });
          }
        } catch (error) {
          tally.failed += 1;
          deps.log.error('desk pull evidence threw', {
            'error.source': 'github.pull-evidence',
            repo: target.repo,
            'exception.type': error instanceof Error ? error.name : 'non-error',
          });
        }
      }
      if (tally.relinked > 0) {
        deps.log.info('desk linked tickets from the closing references of pull requests', {
          relinked: tally.relinked,
          movedToReview: tally.movedToReview,
        });
      }
      return { status: 'ok', tally };
    },
  };
}
