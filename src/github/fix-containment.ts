import type { LinkedPullClassifier } from '@desk/domain/fix-linked-pulls.ts';
import {
  type ContainmentCacheDeps,
  type ContainmentCheck,
  readContainment,
  writeContainment,
} from '@desk/domain/release-containment.ts';
import { parseRepoSlug } from '@desk/domain/repo-routing.ts';
import type { BackportFinder } from '@desk/domain/ticket-fixes.ts';
import { classifyLinkedPull, findBackports } from '@desk/github/fix-detection.ts';
import type { GithubAppTransports } from '@desk/resources/github-app-transport.ts';
import type { DateUtility } from '@desk/utilities/date.ts';

type Transports = Pick<GithubAppTransports, 'forRepo'>;

export function createContainmentCheck(deps: ContainmentCacheDeps & { transports: Transports }): ContainmentCheck {
  return async (input) => {
    const cached = await readContainment(deps.db, input);
    if (cached !== null) return { status: cached ? 'contained' : 'not_contained', cached: true };
    const repo = parseRepoSlug(input.repo);
    if (repo === null) return { status: 'http_error', code: null };
    const compared = await deps.transports.forRepo(repo).compareCommits(input.sha, `v${input.version}`);
    if (compared.status !== 'ok') return compared;
    if (compared.data.kind === 'not_found') return { status: 'tag_not_found' };
    const contained = compared.data.relation === 'ahead' || compared.data.relation === 'identical';
    await writeContainment(deps, { ...input, contained });
    return { status: contained ? 'contained' : 'not_contained', cached: false };
  };
}

export function createBackportFinder(deps: { transports: Transports; clock: DateUtility }): BackportFinder {
  return async (input) => {
    const repo = parseRepoSlug(input.repo);
    if (repo === null) return { status: 'http_error', code: null };
    return findBackports(
      { transport: deps.transports.forRepo(repo), clock: deps.clock, repo },
      { prNumber: input.prNumber, excludedPulls: input.excludedPulls },
    );
  };
}

export function createLinkedPullClassifier(deps: { transports: Transports; clock: DateUtility }): LinkedPullClassifier {
  return async (input) => {
    const repo = parseRepoSlug(input.repo);
    if (repo === null) return { status: 'http_error', code: null };
    const read = await deps.transports.forRepo(repo).getPullRequest(input.prNumber);
    if (read.status === 'ok') return classifyLinkedPull(deps.clock, read.data);
    if (read.status === 'http_error' && read.code === 404) {
      return { status: 'excluded', reason: 'unreadable', prNumber: input.prNumber, mergeSha: null, mergedAt: null };
    }
    return read;
  };
}
