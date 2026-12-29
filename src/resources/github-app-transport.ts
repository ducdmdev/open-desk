import { createPrivateKey, type KeyObject, sign } from 'node:crypto';
import { deskConfig } from '@desk/config.ts';
import type { PullCiVerdict, PullReviewDecision } from '@desk/database/schemas/pull-evidence.ts';
import { type DateUtility, dateUtility } from '@desk/utilities/date.ts';
import { validGithubLogin } from '@desk/utilities/github-login.ts';
import { atom, tags } from '@pumped-fn/lite';
import { z } from 'zod';

const REQUEST_TIMEOUT_MS = 15_000;
const USER_AGENT = 'open-desk';
const API_VERSION = '2022-11-28';
const JWT_BACKDATE_S = 60;
const JWT_LIFETIME_S = 540;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
const SECONDARY_LIMIT_WAIT_MS = 60_000;
const LIST_PAGE_SIZE = 100;
const MAX_CHECK_PAGES = 5;
const MAX_REVIEW_PAGES = 5;
const MAX_CLOSING_ISSUES = 20;
const NOT_INSTALLED_TTL_MS = 5 * 60_000;
const RATE_LIMIT_MAX_BACKOFF_MS = 30 * 60_000;
const APP_SCOPE = 'app';

export type GithubResult<T> =
  | { status: 'ok'; data: T }
  | { status: 'rate_limited'; retryAfterMs: number }
  | { status: 'http_error'; code: number | null };

type Failure = Exclude<GithubResult<never>, { status: 'ok' }>;

type Minted = { status: 'ok'; token: string } | Failure;

type Installation = { status: 'ok'; id: string } | Failure;

type Access = { status: 'ok'; installationId: string; token: string } | Failure;

type Bucket = 'core' | 'search';

const GITHUB_PERMISSIONS = ['metadata', 'issues', 'pull_requests', 'contents', 'checks', 'statuses'] as const;

export type GithubPermission = (typeof GITHUB_PERMISSIONS)[number];

export type GithubRepoState =
  | { state: 'not_read_yet' }
  | { state: 'connected' }
  | { state: 'app_not_installed' }
  | { state: 'permission_missing'; permissions: GithubPermission[] }
  | { state: 'rate_limited'; until: string }
  | { state: 'not_found' };

export type GithubRepoStatus = GithubRepoState & { lastReadAt: string | null; installUrl: string | null };

export type GithubRepoReport = { repo: string } & GithubRepoStatus;

type RepoRecord = {
  lastReadAt: string | null;
  refusal: 'app_not_installed' | 'not_found' | null;
  missing: Map<GithubPermission, GithubPermission[]>;
};

export type GithubIssue = {
  number: number;
  nodeId: string;
  url: string;
  state: 'open' | 'closed';
  stateReason: string | null;
  title: string;
  body: string | null;
  labels: string[];
  authorLogin: string | null;
  isPullRequest: boolean;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
};

export type GithubListState = 'open' | 'closed' | 'all';

export type GithubListRead<T> =
  | { kind: 'page'; items: T[]; hasNext: boolean; etag: string | null }
  | { kind: 'not_modified' };

export type GithubIssueRead = { kind: 'issue'; issue: GithubIssue; etag: string | null } | { kind: 'not_modified' };

export type GithubTimelineEvent =
  | { kind: 'closed'; commitId: string | null; stateReason: string | null; at: string }
  | { kind: 'cross_referenced'; pullNumber: number; at: string };

export type GithubPullRequest = {
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  draft: boolean;
  author: string | null;
  headRef: string;
  headSha: string;
  baseRef: string;
  merged: boolean;
  mergedAt: string | null;
  mergeCommitSha: string | null;
  updatedAt: string;
};

export type GithubComparison = { kind: 'compared'; relation: GithubCompareRelation } | { kind: 'not_found' };

export type GithubCompareRelation = 'ahead' | 'behind' | 'identical' | 'diverged';
export type GithubChecksRead =
  | { kind: 'counted'; verdict: PullCiVerdict; passed: number; failed: number; pending: number; failing: string[] }
  | { kind: 'denied'; request: 'statuses' | 'check_runs' };

export type GithubReviewsSummary = { decision: PullReviewDecision; approvals: number; changesRequested: number };

export type GithubClosingIssue = { repo: string; number: number };

export type GithubAppTransport = {
  getIssue(number: number, options: { etag: string | null }): Promise<GithubResult<GithubIssueRead>>;
  searchIssues(query: string, options?: { page: number }): Promise<GithubResult<GithubIssue[]>>;
  listIssues(options: {
    state: GithubListState;
    since: string | null;
    page: number;
    etag: string | null;
  }): Promise<GithubResult<GithubListRead<GithubIssue>>>;
  listPulls(options: {
    state: GithubListState;
    page: number;
    etag: string | null;
  }): Promise<GithubResult<GithubListRead<GithubPullRequest>>>;
  listIssueTimeline(number: number): Promise<GithubResult<GithubTimelineEvent[]>>;
  getPullRequest(number: number): Promise<GithubResult<GithubPullRequest>>;
  listPullRequestFiles(number: number): Promise<GithubResult<string[]>>;
  listCommitPullRequests(sha: string): Promise<GithubResult<GithubPullRequest[]>>;
  compareCommits(base: string, head: string): Promise<GithubResult<GithubComparison>>;
  getCommitChecks(sha: string): Promise<GithubResult<GithubChecksRead>>;
  getPullReviews(number: number): Promise<GithubResult<GithubReviewsSummary>>;
  listClosingIssues(number: number): Promise<GithubResult<GithubClosingIssue[]>>;
};

