import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  verify,
} from 'node:crypto';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { z } from 'zod';

export type FakeGithubLabel = { name: string; color: string; description: string | null };

export type FakeGithubIssue = {
  number: number;
  title: string;
  body: string | null;
  author: string;
  state: 'open' | 'closed';
  stateReason: string | null;
  labels: string[];
  assignees: string[];
  assigneeIds?: Record<string, number>;
  comments: { id: number; body: string; createdAtMs: number }[];
  gone: 'deleted' | 'transferred' | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
};

export type FakeGithubPull = {
  number: number;
  title: string;
  body: string | null;
  files: string[];
  state: 'open' | 'closed';
  draft: boolean;
  author: string;
  headRef: string;
  headSha: string;
  baseRef: string;
  merged: boolean;
  mergeCommitSha: string | null;
  mergedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type FakeGithubPullInput = {
  title: string;
  files: string[];
  merged?: boolean;
  body?: string;
  state?: 'open' | 'closed';
  draft?: boolean;
  author?: string;
  headRef?: string;
  baseRef?: string;
};

export type FakeGithubPullPatch = {
  title?: string;
  body?: string | null;
  draft?: boolean;
  state?: 'open' | 'closed';
  merged?: boolean;
  headRef?: string;
};

export type FakeGithubTimelineEvent = {
  event: string;
  created_at: string;
  commit_id?: string | null;
  state_reason?: string | null;
  source?: { type: 'issue'; issue: { number: number; html_url: string; pull_request?: Record<string, unknown> } };
};

export type FakeGithubTag = { tip: string | null; contains: Set<string>; diverged: Set<string> };

export type FakeGithubCheckRun = { name?: string; status: string; conclusion?: string | null };

export type FakeGithubCommitStatus = { context?: string; state: string };

export type FakeGithubChecks = { runs: FakeGithubCheckRun[]; statuses: FakeGithubCommitStatus[] };

export type FakeGithubReview = { user: string | null; state: string; submittedAt: string };

export type FakeGithubClosingRef = { repo: string; number: number };

export type FakeGithubCall = {
  at: number;
  method: string;
  path: string;
  search: string;
  authorization: string | null;
  ifNoneMatch: string | null;
  body: string;
};

export type FakeGithubAccounts = {
  loginOf(accountId: number): Promise<string | null>;
  idOf(login: string): Promise<number | null>;
};

export type FakeGithubSeed = {
  accounts: FakeGithubAccounts | null;
  owner: string;
  repo: string;
  repos: string[];
  appId: string;
  installationId: string;
  labels: string[];
  labelPageSize: number;
  privateKeyPem: string | null;
};

export type FakeGithubRepo = {
  slug: string;
  issues: Map<number, FakeGithubIssue>;
  labels: FakeGithubLabel[];
  resetIssues(): void;
  seedIssue(input: {
    title: string;
    body: string;
    author?: string;
    labels?: string[];
    assignees?: string[];
    state?: 'open' | 'closed';
  }): FakeGithubIssue;
  hideFromSearch(number: number): void;
  revealInSearch(number: number): void;
  humanSetState(number: number, state: 'open' | 'closed'): void;
  humanUpdateIssue(
    number: number,
    patch: { title?: string; labels?: string[]; body?: string; assignees?: string[]; author?: string },
  ): void;
  setAssignable(logins: readonly string[] | null): void;
  deleteIssue(number: number): void;
  transferIssue(number: number): void;
  restoreIssue(number: number): void;
  pulls: Map<number, FakeGithubPull>;
  tags: Map<string, FakeGithubTag>;
  setTag(tag: string, input: { tip?: string; contains?: readonly string[]; diverged?: readonly string[] }): void;
  timelines: Map<number, FakeGithubTimelineEvent[]>;
  seedPull(input: FakeGithubPullInput): FakeGithubPull;
  humanUpdatePull(number: number, patch: FakeGithubPullPatch): void;
  closeByPull(
    issueNumber: number,
    pullNumber: number,
    options?: { viaCommit?: boolean; crossReference?: boolean },
  ): void;
  closeWithoutPull(issueNumber: number, reason: 'not_planned' | 'duplicate' | 'completed'): void;
  crossReference(issueNumber: number, pullNumber: number, options?: { repo?: string }): void;
  checks: Map<string, FakeGithubChecks>;
  reviews: Map<number, FakeGithubReview[]>;
  closingIssues: Map<number, FakeGithubClosingRef[]>;
  setChecks(
    sha: string,
    input: { runs?: readonly FakeGithubCheckRun[]; statuses?: readonly FakeGithubCommitStatus[] },
  ): void;
  addReview(number: number, review: { user: string | null; state: string }): void;
  setClosingIssues(number: number, refs: readonly { repo?: string; number: number }[]): void;
  pushCommit(number: number): string;
};

export type FakeGithubApi = FakeGithubRepo & {
  setAccount(accountId: number, login: string | null): void;
  app: Hono;
  request(url: string, init: RequestInit): Promise<Response>;
  calls: FakeGithubCall[];
  privateKeyPem: string;
  tokensIssued(): number;
  failWith(status: number, options?: { times?: number; headers?: Record<string, string>; match?: string }): void;
  rateLimitNext(n: number, retryAfterSeconds: number): void;
  searchIncompleteNext(n: number): void;
  expireTokens(): void;
  graphqlErrorNext(type: string, times?: number): void;
  repo(slug: string): FakeGithubRepo;
  addRepo(slug: string, options?: { labels?: string[] }): FakeGithubRepo;
  install(target: string): void;
  uninstall(target: string): void;
  rateLimitOwner(owner: string, retryAfterSeconds: number | null): void;
  installationIdOf(owner: string): string | null;
  foreignTokenCalls: FakeGithubCall[];
};

const DEFAULT_SEED: FakeGithubSeed = {
  accounts: null,
  owner: 'acme',
  repo: 'shop',
  repos: [],
  appId: '1',
  installationId: '1',
  labels: ['bug', 'backend', 'frontend', 'e2e-failure', 'enhancement'],
  labelPageSize: 100,
  privateKeyPem: null,
};

const TOKEN_TTL_MS = 3_600_000;
const MAX_JWT_SPAN_S = 660;
const MAX_LIST_PAGE_SIZE = 100;
const MAX_ISSUE_ASSIGNEES = 10;
const SYNTHETIC_ACCOUNT_BASE = 8_000_000;

function syntheticAccountId(login: string): number {
  return (
    SYNTHETIC_ACCOUNT_BASE +
    [...login.toLowerCase()].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 900_000, 7)
  );
}

