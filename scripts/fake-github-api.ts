import { createHash, createPublicKey, generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import { type DateUtility, dateUtility } from '@desk/utilities/date.ts';
import { createScope } from '@pumped-fn/lite';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { FAKE_GITHUB_PERSONAS } from './fake-github-oauth.ts';

export type FakeGithubLabelSeed = { name: string; color: string; description?: string | null };

export type FakeGithubRepoSeed = {
  labels?: readonly FakeGithubLabelSeed[];
  assignable?: readonly string[];
};

export type FakeGithubSeed = FakeGithubRepoSeed & {
  appId: string;
  installationId: string;
  appPublicKeyPem: string;
  repo: string;
  repos?: readonly string[];
  ownersWithoutApp?: readonly string[];
  tokenTtlMs?: number;
  searchIndexDelayMs?: number;
};

export type FakeGithubLabel = {
  id: number;
  node_id: string;
  url: string;
  name: string;
  color: string;
  default: boolean;
  description: string | null;
};

export type FakeGithubUser = { login: string; id: number; type: 'Bot' | 'User' };

export type FakeGithubIssue = {
  id: number;
  node_id: string;
  url: string;
  repository_url: string;
  labels_url: string;
  comments_url: string;
  html_url: string;
  number: number;
  state: 'open' | 'closed';
  state_reason: string | null;
  title: string;
  body: string | null;
  user: FakeGithubUser;
  labels: FakeGithubLabel[];
  assignee: FakeGithubUser | null;
  assignees: FakeGithubUser[];
  locked: boolean;
  comments: number;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  author_association: string;
};

export type FakeGithubComment = {
  id: number;
  node_id: string;
  url: string;
  html_url: string;
  issue_url: string;
  body: string;
  user: FakeGithubUser;
  created_at: string;
  updated_at: string;
  author_association: string;
};

export type FakeGithubPullListItem = {
  id: number;
  node_id: string;
  url: string;
  html_url: string;
  number: number;
  state: 'open' | 'closed';
  draft: boolean;
  title: string;
  body: string | null;
  user: FakeGithubUser;
  head: { ref: string; sha: string };
  base: { ref: string };
  merged_at: string | null;
  merge_commit_sha: string | null;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
};

export type FakeGithubPull = FakeGithubPullListItem & { merged: boolean };

export type FakeGithubTimelineEvent = {
  event: 'closed' | 'reopened' | 'cross-referenced';
  created_at: string;
  commit_id?: string | null;
  state_reason?: string | null;
  source?: { type: 'issue'; issue: { number: number; html_url: string; pull_request: { url: string } } };
};

export type FakeGithubTag = { tag: string; tip: string | null; contains: string[]; diverged: string[] };

export type FakeGithubTagInput = {
  tag: string;
  tip?: string | null;
  contains?: readonly string[];
  diverged?: readonly string[];
};

export type FakeGithubCall = {
  seq: number;
  at: string;
  method: string;
  path: string;
  query: Record<string, string>;
  auth: 'jwt' | 'installation' | 'none' | 'invalid';
  jwtClaims: { iat: number | null; exp: number | null; iss: string | null } | null;
  headers: { accept: string | null; ifNoneMatch: string | null; userAgent: string | null; apiVersion: string | null };
  body: unknown;
  rawBody: string;
  status: number;
};

export type FakeGithubFailOptions = { times?: number; match?: string };
export type FakeGithubRateLimitOptions = {
  retryAfterSeconds?: number;
  resetInSeconds?: number;
  status?: 403 | 429;
  owner?: string;
};
export type FakeGithubIssuePatch = {
  state?: 'open' | 'closed';
  state_reason?: string | null;
  title?: string;
  body?: string | null;
  labels?: readonly string[];
  assignees?: readonly string[];
};

export type FakeGithubPullInput = {
  title: string;
  body?: string | null;
  merged?: boolean;
  state?: 'open' | 'closed';
  draft?: boolean;
  author?: string;
  headRef?: string;
  baseRef?: string;
  mergeCommitSha?: string | null;
  files?: readonly string[];
};

export type FakeGithubPullPatch = {
  title?: string;
  body?: string | null;
  draft?: boolean;
  state?: 'open' | 'closed';
  merged?: boolean;
  push?: boolean;
};

export type FakeGithubCheckRun = { name?: string; status: string; conclusion?: string | null };

export type FakeGithubCommitStatus = { context?: string; state: string };

export type FakeGithubChecks = { runs: FakeGithubCheckRun[]; statuses: FakeGithubCommitStatus[] };

export type FakeGithubReview = { user: string | null; state: string; submittedAtMs: number };

export type FakeGithubClosingRef = { repo: string; number: number };

export type FakeGithubCloseInput = {
  pull?: number | null;
  viaCommit?: boolean;
  crossReference?: boolean;
  stateReason?: 'completed' | 'not_planned' | 'duplicate';
};

export type FakeGithubRepoApi = {
  readonly slug: string;
  resetIssues(): void;
  insertIssue(input: {
    title: string;
    body?: string;
    labels?: readonly string[];
    assignees?: readonly string[];
    state?: 'open' | 'closed';
  }): FakeGithubIssue;
  humanUpdateIssue(number: number, patch: FakeGithubIssuePatch): FakeGithubIssue;
  deleteIssue(number: number): void;
  insertPull(input: FakeGithubPullInput): FakeGithubPull;
  humanUpdatePull(number: number, patch: FakeGithubPullPatch): FakeGithubPull;
  setChecks(
    pull: number,
    input: { runs?: readonly FakeGithubCheckRun[]; statuses?: readonly FakeGithubCommitStatus[] },
  ): FakeGithubChecks;
  addReview(pull: number, input: { user: string | null; state: string }): FakeGithubReview;
  setClosingIssues(pull: number, refs: readonly { repo?: string; number: number }[]): FakeGithubClosingRef[];
  closeIssue(number: number, input?: FakeGithubCloseInput): FakeGithubIssue;
  crossReference(number: number, pull: number): void;
  pulls(): FakeGithubPull[];
  setTag(input: FakeGithubTagInput): FakeGithubTag;
  tags(): FakeGithubTag[];
  timeline(number: number): FakeGithubTimelineEvent[];
  issues(): FakeGithubIssue[];
  comments(number: number): FakeGithubComment[];
  labels(): FakeGithubLabel[];
  setAssignable(logins: readonly string[] | null): void;
  setAccount(accountId: number, login: string | null): void;
};

export type FakeGithubApi = FakeGithubRepoApi & {
  request(url: string, init?: RequestInit): Promise<Response>;
  fetch(request: Request): Promise<Response>;
  readonly calls: FakeGithubCall[];
  failWith(status: number | null, headers?: Record<string, string>, options?: FakeGithubFailOptions): void;
  rateLimitNext(n: number, options?: FakeGithubRateLimitOptions): void;
  resetCalls(): void;
  revokeInstallationTokens(): void;
  repo(slug: string): FakeGithubRepoApi;
  addRepo(slug: string, seed?: FakeGithubRepoSeed): FakeGithubRepoApi;
  install(target: string): void;
  uninstall(target: string): void;
};

export const FAKE_GITHUB_DEFAULT_LABELS: readonly FakeGithubLabelSeed[] = [
  { name: 'bug', color: 'd73a4a', description: "Something isn't working" },
  { name: 'enhancement', color: 'a2eeef', description: 'New feature or request' },
  { name: 'documentation', color: '0075ca', description: 'Improvements or additions to documentation' },
  { name: 'question', color: 'd876e3', description: 'Further information is requested' },
  { name: 'backend', color: '1d76db', description: 'apps/backend' },
  { name: 'frontend', color: '0e8a16', description: 'apps/frontend' },
  { name: 'e2e-failure', color: 'fbca04', description: 'Failing end-to-end run' },
];

export const FAKE_GITHUB_INSTALLATION_TOKEN_PREFIX = 'ghs_fake_';
export const FAKE_GITHUB_APP_BOT: FakeGithubUser = { login: 'open-desk[bot]', id: 900_001, type: 'Bot' };

const DOCS = 'https://docs.github.com/rest';
const WEB = 'https://github.com';
const CORE_LIMIT = 5000;
const SEARCH_LIMIT = 30;
const CREDENTIAL_QUERY_KEY = /token|secret|password|signature|key|code/i;
const MAX_JWT_LIFETIME_S = 600;
const CLOCK_DRIFT_S = 60;
const MAX_PULL_FILES = 3_000;
const MAX_ISSUE_ASSIGNEES = 10;
const AUTO_LABEL_COLOR = 'ededed';
const TOKEN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const PERMISSIONS = {
  issues: 'write',
  contents: 'read',
  metadata: 'read',
  members: 'read',
  pull_requests: 'read',
  checks: 'read',
  statuses: 'read',
};

const REPO_SLUG = /^[^/\s]+\/[^/\s]+$/;
const JwtHeader = z.object({ alg: z.string(), typ: z.string().nullish() });
const JwtClaims = z.object({ iat: z.number().nullish(), exp: z.number().nullish(), iss: z.unknown() });
const LabelName = z
  .union([z.string(), z.object({ name: z.string() })])
  .transform((value) => (typeof value === 'string' ? value : value.name));
const CreateLabelBody = z.object({
  name: z.string().nonempty(),
  color: z
    .string()
    .regex(/^#?[0-9a-fA-F]{6}$/)
    .nullish(),
  description: z.string().max(100).nullish(),
});
const CreateIssueBody = z.object({
  title: z.union([z.string().nonempty(), z.number()]).transform(String),
  body: z.string().nullish(),
  labels: z.array(LabelName).nullish(),
  assignees: z.array(z.string()).nullish(),
});
const StateReason = z.enum(['completed', 'not_planned', 'duplicate', 'reopened']).nullish();
const PatchIssueBody = z.object({
  title: z.union([z.string(), z.number()]).transform(String).nullish(),
  body: z.string().nullish(),
  state: z.enum(['open', 'closed']).nullish(),
  state_reason: StateReason,
  labels: z.array(LabelName).nullish(),
  assignees: z.array(z.string()).nullish(),
});
const CommentBody = z.object({ body: z.string().nonempty() });
const AssigneesBody = z.object({ assignees: z.array(z.string()) });
const FailKnob = z.object({
  status: z.number().int().min(100).max(599).nullable(),
  times: z.number().int().positive().nullish(),
  headers: z.record(z.string(), z.string()).nullish(),
  match: z.string().nullish(),
});
const RateLimitKnob = z.object({
  n: z.number().int().positive(),
  retryAfter: z.number().int().nonnegative().nullish(),
  reset: z.number().int().nonnegative().nullish(),
  status: z.union([z.literal(403), z.literal(429)]).nullish(),
  owner: z.string().nonempty().nullish(),
});
const PullKnob = z.object({
  title: z.string().nonempty(),
  body: z.string().nullish(),
  merged: z.boolean().nullish(),
  state: z.enum(['open', 'closed']).nullish(),
  draft: z.boolean().nullish(),
  author: z.string().nonempty().nullish(),
  head_ref: z.string().nonempty().nullish(),
  base_ref: z.string().nonempty().nullish(),
  merge_commit_sha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .nullish(),
  files: z.array(z.string()).nullish(),
});
const PullPatchKnob = z.object({
  title: z.string().nonempty().nullish(),
  body: z.string().nullish(),
  draft: z.boolean().nullish(),
  state: z.enum(['open', 'closed']).nullish(),
  merged: z.boolean().nullish(),
  push: z.boolean().nullish(),
});
const CheckRunKnob = z.object({
  name: z.string().nonempty().nullish(),
  status: z.string().nonempty(),
  conclusion: z.string().nonempty().nullish(),
});
const CommitStatusKnob = z.object({ context: z.string().nonempty().nullish(), state: z.string().nonempty() });
const ChecksKnob = z.object({
  pull: z.number().int().positive(),
  runs: z.array(CheckRunKnob).nullish(),
  statuses: z.array(CommitStatusKnob).nullish(),
});
const ReviewKnob = z.object({
  pull: z.number().int().positive(),
  user: z.string().nonempty().nullable(),
  state: z.string().nonempty(),
});
const ClosingKnob = z.object({
  pull: z.number().int().positive(),
  issues: z.array(z.union([z.number().int().positive(), z.string().regex(/^[^/\s]+\/[^/\s#]+#\d+$/)])),
});
const GraphqlBody = z.object({
  query: z.string().nonempty(),
  variables: z.object({ owner: z.string().nonempty(), name: z.string().nonempty(), number: z.number().int() }),
});
const CloseKnob = z.object({
  pull: z.number().int().positive().nullish(),
  via_commit: z.boolean().nullish(),
  cross_reference: z.boolean().nullish(),
  state_reason: z.enum(['completed', 'not_planned', 'duplicate']).nullish(),
});
const CrossReferenceKnob = z.object({ pull: z.number().int().positive() });
const SHA = z.string().regex(/^[0-9a-f]{40}$/);
const TagKnob = z.object({
  tag: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
  tip: SHA.nullish(),
  contains: z.array(SHA).nullish(),
  diverged: z.array(SHA).nullish(),
});
const HumanPatchKnob = z.object({
  state: z.enum(['open', 'closed']).nullish(),
  state_reason: StateReason,
  title: z.string().nullish(),
  body: z.string().nullish(),
  labels: z.array(z.string()).nullish(),
  assignees: z.array(z.string()).nullish(),
});
const RepoKnob = z.object({ repo: z.string().regex(REPO_SLUG) });
const InstallationKnob = z.object({ target: z.string().nonempty(), installed: z.boolean() });
const AssignableKnob = z.object({ logins: z.array(z.string()).nullable() });
const AccountKnob = z.object({ id: z.number().int().positive(), login: z.string().nonempty().nullable() });

type StoredLabel = { id: number; name: string; color: string; description: string | null; isDefault: boolean };
type StoredComment = { id: number; body: string; user: FakeGithubUser; createdAtMs: number; updatedAtMs: number };
type StoredTimelineEvent = {
  event: FakeGithubTimelineEvent['event'];
  atMs: number;
  commitId: string | null;
  stateReason: string | null;
  pull: number | null;
};
type StoredTag = { tag: string; tip: string | null; contains: Set<string>; diverged: Set<string> };
type StoredPull = {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  draft: boolean;
  headRef: string;
  headSha: string;
  baseRef: string;
  merged: boolean;
  mergeCommitSha: string | null;
  user: FakeGithubUser;
  files: string[];
  createdAtMs: number;
  updatedAtMs: number;
  mergedAtMs: number | null;
  closedAtMs: number | null;
  searchableAtMs: number;
};
type ListRow = { number: number; createdMs: number; updatedMs: number; state: 'open' | 'closed'; json: unknown };
type StoredIssue = {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  stateReason: string | null;
  labels: string[];
  assignees: string[];
  user: FakeGithubUser;
  comments: StoredComment[];
  createdAtMs: number;
  updatedAtMs: number;
  closedAtMs: number | null;
  searchableAtMs: number;
  deleted: boolean;
  timeline: StoredTimelineEvent[];
};
type Failure = { status: number; headers: Record<string, string>; remaining: number | null; match: string | null };
type RateLimitPlan = {
  remaining: number;
  status: 403 | 429;
  retryAfterSeconds: number | null;
  resetInSeconds: number | null;
  installationId: string | null;
};
type RateResource = 'core' | 'search';
type Bucket = { limit: number; periodMs: number; used: number; windowStartMs: number };
type SearchQuery = {
  repo: string | null;
  kind: 'issue' | 'pr' | null;
  state: 'open' | 'closed' | null;
  merged: boolean;
  labels: string[];
  fields: Set<'title' | 'body' | 'comments'>;
  terms: string[];
};

export function generateFakeGithubAppKey(): { privateKeyPem: string; publicKeyPem: string } {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  return { privateKeyPem: privateKey, publicKeyPem: publicKey };
}

export function normalizePem(value: string): string {
  const unescaped = value.includes('\\n') ? value.replaceAll('\\n', '\n') : value;
  const trimmed = unescaped.trim();
  if (trimmed.startsWith('-----BEGIN')) return `${trimmed}\n`;
  return `${Buffer.from(trimmed, 'base64').toString('utf8').trim()}\n`;
}

export function publicKeyFromPrivatePem(privateKeyPem: string): string {
  return createPublicKey(normalizePem(privateKeyPem)).export({ type: 'spki', format: 'pem' }).toString();
}

function base64UrlJson(segment: string): unknown {
  try {
    return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function wordBounded(haystack: string, term: string): boolean {
  if (term === '') return true;
  return new RegExp(`(^|[^a-z0-9])${escapeRegExp(term)}($|[^a-z0-9])`, 'i').test(haystack);
}

function tokenizeQuery(q: string): string[] {
  return [...q.matchAll(/(\S+?:"[^"]*"|"[^"]*"|\S+)/g)].map((match) => match[1] ?? '');
}

function unquote(value: string): string {
  return value.startsWith('"') && value.endsWith('"') && value.length >= 2 ? value.slice(1, -1) : value;
}

function parseSearch(q: string): SearchQuery {
  const query: SearchQuery = {
    repo: null,
    kind: null,
    state: null,
    merged: false,
    labels: [],
    fields: new Set(),
    terms: [],
  };
  for (const token of tokenizeQuery(q)) {
    const qualifier = /^([a-z]+):(.+)$/.exec(token);
    const key = qualifier?.[1] ?? null;
    const value = unquote(qualifier?.[2] ?? '');
    if (key === 'repo') query.repo = value.toLowerCase();
    else if ((key === 'is' || key === 'type') && (value === 'issue' || value === 'pr')) query.kind = value;
    else if (key === 'is' && value === 'pull-request') query.kind = 'pr';
    else if (key === 'is' && value === 'merged') query.merged = true;
    else if ((key === 'is' || key === 'state') && (value === 'open' || value === 'closed')) query.state = value;
    else if (key === 'label') query.labels.push(value.toLowerCase());
    else if (key === 'in') {
      for (const field of value.split(',')) {
        if (field === 'title' || field === 'body' || field === 'comments') query.fields.add(field);
      }
    } else query.terms.push(unquote(token).toLowerCase());
  }
  if (query.fields.size === 0) {
    query.fields.add('title');
    query.fields.add('body');
    query.fields.add('comments');
  }
  return query;
}

function pageParams(c: Context, defaultPerPage: number): { perPage: number; page: number } {
  const perPage = Math.min(100, Math.max(1, Number(c.req.query('per_page') ?? defaultPerPage) || defaultPerPage));
  const page = Math.max(1, Number(c.req.query('page') ?? 1) || 1);
  return { perPage, page };
}

function linkHeader(origin: string, path: string, perPage: number, page: number, total: number): string | null {
  const last = Math.max(1, Math.ceil(total / perPage));
  const href = (target: number) => `<${origin}${path}?per_page=${perPage}&page=${target}>`;
  const parts: string[] = [];
  if (page > 1) parts.push(`${href(page - 1)}; rel="prev"`, `${href(1)}; rel="first"`);
  if (page < last) parts.push(`${href(page + 1)}; rel="next"`, `${href(last)}; rel="last"`);
  return parts.length === 0 ? null : parts.join(', ');
}

export function createFakeGithubApi(clock: DateUtility, seed: FakeGithubSeed): FakeGithubApi {
  const tokenTtlMs = seed.tokenTtlMs ?? 3_600_000;
  const searchIndexDelayMs = seed.searchIndexDelayMs ?? 0;
  const publicKey = createPublicKey(normalizePem(seed.appPublicKeyPem));
  const tokens = new Map<string, { expiresAtMs: number; installationId: string }>();
  const installations = new Map<string, { id: string; installed: boolean }>();
  const deselected = new Set<string>();
  let installationsMade = 0;
  const nextInstallationId = (): string => {
    const id = String(Number(seed.installationId) + installationsMade);
    installationsMade += 1;
    return id;
  };
  const calls: FakeGithubCall[] = [];
  const users = new Map<string, FakeGithubUser>(
    FAKE_GITHUB_PERSONAS.map((persona) => [persona.login, { login: persona.login, id: persona.id, type: 'User' }]),
  );
  const deletedAccounts = new Set<number>();
  let nextLabelId = 7_000_001;
  let nextIssueId = 3_000_000_001;
  let nextCommentId = 2_500_000_001;
  let nextUserId = 900_100;
  let seq = 0;
  const bucketsByScope = new Map<string, Record<RateResource, Bucket>>();
  const bucketsOf = (scope: string): Record<RateResource, Bucket> => {
    let buckets = bucketsByScope.get(scope);
    if (buckets === undefined) {
      buckets = {
        core: { limit: CORE_LIMIT, periodMs: 3_600_000, used: 0, windowStartMs: 0 },
        search: { limit: SEARCH_LIMIT, periodMs: 60_000, used: 0, windowStartMs: 0 },
      };
      bucketsByScope.set(scope, buckets);
    }
    return buckets;
  };
  let failure: Failure | null = null;
  let rateLimit: RateLimitPlan | null = null;

  const iso = (ms: number): string => clock.fromEpochNs(BigInt(Math.floor(ms / 1000)) * 1_000_000_000n).toString();
  const rolled = (scope: string, resource: RateResource): Bucket => {
    const bucket = bucketsOf(scope)[resource];
    const now = clock.nowMs();
    if (now >= bucket.windowStartMs + bucket.periodMs) {
      bucket.windowStartMs = Math.floor(now / bucket.periodMs) * bucket.periodMs;
      bucket.used = 0;
    }
    return bucket;
  };
  const rateHeadersFor = (scope: string, resource: RateResource): Record<string, string> => {
    const bucket = bucketsOf(scope)[resource];
    return {
      'x-ratelimit-limit': String(bucket.limit),
      'x-ratelimit-remaining': String(Math.max(0, bucket.limit - bucket.used)),
      'x-ratelimit-used': String(bucket.used),
      'x-ratelimit-reset': String(Math.floor((bucket.windowStartMs + bucket.periodMs) / 1000)),
      'x-ratelimit-resource': resource,
      'x-github-api-version-selected': '2022-11-28',
    };
  };

  const setAccount = (accountId: number, login: string | null): void => {
    for (const [held, user] of users) {
      if (user.id === accountId) users.delete(held);
    }
    if (login === null) {
      deletedAccounts.add(accountId);
      return;
    }
    deletedAccounts.delete(accountId);
    users.set(login, { login, id: accountId, type: 'User' });
  };

  const userOf = (login: string): FakeGithubUser => {
    const known = users.get(login);
    if (known !== undefined) return known;
    const created: FakeGithubUser = { login, id: nextUserId++, type: 'User' };
    users.set(login, created);
    return created;
  };

  const message = (c: Context, status: 400 | 401 | 404 | 410 | 422, text: string, extra: object = {}) =>
    c.json({ message: text, documentation_url: DOCS, status: String(status), ...extra }, status);

  const validation = (c: Context, resource: string, code: string, field: string) =>
    message(c, 422, 'Validation Failed', { errors: [{ resource, code, field }] });

  const readJson = async (c: Context): Promise<unknown> => {
    const text = await c.req.text();
    if (text.trim() === '') return {};
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  };

  const classifyAuth = (header: string | null): Pick<FakeGithubCall, 'auth' | 'jwtClaims'> => {
    const credential = /^(?:Bearer|token)\s+(\S+)$/i.exec(header ?? '')?.[1] ?? null;
    if (credential === null) return { auth: header === null ? 'none' : 'invalid', jwtClaims: null };
    if (credential.startsWith(FAKE_GITHUB_INSTALLATION_TOKEN_PREFIX)) {
      const expiresAt = tokens.get(credential)?.expiresAtMs;
      return {
        auth: expiresAt !== undefined && expiresAt > clock.nowMs() ? 'installation' : 'invalid',
        jwtClaims: null,
      };
    }
    const parts = credential.split('.');
    if (parts.length !== 3) return { auth: 'invalid', jwtClaims: null };
    const claims = JwtClaims.safeParse(base64UrlJson(parts[1] ?? ''));
    const jwtClaims = claims.success
      ? {
          iat: claims.data.iat ?? null,
          exp: claims.data.exp ?? null,
          iss: claims.data.iss === undefined || claims.data.iss === null ? null : String(claims.data.iss),
        }
      : null;
    return { auth: 'jwt', jwtClaims };
  };

  const jwtProblem = (header: string | null): string | null => {
    const credential = /^Bearer\s+(\S+)$/i.exec(header ?? '')?.[1] ?? null;
    if (credential === null) return 'A JSON web token could not be decoded';
    const segments = credential.split('.');
    if (segments.length !== 3) return 'A JSON web token could not be decoded';
    const [rawHeader = '', rawClaims = '', rawSignature = ''] = segments;
    const jwtHeader = JwtHeader.safeParse(base64UrlJson(rawHeader));
    const claims = JwtClaims.safeParse(base64UrlJson(rawClaims));
    if (!jwtHeader.success || !claims.success || rawSignature === '') return 'A JSON web token could not be decoded';
    if (jwtHeader.data.alg !== 'RS256') return 'A JSON web token could not be decoded';
    const signed = verify(
      'sha256',
      Buffer.from(`${rawHeader}.${rawClaims}`),
      publicKey,
      Buffer.from(rawSignature, 'base64url'),
    );
    if (!signed) return 'A JSON web token could not be decoded';
    const nowSeconds = Math.floor(clock.nowMs() / 1000);
    const { iat, exp, iss } = claims.data;
    if (typeof iat !== 'number' || iat > nowSeconds + CLOCK_DRIFT_S) {
      return "'Issued at' claim ('iat') must be an Integer representing the time that the assertion was issued.";
    }
    if (typeof exp !== 'number' || exp <= nowSeconds) {
      return "'Expiration time' claim ('exp') must be a numeric value representing the future time at which the assertion expires.";
    }
    if (exp > nowSeconds + MAX_JWT_LIFETIME_S) {
      return "'Expiration time' claim ('exp') is too far in the future.";
    }
    if (String(iss) !== seed.appId) return 'Integration not found';
    return null;
  };

  const requireInstallation = (c: Context): Response | null => {
    const header = c.req.header('authorization') ?? null;
    if (header === null) return message(c, 401, 'Requires authentication');
    if (classifyAuth(header).auth !== 'installation') return message(c, 401, 'Bad credentials');
    return null;
  };

  const installationOfToken = (header: string | null): string | null =>
    tokens.get(/^(?:Bearer|token)\s+(\S+)$/i.exec(header ?? '')?.[1] ?? '')?.installationId ?? null;

  const reaches = (c: Context, owner: string, name: string): boolean => {
    const installation = installations.get(owner.toLowerCase());
    const held = installationOfToken(c.req.header('authorization') ?? null);
    return installation?.id === held && !deselected.has(`${owner}/${name}`.toLowerCase());
  };

  const issueNumber = (c: Context): number => Number(c.req.param('number'));

  function createRepoFake(slug: string, repoSeed: FakeGithubRepoSeed) {
    const labels: StoredLabel[] = [];
    let issues: StoredIssue[] = [];
    let pulls: StoredPull[] = [];
    let tags: StoredTag[] = [];
    let checksBySha = new Map<string, FakeGithubChecks>();
    let reviewsByPull = new Map<number, FakeGithubReview[]>();
    let closingByPull = new Map<number, FakeGithubClosingRef[]>();
    let pushCount = 0;
    let nextIssueNumber = 1;
    let assignable: Set<string> | null =
      repoSeed.assignable === undefined ? null : new Set(repoSeed.assignable.map((login) => login.toLowerCase()));
    const canBeAssigned = (login: string): boolean => assignable === null || assignable.has(login.toLowerCase());
    const routes = new Hono();
    const api = (origin: string) => `${origin}/repos/${slug}`;

    const addLabel = (input: FakeGithubLabelSeed, isDefault: boolean): StoredLabel => {
      const label: StoredLabel = {
        id: nextLabelId++,
        name: input.name,
        color: input.color.replace(/^#/, '').toLowerCase(),
        description: input.description ?? null,
        isDefault,
      };
      labels.push(label);
      return label;
    };
    for (const label of repoSeed.labels ?? FAKE_GITHUB_DEFAULT_LABELS) addLabel(label, false);

    const findLabel = (name: string): StoredLabel | undefined =>
      labels.find((label) => label.name.toLowerCase() === name.toLowerCase());
    const ensureLabels = (names: readonly string[]): string[] => {
      const resolved: string[] = [];
      for (const name of names) {
        const label = findLabel(name) ?? addLabel({ name, color: AUTO_LABEL_COLOR, description: null }, false);
        if (!resolved.includes(label.name)) resolved.push(label.name);
      }
      return resolved;
    };

    const renderLabel = (origin: string, label: StoredLabel): FakeGithubLabel => ({
      id: label.id,
      node_id: `LA_fake${label.id}`,
      url: `${api(origin)}/labels/${encodeURIComponent(label.name)}`,
      name: label.name,
      color: label.color,
      default: label.isDefault,
      description: label.description,
    });

    const renderIssue = (origin: string, issue: StoredIssue): FakeGithubIssue => ({
      id: issue.id,
      node_id: `I_fake${issue.id}`,
      url: `${api(origin)}/issues/${issue.number}`,
      repository_url: api(origin),
      labels_url: `${api(origin)}/issues/${issue.number}/labels{/name}`,
      comments_url: `${api(origin)}/issues/${issue.number}/comments`,
      html_url: `${WEB}/${slug}/issues/${issue.number}`,
      number: issue.number,
      state: issue.state,
      state_reason: issue.stateReason,
      title: issue.title,
      body: issue.body,
      user: issue.user,
      labels: issue.labels.flatMap((name) => {
        const label = findLabel(name);
        return label === undefined ? [] : [renderLabel(origin, label)];
      }),
      assignee: issue.assignees[0] === undefined ? null : userOf(issue.assignees[0]),
      assignees: issue.assignees.map(userOf),
      locked: false,
      comments: issue.comments.length,
      created_at: iso(issue.createdAtMs),
      updated_at: iso(issue.updatedAtMs),
      closed_at: issue.closedAtMs === null ? null : iso(issue.closedAtMs),
      author_association: 'NONE',
    });

    const renderComment = (origin: string, issue: StoredIssue, comment: StoredComment): FakeGithubComment => ({
      id: comment.id,
      node_id: `IC_fake${comment.id}`,
      url: `${api(origin)}/issues/comments/${comment.id}`,
      html_url: `${WEB}/${slug}/issues/${issue.number}#issuecomment-${comment.id}`,
      issue_url: `${api(origin)}/issues/${issue.number}`,
      body: comment.body,
      user: comment.user,
      created_at: iso(comment.createdAtMs),
      updated_at: iso(comment.updatedAtMs),
      author_association: 'NONE',
    });

    const renderPullListItem = (origin: string, pull: StoredPull): FakeGithubPullListItem => ({
      id: pull.id,
      node_id: `PR_fake${pull.id}`,
      url: `${api(origin)}/pulls/${pull.number}`,
      html_url: `${WEB}/${slug}/pull/${pull.number}`,
      number: pull.number,
      state: pull.state,
      draft: pull.draft,
      title: pull.title,
      body: pull.body,
      user: pull.user,
      head: { ref: pull.headRef, sha: pull.headSha },
      base: { ref: pull.baseRef },
      merged_at: pull.mergedAtMs === null ? null : iso(pull.mergedAtMs),
      merge_commit_sha: pull.mergeCommitSha,
      created_at: iso(pull.createdAtMs),
      updated_at: iso(pull.updatedAtMs),
      closed_at: pull.closedAtMs === null ? null : iso(pull.closedAtMs),
    });

    const renderPull = (origin: string, pull: StoredPull): FakeGithubPull => ({
      ...renderPullListItem(origin, pull),
      merged: pull.merged,
    });

    const renderPullAsIssue = (origin: string, pull: StoredPull) => {
      const rendered = renderPull(origin, pull);
      return {
        id: rendered.id,
        node_id: rendered.node_id,
        url: `${api(origin)}/issues/${pull.number}`,
        repository_url: api(origin),
        labels_url: `${api(origin)}/issues/${pull.number}/labels{/name}`,
        comments_url: `${api(origin)}/issues/${pull.number}/comments`,
        html_url: rendered.html_url,
        number: pull.number,
        state: rendered.state,
        state_reason: null,
        title: pull.title,
        body: pull.body,
        user: pull.user,
        labels: [],
        assignee: null,
        assignees: [],
        locked: false,
        comments: 0,
        created_at: rendered.created_at,
        updated_at: rendered.updated_at,
        closed_at: rendered.closed_at,
        author_association: 'NONE',
        pull_request: {
          url: rendered.url,
          html_url: rendered.html_url,
          diff_url: `${rendered.html_url}.diff`,
          patch_url: `${rendered.html_url}.patch`,
          merged_at: rendered.merged_at,
        },
        score: 1,
      };
    };

    const renderTimelineEvent = (origin: string, event: StoredTimelineEvent): FakeGithubTimelineEvent => {
      const created_at = iso(event.atMs);
      if (event.event === 'cross-referenced' && event.pull !== null) {
        const html_url = `${WEB}/${slug}/pull/${event.pull}`;
        return {
          event: 'cross-referenced',
          created_at,
          source: {
            type: 'issue',
            issue: { number: event.pull, html_url, pull_request: { url: `${api(origin)}/pulls/${event.pull}` } },
          },
        };
      }
      return { event: event.event, created_at, commit_id: event.commitId, state_reason: event.stateReason };
    };

    const storeIssue = (input: {
      title: string;
      body: string | null;
      labels: readonly string[];
      assignees: readonly string[];
      state: 'open' | 'closed';
      user: FakeGithubUser;
    }): StoredIssue => {
      const now = clock.nowMs();
      const issue: StoredIssue = {
        id: nextIssueId++,
        number: nextIssueNumber++,
        title: input.title,
        body: input.body,
        state: input.state,
        stateReason: input.state === 'closed' ? 'completed' : null,
        labels: ensureLabels(input.labels),
        assignees: [...input.assignees],
        user: input.user,
        comments: [],
        createdAtMs: now,
        updatedAtMs: now,
        closedAtMs: input.state === 'closed' ? now : null,
        searchableAtMs: now + searchIndexDelayMs,
        deleted: false,
        timeline:
          input.state === 'closed'
            ? [{ event: 'closed', atMs: now, commitId: null, stateReason: 'completed', pull: null }]
            : [],
      };
      issues.push(issue);
      return issue;
    };

    const applyPatch = (
      issue: StoredIssue,
      patch: FakeGithubIssuePatch,
      options: { commitId?: string | null } = {},
    ) => {
      const now = clock.nowMs();
      if (patch.title !== undefined) issue.title = patch.title;
      if (patch.body !== undefined) issue.body = patch.body;
      if (patch.labels !== undefined) issue.labels = ensureLabels(patch.labels);
      if (patch.assignees !== undefined) issue.assignees = [...patch.assignees];
      if (patch.state !== undefined && patch.state !== issue.state) {
        issue.state = patch.state;
        issue.closedAtMs = patch.state === 'closed' ? now : null;
        issue.stateReason = patch.state_reason ?? (patch.state === 'closed' ? 'completed' : 'reopened');
        issue.timeline.push({
          event: patch.state === 'closed' ? 'closed' : 'reopened',
          atMs: now,
          commitId: patch.state === 'closed' ? (options.commitId ?? null) : null,
          stateReason: issue.stateReason,
          pull: null,
        });
      }
      issue.updatedAtMs = now;
    };

    const storePull = (input: FakeGithubPullInput): StoredPull => {
      const now = clock.nowMs();
      const number = nextIssueNumber++;
      const merged = input.merged ?? true;
      const state = merged ? 'closed' : (input.state ?? 'open');
      const pull: StoredPull = {
        id: nextIssueId++,
        number,
        title: input.title,
        body: input.body ?? null,
        state,
        draft: input.draft ?? false,
        headRef: input.headRef ?? `branch-${number}`,
        headSha: createHash('sha1').update(`${slug}#${number}:head`).digest('hex'),
        baseRef: input.baseRef ?? 'main',
        merged,
        mergeCommitSha: merged
          ? (input.mergeCommitSha ?? createHash('sha1').update(`${slug}#${number}`).digest('hex'))
          : null,
        user: input.author === undefined ? FAKE_GITHUB_APP_BOT : userOf(input.author),
        files: [...(input.files ?? [])],
        createdAtMs: now,
        updatedAtMs: now,
        mergedAtMs: merged ? now : null,
        closedAtMs: state === 'closed' ? now : null,
        searchableAtMs: now + searchIndexDelayMs,
      };
      pulls.push(pull);
      return pull;
    };

    const findPull = (number: number): StoredPull | undefined => pulls.find((pull) => pull.number === number);

    const patchPull = (pull: StoredPull, patch: FakeGithubPullPatch): void => {
      const now = clock.nowMs();
      if (patch.title !== undefined) pull.title = patch.title;
      if (patch.body !== undefined) pull.body = patch.body;
      if (patch.draft !== undefined) pull.draft = patch.draft;
      if (patch.push === true) {
        pushCount += 1;
        pull.headSha = createHash('sha1').update(`${slug}#${pull.number}:push${pushCount}`).digest('hex');
      }
      if (patch.merged === true && !pull.merged) {
        pull.merged = true;
        pull.state = 'closed';
        pull.mergedAtMs = now;
        pull.closedAtMs = now;
        pull.mergeCommitSha = createHash('sha1').update(`${slug}#${pull.number}`).digest('hex');
      } else if (patch.state !== undefined && patch.state !== pull.state) {
        pull.state = patch.state;
        pull.closedAtMs = patch.state === 'closed' ? now : null;
      }
      pull.updatedAtMs = now;
    };

    const renderTag = (tag: StoredTag): FakeGithubTag => ({
      tag: tag.tag,
      tip: tag.tip,
      contains: [...tag.contains],
      diverged: [...tag.diverged],
    });

    const storeTag = (input: FakeGithubTagInput): StoredTag => {
      const stored: StoredTag = {
        tag: input.tag,
        tip: input.tip ?? null,
        contains: new Set(input.contains ?? []),
        diverged: new Set(input.diverged ?? []),
      };
      if (stored.tip !== null) stored.contains.add(stored.tip);
      tags = [...tags.filter((existing) => existing.tag !== input.tag), stored];
      return stored;
    };

    const knownCommit = (sha: string): boolean =>
      pulls.some((pull) => pull.mergeCommitSha === sha) ||
      tags.some((tag) => tag.contains.has(sha) || tag.diverged.has(sha) || tag.tip === sha);

    const relationOf = (base: string, head: string): 'ahead' | 'behind' | 'identical' | 'diverged' | null => {
      const tag = tags.find((candidate) => candidate.tag === head);
      if (tag === undefined) return null;
      if (tag.tip === base) return 'identical';
      if (tag.contains.has(base)) return 'ahead';
      if (tag.diverged.has(base)) return 'diverged';
      return knownCommit(base) ? 'behind' : null;
    };

    const crossReference = (issue: StoredIssue, pull: StoredPull): void => {
      issue.timeline.push({
        event: 'cross-referenced',
        atMs: clock.nowMs(),
        commitId: null,
        stateReason: null,
        pull: pull.number,
      });
      issue.updatedAtMs = clock.nowMs();
    };

    const closeIssue = (issue: StoredIssue, input: FakeGithubCloseInput): void => {
      const pull = input.pull === null || input.pull === undefined ? null : findPull(input.pull);
      if (input.pull !== null && input.pull !== undefined && pull === undefined) {
        throw new Error(`fake GitHub API: no pull request #${input.pull}`);
      }
      if (pull !== null && pull !== undefined && input.crossReference !== false) crossReference(issue, pull);
      applyPatch(
        issue,
        { state: 'closed', state_reason: input.stateReason ?? 'completed' },
        { commitId: pull !== null && pull !== undefined && input.viaCommit !== false ? pull.mergeCommitSha : null },
      );
    };

    const storeChecks = (
      pull: StoredPull,
      input: { runs?: readonly FakeGithubCheckRun[]; statuses?: readonly FakeGithubCommitStatus[] },
    ): FakeGithubChecks => {
      const stored: FakeGithubChecks = { runs: [...(input.runs ?? [])], statuses: [...(input.statuses ?? [])] };
      checksBySha.set(pull.headSha, stored);
      return stored;
    };

    const storeReview = (pull: StoredPull, input: { user: string | null; state: string }): FakeGithubReview => {
      const review: FakeGithubReview = { user: input.user, state: input.state, submittedAtMs: clock.nowMs() };
      reviewsByPull.set(pull.number, [...(reviewsByPull.get(pull.number) ?? []), review]);
      return review;
    };

    const storeClosing = (
      pull: StoredPull,
      refs: readonly { repo?: string; number: number }[],
    ): FakeGithubClosingRef[] => {
      const stored = refs.map((ref) => ({ repo: ref.repo ?? slug, number: ref.number }));
      closingByPull.set(pull.number, stored);
      return stored;
    };

    const combinedState = (statuses: readonly FakeGithubCommitStatus[]): string => {
      if (statuses.some((status) => status.state === 'failure' || status.state === 'error')) return 'failure';
      if (statuses.length === 0 || statuses.some((status) => status.state === 'pending')) return 'pending';
      return 'success';
    };

    const findIssue = (number: number): StoredIssue | undefined => issues.find((issue) => issue.number === number);

    routes.post('/__issues/:number', async (c) => {
      const knob = HumanPatchKnob.safeParse(await readJson(c));
      const issue = findIssue(issueNumber(c));
      if (!knob.success) return c.json({ error: 'invalid_knob' }, 400);
      if (issue === undefined || issue.deleted) return c.json({ error: 'issue_not_found' }, 404);
      applyPatch(issue, {
        ...(knob.data.state ? { state: knob.data.state } : {}),
        ...(knob.data.state_reason === undefined ? {} : { state_reason: knob.data.state_reason }),
        ...(knob.data.title ? { title: knob.data.title } : {}),
        ...(knob.data.body === undefined ? {} : { body: knob.data.body }),
        ...(knob.data.labels ? { labels: knob.data.labels } : {}),
        ...(knob.data.assignees ? { assignees: knob.data.assignees } : {}),
      });
      return c.json(renderIssue(new URL(c.req.url).origin, issue));
    });
    routes.post('/__pulls', async (c) => {
      const knob = PullKnob.safeParse(await readJson(c));
      if (!knob.success) return c.json({ error: 'invalid_knob' }, 400);
      const pull = storePull({
        title: knob.data.title,
        ...(knob.data.body === undefined ? {} : { body: knob.data.body }),
        ...(knob.data.merged === null || knob.data.merged === undefined ? {} : { merged: knob.data.merged }),
        ...(knob.data.state === null || knob.data.state === undefined ? {} : { state: knob.data.state }),
        ...(knob.data.draft === null || knob.data.draft === undefined ? {} : { draft: knob.data.draft }),
        ...(knob.data.author === null || knob.data.author === undefined ? {} : { author: knob.data.author }),
        ...(knob.data.head_ref === null || knob.data.head_ref === undefined ? {} : { headRef: knob.data.head_ref }),
        ...(knob.data.base_ref === null || knob.data.base_ref === undefined ? {} : { baseRef: knob.data.base_ref }),
        ...(knob.data.merge_commit_sha === null || knob.data.merge_commit_sha === undefined
          ? {}
          : { mergeCommitSha: knob.data.merge_commit_sha }),
        ...(knob.data.files === null || knob.data.files === undefined ? {} : { files: knob.data.files }),
      });
      return c.json(renderPull(new URL(c.req.url).origin, pull), 201);
    });
    routes.post('/__pulls/:number', async (c) => {
      const knob = PullPatchKnob.safeParse(await readJson(c));
      if (!knob.success) return c.json({ error: 'invalid_knob' }, 400);
      const pull = findPull(Number(c.req.param('number')));
      if (pull === undefined) return c.json({ error: 'pull_not_found' }, 404);
      patchPull(pull, {
        ...(knob.data.push === null || knob.data.push === undefined ? {} : { push: knob.data.push }),
        ...(knob.data.title === null || knob.data.title === undefined ? {} : { title: knob.data.title }),
        ...(knob.data.body === undefined ? {} : { body: knob.data.body }),
        ...(knob.data.draft === null || knob.data.draft === undefined ? {} : { draft: knob.data.draft }),
        ...(knob.data.state === null || knob.data.state === undefined ? {} : { state: knob.data.state }),
        ...(knob.data.merged === null || knob.data.merged === undefined ? {} : { merged: knob.data.merged }),
      });
      return c.json(renderPull(new URL(c.req.url).origin, pull));
    });
    routes.post('/__issues/:number/close', async (c) => {
      const knob = CloseKnob.safeParse(await readJson(c));
      const issue = findIssue(issueNumber(c));
      if (!knob.success) return c.json({ error: 'invalid_knob' }, 400);
      if (issue === undefined || issue.deleted) return c.json({ error: 'issue_not_found' }, 404);
      if (knob.data.pull !== null && knob.data.pull !== undefined && findPull(knob.data.pull) === undefined) {
        return c.json({ error: 'pull_not_found' }, 404);
      }
      closeIssue(issue, {
        ...(knob.data.pull === null || knob.data.pull === undefined ? {} : { pull: knob.data.pull }),
        ...(knob.data.via_commit === null || knob.data.via_commit === undefined
          ? {}
          : { viaCommit: knob.data.via_commit }),
        ...(knob.data.cross_reference === null || knob.data.cross_reference === undefined
          ? {}
          : { crossReference: knob.data.cross_reference }),
        ...(knob.data.state_reason === null || knob.data.state_reason === undefined
          ? {}
          : { stateReason: knob.data.state_reason }),
      });
      return c.json(renderIssue(new URL(c.req.url).origin, issue));
    });
    routes.post('/__issues/:number/cross-references', async (c) => {
      const knob = CrossReferenceKnob.safeParse(await readJson(c));
      const issue = findIssue(issueNumber(c));
      if (!knob.success) return c.json({ error: 'invalid_knob' }, 400);
      if (issue === undefined || issue.deleted) return c.json({ error: 'issue_not_found' }, 404);
      const pull = findPull(knob.data.pull);
      if (pull === undefined) return c.json({ error: 'pull_not_found' }, 404);
      crossReference(issue, pull);
      return c.json({ ok: true });
    });
    routes.post('/__checks', async (c) => {
      const knob = ChecksKnob.safeParse(await readJson(c));
      if (!knob.success) return c.json({ error: 'invalid_knob' }, 400);
      const pull = findPull(knob.data.pull);
      if (pull === undefined) return c.json({ error: 'pull_not_found' }, 404);
      const stored = storeChecks(pull, {
        runs: (knob.data.runs ?? []).map((run) => ({
          ...(run.name === null || run.name === undefined ? {} : { name: run.name }),
          status: run.status,
          conclusion: run.conclusion ?? null,
        })),
        statuses: (knob.data.statuses ?? []).map((status) => ({
          ...(status.context === null || status.context === undefined ? {} : { context: status.context }),
          state: status.state,
        })),
      });
      return c.json({ sha: pull.headSha, runs: stored.runs.length, statuses: stored.statuses.length }, 201);
    });
    routes.post('/__reviews', async (c) => {
      const knob = ReviewKnob.safeParse(await readJson(c));
      if (!knob.success) return c.json({ error: 'invalid_knob' }, 400);
      const pull = findPull(knob.data.pull);
      if (pull === undefined) return c.json({ error: 'pull_not_found' }, 404);
      const review = storeReview(pull, { user: knob.data.user, state: knob.data.state });
      return c.json({ user: review.user, state: review.state }, 201);
    });
    routes.post('/__closing', async (c) => {
      const knob = ClosingKnob.safeParse(await readJson(c));
      if (!knob.success) return c.json({ error: 'invalid_knob' }, 400);
      const pull = findPull(knob.data.pull);
      if (pull === undefined) return c.json({ error: 'pull_not_found' }, 404);
      const refs = storeClosing(
        pull,
        knob.data.issues.map((issue) => {
          if (typeof issue === 'number') return { number: issue };
          const [issueRepo = '', issueNumber = ''] = issue.split('#');
          return { repo: issueRepo, number: Number(issueNumber) };
        }),
      );
      return c.json({ issues: refs }, 201);
    });
    routes.post('/__tags', async (c) => {
      const knob = TagKnob.safeParse(await readJson(c));
      if (!knob.success) return c.json({ error: 'invalid_knob' }, 400);
      return c.json(
        renderTag(
          storeTag({
            tag: knob.data.tag,
            ...(knob.data.tip === null || knob.data.tip === undefined ? {} : { tip: knob.data.tip }),
            ...(knob.data.contains === null || knob.data.contains === undefined
              ? {}
              : { contains: knob.data.contains }),
            ...(knob.data.diverged === null || knob.data.diverged === undefined
              ? {}
              : { diverged: knob.data.diverged }),
          }),
        ),
        201,
      );
    });
    routes.post('/__assignable', async (c) => {
      const knob = AssignableKnob.safeParse(await readJson(c));
      if (!knob.success) return c.json({ error: 'invalid_knob' }, 400);
      assignable = knob.data.logins === null ? null : new Set(knob.data.logins.map((login) => login.toLowerCase()));
      return c.json({ assignable: knob.data.logins });
    });
    routes.get('/__state', (c) => {
      const origin = new URL(c.req.url).origin;
      return c.json({
        labels: labels.map((label) => renderLabel(origin, label)),
        issues: issues
          .filter((issue) => !issue.deleted)
          .map((issue) => ({
            ...renderIssue(origin, issue),
            comment_bodies: issue.comments.map((comment) => comment.body),
            timeline: issue.timeline.map((event) => renderTimelineEvent(origin, event)),
          })),
        pulls: pulls.map((pull) => renderPull(origin, pull)),
        tags: tags.map(renderTag),
      });
    });

    routes.get('/repos/:owner/:repo/labels', (c) => {
      const origin = new URL(c.req.url).origin;
      const { perPage, page } = pageParams(c, 30);
      const slice = labels.slice((page - 1) * perPage, page * perPage).map((label) => renderLabel(origin, label));
      const link = linkHeader(origin, `/repos/${slug}/labels`, perPage, page, labels.length);
      if (link !== null) c.header('link', link);
      return c.json(slice);
    });

    routes.post('/repos/:owner/:repo/labels', async (c) => {
      const raw = await readJson(c);
      if (raw === null) return message(c, 400, 'Problems parsing JSON');
      const body = CreateLabelBody.safeParse(raw);
      if (!body.success)
        return validation(
          c,
          'Label',
          body.error.issues[0]?.path[0] === 'name' ? 'missing_field' : 'invalid',
          String(body.error.issues[0]?.path[0] ?? 'name'),
        );
      if (findLabel(body.data.name) !== undefined) return validation(c, 'Label', 'already_exists', 'name');
      const label = addLabel(
        {
          name: body.data.name,
          color: body.data.color ?? AUTO_LABEL_COLOR,
          description: body.data.description ?? null,
        },
        false,
      );
      return c.json(renderLabel(new URL(c.req.url).origin, label), 201);
    });

    routes.post('/repos/:owner/:repo/issues', async (c) => {
      const raw = await readJson(c);
      if (raw === null) return message(c, 400, 'Problems parsing JSON');
      const body = CreateIssueBody.safeParse(raw);
      if (!body.success) return validation(c, 'Issue', 'missing_field', 'title');
      const issue = storeIssue({
        title: body.data.title,
        body: body.data.body ?? null,
        labels: body.data.labels ?? [],
        assignees: body.data.assignees ?? [],
        state: 'open',
        user: FAKE_GITHUB_APP_BOT,
      });
      return c.json(renderIssue(new URL(c.req.url).origin, issue), 201);
    });

    const issueOr404 = (c: Context): StoredIssue | Response => {
      const issue = findIssue(issueNumber(c));
      if (issue === undefined) return message(c, 404, 'Not Found');
      if (issue.deleted) return message(c, 410, 'This issue was deleted');
      return issue;
    };

    routes.get('/repos/:owner/:repo/issues/:number', (c) => {
      const found = issueOr404(c);
      if (found instanceof Response) return found;
      const rendered = renderIssue(new URL(c.req.url).origin, found);
      const etag = `W/"${createHash('sha1').update(JSON.stringify(rendered)).digest('hex')}"`;
      c.header('etag', etag);
      c.header('last-modified', clock.toDate(clock.fromEpochNs(BigInt(found.updatedAtMs) * 1_000_000n)).toUTCString());
      if (c.req.header('if-none-match') === etag) return c.body(null, 304);
      return c.json(rendered);
    });

    routes.patch('/repos/:owner/:repo/issues/:number', async (c) => {
      const found = issueOr404(c);
      if (found instanceof Response) return found;
      const raw = await readJson(c);
      if (raw === null) return message(c, 400, 'Problems parsing JSON');
      const body = PatchIssueBody.safeParse(raw);
      if (!body.success) return validation(c, 'Issue', 'invalid', String(body.error.issues[0]?.path[0] ?? 'body'));
      applyPatch(found, {
        ...(body.data.title === null || body.data.title === undefined ? {} : { title: body.data.title }),
        ...(body.data.body === undefined ? {} : { body: body.data.body }),
        ...(body.data.state === null || body.data.state === undefined ? {} : { state: body.data.state }),
        ...(body.data.state_reason === undefined ? {} : { state_reason: body.data.state_reason }),
        ...(body.data.labels === null || body.data.labels === undefined ? {} : { labels: body.data.labels }),
        ...(body.data.assignees === null || body.data.assignees === undefined
          ? {}
          : { assignees: body.data.assignees }),
      });
      return c.json(renderIssue(new URL(c.req.url).origin, found));
    });

    routes.post('/repos/:owner/:repo/issues/:number/assignees', async (c) => {
      const found = issueOr404(c);
      if (found instanceof Response) return found;
      const raw = await readJson(c);
      if (raw === null) return message(c, 400, 'Problems parsing JSON');
      const body = AssigneesBody.safeParse(raw);
      if (!body.success) return validation(c, 'Issue', 'invalid', 'assignees');
      for (const login of body.data.assignees) {
        const present = found.assignees.some((existing) => existing.toLowerCase() === login.toLowerCase());
        if (!present && canBeAssigned(login) && found.assignees.length < MAX_ISSUE_ASSIGNEES) {
          found.assignees.push(login);
        }
      }
      found.updatedAtMs = clock.nowMs();
      return c.json(renderIssue(new URL(c.req.url).origin, found), 201);
    });

    routes.get('/repos/:owner/:repo/assignees/:login', (c) =>
      canBeAssigned(c.req.param('login')) ? c.body(null, 204) : message(c, 404, 'Not Found'),
    );

    routes.get('/repos/:owner/:repo/assignees', (c) => {
      const origin = new URL(c.req.url).origin;
      const known = assignable === null ? [] : [...assignable];
      const { perPage, page } = pageParams(c, 30);
      const link = linkHeader(origin, `/repos/${slug}/assignees`, perPage, page, known.length);
      if (link !== null) c.header('link', link);
      return c.json(known.slice((page - 1) * perPage, page * perPage).map(userOf));
    });

    routes.get('/repos/:owner/:repo/issues/:number/comments', (c) => {
      const found = issueOr404(c);
      if (found instanceof Response) return found;
      const origin = new URL(c.req.url).origin;
      const { perPage, page } = pageParams(c, 30);
      const link = linkHeader(
        origin,
        `/repos/${slug}/issues/${found.number}/comments`,
        perPage,
        page,
        found.comments.length,
      );
      if (link !== null) c.header('link', link);
      return c.json(
        found.comments
          .slice((page - 1) * perPage, page * perPage)
          .map((comment) => renderComment(origin, found, comment)),
      );
    });

    routes.post('/repos/:owner/:repo/issues/:number/comments', async (c) => {
      const found = issueOr404(c);
      if (found instanceof Response) return found;
      const raw = await readJson(c);
      if (raw === null) return message(c, 400, 'Problems parsing JSON');
      const body = CommentBody.safeParse(raw);
      if (!body.success) return validation(c, 'IssueComment', 'missing_field', 'body');
      const now = clock.nowMs();
      const comment: StoredComment = {
        id: nextCommentId++,
        body: body.data.body,
        user: FAKE_GITHUB_APP_BOT,
        createdAtMs: now,
        updatedAtMs: now,
      };
      found.comments.push(comment);
      found.updatedAtMs = now;
      return c.json(renderComment(new URL(c.req.url).origin, found, comment), 201);
    });

    routes.get('/repos/:owner/:repo/issues/:number/timeline', (c) => {
      const found = issueOr404(c);
      if (found instanceof Response) return found;
      const origin = new URL(c.req.url).origin;
      const { perPage, page } = pageParams(c, 30);
      const link = linkHeader(
        origin,
        `/repos/${slug}/issues/${found.number}/timeline`,
        perPage,
        page,
        found.timeline.length,
      );
      if (link !== null) c.header('link', link);
      return c.json(
        found.timeline.slice((page - 1) * perPage, page * perPage).map((event) => renderTimelineEvent(origin, event)),
      );
    });

    const pullOr404 = (c: Context): StoredPull | Response => {
      const pull = findPull(Number(c.req.param('number')));
      return pull === undefined ? message(c, 404, 'Not Found') : pull;
    };

    routes.get('/repos/:owner/:repo/pulls/:number', (c) => {
      const found = pullOr404(c);
      if (found instanceof Response) return found;
      return c.json(renderPull(new URL(c.req.url).origin, found));
    });

    routes.get('/repos/:owner/:repo/pulls/:number/files', (c) => {
      const found = pullOr404(c);
      if (found instanceof Response) return found;
      const { perPage, page } = pageParams(c, 30);
      const listed = found.files.slice(0, MAX_PULL_FILES);
      const link = linkHeader(
        new URL(c.req.url).origin,
        `/repos/${slug}/pulls/${found.number}/files`,
        perPage,
        page,
        listed.length,
      );
      if (link !== null) c.header('link', link);
      return c.json(
        listed.slice((page - 1) * perPage, page * perPage).map((filename) => ({ filename, status: 'modified' })),
      );
    });

    routes.get('/repos/:owner/:repo/commits/:sha/status', (c) => {
      const sha = c.req.param('sha').toLowerCase();
      const statuses = checksBySha.get(sha)?.statuses ?? [];
      const { perPage, page } = pageParams(c, 30);
      const link = linkHeader(
        new URL(c.req.url).origin,
        `/repos/${slug}/commits/${sha}/status`,
        perPage,
        page,
        statuses.length,
      );
      if (link !== null) c.header('link', link);
      return c.json({
        state: combinedState(statuses),
        sha,
        total_count: statuses.length,
        statuses: statuses.slice((page - 1) * perPage, page * perPage).map((status, index) => ({
          id: (page - 1) * perPage + index + 1,
          state: status.state,
          context: status.context ?? `ci/status-${(page - 1) * perPage + index + 1}`,
        })),
      });
    });

    routes.get('/repos/:owner/:repo/commits/:sha/check-runs', (c) => {
      const sha = c.req.param('sha').toLowerCase();
      const runs = checksBySha.get(sha)?.runs ?? [];
      const { perPage, page } = pageParams(c, 30);
      const link = linkHeader(
        new URL(c.req.url).origin,
        `/repos/${slug}/commits/${sha}/check-runs`,
        perPage,
        page,
        runs.length,
      );
      if (link !== null) c.header('link', link);
      return c.json({
        total_count: runs.length,
        check_runs: runs.slice((page - 1) * perPage, page * perPage).map((run, index) => ({
          id: 5_000 + (page - 1) * perPage + index,
          name: run.name ?? `check-${(page - 1) * perPage + index + 1}`,
          head_sha: sha,
          status: run.status,
          conclusion: run.conclusion ?? null,
        })),
      });
    });

    routes.get('/repos/:owner/:repo/pulls/:number/reviews', (c) => {
      const found = pullOr404(c);
      if (found instanceof Response) return found;
      const reviews = reviewsByPull.get(found.number) ?? [];
      const { perPage, page } = pageParams(c, 30);
      const link = linkHeader(
        new URL(c.req.url).origin,
        `/repos/${slug}/pulls/${found.number}/reviews`,
        perPage,
        page,
        reviews.length,
      );
      if (link !== null) c.header('link', link);
      return c.json(
        reviews.slice((page - 1) * perPage, page * perPage).map((review, index) => ({
          id: 7_000 + (page - 1) * perPage + index,
          user: review.user === null ? null : userOf(review.user),
          state: review.state,
          submitted_at: iso(review.submittedAtMs),
          commit_id: found.headSha,
        })),
      );
    });

    const closingReferences = (number: number): FakeGithubClosingRef[] | null =>
      findPull(number) === undefined ? null : (closingByPull.get(number) ?? []);

    routes.get('/repos/:owner/:repo/commits/:sha/pulls', (c) => {
      const origin = new URL(c.req.url).origin;
      const sha = c.req.param('sha').toLowerCase();
      return c.json(pulls.filter((pull) => pull.mergeCommitSha === sha).map((pull) => renderPull(origin, pull)));
    });

    routes.get('/repos/:owner/:repo/compare/:basehead', (c) => {
      const [base, head, ...rest] = c.req.param('basehead').split('...');
      if (base === undefined || head === undefined || rest.length > 0) return message(c, 404, 'Not Found');
      const relation = relationOf(base.toLowerCase(), head);
      if (relation === null) return message(c, 404, 'Not Found');
      return c.json({
        status: relation,
        ahead_by: relation === 'ahead' ? 1 : 0,
        behind_by: relation === 'behind' ? 1 : 0,
      });
    });

    const secondsOf = (ms: number): number => Math.floor(ms / 1000) * 1000;

    const listResponse = (c: Context, resource: 'issues' | 'pulls', rows: readonly ListRow[]) => {
      const origin = new URL(c.req.url).origin;
      const { perPage, page } = pageParams(c, 30);
      const key = c.req.query('sort') === 'updated' ? 'updatedMs' : 'createdMs';
      const sign = c.req.query('direction') === 'asc' ? 1 : -1;
      const slice = [...rows]
        .sort((a, b) => sign * (a[key] - b[key]) || sign * (a.number - b.number))
        .slice((page - 1) * perPage, page * perPage)
        .map((row) => row.json);
      const link = linkHeader(origin, `/repos/${slug}/${resource}`, perPage, page, rows.length);
      if (link !== null) c.header('link', link);
      const etag = `W/"${createHash('sha1').update(JSON.stringify(slice)).digest('hex')}"`;
      c.header('etag', etag);
      if (c.req.header('if-none-match') === etag) return c.body(null, 304);
      return c.json(slice);
    };

    const listState = (c: Context): 'open' | 'closed' | 'all' | null => {
      const state = c.req.query('state') ?? 'open';
      return state === 'open' || state === 'closed' || state === 'all' ? state : null;
    };

    routes.get('/repos/:owner/:repo/issues', (c) => {
      const state = listState(c);
      const sinceParam = c.req.query('since');
      const sinceMs = sinceParam === undefined ? Number.NEGATIVE_INFINITY : Date.parse(sinceParam);
      if (state === null) return validation(c, 'Issue', 'invalid', 'state');
      if (Number.isNaN(sinceMs)) return validation(c, 'Issue', 'invalid', 'since');
      const origin = new URL(c.req.url).origin;
      const issueRows: ListRow[] = issues
        .filter((issue) => !issue.deleted)
        .map((issue) => ({
          number: issue.number,
          createdMs: secondsOf(issue.createdAtMs),
          updatedMs: secondsOf(issue.updatedAtMs),
          state: issue.state,
          json: renderIssue(origin, issue),
        }));
      const pullRows: ListRow[] = pulls.map((pull) => ({
        number: pull.number,
        createdMs: secondsOf(pull.createdAtMs),
        updatedMs: secondsOf(pull.updatedAtMs),
        state: pull.state,
        json: renderPullAsIssue(origin, pull),
      }));
      return listResponse(
        c,
        'issues',
        [...issueRows, ...pullRows].filter(
          (row) => (state === 'all' || row.state === state) && row.updatedMs >= sinceMs,
        ),
      );
    });

    routes.get('/repos/:owner/:repo/pulls', (c) => {
      const state = listState(c);
      if (state === null) return validation(c, 'PullRequest', 'invalid', 'state');
      const origin = new URL(c.req.url).origin;
      return listResponse(
        c,
        'pulls',
        pulls
          .filter((pull) => state === 'all' || pull.state === state)
          .map((pull) => ({
            number: pull.number,
            createdMs: secondsOf(pull.createdAtMs),
            updatedMs: secondsOf(pull.updatedAtMs),
            state: pull.state,
            json: renderPullListItem(origin, pull),
          })),
      );
    });

    routes.notFound((c) => message(c, 404, 'Not Found'));

    const search = (query: SearchQuery, now: number, origin: string): unknown[] => {
      if (query.kind === 'pr') {
        return (query.labels.length > 0 ? [] : pulls)
          .filter((pull) => pull.searchableAtMs <= now)
          .filter((pull) => !query.merged || pull.merged)
          .filter((pull) => query.state === null || (query.state === 'closed') === pull.merged)
          .filter((pull) => {
            const haystacks = [
              query.fields.has('title') ? pull.title : '',
              query.fields.has('body') ? (pull.body ?? '') : '',
            ];
            return query.terms.every((term) => haystacks.some((text) => wordBounded(text, term)));
          })
          .sort((a, b) => b.number - a.number)
          .map((pull) => renderPullAsIssue(origin, pull));
      }
      return issues
        .filter((issue) => !issue.deleted && issue.searchableAtMs <= now)
        .filter((issue) => query.state === null || issue.state === query.state)
        .filter((issue) => query.labels.every((label) => issue.labels.some((name) => name.toLowerCase() === label)))
        .filter((issue) => {
          const haystacks = [
            query.fields.has('title') ? issue.title : '',
            query.fields.has('body') ? (issue.body ?? '') : '',
            ...(query.fields.has('comments') ? issue.comments.map((comment) => comment.body) : []),
          ];
          return query.terms.every((term) => haystacks.some((text) => wordBounded(text, term)));
        })
        .sort((a, b) => b.number - a.number)
        .map((issue) => ({ ...renderIssue(origin, issue), score: 1 }));
    };

    const resetIssues = (): void => {
      issues = [];
      pulls = [];
      tags = [];
      checksBySha = new Map();
      reviewsByPull = new Map();
      closingByPull = new Map();
    };

    const ORIGIN = 'https://api.github.com';

    const mustFind = (number: number): StoredIssue => {
      const issue = findIssue(number);
      if (issue === undefined || issue.deleted) throw new Error(`fake GitHub API: no issue #${number}`);
      return issue;
    };

    const repoApi: FakeGithubRepoApi = {
      slug,
      resetIssues,
      insertIssue: (input) =>
        renderIssue(
          ORIGIN,
          storeIssue({
            title: input.title,
            body: input.body ?? null,
            labels: input.labels ?? [],
            assignees: input.assignees ?? [],
            state: input.state ?? 'open',
            user: FAKE_GITHUB_APP_BOT,
          }),
        ),
      humanUpdateIssue: (number, patch) => {
        const issue = mustFind(number);
        applyPatch(issue, patch);
        return renderIssue(ORIGIN, issue);
      },
      deleteIssue: (number) => {
        mustFind(number).deleted = true;
      },
      insertPull: (input) => renderPull(ORIGIN, storePull(input)),
      humanUpdatePull: (number, patch) => {
        const pull = findPull(number);
        if (pull === undefined) throw new Error(`fake GitHub API: no pull request #${number}`);
        patchPull(pull, patch);
        return renderPull(ORIGIN, pull);
      },
      setChecks: (number, input) => {
        const pull = findPull(number);
        if (pull === undefined) throw new Error(`fake GitHub API: no pull request #${number}`);
        return storeChecks(pull, input);
      },
      addReview: (number, input) => {
        const pull = findPull(number);
        if (pull === undefined) throw new Error(`fake GitHub API: no pull request #${number}`);
        return storeReview(pull, input);
      },
      setClosingIssues: (number, refs) => {
        const pull = findPull(number);
        if (pull === undefined) throw new Error(`fake GitHub API: no pull request #${number}`);
        return storeClosing(pull, refs);
      },
      closeIssue: (number, input = {}) => {
        const issue = mustFind(number);
        closeIssue(issue, input);
        return renderIssue(ORIGIN, issue);
      },
      crossReference: (number, pull) => {
        const target = findPull(pull);
        if (target === undefined) throw new Error(`fake GitHub API: no pull request #${pull}`);
        crossReference(mustFind(number), target);
      },
      pulls: () => pulls.map((pull) => renderPull(ORIGIN, pull)),
      setTag: (input) => renderTag(storeTag(input)),
      tags: () => tags.map(renderTag),
      timeline: (number) => mustFind(number).timeline.map((event) => renderTimelineEvent(ORIGIN, event)),
      issues: () => issues.filter((issue) => !issue.deleted).map((issue) => renderIssue(ORIGIN, issue)),
      comments: (number) => {
        const issue = mustFind(number);
        return issue.comments.map((comment) => renderComment(ORIGIN, issue, comment));
      },
      labels: () => labels.map((label) => renderLabel(ORIGIN, label)),
      setAssignable: (logins) => {
        assignable = logins === null ? null : new Set(logins.map((login) => login.toLowerCase()));
      },
      setAccount,
    };

    return { slug, routes, search, api: repoApi, closingReferences };
  }

  type RepoFake = ReturnType<typeof createRepoFake>;
  const repos = new Map<string, RepoFake>();

  const addRepo = (slug: string, repoSeed: FakeGithubRepoSeed): RepoFake => {
    if (repos.has(slug.toLowerCase())) throw new Error(`fake GitHub API: ${slug} is already served`);
    const created = createRepoFake(slug, repoSeed);
    repos.set(slug.toLowerCase(), created);
    const [owner = ''] = slug.toLowerCase().split('/');
    if (!installations.has(owner)) installations.set(owner, { id: nextInstallationId(), installed: true });
    return created;
  };

  const install = (target: string): void => {
    const [owner = '', name] = target.toLowerCase().split('/');
    const installation = installations.get(owner);
    if (installation === undefined) throw new Error(`fake GitHub API: ${target} is not served`);
    if (name !== undefined) {
      deselected.delete(`${owner}/${name}`);
      return;
    }
    if (!installation.installed) installations.set(owner, { id: nextInstallationId(), installed: true });
  };

  const uninstall = (target: string): void => {
    const [owner = '', name] = target.toLowerCase().split('/');
    const installation = installations.get(owner);
    if (installation === undefined) throw new Error(`fake GitHub API: ${target} is not served`);
    if (name !== undefined) {
      deselected.add(`${owner}/${name}`);
      return;
    }
    installations.set(owner, { ...installation, installed: false });
    for (const [token, held] of tokens) {
      if (held.installationId === installation.id) tokens.delete(token);
    }
  };

  const primary = addRepo(seed.repo, seed);
  for (const extra of seed.repos ?? []) addRepo(extra, {});
  for (const owner of seed.ownersWithoutApp ?? []) uninstall(owner);

  const knobRepo = (c: Context): RepoFake | undefined => repos.get((c.req.query('repo') ?? seed.repo).toLowerCase());

  const delegateKnob = (c: Context) => {
    const target = knobRepo(c);
    return target === undefined ? c.json({ error: 'repo_not_found' }, 404) : target.routes.fetch(c.req.raw);
  };

  const app = new Hono();

  app.get('/__calls', (c) => c.json(calls));
  app.delete('/__calls', (c) => {
    calls.length = 0;
    return c.json({ ok: true });
  });
  app.post('/__failWith', async (c) => {
    const knob = FailKnob.safeParse(await readJson(c));
    if (!knob.success) return c.json({ error: 'invalid_knob' }, 400);
    failWith(knob.data.status, knob.data.headers ?? {}, {
      ...(knob.data.times === null || knob.data.times === undefined ? {} : { times: knob.data.times }),
      ...(knob.data.match === null || knob.data.match === undefined ? {} : { match: knob.data.match }),
    });
    return c.json({ ok: true });
  });
  app.post('/__rateLimitNext', async (c) => {
    const knob = RateLimitKnob.safeParse(await readJson(c));
    if (!knob.success) return c.json({ error: 'invalid_knob' }, 400);
    rateLimitNext(knob.data.n, {
      ...(knob.data.retryAfter === null || knob.data.retryAfter === undefined
        ? {}
        : { retryAfterSeconds: knob.data.retryAfter }),
      ...(knob.data.reset === null || knob.data.reset === undefined ? {} : { resetInSeconds: knob.data.reset }),
      ...(knob.data.status === null || knob.data.status === undefined ? {} : { status: knob.data.status }),
      ...(knob.data.owner === null || knob.data.owner === undefined ? {} : { owner: knob.data.owner }),
    });
    return c.json({ ok: true });
  });
  app.post('/__installations', async (c) => {
    const knob = InstallationKnob.safeParse(await readJson(c));
    if (!knob.success) return c.json({ error: 'invalid_knob' }, 400);
    const [owner = ''] = knob.data.target.toLowerCase().split('/');
    if (!installations.has(owner)) return c.json({ error: 'owner_not_found' }, 404);
    if (knob.data.installed) install(knob.data.target);
    else uninstall(knob.data.target);
    return c.json({ ok: true });
  });
  app.post('/__reset-issues', (c) => {
    const target = knobRepo(c);
    if (target === undefined) return c.json({ error: 'repo_not_found' }, 404);
    target.api.resetIssues();
    return c.json({ ok: true });
  });
  app.post('/__repos', async (c) => {
    const knob = RepoKnob.safeParse(await readJson(c));
    if (!knob.success) return c.json({ error: 'invalid_knob' }, 400);
    if (repos.has(knob.data.repo.toLowerCase())) return c.json({ error: 'repo_exists' }, 409);
    addRepo(knob.data.repo, {});
    return c.json({ repo: knob.data.repo }, 201);
  });
  app.post('/__assignable', delegateKnob);
  app.post('/__accounts', async (c) => {
    const knob = AccountKnob.safeParse(await readJson(c));
    if (!knob.success) return c.json({ error: 'invalid_knob' }, 400);
    setAccount(knob.data.id, knob.data.login);
    return c.json({ id: knob.data.id, login: knob.data.login });
  });
  app.post('/__issues/*', delegateKnob);
  app.post('/__pulls', delegateKnob);
  app.post('/__pulls/:number', delegateKnob);
  app.post('/__tags', delegateKnob);
  app.post('/__checks', delegateKnob);
  app.post('/__reviews', delegateKnob);
  app.post('/__closing', delegateKnob);
  app.get('/__state', delegateKnob);

  app.post('/app/installations/:installationId/access_tokens', (c) => {
    const problem = jwtProblem(c.req.header('authorization') ?? null);
    if (problem !== null) return message(c, 401, problem);
    const installationId = c.req.param('installationId');
    const known = [...installations.values()].some((held) => held.installed && held.id === installationId);
    if (!known) return message(c, 404, 'Not Found');
    const bytes = randomBytes(36);
    const token = `${FAKE_GITHUB_INSTALLATION_TOKEN_PREFIX}${[...bytes].map((byte) => TOKEN_ALPHABET[byte % TOKEN_ALPHABET.length]).join('')}`;
    const expiresAtMs = clock.nowMs() + tokenTtlMs;
    tokens.set(token, { expiresAtMs, installationId });
    return c.json(
      { token, expires_at: iso(expiresAtMs), permissions: PERMISSIONS, repository_selection: 'selected' },
      201,
    );
  });

  app.get('/app', (c) => {
    const problem = jwtProblem(c.req.header('authorization') ?? null);
    if (problem !== null) return message(c, 401, problem);
    return c.json({
      id: Number(seed.appId),
      slug: 'desk-fake',
      name: 'desk fake',
      html_url: 'https://github.com/apps/desk-fake',
    });
  });

  app.get('/repos/:owner/:repo/installation', (c) => {
    const problem = jwtProblem(c.req.header('authorization') ?? null);
    if (problem !== null) return message(c, 401, problem);
    const owner = c.req.param('owner').toLowerCase();
    const slug = `${owner}/${c.req.param('repo').toLowerCase()}`;
    const installation = installations.get(owner);
    if (installation?.installed !== true || deselected.has(slug) || !repos.has(slug)) {
      return message(c, 404, 'Not Found');
    }
    return c.json({
      id: Number(installation.id),
      app_id: Number(seed.appId),
      account: { login: c.req.param('owner') },
      permissions: PERMISSIONS,
      repository_selection: 'selected',
    });
  });

  app.get('/user/:id', (c) => {
    const denied = requireInstallation(c);
    if (denied !== null) return denied;
    const accountId = Number(c.req.param('id'));
    const account = [...users.values()].find((user) => user.id === accountId);
    if (account === undefined || deletedAccounts.has(accountId)) return message(c, 404, 'Not Found');
    return c.json(account);
  });

  app.all('/repos/:owner/:repo/*', (c) => {
    const denied = requireInstallation(c);
    if (denied !== null) return denied;
    const target = repos.get(`${c.req.param('owner')}/${c.req.param('repo')}`.toLowerCase());
    if (target === undefined || !reaches(c, c.req.param('owner'), c.req.param('repo'))) {
      return message(c, 404, 'Not Found');
    }
    return target.routes.fetch(c.req.raw);
  });

  app.post('/graphql', async (c) => {
    const denied = requireInstallation(c);
    if (denied !== null) return denied;
    const body = GraphqlBody.safeParse(await readJson(c));
    if (!body.success || !body.data.query.includes('closingIssuesReferences')) {
      return c.json({ errors: [{ type: 'GRAPHQL_PARSE_FAILED', message: 'Parse error on the query' }] });
    }
    const { owner, name, number } = body.data.variables;
    const target = repos.get(`${owner}/${name}`.toLowerCase());
    if (target === undefined || !reaches(c, owner, name)) {
      return c.json({
        data: { repository: null },
        errors: [
          {
            type: 'NOT_FOUND',
            path: ['repository'],
            message: `Could not resolve to a Repository with the name '${owner}/${name}'.`,
          },
        ],
      });
    }
    const refs = target.closingReferences(number);
    if (refs === null) {
      return c.json({
        data: { repository: { pullRequest: null } },
        errors: [
          {
            type: 'NOT_FOUND',
            path: ['repository', 'pullRequest'],
            message: `Could not resolve to a PullRequest with the number of ${number}.`,
          },
        ],
      });
    }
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

  app.get('/search/issues', (c) => {
    const denied = requireInstallation(c);
    if (denied !== null) return denied;
    const q = c.req.query('q') ?? '';
    if (q.trim() === '') return validation(c, 'Search', 'missing', 'q');
    const query = parseSearch(q);
    const [owner = '', name = ''] = (query.repo ?? seed.repo).split('/');
    const target = query.repo === null ? primary : repos.get(query.repo);
    if (target === undefined || !reaches(c, owner, name)) {
      return message(c, 422, 'Validation Failed', {
        errors: [
          {
            message:
              'The listed users and repositories cannot be searched either because the resources do not exist or you do not have permission to view them.',
            resource: 'Search',
            field: 'q',
            code: 'invalid',
          },
        ],
      });
    }
    const now = clock.nowMs();
    const origin = new URL(c.req.url).origin;
    const { perPage, page } = pageParams(c, 30);
    const items = target.search(query, now, origin);
    return c.json({
      total_count: items.length,
      incomplete_results: false,
      items: items.slice((page - 1) * perPage, page * perPage),
    });
  });

  app.notFound((c) => message(c, 404, 'Not Found'));

  const matches = (plan: Failure, method: string, path: string): boolean =>
    plan.match === null || `${method} ${path}`.startsWith(plan.match);

  const handle = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/__')) return app.fetch(request);
    const rawBody = request.method === 'GET' || request.method === 'HEAD' ? '' : await request.clone().text();
    let body: unknown = null;
    if (rawBody.trim() !== '') {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = null;
      }
    }
    const header = request.headers.get('authorization');
    const entry: FakeGithubCall = {
      seq: ++seq,
      at: clock.nowIso(),
      method: request.method,
      path: url.pathname,
      query: Object.fromEntries(
        [...url.searchParams.entries()].map(([key, value]) => [
          key,
          CREDENTIAL_QUERY_KEY.test(key) ? '[redacted]' : value,
        ]),
      ),
      ...classifyAuth(header),
      headers: {
        accept: request.headers.get('accept'),
        ifNoneMatch: request.headers.get('if-none-match'),
        userAgent: request.headers.get('user-agent'),
        apiVersion: request.headers.get('x-github-api-version'),
      },
      body,
      rawBody,
      status: 0,
    };
    calls.push(entry);
    const resource: RateResource = url.pathname.startsWith('/search/') ? 'search' : 'core';
    const installationId = installationOfToken(header);
    const scope = installationId ?? 'app';
    const bucket = rolled(scope, resource);
    const exhausted = bucket.used >= bucket.limit;
    if (!exhausted) bucket.used += 1;
    const rateHeaders = rateHeadersFor(scope, resource);
    const discovery = url.pathname === '/app' || /^\/repos\/[^/]+\/[^/]+\/installation$/.test(url.pathname);
    const limited =
      rateLimit !== null &&
      rateLimit.remaining > 0 &&
      (rateLimit.installationId === null ? !discovery : rateLimit.installationId === installationId);
    let response: Response;
    if (exhausted) {
      response = new Response(
        JSON.stringify({
          message: `API rate limit exceeded for installation ID ${scope}.`,
          documentation_url: DOCS,
        }),
        { status: 403, headers: { ...rateHeaders, 'content-type': 'application/json; charset=utf-8' } },
      );
    } else if (rateLimit !== null && limited) {
      const plan = rateLimit;
      plan.remaining -= 1;
      if (plan.remaining === 0) rateLimit = null;
      const primary = plan.resetInSeconds !== null;
      const headers: Record<string, string> = {
        ...rateHeaders,
        'content-type': 'application/json; charset=utf-8',
        ...(primary
          ? {
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': String(Math.floor(clock.nowMs() / 1000) + (plan.resetInSeconds ?? 0)),
            }
          : { 'retry-after': String(plan.retryAfterSeconds ?? 60) }),
      };
      const text = primary
        ? `API rate limit exceeded for installation ID ${scope}.`
        : 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.';
      response = new Response(JSON.stringify({ message: text, documentation_url: DOCS }), {
        status: plan.status,
        headers,
      });
    } else if (
      failure !== null &&
      (failure.match !== null || !discovery) &&
      matches(failure, request.method, url.pathname)
    ) {
      const plan = failure;
      if (plan.remaining !== null) {
        plan.remaining -= 1;
        if (plan.remaining <= 0) failure = null;
      }
      response = new Response(JSON.stringify({ message: 'fake failure', documentation_url: DOCS }), {
        status: plan.status,
        headers: { ...rateHeaders, 'content-type': 'application/json; charset=utf-8', ...plan.headers },
      });
    } else {
      const answered = await app.fetch(request);
      if (answered.status === 304) bucket.used -= 1;
      response = new Response(answered.body, { status: answered.status, headers: answered.headers });
      for (const [key, value] of Object.entries(rateHeadersFor(scope, resource))) response.headers.set(key, value);
    }
    entry.status = response.status;
    return response;
  };

  function failWith(status: number | null, headers: Record<string, string> = {}, options: FakeGithubFailOptions = {}) {
    failure =
      status === null
        ? null
        : { status, headers: { ...headers }, remaining: options.times ?? null, match: options.match ?? null };
  }

  function rateLimitNext(n: number, options: FakeGithubRateLimitOptions = {}) {
    rateLimit =
      n <= 0
        ? null
        : {
            remaining: n,
            status: options.status ?? 403,
            installationId:
              options.owner === undefined
                ? null
                : (installations.get(options.owner.toLowerCase())?.id ?? options.owner),
            retryAfterSeconds: options.retryAfterSeconds ?? null,
            resetInSeconds: options.resetInSeconds ?? null,
          };
  }

  return {
    ...primary.api,
    request: async (url, init) => handle(new Request(new URL(url, 'http://127.0.0.1').toString(), init)),
    fetch: handle,
    calls,
    failWith,
    rateLimitNext,
    resetCalls: () => {
      calls.length = 0;
    },
    install,
    uninstall,
    revokeInstallationTokens: () => {
      tokens.clear();
    },
    repo: (slug) => {
      const found = repos.get(slug.toLowerCase());
      if (found === undefined) throw new Error(`fake GitHub API: ${slug} is not served`);
      return found.api;
    },
    addRepo: (slug, repoSeed = {}) => {
      if (!REPO_SLUG.test(slug)) throw new Error(`fake GitHub API: ${slug} is not <owner>/<repo>`);
      return addRepo(slug, repoSeed).api;
    },
  };
}

export const FAKE_GITHUB_API_DEFAULT_PORT = 3597;

const ServeEnv = z.object({
  NODE_ENV: z.string().nullish(),
  DESK_FAKE_GITHUB_API_PORT: z.coerce.number().int().positive().nullish(),
  GITHUB_APP_ID: z.string().nullish(),
  GITHUB_APP_PRIVATE_KEY: z.string().nullish(),
});

export const FAKE_GITHUB_DEV_REPOS = ['acme/kiosk', 'umbrella/portal', 'initech/legacy'] as const;
const FAKE_GITHUB_DEV_OWNER_WITHOUT_APP = 'initech';

function filled(value: string | null | undefined): string | null {
  return value === null || value === undefined || value.trim() === '' ? null : value;
}

async function serve(): Promise<void> {
  const env = ServeEnv.parse(process.env);
  if (env.NODE_ENV === 'production') {
    console.error('fake GitHub API refuses to start under NODE_ENV=production');
    process.exit(1);
  }
  const scope = createScope();
  const clock = await scope.resolve(dateUtility);
  const configuredKey = filled(env.GITHUB_APP_PRIVATE_KEY);
  const generated = configuredKey === null ? generateFakeGithubAppKey() : null;
  const appPublicKeyPem = generated?.publicKeyPem ?? publicKeyFromPrivatePem(configuredKey ?? '');
  const appId = filled(env.GITHUB_APP_ID) ?? '1';
  const fake = createFakeGithubApi(clock, {
    appId,
    installationId: '1',
    appPublicKeyPem,
    repo: 'acme/shop',
    repos: FAKE_GITHUB_DEV_REPOS,
    ownersWithoutApp: [FAKE_GITHUB_DEV_OWNER_WITHOUT_APP],
  });
  const port = env.DESK_FAKE_GITHUB_API_PORT ?? FAKE_GITHUB_API_DEFAULT_PORT;
  const server = Bun.serve({ hostname: '127.0.0.1', port, fetch: (request) => fake.fetch(request) });
  console.log(
    `fake GitHub API listening on http://127.0.0.1:${server.port} (app ${appId}; acme/shop, ${FAKE_GITHUB_DEV_REPOS.join(', ')}; the app is not installed for ${FAKE_GITHUB_DEV_OWNER_WITHOUT_APP}); knobs: GET|DELETE /__calls, POST /__failWith, POST /__rateLimitNext (owner limits one installation), POST /__installations (target <owner> or <owner>/<repo>, installed true or false), POST /__reset-issues (issues, pull requests and tags), POST /__repos (serve one more repository; the knobs below take ?repo=<owner>/<repo>, default the primary one), POST /__assignable (who can be assigned, null for everyone), POST /__accounts (the login of a GitHub account id, null for a deleted account; GET /user/:id reads it), POST /__issues/:n, POST /__issues/:n/close, POST /__issues/:n/cross-references, POST /__pulls, POST /__pulls/:n (push: true gives the pull request a new head commit), POST /__checks, POST /__reviews, POST /__closing, POST /__tags, GET /__state`,
  );
  if (generated === null) {
    console.log('accepting app JWTs signed by GITHUB_APP_PRIVATE_KEY from the environment');
    return;
  }
  console.log('GITHUB_APP_PRIVATE_KEY is unset: generated a throwaway test key. Put this line in .env:');
  console.log(`GITHUB_APP_PRIVATE_KEY="${generated.privateKeyPem.trim().replaceAll('\n', '\\n')}"`);
}

if (import.meta.main) await serve();