export type GithubAppConfig = {
  apiBaseUrl: string;
  appId: string;
  privateKey: string;
};

export type GithubAppClientConfig = GithubAppConfig & { repo: { owner: string; name: string } };

export type GithubIssueReference = { repo: string; number: number; nodeId: string };

export type GithubIssueReferencePage = { references: GithubIssueReference[]; complete: boolean };

export type GithubIssueReferenceSearch = {
  repo: { owner: string; name: string };
  terms: readonly string[];
  signal: AbortSignal;
};

export type GithubAppTransports = {
  forRepo(repo: { owner: string; name: string }): GithubAppTransport;
  searchIssueReferences(search: GithubIssueReferenceSearch): Promise<GithubResult<GithubIssueReferencePage>>;
  paused(repo: { owner: string; name: string }): boolean;
  statusOf(repo: { owner: string; name: string }): GithubRepoStatus;
};

export function repoReports(
  transports: Pick<GithubAppTransports, 'statusOf'>,
  repos: readonly string[],
): GithubRepoReport[] {
  return repos.map((repo) => {
    const [owner = '', name = ''] = repo.split('/');
    return { repo, ...transports.statusOf({ owner, name }) };
  });
}

export const MAX_SEARCH_TERMS = 6;
const MAX_SEARCH_PHRASE = 200;
const SEARCH_PHRASE = /^[\p{L}\p{M}\p{Nd}]+(?: [\p{L}\p{M}\p{Nd}]+)*$/u;

export function searchPhrase(text: string): string | null {
  const phrase = text.trim().normalize('NFC').replace(/ {2,}/g, ' ');
  if (phrase.length > MAX_SEARCH_PHRASE || !SEARCH_PHRASE.test(phrase) || !/\p{L}/u.test(phrase)) return null;
  return phrase;
}

export type HttpFetch = (url: string, init: RequestInit) => Promise<Response>;

const TokenResponse = z.object({ token: z.string().nonempty(), expires_at: z.string().nonempty() });
const IssueResponse = z.object({
  number: z.number().int().positive(),
  node_id: z.string(),
  html_url: z.string(),
  state: z.enum(['open', 'closed']),
  title: z.string(),
  body: z.string().nullish(),
  labels: z.array(z.union([z.string(), z.object({ name: z.string() })])),
  state_reason: z.string().nullish(),
  user: z.object({ login: z.string() }).nullish(),
  pull_request: z.object({}).loose().nullish(),
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
  closed_at: z.string().nullish(),
});
const SearchResponse = z.object({ items: z.array(IssueResponse), incomplete_results: z.boolean().nullish() });
const ReferenceSearchResponse = z.object({
  total_count: z.number().int().nonnegative(),
  incomplete_results: z.boolean(),
  items: z.array(z.unknown()),
});
const ReferenceItem = z.object({
  number: z.number().int().positive(),
  node_id: z.string().nonempty(),
  html_url: z.string().nonempty(),
  pull_request: z.unknown().nullish(),
});

function issueReference(
  item: z.infer<typeof ReferenceItem>,
  repo: { owner: string; name: string },
): GithubIssueReference | null {
  if (item.pull_request != null || !URL.canParse(item.html_url)) return null;
  const path = new URL(item.html_url).pathname.toLowerCase();
  if (path !== `/${repo.owner}/${repo.name}/issues/${item.number}`.toLowerCase()) return null;
  return { repo: `${repo.owner}/${repo.name}`, number: item.number, nodeId: item.node_id };
}

function issueReferencePage(
  search: z.infer<typeof ReferenceSearchResponse>,
  repo: { owner: string; name: string },
  moreUpstream: boolean,
): GithubIssueReferencePage {
  const references: GithubIssueReference[] = [];
  let malformed = false;
  for (const raw of search.items) {
    const item = ReferenceItem.safeParse(raw);
    if (!item.success) {
      malformed = true;
      continue;
    }
    const reference = issueReference(item.data, repo);
    if (reference !== null) references.push(reference);
  }
  const truncated = moreUpstream || search.total_count > search.items.length;
  return { references, complete: !search.incomplete_results && !truncated && !malformed };
}