function assigneeAccountId(issue: FakeGithubIssue, login: string): number {
  return issue.assigneeIds?.[login.toLowerCase()] ?? syntheticAccountId(login);
}
const MAX_PULL_FILES = 3_000;

const LabelInput = z.object({ name: z.string().nonempty(), color: z.string(), description: z.string().nullish() });
const IssueInput = z.object({
  title: z.string().nonempty(),
  body: z.string().nullish(),
  labels: z.array(z.string()).nullish(),
});
const IssuePatch = z.object({
  title: z.string().nonempty().nullish(),
  body: z.string().nullish(),
  state: z.enum(['open', 'closed']).nullish(),
  state_reason: z.string().nullish(),
  labels: z.array(z.string()).nullish(),
});
const AssigneesInput = z.object({ assignees: z.array(z.string()) });
const CommentInput = z.object({ body: z.string().nonempty() });
const JwtHeader = z.object({ alg: z.literal('RS256'), typ: z.literal('JWT') });
const JwtClaims = z.object({ iat: z.number().int(), exp: z.number().int(), iss: z.union([z.string(), z.number()]) });
const FailInput = z.object({
  status: z.number().int(),
  times: z.number().int().positive().nullish(),
  headers: z.record(z.string(), z.string()).nullish(),
});
const RateLimitInput = z.object({ n: z.number().int().positive(), retryAfter: z.number().int().nonnegative() });

type ListRow = { number: number; createdMs: number; updatedMs: number; state: 'open' | 'closed'; json: unknown };

function decodeSegment(segment: string): unknown {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}

function verifyJwt(jwt: string, publicKey: KeyObject, appId: string, nowS: number): boolean {
  const [header, claims, signature] = jwt.split('.');
  if (header === undefined || claims === undefined || signature === undefined) return false;
  const signed = verify('sha256', Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, 'base64url'));
  if (!signed) return false;
  const parsedHeader = JwtHeader.safeParse(decodeSegment(header));
  const parsedClaims = JwtClaims.safeParse(decodeSegment(claims));
  if (!parsedHeader.success || !parsedClaims.success) return false;
  const { iat, exp, iss } = parsedClaims.data;
  return String(iss) === appId && iat <= nowS && exp > nowS && exp - iat <= MAX_JWT_SPAN_S;
}

function splitSlug(slug: string): { owner: string; name: string } {
  const match = /^([^/\s]+)\/([^/\s]+)$/.exec(slug);
  if (match === null) throw new Error(`fake github: "${slug}" is not <owner>/<repo>`);
  return { owner: match[1] ?? '', name: match[2] ?? '' };
}

