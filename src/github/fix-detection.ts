import type { TicketFixSource } from '@desk/database/schemas/ticket-fixes.ts';
import type { LinkedPullVerdict } from '@desk/domain/fix-linked-pulls.ts';
import type { RepoRef } from '@desk/domain/repo-routing.ts';
import { backportSearchQuery, bodyCarriesAnyBackport, bodyCarriesBackport } from '@desk/github/backport-references.ts';
import type {
  GithubAppTransport,
  GithubPullRequest,
  GithubResult,
  GithubTimelineEvent,
} from '@desk/resources/github-app-transport.ts';
import type { DateUtility } from '@desk/utilities/date.ts';

type Failure = Exclude<GithubResult<never>, { status: 'ok' }>;

export const MAX_PULL_READS = 20;
export const MAX_BACKPORTS_PER_FIX = 3;
export const LINKED_PULL_BASE = 'main';

const NO_FIX_REASONS = new Set(['not_planned', 'duplicate']);
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const PULL_PATH = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d{0,9})(?:\/|$)/;

export type DetectedPull = { prNumber: number; mergeSha: string | null; mergedAt: Date | null };

export type DetectedFix = DetectedPull & {
  source: Exclude<TicketFixSource, 'backport'>;
  backports: DetectedPull[];
};

export type FixDetection = { status: 'found'; fixes: DetectedFix[] } | { status: 'none' } | Failure;

export type FixDetectionDeps = { transport: GithubAppTransport; clock: DateUtility; repo: RepoRef };

export type FixDetectionInput = {
  issueNumber: number;
  linkedPulls: readonly number[];
  excludedPulls: readonly number[];
};

export function pullNumberOfUrl(url: string, repo: RepoRef): number | null {
  try {
    const match = PULL_PATH.exec(new URL(url).pathname);
    if (match === null) return null;
    return `${match[1]}/${match[2]}`.toLowerCase() === `${repo.owner}/${repo.name}`.toLowerCase()
      ? Number(match[3])
      : null;
  } catch {
    return null;
  }
}

function lastClosed(events: readonly GithubTimelineEvent[]) {
  let closed: Extract<GithubTimelineEvent, { kind: 'closed' }> | null = null;
  for (const event of events) if (event.kind === 'closed') closed = event;
  return closed;
}

function crossReferencedPulls(events: readonly GithubTimelineEvent[]): number[] {
  const numbers: number[] = [];
  for (const event of [...events].reverse()) {
    if (event.kind === 'cross_referenced' && !numbers.includes(event.pullNumber)) numbers.push(event.pullNumber);
  }
  return numbers;
}

function mergedAtOf(clock: DateUtility, pull: GithubPullRequest): Date | null {
  if (pull.mergedAt === null) return null;
  try {
    return clock.toDate(clock.parseIso(pull.mergedAt));
  } catch {
    return null;
  }
}

function detectedPull(clock: DateUtility, pull: GithubPullRequest): DetectedPull {
  return { prNumber: pull.number, mergeSha: pull.mergeCommitSha, mergedAt: mergedAtOf(clock, pull) };
}

export function classifyLinkedPull(clock: DateUtility, pull: GithubPullRequest): LinkedPullVerdict {
  const detected = detectedPull(clock, pull);
  if (!pull.merged) return { status: 'excluded', reason: 'not_merged', ...detected };
  if (pull.baseRef !== LINKED_PULL_BASE) return { status: 'excluded', reason: 'not_on_main', ...detected };
  if (bodyCarriesAnyBackport(pull.body)) return { status: 'excluded', reason: 'backport', ...detected };
  if (detected.mergeSha === null) return { status: 'pending' };
  return { status: 'required', ...detected, mergeSha: detected.mergeSha };
}

export async function findBackports(
  deps: FixDetectionDeps,
  input: { prNumber: number; excludedPulls: readonly number[] },
): Promise<GithubResult<DetectedPull[]>> {
  const searched = await deps.transport.searchIssues(backportSearchQuery(deps.repo, input.prNumber));
  if (searched.status !== 'ok') return searched;
  const hits = searched.data
    .filter(
      (issue) =>
        issue.number !== input.prNumber &&
        !input.excludedPulls.includes(issue.number) &&
        bodyCarriesBackport(issue.body, input.prNumber),
    )
    .slice(0, MAX_BACKPORTS_PER_FIX);
  const backports: DetectedPull[] = [];
  for (const hit of hits) {
    const read = await deps.transport.getPullRequest(hit.number);
    if (read.status === 'ok') {
      if (read.data.merged) backports.push(detectedPull(deps.clock, read.data));
      continue;
    }
    if (read.status === 'http_error' && read.code === 404) continue;
    return read;
  }
  return { status: 'ok', data: backports };
}

export async function detectFixes(deps: FixDetectionDeps, input: FixDetectionInput): Promise<FixDetection> {
  const timeline = await deps.transport.listIssueTimeline(input.issueNumber);
  if (timeline.status !== 'ok') return timeline;
  const closed = lastClosed(timeline.data);
  if (closed !== null && closed.stateReason !== null && NO_FIX_REASONS.has(closed.stateReason)) {
    return { status: 'none' };
  }

  const seen = new Set<number>(input.excludedPulls);
  const found: DetectedFix[] = [];
  const accept = (pull: GithubPullRequest, source: DetectedFix['source']): void => {
    if (!pull.merged || seen.has(pull.number)) return;
    seen.add(pull.number);
    found.push({ ...detectedPull(deps.clock, pull), source, backports: [] });
  };

  const sha = closed?.commitId ?? null;
  if (sha !== null && COMMIT_SHA.test(sha)) {
    const associated = await deps.transport.listCommitPullRequests(sha);
    if (associated.status !== 'ok') return associated;
    for (const pull of associated.data) accept(pull, 'close_commit');
  }

  const candidates = [
    ...input.linkedPulls.map((number) => ({ number, source: 'manual' as const })),
    ...(found.length === 0
      ? crossReferencedPulls(timeline.data).map((number) => ({ number, source: 'cross_reference' as const }))
      : []),
  ]
    .filter((candidate, index, all) => all.findIndex((other) => other.number === candidate.number) === index)
    .filter((candidate) => !seen.has(candidate.number))
    .slice(0, MAX_PULL_READS);
  for (const candidate of candidates) {
    const read = await deps.transport.getPullRequest(candidate.number);
    if (read.status === 'ok') {
      if (candidate.source === 'cross_reference' && read.data.baseRef !== LINKED_PULL_BASE) continue;
      accept(read.data, candidate.source);
      continue;
    }
    if (read.status === 'http_error' && read.code === 404) continue;
    return read;
  }

  const fixes: DetectedFix[] = [];
  for (const fix of found) {
    const backports = await findBackports(deps, {
      prNumber: fix.prNumber,
      excludedPulls: [...seen],
    });
    if (backports.status !== 'ok') return backports;
    fixes.push({ ...fix, backports: backports.data });
  }
  return fixes.length === 0 ? { status: 'none' } : { status: 'found', fixes };
}