const MessageResponse = z.object({ message: z.string() });
const TimelineResponse = z.array(
  z.object({
    event: z.string().nullish(),
    created_at: z.string().nullish(),
    commit_id: z.string().nullish(),
    state_reason: z.string().nullish(),
    source: z
      .object({
        issue: z
          .object({
            number: z.number().int().positive(),
            html_url: z.string().nullish(),
            pull_request: z.object({}).loose().nullish(),
          })
          .nullish(),
      })
      .nullish(),
  }),
);
const MAX_TIMELINE_PAGES = 10;
const PullResponse = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullish(),
  state: z.enum(['open', 'closed']),
  draft: z.boolean().nullish(),
  user: z.object({ login: z.string() }).nullish(),
  head: z.object({ ref: z.string(), sha: z.string() }),
  base: z.object({ ref: z.string() }),
  merged: z.boolean().nullish(),
  merged_at: z.string().nullish(),
  merge_commit_sha: z.string().nullish(),
  updated_at: z.iso.datetime(),
});
function toPull(raw: z.infer<typeof PullResponse>): GithubPullRequest {
  return {
    number: raw.number,
    title: raw.title,
    body: raw.body ?? null,
    state: raw.state,
    draft: raw.draft === true,
    author: raw.user?.login ?? null,
    headRef: raw.head.ref,
    headSha: raw.head.sha,
    baseRef: raw.base.ref,
    merged: raw.merged === true || (raw.merged_at ?? null) !== null,
    mergedAt: raw.merged_at ?? null,
    mergeCommitSha: raw.merge_commit_sha ?? null,
    updatedAt: raw.updated_at,
  };
}
const CompareResponse = z.object({ status: z.enum(['ahead', 'behind', 'identical', 'diverged']) });
const COMPARE_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const PullFilesResponse = z.array(z.object({ filename: z.string(), previous_filename: z.string().nullish() }));
const MAX_PULL_FILE_PAGES = 30;
const CommitStatusResponse = z.object({
  statuses: z.array(z.object({ context: z.string().nullish(), state: z.string() })),
});
const CheckRunsResponse = z.object({
  check_runs: z.array(z.object({ name: z.string().nullish(), status: z.string(), conclusion: z.string().nullish() })),
});
const ReviewListResponse = z.array(
  z.object({
    user: z.object({ login: z.string().nonempty() }).nullish(),
    state: z.string(),
    submitted_at: z.string().nullish(),
  }),
);
const GraphqlErrors = z.array(z.object({ type: z.string().nullish() }));
const ClosingIssuesResponse = z.object({
  data: z
    .object({
      repository: z
        .object({
          pullRequest: z
            .object({
              closingIssuesReferences: z.object({
                nodes: z
                  .array(
                    z
                      .object({
                        number: z.number().int().positive(),
                        repository: z.object({ nameWithOwner: z.string().nonempty() }),
                      })
                      .nullable(),
                  )
                  .nullish(),
              }),
            })
            .nullish(),
        })
        .nullish(),
    })
    .nullish(),
  errors: GraphqlErrors.nullish(),
});
const CLOSING_ISSUES_QUERY =
  'query PullClosingIssues($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { closingIssuesReferences(first: 20) { nodes { number repository { nameWithOwner } } } } } }';
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const PASSING_CONCLUSIONS: ReadonlySet<string> = new Set(['success', 'neutral', 'skipped']);
const FAILING_CONCLUSIONS: ReadonlySet<string> = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  'startup_failure',
  'stale',
]);

type CheckTally = { passed: number; failed: number; pending: number; failing: string[] };

type NamedCheck = { status: string; name?: string | null | undefined; conclusion?: string | null | undefined };

function countFailure(tally: CheckTally, name: string | null | undefined): void {
  tally.failed += 1;
  if (name != null && name !== '') tally.failing.push(name);
}

function tallyCheckRun(tally: CheckTally, run: NamedCheck): void {
  if (run.status !== 'completed') tally.pending += 1;
  else if (PASSING_CONCLUSIONS.has(run.conclusion ?? '')) tally.passed += 1;
  else if (FAILING_CONCLUSIONS.has(run.conclusion ?? '')) countFailure(tally, run.name);
  else tally.pending += 1;
}

function tallyCommitStatus(tally: CheckTally, status: { state: string; context?: string | null | undefined }): void {
  if (status.state === 'success') tally.passed += 1;
  else if (status.state === 'failure' || status.state === 'error') countFailure(tally, status.context);
  else tally.pending += 1;
}

function checksVerdict(tally: CheckTally): PullCiVerdict {
  if (tally.failed > 0) return 'failure';
  if (tally.pending > 0) return 'pending';
  return tally.passed > 0 ? 'success' : 'none';
}

function reviewDecision(approvals: number, changesRequested: number): PullReviewDecision {
  if (changesRequested > 0) return 'changes_requested';
  return approvals > 0 ? 'approved' : 'none';
}

function reviewsSummary(rows: z.infer<typeof ReviewListResponse>): GithubReviewsSummary {
  const ordered = rows
    .map((row, index) => ({ row, index }))
    .sort(
      (left, right) =>
        (left.row.submitted_at ?? '').localeCompare(right.row.submitted_at ?? '') || left.index - right.index,
    );
  const stances = new Map<string, 'approved' | 'changes_requested'>();
  for (const { row } of ordered) {
    const reviewer = (row.user?.login ?? 'ghost').toLowerCase();
    if (row.state === 'APPROVED') stances.set(reviewer, 'approved');
    if (row.state === 'CHANGES_REQUESTED') stances.set(reviewer, 'changes_requested');
  }
  const approvals = [...stances.values()].filter((stance) => stance === 'approved').length;
  const changesRequested = stances.size - approvals;
  return { decision: reviewDecision(approvals, changesRequested), approvals, changesRequested };
}

function graphqlFailureCode(errors: z.infer<typeof GraphqlErrors>): number {
  const types = errors.map((error) => error.type ?? '');
  if (types.includes('NOT_FOUND')) return 404;
  return types.includes('FORBIDDEN') ? 403 : 200;
}

type Sent =
  | { status: 'ok'; response: Response; body: unknown; installationId: string }
  | { status: 'failed'; result: GithubResult<never> };

type SendOptions = { json?: unknown; extraHeaders?: Record<string, string>; signal?: AbortSignal };

type Send = (method: string, path: string, options?: SendOptions) => Promise<Sent>;

const NETWORK_FAILURE: Failure = { status: 'http_error', code: null };
const NOT_INSTALLED: Failure = { status: 'http_error', code: 403 };
const InstallationResponse = z.object({ id: z.number().int().positive() });
const AppResponse = z.object({ html_url: z.url({ protocol: /^https?$/ }) });