function createRepoStore(clock: DateUtility, owner: string, name: string, labelNames: readonly string[]) {
  const slug = `${owner}/${name}`;
  const defaultSlug = `${DEFAULT_SEED.owner}/${DEFAULT_SEED.repo}`;
  const nodePrefix = slug.toLowerCase() === defaultSlug ? 'I_fake_' : `I_fake_${owner}_${name}_`;
  const path = `/repos/${slug}`;
  const htmlBase = `https://github.com/${slug}`;
  const issues = new Map<number, FakeGithubIssue>();
  const labels: FakeGithubLabel[] = labelNames.map((labelName) => ({
    name: labelName,
    color: 'ededed',
    description: null,
  }));
  const hidden = new Set<number>();
  let assignable: Set<string> | null = null;
  const pulls = new Map<number, FakeGithubPull>();
  const tags = new Map<string, FakeGithubTag>();
  const timelines = new Map<number, FakeGithubTimelineEvent[]>();
  const checks = new Map<string, FakeGithubChecks>();
  const reviews = new Map<number, FakeGithubReview[]>();
  const closingIssues = new Map<number, FakeGithubClosingRef[]>();
  let pushes = 0;
  let counter = 0;

  const issueJson = (issue: FakeGithubIssue) => ({
    id: 1_000 + issue.number,
    node_id: `${nodePrefix}${issue.number}`,
    number: issue.number,
    html_url: `${htmlBase}/issues/${issue.number}`,
    title: issue.title,
    body: issue.body,
    user: { login: issue.author },
    state: issue.state,
    state_reason: issue.stateReason,
    created_at: issue.createdAt,
    updated_at: issue.updatedAt,
    closed_at: issue.closedAt,
    labels: issue.labels.map((labelName) => ({ name: labelName })),
    assignees: issue.assignees.map((login) => ({ login, id: assigneeAccountId(issue, login) })),
  });

  const pullJson = (pull: FakeGithubPull) => ({
    id: 2_000 + pull.number,
    node_id: `PR_fake_${pull.number}`,
    number: pull.number,
    html_url: `${htmlBase}/pull/${pull.number}`,
    title: pull.title,
    body: pull.body,
    state: pull.state,
    draft: pull.draft,
    user: { login: pull.author },
    head: { ref: pull.headRef, sha: pull.headSha },
    base: { ref: pull.baseRef },
    merged_at: pull.mergedAt,
    merge_commit_sha: pull.mergeCommitSha,
    created_at: pull.createdAt,
    updated_at: pull.updatedAt,
    closed_at: pull.state === 'closed' ? (pull.mergedAt ?? pull.updatedAt) : null,
  });

  const pullAsIssueJson = (pull: FakeGithubPull) => ({
    id: 2_000 + pull.number,
    node_id: `PR_fake_${pull.number}`,
    number: pull.number,
    html_url: `${htmlBase}/pull/${pull.number}`,
    title: pull.title,
    body: pull.body,
    state: pull.state,
    state_reason: null,
    created_at: pull.createdAt,
    updated_at: pull.updatedAt,
    closed_at: pull.mergedAt,
    labels: [],
    assignees: [],
    pull_request: { merged_at: pull.mergedAt },
  });

  const findLabel = (labelName: string) => labels.find((label) => label.name.toLowerCase() === labelName.toLowerCase());

  const touch = (issue: FakeGithubIssue): void => {
    issue.version += 1;
    issue.updatedAt = clock.nowIso();
  };

  const seedIssue: FakeGithubRepo['seedIssue'] = (input) => {
    counter += 1;
    const now = clock.nowIso();
    const issue: FakeGithubIssue = {
      number: counter,
      title: input.title,
      body: input.body,
      author: input.author ?? 'alice',
      state: input.state ?? 'open',
      stateReason: null,
      labels: input.labels ?? [],
      assignees: input.assignees ?? [],
      comments: [],
      gone: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
      closedAt: input.state === 'closed' ? now : null,
    };
    issues.set(issue.number, issue);
    return issue;
  };

  const seedPull: FakeGithubRepo['seedPull'] = (input) => {
    counter += 1;
    const merged = input.merged ?? true;
    const now = clock.nowIso();
    const pull: FakeGithubPull = {
      number: counter,
      title: input.title,
      body: input.body ?? null,
      files: input.files,
      state: merged ? 'closed' : (input.state ?? 'open'),
      draft: input.draft ?? false,
      author: input.author ?? 'alice',
      headRef: input.headRef ?? `branch-${counter}`,
      headSha: counter.toString(16).padStart(40, 'b'),
      baseRef: input.baseRef ?? 'main',
      merged,
      mergeCommitSha: merged ? counter.toString(16).padStart(40, 'c') : null,
      mergedAt: merged ? now : null,
      createdAt: now,
      updatedAt: now,
    };
    pulls.set(pull.number, pull);
    return pull;
  };

  const setState = (issue: FakeGithubIssue, state: 'open' | 'closed', reason: string | null): void => {
    if (issue.state !== state) issue.closedAt = state === 'closed' ? clock.nowIso() : null;
    issue.state = state;
    issue.stateReason = reason ?? (state === 'closed' ? 'completed' : 'reopened');
  };

  const timeline = (number: number): FakeGithubTimelineEvent[] => {
    const existing = timelines.get(number);
    if (existing !== undefined) return existing;
    const created: FakeGithubTimelineEvent[] = [];
    timelines.set(number, created);
    return created;
  };

  const crossReference: FakeGithubRepo['crossReference'] = (issueNumber, pullNumber, options = {}) => {
    const repo = options.repo ?? slug;
    timeline(issueNumber).push({
      event: 'cross-referenced',
      created_at: clock.nowIso(),
      source: {
        type: 'issue',
        issue: { number: pullNumber, html_url: `https://github.com/${repo}/pull/${pullNumber}`, pull_request: {} },
      },
    });
  };

  const closeIssue = (issueNumber: number, reason: string, commitId: string | null): void => {
    const issue = issues.get(issueNumber);
    if (issue === undefined) throw new Error(`fake github: no issue #${issueNumber}`);
    setState(issue, 'closed', reason);
    touch(issue);
    timeline(issueNumber).push({
      event: 'closed',
      created_at: clock.nowIso(),
      commit_id: commitId,
      state_reason: reason,
    });
  };

  const knownCommit = (sha: string): boolean =>
    [...pulls.values()].some((pull) => pull.mergeCommitSha === sha) ||
    [...tags.values()].some((tag) => tag.contains.has(sha) || tag.diverged.has(sha) || tag.tip === sha);

  const view: FakeGithubRepo = {
    slug,
    issues,
    labels,
    pulls,
    tags,
    timelines,
    checks,
    reviews,
    closingIssues,
    setChecks: (sha, input) => {
      checks.set(sha, { runs: [...(input.runs ?? [])], statuses: [...(input.statuses ?? [])] });
    },
    addReview: (number, review) => {
      if (!pulls.has(number)) throw new Error(`fake github: no pull #${number}`);
      const list = reviews.get(number) ?? [];
      list.push({ user: review.user, state: review.state, submittedAt: clock.nowIso() });
      reviews.set(number, list);
    },
    setClosingIssues: (number, refs) => {
      if (!pulls.has(number)) throw new Error(`fake github: no pull #${number}`);
      closingIssues.set(
        number,
        refs.map((ref) => ({ repo: ref.repo ?? slug, number: ref.number })),
      );
    },
    pushCommit: (number) => {
      const pull = pulls.get(number);
      if (pull === undefined) throw new Error(`fake github: no pull #${number}`);
      pushes += 1;
      pull.headSha = createHash('sha1').update(`${slug}#${number}:push${pushes}`).digest('hex');
      pull.updatedAt = clock.nowIso();
      return pull.headSha;
    },
    resetIssues: () => {
      issues.clear();
    },
    seedIssue,
    seedPull,
    humanUpdatePull: (number, patch) => {
      const pull = pulls.get(number);
      if (pull === undefined) throw new Error(`fake github: no pull #${number}`);
      const now = clock.nowIso();
      if (patch.title !== undefined) pull.title = patch.title;
      if (patch.body !== undefined) pull.body = patch.body;
      if (patch.draft !== undefined) pull.draft = patch.draft;
      if (patch.headRef !== undefined) pull.headRef = patch.headRef;
      if (patch.merged === true && !pull.merged) {
        pull.merged = true;
        pull.state = 'closed';
        pull.mergedAt = now;
        pull.mergeCommitSha = pull.number.toString(16).padStart(40, 'c');
      }
      if (patch.state !== undefined && patch.merged !== true) pull.state = patch.state;
      pull.updatedAt = now;
    },
    hideFromSearch: (number) => {
      hidden.add(number);
    },
    revealInSearch: (number) => {
      hidden.delete(number);
    },
    humanSetState: (number, state) => {
      const issue = issues.get(number);
      if (issue === undefined) throw new Error(`fake github: no issue #${number}`);
      setState(issue, state, null);
      touch(issue);
    },
    humanUpdateIssue: (number, patch) => {
      const issue = issues.get(number);
      if (issue === undefined) throw new Error(`fake github: no issue #${number}`);
      if (patch.title !== undefined) issue.title = patch.title;
      if (patch.labels !== undefined) issue.labels = patch.labels;
      if (patch.body !== undefined) issue.body = patch.body;
      if (patch.assignees !== undefined) issue.assignees = patch.assignees;
      if (patch.author !== undefined) issue.author = patch.author;
      touch(issue);
    },
    setAssignable: (logins) => {
      assignable = logins === null ? null : new Set(logins.map((login) => login.toLowerCase()));
    },
    deleteIssue: (number) => {
      const issue = issues.get(number);
      if (issue === undefined) throw new Error(`fake github: no issue #${number}`);
      issue.gone = 'deleted';
    },
    transferIssue: (number) => {
      const issue = issues.get(number);
      if (issue === undefined) throw new Error(`fake github: no issue #${number}`);
      issue.gone = 'transferred';
    },
    restoreIssue: (number) => {
      const issue = issues.get(number);
      if (issue === undefined) throw new Error(`fake github: no issue #${number}`);
      issue.gone = null;
    },
    setTag: (tag, input) => {
      const contains = new Set(input.contains ?? []);
      if (input.tip !== undefined) contains.add(input.tip);
      tags.set(tag, { tip: input.tip ?? null, contains, diverged: new Set(input.diverged ?? []) });
    },
    crossReference,
    closeByPull: (issueNumber, pullNumber, options = {}) => {
      const pull = pulls.get(pullNumber);
      if (pull === undefined) throw new Error(`fake github: no pull #${pullNumber}`);
      if (options.crossReference !== false) crossReference(issueNumber, pullNumber);
      closeIssue(issueNumber, 'completed', options.viaCommit === false ? null : pull.mergeCommitSha);
    },
    closeWithoutPull: (issueNumber, reason) => closeIssue(issueNumber, reason, null),
  };

  return {
    view,
    path,
    htmlBase,
    hidden,
    findLabel,
    isAssignable: (login: string) => assignable === null || assignable.has(login.toLowerCase()),
    assignableLogins: () => (assignable === null ? null : [...assignable]),
    touch,
    setState,
    seedIssue,
    issueJson,
    pullJson,
    pullAsIssueJson,
    timeline,
    knownCommit,
  };
}