function permissionOf(path: string): GithubPermission {
  const [pathname = ''] = path.split('?');
  if (pathname === 'graphql') return 'pull_requests';
  if (pathname === 'search/issues') return 'issues';
  const [, , , resource, , detail] = pathname.split('/');
  switch (resource) {
    case 'issues':
      return 'issues';
    case 'pulls':
      return 'pull_requests';
    case 'compare':
      return 'contents';
    case 'commits':
      if (detail === 'check-runs') return 'checks';
      return detail === 'status' ? 'statuses' : 'pull_requests';
    default:
      return 'metadata';
  }
}

function isRepositoryList(path: string): boolean {
  const [pathname = ''] = path.split('?');
  const segments = pathname.split('/');
  return segments.length === 4 && (segments[3] === 'issues' || segments[3] === 'pulls');
}

function acceptedPermissions(response: Response): GithubPermission[] {
  const [first = ''] = (response.headers.get('x-accepted-github-permissions') ?? '').split(';');
  const named = first.split(',').map((part) => part.split('=')[0]?.trim());
  return GITHUB_PERMISSIONS.filter((permission) => named.includes(permission));
}

function shared<T>(pending: Map<string, Promise<T>>, key: string, work: () => Promise<T>): Promise<T> {
  let running = pending.get(key);
  if (running === undefined) {
    running = work().finally(() => pending.delete(key));
    pending.set(key, running);
  }
  return running;
}

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

function toIssue(raw: z.infer<typeof IssueResponse>): GithubIssue {
  return {
    number: raw.number,
    nodeId: raw.node_id,
    url: raw.html_url,
    state: raw.state,
    stateReason: raw.state_reason ?? null,
    title: raw.title,
    body: raw.body ?? null,
    labels: raw.labels.map((label) => (typeof label === 'string' ? label : label.name)),
    authorLogin: validGithubLogin(raw.user?.login),
    isPullRequest: raw.pull_request != null,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    closedAt: raw.closed_at ?? null,
  };
}

function timelineEvents(rows: z.infer<typeof TimelineResponse>, pullPath: string): GithubTimelineEvent[] {
  const events: GithubTimelineEvent[] = [];
  for (const row of rows) {
    const at = row.created_at ?? '';
    if (row.event === 'closed') {
      events.push({ kind: 'closed', commitId: row.commit_id ?? null, stateReason: row.state_reason ?? null, at });
      continue;
    }
    const issue = row.source?.issue;
    if (row.event !== 'cross-referenced' || issue == null || issue.pull_request == null) continue;
    const url = (issue.html_url ?? '').toLowerCase();
    if (!url.includes(`${pullPath}${issue.number}`)) continue;
    events.push({ kind: 'cross_referenced', pullNumber: issue.number, at });
  }
  return events;
}

function nextPageExists(response: Response): boolean {
  return /rel="next"/.test(response.headers.get('link') ?? '');
}

function retryAfterMs(response: Response, body: unknown, nowMs: number): number | null {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter !== null && /^\d+$/.test(retryAfter)) return Number(retryAfter) * 1_000;
  const remaining = response.headers.get('x-ratelimit-remaining');
  const reset = response.headers.get('x-ratelimit-reset');
  if (remaining === '0' && reset !== null && /^\d+$/.test(reset)) return Math.max(0, Number(reset) * 1_000 - nowMs);
  if (response.status === 429) return SECONDARY_LIMIT_WAIT_MS;
  const message = MessageResponse.safeParse(body);
  if (message.success && /rate limit/i.test(message.data.message)) return SECONDARY_LIMIT_WAIT_MS;
  return null;
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined, abandoned: T): Promise<T> {
  if (signal === undefined) return work;
  if (signal.aborted) return Promise.resolve(abandoned);
  return new Promise<T>((resolve, reject) => {
    const abandon = (): void => resolve(abandoned);
    signal.addEventListener('abort', abandon, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abandon));
  });
}

async function readBody(response: Response): Promise<unknown> {
  if (response.status === 204 || response.status === 304) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export function createGithubAppTransport(
  config: GithubAppClientConfig,
  fetchImpl: HttpFetch,
  clock: DateUtility,
): GithubAppTransport {
  return createGithubAppTransports(config, fetchImpl, clock).forRepo(config.repo);
}

export function createGithubAppTransports(
  config: GithubAppConfig,
  fetchImpl: HttpFetch,
  clock: DateUtility,
): GithubAppTransports {
  const base = config.apiBaseUrl.endsWith('/') ? config.apiBaseUrl : `${config.apiBaseUrl}/`;
  const url = (path: string): string => new URL(path.replace(/^\//, ''), base).toString();
  let key: KeyObject | null = null;
  let installPageUrl: string | null = null;
  const installations = new Map<string, string>();
  const notInstalledUntil = new Map<string, number>();
  const lookups = new Map<string, Promise<Installation>>();
  const tokens = new Map<string, { token: string; expiresAtMs: number }>();
  const minting = new Map<string, Promise<Minted>>();
  const limits = new Map<string, { untilMs: number; strikes: number }>();
  const records = new Map<string, RepoRecord>();

  const signingKey = (): KeyObject | null => {
    if (key !== null) return key;
    try {
      key = createPrivateKey(config.privateKey.replaceAll('\\n', '\n'));
      return key;
    } catch {
      return null;
    }
  };

  const appJwt = (): string | null => {
    const privateKey = signingKey();
    if (privateKey === null) return null;
    const nowS = Math.floor(clock.nowMs() / 1_000);
    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = base64url(
      JSON.stringify({ iat: nowS - JWT_BACKDATE_S, exp: nowS + JWT_LIFETIME_S, iss: config.appId }),
    );
    const signature = sign('sha256', Buffer.from(`${header}.${claims}`), privateKey);
    return `${header}.${claims}.${base64url(signature)}`;
  };

  const headers = (authorization: string): Record<string, string> => ({
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${authorization}`,
    'user-agent': USER_AGENT,
    'x-github-api-version': API_VERSION,
  });

  const slugOf = (repo: { owner: string; name: string }): string => `${repo.owner}/${repo.name}`.toLowerCase();
  const repoPathOf = (repo: { owner: string; name: string }): string =>
    `repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;

  const recordOf = (repo: { owner: string; name: string }): RepoRecord => {
    let record = records.get(slugOf(repo));
    if (record === undefined) {
      record = { lastReadAt: null, refusal: null, missing: new Map() };
      records.set(slugOf(repo), record);
    }
    return record;
  };

  const waitMs = (scope: string, bucket: Bucket): number =>
    Math.max(0, (limits.get(`${scope}:${bucket}`)?.untilMs ?? 0) - clock.nowMs());

  const rateLimited = (scope: string, bucket: Bucket, retryAfter: number): Failure => {
    const name = `${scope}:${bucket}`;
    const now = clock.nowMs();
    const current = limits.get(name);
    const running = current !== undefined && current.untilMs > now;
    const strikes = running ? current.strikes : (current?.strikes ?? 0) + 1;
    const backoff = Math.max(retryAfter, Math.min(RATE_LIMIT_MAX_BACKOFF_MS, retryAfter * 2 ** (strikes - 1)));
    const untilMs = Math.max(running ? current.untilMs : 0, now + backoff);
    limits.set(name, { untilMs, strikes });
    return { status: 'rate_limited', retryAfterMs: untilMs - now };
  };

  const settle = (scope: string, bucket: Bucket): void => {
    if (waitMs(scope, bucket) === 0) limits.delete(`${scope}:${bucket}`);
  };

  const limitOf = (response: Response, body: unknown): number | null =>
    response.status === 403 || response.status === 429 ? retryAfterMs(response, body, clock.nowMs()) : null;

  const appRequest = async (method: string, path: string): Promise<{ response: Response; body: unknown } | null> => {
    const jwt = appJwt();
    if (jwt === null) return null;
    try {
      const response = await fetchImpl(url(path), { method, headers: headers(jwt) });
      return { response, body: await readBody(response) };
    } catch {
      return null;
    }
  };

  const findInstallPage = async (): Promise<void> => {
    if (installPageUrl !== null) return;
    const answer = await appRequest('GET', 'app');
    if (answer?.response.status !== 200) return;
    const app = AppResponse.safeParse(answer.body);
    if (app.success) installPageUrl = `${app.data.html_url.replace(/\/$/, '')}/installations/new`;
  };

  const markNotInstalled = async (repo: { owner: string; name: string }): Promise<void> => {
    notInstalledUntil.set(slugOf(repo), clock.nowMs() + NOT_INSTALLED_TTL_MS);
    recordOf(repo).refusal = 'app_not_installed';
    await findInstallPage();
  };

  const lookUp = async (repo: { owner: string; name: string }): Promise<Installation> => {
    const wait = waitMs(APP_SCOPE, 'core');
    if (wait > 0) return { status: 'rate_limited', retryAfterMs: wait };
    const answer = await appRequest('GET', `${repoPathOf(repo)}/installation`);
    if (answer === null) return NETWORK_FAILURE;
    const { response, body } = answer;
    const limit = limitOf(response, body);
    if (limit !== null) return rateLimited(APP_SCOPE, 'core', limit);
    if (response.status === 404) {
      await markNotInstalled(repo);
      return NOT_INSTALLED;
    }
    if (response.status !== 200) return { status: 'http_error', code: response.status };
    const found = InstallationResponse.safeParse(body);
    if (!found.success) return NETWORK_FAILURE;
    settle(APP_SCOPE, 'core');
    const id = String(found.data.id);
    installations.set(repo.owner.toLowerCase(), id);
    notInstalledUntil.delete(slugOf(repo));
    const record = recordOf(repo);
    if (record.refusal === 'app_not_installed') record.refusal = null;
    return { status: 'ok', id };
  };

  const installationOf = async (repo: { owner: string; name: string }): Promise<Installation> => {
    if ((notInstalledUntil.get(slugOf(repo)) ?? 0) > clock.nowMs()) return NOT_INSTALLED;
    const known = installations.get(repo.owner.toLowerCase());
    if (known !== undefined) return { status: 'ok', id: known };
    return shared(lookups, slugOf(repo), () => lookUp(repo));
  };

  const mint = async (installationId: string): Promise<Minted> => {
    const answer = await appRequest('POST', `app/installations/${encodeURIComponent(installationId)}/access_tokens`);
    if (answer === null) return NETWORK_FAILURE;
    const { response, body } = answer;
    const limit = limitOf(response, body);
    if (limit !== null) return rateLimited(installationId, 'core', limit);
    if (response.status !== 201) return { status: 'http_error', code: response.status };
    const parsed = TokenResponse.safeParse(body);
    if (!parsed.success) return NETWORK_FAILURE;
    const expiresAtMs = clock.parseIso(parsed.data.expires_at).epochMilliseconds;
    tokens.set(installationId, { token: parsed.data.token, expiresAtMs });
    return { status: 'ok', token: parsed.data.token };
  };

  const tokenOf = async (installationId: string): Promise<Minted> => {
    const cached = tokens.get(installationId);
    if (cached !== undefined && clock.nowMs() < cached.expiresAtMs - TOKEN_REFRESH_MARGIN_MS) {
      return { status: 'ok', token: cached.token };
    }
    return shared(minting, installationId, () => mint(installationId));
  };

  const accessTo = async (repo: { owner: string; name: string }, bucket: Bucket): Promise<Access> => {
    let installation = await installationOf(repo);
    if (installation.status !== 'ok') return installation;
    const wait = waitMs(installation.id, bucket);
    if (wait > 0) return { status: 'rate_limited', retryAfterMs: wait };
    let minted = await tokenOf(installation.id);
    if (minted.status === 'http_error' && (minted.code === 401 || minted.code === 404)) {
      installations.delete(repo.owner.toLowerCase());
      installation = await installationOf(repo);
      if (installation.status !== 'ok') return installation;
      minted = await tokenOf(installation.id);
    }
    if (minted.status === 'http_error' && minted.code === 403) await markNotInstalled(repo);
    if (minted.status !== 'ok') return minted;
    return { status: 'ok', installationId: installation.id, token: minted.token };
  };

  const markRead = (repo: { owner: string; name: string }, area: GithubPermission): void => {
    const record = recordOf(repo);
    record.refusal = null;
    record.lastReadAt = clock.nowIso();
    record.missing.delete(area);
  };

  const markDenied = (
    repo: { owner: string; name: string },
    area: GithubPermission,
    named: readonly GithubPermission[] = [],
  ): void => {
    recordOf(repo).missing.set(area, named.length === 0 ? [area] : [...named]);
  };

  const observe = async (repo: { owner: string; name: string }, path: string, response: Response): Promise<void> => {
    const area = permissionOf(path);
    if (response.status === 403) {
      markDenied(repo, area, acceptedPermissions(response));
    } else if (response.status === 404 && isRepositoryList(path)) {
      await shared(lookups, slugOf(repo), () => lookUp(repo));
      if (recordOf(repo).refusal !== 'app_not_installed') recordOf(repo).refusal = 'not_found';
      await findInstallPage();
    } else if ((response.ok || response.status === 304) && path !== 'graphql') {
      markRead(repo, area);
    }
  };

  const request = async (
    repo: { owner: string; name: string },
    method: string,
    path: string,
    options: SendOptions = {},
    retried = false,
  ): Promise<Sent> => {
    if (options.signal?.aborted === true) return { status: 'failed', result: NETWORK_FAILURE };
    const bucket: Bucket = path.startsWith('search/') ? 'search' : 'core';
    const access = await untilAborted(accessTo(repo, bucket), options.signal, NETWORK_FAILURE);
    if (access.status !== 'ok') return { status: 'failed', result: access };
    const { installationId, token } = access;
    let response: Response;
    try {
      response = await fetchImpl(url(path), {
        method,
        headers: {
          ...headers(token),
          ...(options.json === undefined ? {} : { 'content-type': 'application/json' }),
          ...options.extraHeaders,
        },
        ...(options.json === undefined ? {} : { body: JSON.stringify(options.json) }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    } catch {
      return { status: 'failed', result: NETWORK_FAILURE };
    }
    const body = await readBody(response);
    if (response.status === 401 && !retried) {
      if (tokens.get(installationId)?.token === token) tokens.delete(installationId);
      return request(repo, method, path, options, true);
    }
    const limit = limitOf(response, body);
    if (limit !== null) return { status: 'failed', result: rateLimited(installationId, bucket, limit) };
    settle(installationId, bucket);
    await observe(repo, path, response);
    return { status: 'ok', response, body, installationId };
  };

  const parsed = <S extends z.ZodType, T>(
    sent: Sent,
    expected: readonly number[],
    schema: S,
    map: (value: z.infer<S>) => T,
  ): GithubResult<T> => {
    if (sent.status === 'failed') return sent.result;
    const { response, body } = sent;
    if (!expected.includes(response.status)) return { status: 'http_error', code: response.status };
    const result = schema.safeParse(body);
    if (!result.success) return { status: 'http_error', code: response.status };
    return { status: 'ok', data: map(result.data) };
  };

  const listPage = async <S extends z.ZodType, T>(
    send: Send,
    path: string,
    etag: string | null,
    schema: S,
    map: (rows: z.infer<S>) => T[],
  ): Promise<GithubResult<GithubListRead<T>>> => {
    const sent = await send('GET', path, { extraHeaders: etag === null ? {} : { 'if-none-match': etag } });
    if (sent.status === 'ok' && sent.response.status === 304) return { status: 'ok', data: { kind: 'not_modified' } };
    const hasNext = sent.status === 'ok' && nextPageExists(sent.response);
    const pageEtag = sent.status === 'ok' ? sent.response.headers.get('etag') : null;
    return parsed(sent, [200], schema, (rows) => ({ kind: 'page', items: map(rows), hasNext, etag: pageEtag }));
  };

  const readPagesUnlessDenied = async <S extends z.ZodType, T>(
    send: Send,
    pathOf: (page: number) => string,
    schema: S,
    maxPages: number,
    map: (value: z.infer<S>) => T[],
  ): Promise<GithubResult<T[]> | { status: 'denied' }> => {
    const rows: T[] = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const sent = await send('GET', pathOf(page));
      if (sent.status === 'ok' && sent.response.status === 403) return { status: 'denied' };
      const result = parsed(sent, [200], schema, map);
      if (result.status !== 'ok') return result;
      rows.push(...result.data);
      if (sent.status !== 'ok' || !nextPageExists(sent.response)) break;
    }
    return { status: 'ok', data: rows };
  };

  const readPages = async <S extends z.ZodType, T>(
    send: Send,
    pathOf: (page: number) => string,
    schema: S,
    maxPages: number,
    map: (value: z.infer<S>) => T[],
  ): Promise<GithubResult<T[]>> => {
    const read = await readPagesUnlessDenied(send, pathOf, schema, maxPages, map);
    return read.status === 'denied' ? { status: 'http_error', code: 403 } : read;
  };

  const bind = (repo: { owner: string; name: string }): GithubAppTransport => {
    const repoPath = repoPathOf(repo);
    const pullPath = `/${repo.owner}/${repo.name}/pull/`.toLowerCase();
    const send: Send = (method, path, options) => request(repo, method, path, options);

    return {
      getIssue: async (number, options) => {
        const sent = await send('GET', `${repoPath}/issues/${number}`, {
          extraHeaders: options.etag === null ? {} : { 'if-none-match': options.etag },
        });
        if (sent.status === 'ok' && sent.response.status === 304)
          return { status: 'ok', data: { kind: 'not_modified' } };
        const etag = sent.status === 'ok' ? sent.response.headers.get('etag') : null;
        return parsed(sent, [200], IssueResponse, (raw) => ({ kind: 'issue', issue: toIssue(raw), etag }));
      },

      searchIssues: async (query, options) => {
        const page = options === undefined || options.page <= 1 ? '' : `&page=${options.page}`;
        const result = parsed(
          await send('GET', `search/issues?q=${encodeURIComponent(query)}&per_page=100${page}`),
          [200],
          SearchResponse,
          (raw) => raw,
        );
        if (result.status !== 'ok') return result;
        if (result.data.incomplete_results === true) return { status: 'http_error', code: null };
        return { status: 'ok', data: result.data.items.map(toIssue) };
      },

      listIssues: async (options) => {
        const since = options.since === null ? '' : `&since=${encodeURIComponent(options.since)}`;
        return listPage(
          send,
          `${repoPath}/issues?state=${options.state}${since}&sort=updated&direction=asc&per_page=${LIST_PAGE_SIZE}&page=${options.page}`,
          options.etag,
          z.array(IssueResponse),
          (rows) => rows.filter((row) => row.pull_request == null).map(toIssue),
        );
      },

      listPulls: async (options) =>
        listPage(
          send,
          `${repoPath}/pulls?state=${options.state}&sort=updated&direction=desc&per_page=${LIST_PAGE_SIZE}&page=${options.page}`,
          options.etag,
          z.array(PullResponse),
          (rows) => rows.map(toPull),
        ),

      listIssueTimeline: async (number) => {
        const events: GithubTimelineEvent[] = [];
        for (let page = 1; page <= MAX_TIMELINE_PAGES; page += 1) {
          const sent = await send('GET', `${repoPath}/issues/${number}/timeline?per_page=100&page=${page}`);
          const result = parsed(sent, [200], TimelineResponse, (rows) => timelineEvents(rows, pullPath));
          if (result.status !== 'ok') return result;
          events.push(...result.data);
          if (sent.status !== 'ok' || !nextPageExists(sent.response)) return { status: 'ok', data: events };
        }
        return { status: 'http_error', code: null };
      },

      getPullRequest: async (number) =>
        parsed(await send('GET', `${repoPath}/pulls/${number}`), [200], PullResponse, toPull),

      listCommitPullRequests: async (sha) => {
        if (!/^[0-9a-f]{40}$/.test(sha)) return { status: 'http_error', code: null };
        return parsed(
          await send('GET', `${repoPath}/commits/${sha}/pulls?per_page=100`),
          [200],
          z.array(PullResponse),
          (rows) => rows.map(toPull),
        );
      },

      compareCommits: async (base, head) => {
        if (!COMPARE_REF.test(base) || !COMPARE_REF.test(head)) return { status: 'http_error', code: null };
        const sent = await send('GET', `${repoPath}/compare/${base}...${head}?per_page=1`);
        if (sent.status === 'ok' && sent.response.status === 404) return { status: 'ok', data: { kind: 'not_found' } };
        return parsed(sent, [200], CompareResponse, (raw) => ({ kind: 'compared', relation: raw.status }));
      },

      getCommitChecks: async (sha) => {
        if (!SHA_PATTERN.test(sha)) return { status: 'http_error', code: null };
        const statuses = await readPagesUnlessDenied(
          send,
          (page) => `${repoPath}/commits/${sha}/status?per_page=${LIST_PAGE_SIZE}&page=${page}`,
          CommitStatusResponse,
          MAX_CHECK_PAGES,
          (raw) => raw.statuses,
        );
        if (statuses.status === 'denied') return { status: 'ok', data: { kind: 'denied', request: 'statuses' } };
        if (statuses.status !== 'ok') return statuses;
        const runs = await readPagesUnlessDenied(
          send,
          (page) => `${repoPath}/commits/${sha}/check-runs?filter=latest&per_page=${LIST_PAGE_SIZE}&page=${page}`,
          CheckRunsResponse,
          MAX_CHECK_PAGES,
          (raw) => raw.check_runs,
        );
        if (runs.status === 'denied') return { status: 'ok', data: { kind: 'denied', request: 'check_runs' } };
        if (runs.status !== 'ok') return runs;
        const tally: CheckTally = { passed: 0, failed: 0, pending: 0, failing: [] };
        for (const status of statuses.data) tallyCommitStatus(tally, status);
        for (const run of runs.data) tallyCheckRun(tally, run);
        return { status: 'ok', data: { kind: 'counted', verdict: checksVerdict(tally), ...tally } };
      },

      getPullReviews: async (number) => {
        const reviews = await readPages(
          send,
          (page) => `${repoPath}/pulls/${number}/reviews?per_page=${LIST_PAGE_SIZE}&page=${page}`,
          ReviewListResponse,
          MAX_REVIEW_PAGES,
          (rows) => rows,
        );
        return reviews.status === 'ok' ? { status: 'ok', data: reviewsSummary(reviews.data) } : reviews;
      },

      listClosingIssues: async (number) => {
        const sent = await send('POST', 'graphql', {
          json: { query: CLOSING_ISSUES_QUERY, variables: { owner: repo.owner, name: repo.name, number } },
        });
        const answer = parsed(sent, [200], ClosingIssuesResponse, (raw) => raw);
        if (answer.status !== 'ok') return answer;
        const errors = answer.data.errors ?? [];
        if (sent.status === 'ok' && errors.some((error) => error.type === 'RATE_LIMITED')) {
          const wait = retryAfterMs(sent.response, { message: 'rate limit' }, clock.nowMs());
          return rateLimited(sent.installationId, 'core', wait ?? SECONDARY_LIMIT_WAIT_MS);
        }
        if (errors.length > 0) {
          const code = graphqlFailureCode(errors);
          if (code === 403) markDenied(repo, 'pull_requests');
          return { status: 'http_error', code };
        }
        markRead(repo, 'pull_requests');
        const pull = answer.data.data?.repository?.pullRequest;
        if (pull == null) return { status: 'http_error', code: 404 };
        const issues = (pull.closingIssuesReferences.nodes ?? []).flatMap((node) =>
          node === null ? [] : [{ repo: node.repository.nameWithOwner, number: node.number }],
        );
        return { status: 'ok', data: issues.slice(0, MAX_CLOSING_ISSUES) };
      },

      listPullRequestFiles: async (number) => {
        const paths: string[] = [];
        for (let page = 1; page <= MAX_PULL_FILE_PAGES; page += 1) {
          const sent = await send('GET', `${repoPath}/pulls/${number}/files?per_page=100&page=${page}`);
          const result = parsed(sent, [200], PullFilesResponse, (rows) => rows);
          if (result.status !== 'ok') return result;
          for (const row of result.data) {
            paths.push(row.filename);
            if (row.previous_filename != null) paths.push(row.previous_filename);
          }
          if (sent.status !== 'ok' || !nextPageExists(sent.response)) break;
        }
        return { status: 'ok', data: paths };
      },
    };
  };

  const bound = new Map<string, GithubAppTransport>();
  return {
    forRepo: (repo) => {
      const slug = `${repo.owner}/${repo.name}`.toLowerCase();
      let transport = bound.get(slug);
      if (transport === undefined) {
        transport = bind(repo);
        bound.set(slug, transport);
      }
      return transport;
    },
    searchIssueReferences: async ({ repo, terms, signal }) => {
      const words = terms.join(' ');
      if (terms.length > MAX_SEARCH_TERMS || searchPhrase(words) !== words) return { status: 'http_error', code: null };
      const quoted = terms.map((term) => `"${term}"`).join(' ');
      const query = `${quoted} repo:${repo.owner}/${repo.name} is:issue in:body`;
      const path = `search/issues?q=${encodeURIComponent(query)}&per_page=100`;
      const sent = await request(repo, 'GET', path, { signal });
      const moreUpstream = sent.status === 'ok' && nextPageExists(sent.response);
      return parsed(sent, [200], ReferenceSearchResponse, (raw) => issueReferencePage(raw, repo, moreUpstream));
    },
    paused: (repo) => {
      if ((notInstalledUntil.get(slugOf(repo)) ?? 0) > clock.nowMs()) return true;
      return waitMs(installations.get(repo.owner.toLowerCase()) ?? APP_SCOPE, 'core') > 0;
    },
    statusOf: (repo) => {
      const record = records.get(slugOf(repo));
      const known = { lastReadAt: record?.lastReadAt ?? null, installUrl: null };
      const wait = waitMs(installations.get(repo.owner.toLowerCase()) ?? APP_SCOPE, 'core');
      if (wait > 0) {
        return { ...known, state: 'rate_limited', until: clock.now().add({ milliseconds: wait }).toString() };
      }
      if (record === undefined) return { ...known, state: 'not_read_yet' };
      if (record.refusal !== null) return { ...known, state: record.refusal, installUrl: installPageUrl };
      const missing = new Set([...record.missing.values()].flat());
      if (missing.size > 0) {
        const permissions = GITHUB_PERMISSIONS.filter((permission) => missing.has(permission));
        return { ...known, state: 'permission_missing', permissions };
      }
      return { ...known, state: record.lastReadAt === null ? 'not_read_yet' : 'connected' };
    },
  };
}

export const githubAppTransports = atom({
  deps: { config: tags.required(deskConfig), clock: dateUtility },
  factory: (_ctx, { config, clock }): GithubAppTransports | null => {
    const app = config.githubApp;
    if (app === null) return null;
    return createGithubAppTransports(
      { apiBaseUrl: app.apiBaseUrl, appId: app.appId, privateKey: app.privateKey },
      (target, init) => {
        const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
        const signal = init.signal == null ? timeout : AbortSignal.any([init.signal, timeout]);
        return fetch(target, { ...init, redirect: 'manual', signal });
      },
      clock,
    );
  },
});