type RepoStore = ReturnType<typeof createRepoStore>;

export function createFakeGithubApi(clock: DateUtility, seed: Partial<FakeGithubSeed> = {}): FakeGithubApi {
  const config = { ...DEFAULT_SEED, ...seed };
  const privateKeyPem =
    config.privateKeyPem ??
    generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
  const publicKey = createPublicKey(createPrivateKey(privateKeyPem));
  const calls: FakeGithubCall[] = [];
  const accountOverrides = new Map<number, string | null>();
  const accountLogin = async (accountId: number): Promise<string | null> => {
    if (accountOverrides.has(accountId)) return accountOverrides.get(accountId) ?? null;
    return (await config.accounts?.loginOf(accountId)) ?? null;
  };
  const accountIdOf = async (login: string): Promise<number> => {
    const lowered = login.toLowerCase();
    for (const [accountId, held] of accountOverrides) {
      if (held?.toLowerCase() === lowered) return accountId;
    }
    return (await config.accounts?.idOf(login)) ?? syntheticAccountId(login);
  };
  const stores = new Map<string, RepoStore>();
  const tokens = new Map<string, { expiresAtMs: number; installationId: string }>();
  const installations = new Map<string, { id: string; installed: boolean }>();
  const deselected = new Set<string>();
  const limitedInstallations = new Map<string, number>();
  const foreignTokenCalls: FakeGithubCall[] = [];
  let installationCounter = Number(config.installationId) - 1;
  const nextInstallationId = (): string => {
    installationCounter += 1;
    return String(installationCounter);
  };
  let tokenCounter = 0;
  let commentCounter = 0;
  let failure: { status: number; times: number; headers: Record<string, string>; match: string | null } | null = null;
  let rateLimit: { n: number; retryAfter: number } | null = null;

  const addStore = (repoOwner: string, repoName: string, labelNames: readonly string[]): RepoStore => {
    const key = `${repoOwner}/${repoName}`.toLowerCase();
    if (stores.has(key)) throw new Error(`fake github: ${repoOwner}/${repoName} is already served`);
    const store = createRepoStore(clock, repoOwner, repoName, labelNames);
    stores.set(key, store);
    const account = repoOwner.toLowerCase();
    if (!installations.has(account)) installations.set(account, { id: nextInstallationId(), installed: true });
    return store;
  };

  const primary = addStore(config.owner, config.repo, config.labels);
  for (const extra of config.repos) {
    const { owner, name } = splitSlug(extra);
    addStore(owner, name, config.labels);
  }

  const storeOf = (c: Context): RepoStore | undefined =>
    stores.get(`${c.req.param('owner')}/${c.req.param('repo')}`.toLowerCase());

  const failWith = (
    status: number,
    options: { times?: number; headers?: Record<string, string>; match?: string } = {},
  ): void => {
    failure = { status, times: options.times ?? 1, headers: options.headers ?? {}, match: options.match ?? null };
  };
  const rateLimitNext = (n: number, retryAfter: number): void => {
    rateLimit = { n, retryAfter };
  };
  let graphqlErrors: { type: string; times: number } | null = null;
  let incompleteSearches = 0;
  const searchIncompleteNext = (n: number): void => {
    incompleteSearches = n;
  };

  const app = new Hono();

  app.get('/__calls', (c) => c.json({ calls }));
  app.post('/__failWith', async (c) => {
    const input = FailInput.parse(await c.req.json());
    failWith(input.status, { times: input.times ?? 1, headers: input.headers ?? {} });
    return c.json({ ok: true });
  });
  app.post('/__rateLimitNext', async (c) => {
    const input = RateLimitInput.parse(await c.req.json());
    rateLimitNext(input.n, input.retryAfter);
    return c.json({ ok: true });
  });
  app.post('/__reset-issues', (c) => {
    primary.view.resetIssues();
    return c.json({ ok: true });
  });

  const install = (target: string): void => {
    const [owner = '', name] = target.toLowerCase().split('/');
    const installation = installations.get(owner);
    if (installation === undefined) throw new Error(`fake github: ${target} is not served`);
    if (name !== undefined) {
      deselected.delete(`${owner}/${name}`);
      return;
    }
    if (!installation.installed) installations.set(owner, { id: nextInstallationId(), installed: true });
  };

  const uninstall = (target: string): void => {
    const [owner = '', name] = target.toLowerCase().split('/');
    const installation = installations.get(owner);
    if (installation === undefined) throw new Error(`fake github: ${target} is not served`);
    if (name !== undefined) {
      deselected.add(`${owner}/${name}`);
      return;
    }
    installation.installed = false;
    for (const [token, held] of tokens) {
      if (held.installationId === installation.id) tokens.delete(token);
    }
  };

  const rateLimitOwner = (owner: string, retryAfter: number | null): void => {
    const installation = installations.get(owner.toLowerCase());
    if (installation === undefined) throw new Error(`fake github: ${owner} is not served`);
    if (retryAfter === null) limitedInstallations.delete(installation.id);
    else limitedInstallations.set(installation.id, retryAfter);
  };

  const targetOf = async (c: Context): Promise<{ owner: string; name: string } | null> => {
    const [, first, owner, name] = c.req.path.split('/');
    if (first === 'repos' && owner !== undefined && name !== undefined) return { owner, name };
    if (c.req.path === '/search/issues') {
      const found = /\brepo:([^\s"/]+)\/([^\s"]+)/.exec(c.req.query('q') ?? '');
      return found === null ? null : { owner: found[1] ?? '', name: found[2] ?? '' };
    }
    if (c.req.path !== '/graphql') return null;
    const body = z.object({ variables: z.object({ owner: z.string(), name: z.string() }) }).safeParse(
      await c.req.raw
        .clone()
        .json()
        .catch(() => null),
    );
    return body.success ? body.data.variables : null;
  };

  app.use('*', async (c, next) => {
    if (c.req.path.startsWith('/__')) return next();
    const url = new URL(c.req.url);
    const call: FakeGithubCall = {
      at: clock.nowMs(),
      method: c.req.method,
      path: url.pathname,
      search: url.search,
      authorization: c.req.header('authorization') ?? null,
      ifNoneMatch: c.req.header('if-none-match') ?? null,
      body: c.req.method === 'GET' ? '' : await c.req.raw.clone().text(),
    };
    calls.push(call);
    const lookup = /^\/repos\/[^/]+\/[^/]+\/installation$/.test(c.req.path);
    const discovery = lookup || c.req.path === '/app';
    if (!discovery && rateLimit !== null && rateLimit.n > 0) {
      rateLimit.n -= 1;
      const retryAfter = rateLimit.retryAfter;
      if (rateLimit.n === 0) rateLimit = null;
      return c.json({ message: 'You have exceeded a secondary rate limit.' }, 429, {
        'retry-after': String(retryAfter),
      });
    }
    if (
      failure !== null &&
      failure.times > 0 &&
      !c.req.path.endsWith('/access_tokens') &&
      (failure.match === null ? !discovery : `${c.req.method} ${c.req.path}`.startsWith(failure.match))
    ) {
      failure.times -= 1;
      const { status, headers } = failure;
      if (failure.times === 0) failure = null;
      return new Response(JSON.stringify({ message: 'injected failure' }), {
        status,
        headers: { 'content-type': 'application/json', ...headers },
      });
    }
    if (discovery || c.req.path.startsWith('/app/')) return next();
    const auth = c.req.header('authorization') ?? '';
    const token = auth.replace(/^(token|Bearer) /, '');
    const held = tokens.get(token);
    if (held === undefined || held.expiresAtMs <= clock.nowMs()) return c.json({ message: 'Bad credentials' }, 401);
    const limited = limitedInstallations.get(held.installationId);
    if (limited !== undefined) {
      return c.json({ message: 'You have exceeded a secondary rate limit.' }, 429, { 'retry-after': String(limited) });
    }
    const target = await targetOf(c);
    if (target === null) return next();
    const owner = target.owner.toLowerCase();
    if (installations.get(owner)?.id !== held.installationId) {
      foreignTokenCalls.push(call);
      return c.json({ message: 'Not Found' }, 404);
    }
    if (deselected.has(`${owner}/${target.name.toLowerCase()}`)) return c.json({ message: 'Not Found' }, 404);
    return next();
  });

  const signedByApp = (c: Context): boolean =>
    verifyJwt(
      (c.req.header('authorization') ?? '').replace(/^Bearer /, ''),
      publicKey,
      config.appId,
      Math.floor(clock.nowMs() / 1_000),
    );
  const badJwt = (c: Context): Response => c.json({ message: 'A JSON web token could not be decoded' }, 401);

  app.get('/app', (c) =>
    signedByApp(c)
      ? c.json({ id: Number(config.appId), slug: 'desk-fake', html_url: 'https://github.com/apps/desk-fake' })
      : badJwt(c),
  );

  app.get('/repos/:owner/:repo/installation', (c) => {
    if (!signedByApp(c)) return badJwt(c);
    const owner = (c.req.param('owner') ?? '').toLowerCase();
    const installation = installations.get(owner);
    const slug = `${owner}/${(c.req.param('repo') ?? '').toLowerCase()}`;
    if (installation?.installed !== true || deselected.has(slug) || !stores.has(slug)) {
      return c.json({ message: 'Not Found' }, 404);
    }
    return c.json({ id: Number(installation.id) });
  });

  app.post(`/app/installations/:id/access_tokens`, (c) => {
    const id = c.req.param('id') ?? '';
    const known = [...installations.values()].some((installation) => installation.installed && installation.id === id);
    if (!known) return c.json({ message: 'Not Found' }, 404);
    if (!signedByApp(c)) return badJwt(c);
    tokenCounter += 1;
    const token = `ghs_fake_${tokenCounter}`;
    tokens.set(token, { expiresAtMs: clock.nowMs() + TOKEN_TTL_MS, installationId: id });
    return c.json({ token, expires_at: clock.now().add({ milliseconds: TOKEN_TTL_MS }).toString() }, 201);
  });

  const withStore = (c: Context, run: (store: RepoStore) => Response | Promise<Response>) => {
    const store = storeOf(c);
    return store === undefined ? c.json({ message: 'Not Found' }, 404) : run(store);
  };

  const withIssue = (c: Context, run: (store: RepoStore, issue: FakeGithubIssue) => Response | Promise<Response>) =>
    withStore(c, (store) => {
      const issue = store.view.issues.get(Number(c.req.param('number')));
      if (issue === undefined) return c.json({ message: 'Not Found' }, 404);
      if (issue.gone === 'deleted') return c.json({ message: 'This issue was deleted' }, 410);
      if (issue.gone === 'transferred') {
        return c.body(null, 301, { location: `https://api.github.com/repositories/1/issues/${issue.number}` });
      }
      return run(store, issue);
    });

  const listPage = (c: Context, store: RepoStore, resource: 'issues' | 'pulls', rows: readonly ListRow[]) => {
    const perPage = Math.max(1, Math.min(Number(c.req.query('per_page') ?? '30') || 30, MAX_LIST_PAGE_SIZE));
    const page = Math.max(1, Number(c.req.query('page') ?? '1') || 1);
    const key = c.req.query('sort') === 'updated' ? 'updatedMs' : 'createdMs';
    const sign = c.req.query('direction') === 'asc' ? 1 : -1;
    const slice = [...rows]
      .sort((a, b) => sign * (a[key] - b[key]) || sign * (a.number - b.number))
      .slice((page - 1) * perPage, page * perPage)
      .map((row) => row.json);
    const etag = `W/"${createHash('sha1').update(JSON.stringify(slice)).digest('hex')}"`;
    const headers: Record<string, string> = { etag };
    if (page * perPage < rows.length) {
      headers.link = `<https://api.github.com${store.path}/${resource}?per_page=${perPage}&page=${page + 1}>; rel="next"`;
    }
    if (c.req.header('if-none-match') === etag) return c.body(null, 304, headers);
    return c.json(slice, 200, headers);
  };

  const listState = (c: Context): 'open' | 'closed' | 'all' | null => {
    const state = c.req.query('state') ?? 'open';
    return state === 'open' || state === 'closed' || state === 'all' ? state : null;
  };

  app.get('/repos/:owner/:repo/labels', (c) =>
    withStore(c, (store) => {
      const labels = store.view.labels;
      const perPage = Math.min(Number(c.req.query('per_page') ?? '30'), config.labelPageSize);
      const page = Number(c.req.query('page') ?? '1');
      const slice = labels.slice((page - 1) * perPage, page * perPage);
      const headers: Record<string, string> = {};
      if (page * perPage < labels.length) {
        headers.link = `<https://api.github.com${store.path}/labels?per_page=${perPage}&page=${page + 1}>; rel="next"`;
      }
      return c.json(slice, 200, headers);
    }),
  );

  app.post('/repos/:owner/:repo/labels', async (c) =>
    withStore(c, async (store) => {
      const input = LabelInput.parse(await c.req.json());
      if (store.findLabel(input.name) !== undefined) {
        return c.json({ message: 'Validation Failed', errors: [{ code: 'already_exists' }] }, 422);
      }
      const label = { name: input.name, color: input.color, description: input.description ?? null };
      store.view.labels.push(label);
      return c.json(label, 201);
    }),
  );

  app.get('/repos/:owner/:repo/issues', (c) =>
    withStore(c, (store) => {
      const state = listState(c);
      const sinceParam = c.req.query('since');
      const sinceMs = sinceParam === undefined ? Number.NEGATIVE_INFINITY : Date.parse(sinceParam);
      if (state === null || Number.isNaN(sinceMs)) return c.json({ message: 'Validation Failed' }, 422);
      const issues: ListRow[] = [...store.view.issues.values()]
        .filter((issue) => issue.gone === null)
        .map((issue) => ({
          number: issue.number,
          createdMs: Date.parse(issue.createdAt),
          updatedMs: Date.parse(issue.updatedAt),
          state: issue.state,
          json: store.issueJson(issue),
        }));
      const pulls: ListRow[] = [...store.view.pulls.values()].map((pull) => ({
        number: pull.number,
        createdMs: Date.parse(pull.createdAt),
        updatedMs: Date.parse(pull.updatedAt),
        state: pull.state,
        json: store.pullAsIssueJson(pull),
      }));
      return listPage(
        c,
        store,
        'issues',
        [...issues, ...pulls].filter((row) => (state === 'all' || row.state === state) && row.updatedMs >= sinceMs),
      );
    }),
  );

  app.post('/repos/:owner/:repo/issues', async (c) =>
    withStore(c, async (store) => {
      const input = IssueInput.parse(await c.req.json());
      const names = input.labels ?? [];
      if (names.some((name) => store.findLabel(name) === undefined)) {
        return c.json({ message: 'Validation Failed' }, 422);
      }
      const issue = store.seedIssue({ title: input.title, body: input.body ?? '', labels: names });
      return c.json(store.issueJson(issue), 201);
    }),
  );

  app.get('/repos/:owner/:repo/issues/:number', (c) =>
    withIssue(c, (store, issue) => {
      const etag = `"issue-${issue.number}-v${issue.version}"`;
      if (c.req.header('if-none-match') === etag) return c.body(null, 304, { etag });
      return c.json(store.issueJson(issue), 200, { etag });
    }),
  );

  app.patch('/repos/:owner/:repo/issues/:number', async (c) =>
    withIssue(c, async (store, issue) => {
      const patch = IssuePatch.parse(await c.req.json());
      if (patch.labels?.some((name) => store.findLabel(name) === undefined)) {
        return c.json({ message: 'Validation Failed' }, 422);
      }
      if (patch.title != null) issue.title = patch.title;
      if (patch.body !== undefined) issue.body = patch.body ?? null;
      if (patch.state != null) store.setState(issue, patch.state, patch.state_reason ?? null);
      if (patch.labels != null) issue.labels = patch.labels;
      store.touch(issue);
      return c.json(store.issueJson(issue));
    }),
  );

  app.post('/repos/:owner/:repo/issues/:number/assignees', async (c) =>
    withIssue(c, async (store, issue) => {
      const input = AssigneesInput.parse(await c.req.json());
      for (const login of input.assignees) {
        const present = issue.assignees.some((existing) => existing.toLowerCase() === login.toLowerCase());
        if (!present && store.isAssignable(login) && issue.assignees.length < MAX_ISSUE_ASSIGNEES) {
          issue.assignees.push(login);
          issue.assigneeIds = { ...issue.assigneeIds, [login.toLowerCase()]: await accountIdOf(login) };
        }
      }
      store.touch(issue);
      return c.json(store.issueJson(issue), 201);
    }),
  );

  app.get('/user/:id', async (c) => {
    const accountId = Number(c.req.param('id'));
    const login = Number.isSafeInteger(accountId) ? await accountLogin(accountId) : null;
    return login === null ? c.json({ message: 'Not Found' }, 404) : c.json({ login, id: accountId, type: 'User' });
  });

  app.get('/repos/:owner/:repo/assignees/:login', (c) =>
    withStore(c, (store) => (store.isAssignable(c.req.param('login')) ? c.body(null, 204) : c.body(null, 404))),
  );

  app.get('/repos/:owner/:repo/assignees', (c) =>
    withStore(c, (store) => {
      const known = store.assignableLogins() ?? [];
      const { slice, headers } = rowsPage(c, store, 'assignees', known);
      return c.json(
        slice.map((login) => ({ login })),
        200,
        headers,
      );
    }),
  );

  app.get('/repos/:owner/:repo/issues/:number/comments', (c) =>
    withIssue(c, (_store, issue) => {
      const since = c.req.query('since');
      const sinceMs = since === undefined ? Number.NEGATIVE_INFINITY : Date.parse(since);
      return c.json(
        issue.comments
          .filter((comment) => comment.createdAtMs >= sinceMs)
          .map((comment) => ({ id: comment.id, body: comment.body })),
      );
    }),
  );

  app.post('/repos/:owner/:repo/issues/:number/comments', async (c) =>
    withIssue(c, async (store, issue) => {
      const input = CommentInput.parse(await c.req.json());
      commentCounter += 1;
      const comment = { id: commentCounter, body: input.body, createdAtMs: clock.nowMs() };
      issue.comments.push(comment);
      issue.updatedAt = clock.nowIso();
      return c.json(
        {
          id: comment.id,
          body: comment.body,
          html_url: `${store.htmlBase}/issues/${issue.number}#issuecomment-${comment.id}`,
        },
        201,
      );
    }),
  );

  app.get('/search/issues', (c) => {
    const query = c.req.query('q') ?? '';
    const label = /label:"?([a-z0-9-]+)"?/.exec(query)?.[1] ?? null;
    const terms =
      label === null ? [...query.matchAll(/"([^"]+)"/g)].map((match) => (match[1] ?? '').toLowerCase()) : [];
    const holds = (body: string | null): boolean => terms.every((term) => (body ?? '').toLowerCase().includes(term));
    const phrase = terms[0] ?? null;
    const store = stores.get(/\brepo:([^\s"]+)/.exec(query)?.[1]?.toLowerCase() ?? '');
    const state = /is:(open|closed)/.exec(query)?.[1] ?? null;
    const wantsPulls = /\bis:pr\b/.test(query);
    const mergedOnly = /\bis:merged\b/.test(query);
    const issueItems =
      (phrase === null && label === null) || store === undefined
        ? []
        : [...store.view.issues.values()]
            .filter((issue) => issue.gone === null)
            .filter((issue) => !store.hidden.has(issue.number))
            .filter((issue) => holds(issue.body))
            .filter((issue) => label === null || issue.labels.includes(label))
            .filter((issue) => state === null || issue.state === state)
            .map(store.issueJson);
    const pullItems =
      phrase === null || store === undefined
        ? []
        : [...store.view.pulls.values()]
            .filter((pull) => !mergedOnly || pull.merged)
            .filter((pull) => holds(pull.body))
            .map(store.pullAsIssueJson);
    const items = wantsPulls ? pullItems : issueItems;
    if (incompleteSearches > 0) {
      incompleteSearches -= 1;
      return c.json({ total_count: 0, incomplete_results: true, items: [] });
    }
    const perPage = Number(c.req.query('per_page') ?? '30');
    const page = Number(c.req.query('page') ?? '1');
    const slice = items.slice((page - 1) * perPage, page * perPage);
    return c.json({ total_count: items.length, incomplete_results: false, items: slice });
  });

  app.get('/repos/:owner/:repo/issues/:number/timeline', (c) =>
    withIssue(c, (store, issue) => c.json(store.view.timelines.get(issue.number) ?? [])),
  );

  app.get('/repos/:owner/:repo/pulls', (c) =>
    withStore(c, (store) => {
      const state = listState(c);
      if (state === null) return c.json({ message: 'Validation Failed' }, 422);
      return listPage(
        c,
        store,
        'pulls',
        [...store.view.pulls.values()]
          .filter((pull) => state === 'all' || pull.state === state)
          .map((pull) => ({
            number: pull.number,
            createdMs: Date.parse(pull.createdAt),
            updatedMs: Date.parse(pull.updatedAt),
            state: pull.state,
            json: store.pullJson(pull),
          })),
      );
    }),
  );

  const withPull = (c: Context, run: (store: RepoStore, pull: FakeGithubPull) => Response) =>
    withStore(c, (store) => {
      const pull = store.view.pulls.get(Number(c.req.param('number')));
      return pull === undefined ? c.json({ message: 'Not Found' }, 404) : run(store, pull);
    });

  app.get('/repos/:owner/:repo/pulls/:number', (c) =>
    withPull(c, (store, pull) => c.json({ ...store.pullJson(pull), merged: pull.merged })),
  );

  app.get('/repos/:owner/:repo/pulls/:number/files', (c) =>
    withPull(c, (store, pull) => {
      const perPage = Number(c.req.query('per_page') ?? '30');
      const page = Number(c.req.query('page') ?? '1');
      const listed = pull.files.slice(0, MAX_PULL_FILES);
      const slice = listed.slice((page - 1) * perPage, page * perPage);
      const headers: Record<string, string> = {};
      if (page * perPage < listed.length) {
        headers.link = `<https://api.github.com${store.path}/pulls/${pull.number}/files?page=${page + 1}>; rel="next"`;
      }
      return c.json(
        slice.map((filename) => ({ filename, status: 'modified' })),
        200,
        headers,
      );
    }),
  );

  const rowsPage = <T>(c: Context, store: RepoStore, resource: string, rows: readonly T[]) => {
    const perPage = Math.max(1, Math.min(Number(c.req.query('per_page') ?? '30') || 30, MAX_LIST_PAGE_SIZE));
    const page = Math.max(1, Number(c.req.query('page') ?? '1') || 1);
    const headers: Record<string, string> = {};
    if (page * perPage < rows.length) {
      headers.link = `<https://api.github.com${store.path}/${resource}?per_page=${perPage}&page=${page + 1}>; rel="next"`;
    }
    return { slice: rows.slice((page - 1) * perPage, page * perPage), headers };
  };

  const combinedState = (statuses: readonly FakeGithubCommitStatus[]): string => {
    if (statuses.some((status) => status.state === 'failure' || status.state === 'error')) return 'failure';
    if (statuses.length === 0 || statuses.some((status) => status.state === 'pending')) return 'pending';
    return 'success';
  };

  app.get('/repos/:owner/:repo/commits/:sha/status', (c) =>
    withStore(c, (store) => {
      const sha = c.req.param('sha');
      const statuses = store.view.checks.get(sha)?.statuses ?? [];
      const { slice, headers } = rowsPage(c, store, `commits/${sha}/status`, statuses);
      return c.json(
        {
          state: combinedState(statuses),
          sha,
          total_count: statuses.length,
          statuses: slice.map((status, index) => ({
            id: index + 1,
            state: status.state,
            context: status.context ?? `ci/status-${index + 1}`,
          })),
        },
        200,
        headers,
      );
    }),
  );

  app.get('/repos/:owner/:repo/commits/:sha/check-runs', (c) =>
    withStore(c, (store) => {
      const sha = c.req.param('sha');
      const runs = store.view.checks.get(sha)?.runs ?? [];
      const { slice, headers } = rowsPage(c, store, `commits/${sha}/check-runs`, runs);
      return c.json(
        {
          total_count: runs.length,
          check_runs: slice.map((run, index) => ({
            id: 5_000 + index,
            name: run.name ?? `check-${index + 1}`,
            head_sha: sha,
            status: run.status,
            conclusion: run.conclusion ?? null,
          })),
        },
        200,
        headers,
      );
    }),
  );

  app.get('/repos/:owner/:repo/pulls/:number/reviews', (c) =>
    withPull(c, (store, pull) => {
      const { slice, headers } = rowsPage(
        c,
        store,
        `pulls/${pull.number}/reviews`,
        store.view.reviews.get(pull.number) ?? [],
      );
      return c.json(
        slice.map((review, index) => ({
          id: 7_000 + index,
          user: review.user === null ? null : { login: review.user },
          state: review.state,
          submitted_at: review.submittedAt,
          commit_id: pull.headSha,
        })),
        200,
        headers,
      );
    }),
  );

  const GraphqlRequest = z.object({
    query: z.string().nonempty(),
    variables: z.object({ owner: z.string().nonempty(), name: z.string().nonempty(), number: z.number().int() }),
  });

  app.post('/graphql', async (c) => {
    const request = GraphqlRequest.safeParse(await c.req.json().catch(() => null));
    if (!request.success || !request.data.query.includes('closingIssuesReferences')) {
      return c.json({ errors: [{ type: 'GRAPHQL_PARSE_FAILED', message: 'Parse error' }] }, 200);
    }
    if (graphqlErrors !== null) {
      const { type } = graphqlErrors;
      graphqlErrors.times -= 1;
      if (graphqlErrors.times <= 0) graphqlErrors = null;
      return c.json({ data: null, errors: [{ type, message: 'injected GraphQL error' }] }, 200);
    }
    const { owner, name, number } = request.data.variables;
    const store = stores.get(`${owner}/${name}`.toLowerCase());
    const pull = store?.view.pulls.get(number);
    if (store === undefined) {
      return c.json({
        data: { repository: null },
        errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }],
      });
    }
    if (pull === undefined) {
      return c.json({
        data: { repository: { pullRequest: null } },
        errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest' }],
      });
    }
    const refs = store.view.closingIssues.get(number) ?? [];
    return c.json({
      data: {
        repository: {
          pullRequest: {
            closingIssuesReferences: {
              nodes: refs.slice(0, 20).map((ref) => ({ number: ref.number, repository: { nameWithOwner: ref.repo } })),
            },
          },
        },
      },
    });
  });

  app.get('/repos/:owner/:repo/compare/:basehead', (c) =>
    withStore(c, (store) => {
      const [base, head, ...rest] = c.req.param('basehead').split('...');
      const tag = head === undefined ? undefined : store.view.tags.get(head);
      if (base === undefined || tag === undefined || rest.length > 0) return c.json({ message: 'Not Found' }, 404);
      if (tag.tip === base) return c.json({ status: 'identical' });
      if (tag.contains.has(base)) return c.json({ status: 'ahead' });
      if (tag.diverged.has(base)) return c.json({ status: 'diverged' });
      return store.knownCommit(base) ? c.json({ status: 'behind' }) : c.json({ message: 'Not Found' }, 404);
    }),
  );

  app.get('/repos/:owner/:repo/commits/:sha/pulls', (c) =>
    withStore(c, (store) =>
      c.json(
        [...store.view.pulls.values()].filter((pull) => pull.mergeCommitSha === c.req.param('sha')).map(store.pullJson),
      ),
    ),
  );

  const repoView = (slug: string): FakeGithubRepo => {
    const store = stores.get(slug.toLowerCase());
    if (store === undefined) throw new Error(`fake github: ${slug} is not served`);
    return store.view;
  };

  return {
    ...primary.view,
    app,
    request: async (url, init) => app.request(url, init),
    setAccount: (accountId, login) => {
      accountOverrides.set(accountId, login);
    },
    calls,
    privateKeyPem,
    tokensIssued: () => tokenCounter,
    failWith,
    rateLimitNext,
    searchIncompleteNext,
    expireTokens: () => tokens.clear(),
    graphqlErrorNext: (type, times = 1) => {
      graphqlErrors = { type, times };
    },
    repo: repoView,
    addRepo: (slug, options = {}) => {
      const { owner, name } = splitSlug(slug);
      return addStore(owner, name, options.labels ?? config.labels).view;
    },
    install,
    uninstall,
    rateLimitOwner,
    installationIdOf: (owner) => installations.get(owner.toLowerCase())?.id ?? null,
    foreignTokenCalls,
  };
}
