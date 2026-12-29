import { createSign } from 'node:crypto';
import { detectFixes } from '@desk/github/fix-detection.ts';
import {
  createGithubAppTransport,
  createGithubAppTransports,
  type GithubListRead,
  type GithubResult,
} from '@desk/resources/github-app-transport.ts';
import { type DateUtility, dateUtility } from '@desk/utilities/date.ts';
import { createScope } from '@pumped-fn/lite';
import {
  createFakeGithubApi,
  FAKE_GITHUB_DEFAULT_LABELS,
  type FakeGithubSeed,
  generateFakeGithubAppKey,
} from '@scripts/fake-github-api.ts';
import { Temporal } from 'temporal-polyfill';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const API = 'http://127.0.0.1:3597';
const REPO = 'acme/shop';
const START = Temporal.Instant.from('2026-11-13T09:00:00Z');
const KEY = generateFakeGithubAppKey();
const OTHER_KEY = generateFakeGithubAppKey();

type MovableClock = { clock: DateUtility; advance(ms: number): void };

async function movableClock(): Promise<MovableClock> {
  const base = await createScope().resolve(dateUtility);
  let instant = START;
  return {
    clock: {
      ...base,
      now: () => instant,
      nowMs: () => instant.epochMilliseconds,
      nowIso: () => instant.toString(),
      nowDate: () => base.toDate(instant),
    },
    advance: (ms) => {
      instant = instant.add({ milliseconds: ms });
    },
  };
}

function seed(overrides: Partial<FakeGithubSeed> = {}): FakeGithubSeed {
  return { appId: '4242', installationId: '77', appPublicKeyPem: KEY.publicKeyPem, repo: REPO, ...overrides };
}

function jwt(privateKeyPem: string, claims: Record<string, unknown>, alg = 'RS256'): string {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const signingInput = `${encode({ alg, typ: 'JWT' })}.${encode(claims)}`;
  const signature = createSign('RSA-SHA256').update(signingInput).sign(privateKeyPem).toString('base64url');
  return `${signingInput}.${signature}`;
}

function appJwt(nowMs: number, overrides: Record<string, unknown> = {}, key = KEY.privateKeyPem): string {
  const nowSeconds = Math.floor(nowMs / 1000);
  return jwt(key, { iat: nowSeconds - 60, exp: nowSeconds + 540, iss: '4242', ...overrides });
}

const TokenBody = z.object({
  token: z.string(),
  expires_at: z.string(),
  permissions: z.record(z.string(), z.string()),
  repository_selection: z.string(),
});
const Label = z.object({ id: z.number(), name: z.string(), color: z.string(), description: z.string().nullable() });
const Issue = z.object({
  number: z.number(),
  state: z.enum(['open', 'closed']),
  state_reason: z.string().nullable(),
  title: z.string(),
  body: z.string().nullable(),
  html_url: z.string(),
  labels: z.array(Label),
  comments: z.number(),
  closed_at: z.string().nullable(),
  user: z.object({ login: z.string(), type: z.string() }),
});
const Comment = z.object({ id: z.number(), body: z.string(), html_url: z.string(), issue_url: z.string() });
const Search = z.object({ total_count: z.number(), incomplete_results: z.boolean(), items: z.array(Issue) });
const Pull = z.object({
  number: z.number(),
  state: z.enum(['open', 'closed']),
  title: z.string(),
  body: z.string().nullable(),
  merged: z.boolean(),
  merged_at: z.string().nullable(),
  merge_commit_sha: z.string().nullable(),
  html_url: z.string(),
});
const PullListItem = z.object({
  number: z.number(),
  state: z.enum(['open', 'closed']),
  body: z.string().nullable(),
  draft: z.boolean(),
  updated_at: z.string(),
});
const TimelineEvent = z.object({
  event: z.string(),
  created_at: z.string(),
  commit_id: z.string().nullish(),
  state_reason: z.string().nullish(),
  source: z
    .object({
      issue: z.object({ number: z.number(), html_url: z.string(), pull_request: z.object({ url: z.string() }) }),
    })
    .nullish(),
});
const PullSearch = z.object({
  total_count: z.number(),
  items: z.array(
    z.object({
      number: z.number(),
      state: z.string(),
      body: z.string().nullable(),
      html_url: z.string(),
      pull_request: z.object({ merged_at: z.string().nullable() }),
    }),
  ),
});
const ListedIssue = z.object({
  number: z.number(),
  state: z.enum(['open', 'closed']),
  created_at: z.string(),
  updated_at: z.string(),
  assignees: z.array(z.object({ login: z.string() })),
  pull_request: z.object({}).loose().nullish(),
});
const ListedPull = z.object({
  number: z.number(),
  state: z.enum(['open', 'closed']),
  draft: z.boolean(),
  title: z.string(),
  user: z.object({ login: z.string() }),
  head: z.object({ ref: z.string(), sha: z.string() }),
  base: z.object({ ref: z.string() }),
  merged_at: z.string().nullable(),
  merge_commit_sha: z.string().nullable(),
  updated_at: z.string(),
  merged: z.boolean().nullish(),
});
const ErrorBody = z.object({ message: z.string(), errors: z.array(z.object({ code: z.string() })).nullish() });

async function installationToken(fake: ReturnType<typeof createFakeGithubApi>, clock: DateUtility): Promise<string> {
  const response = await fake.request(`${API}/app/installations/77/access_tokens`, {
    method: 'POST',
    headers: { authorization: `Bearer ${appJwt(clock.nowMs())}`, accept: 'application/vnd.github+json' },
  });
  expect(response.status).toBe(201);
  return TokenBody.parse(await response.json()).token;
}

function call(token: string, method: string, path: string, body?: unknown): RequestInit & { url: string } {
  return {
    url: `${API}${path}`,
    method,
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
}

async function send(fake: ReturnType<typeof createFakeGithubApi>, init: RequestInit & { url: string }) {
  return fake.request(init.url, init);
}

async function ready(overrides: Partial<FakeGithubSeed> = {}) {
  const time = await movableClock();
  const fake = createFakeGithubApi(time.clock, seed(overrides));
  const token = await installationToken(fake, time.clock);
  return { ...time, fake, token };
}

async function knob(fake: ReturnType<typeof createFakeGithubApi>, path: string, body: unknown): Promise<Response> {
  return fake.request(`${API}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function createIssue(context: Awaited<ReturnType<typeof ready>>, input: Record<string, unknown>) {
  const response = await send(context.fake, call(context.token, 'POST', `/repos/${REPO}/issues`, input));
  expect(response.status).toBe(201);
  return Issue.parse(await response.json());
}

describe('fake GitHub API — installation tokens', () => {
  test.concurrent('mints a one-hour installation token for a valid app JWT', async () => {
    const { clock } = await movableClock();
    const fake = createFakeGithubApi(clock, seed());

    const response = await fake.request(`${API}/app/installations/77/access_tokens`, {
      method: 'POST',
      headers: { authorization: `Bearer ${appJwt(clock.nowMs())}` },
    });

    expect(response.status).toBe(201);
    const body = TokenBody.parse(await response.json());
    expect(body.token).toMatch(/^ghs_fake_[A-Za-z0-9]{36}$/);
    expect(body.expires_at).toBe('2026-11-13T10:00:00Z');
    expect(body.permissions).toMatchObject({ issues: 'write', contents: 'read', metadata: 'read' });
    expect(fake.calls.at(-1)).toMatchObject({
      method: 'POST',
      path: '/app/installations/77/access_tokens',
      auth: 'jwt',
      jwtClaims: { iss: '4242' },
      status: 201,
    });
  });

  test.concurrent.each([
    ['a JWT signed by another key', (now: number) => appJwt(now, {}, OTHER_KEY.privateKeyPem), 401],
    ['an expired JWT', (now: number) => appJwt(now, { exp: Math.floor(now / 1000) - 1 }), 401],
    ['an exp more than 10 minutes ahead', (now: number) => appJwt(now, { exp: Math.floor(now / 1000) + 660 }), 401],
    ['an iat in the future', (now: number) => appJwt(now, { iat: Math.floor(now / 1000) + 120 }), 401],
    ['another issuer', (now: number) => appJwt(now, { iss: '9999' }), 401],
    ['an HS256 header', (now: number) => jwt(KEY.privateKeyPem, { iat: now / 1000 - 60, iss: '4242' }, 'HS256'), 401],
    ['a malformed token', () => 'not-a-jwt', 401],
    ['a JWT with an extra segment', (now: number) => `${appJwt(now)}.unexpected`, 401],
  ])('refuses %s with %i', async (_case, token, status) => {
    const { clock } = await movableClock();
    const fake = createFakeGithubApi(clock, seed());

    const response = await fake.request(`${API}/app/installations/77/access_tokens`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token(clock.nowMs())}` },
    });

    expect(response.status).toBe(status);
    expect(ErrorBody.parse(await response.json()).message).not.toBe('');
  });

  test.concurrent('answers 404 for another installation id', async () => {
    const { clock } = await movableClock();
    const fake = createFakeGithubApi(clock, seed());

    const response = await fake.request(`${API}/app/installations/78/access_tokens`, {
      method: 'POST',
      headers: { authorization: `Bearer ${appJwt(clock.nowMs())}` },
    });

    expect(response.status).toBe(404);
  });

  test.concurrent('refuses an installation token after it expired or was revoked', async () => {
    const context = await ready();
    const labels = call(context.token, 'GET', `/repos/${REPO}/labels`);
    expect((await send(context.fake, labels)).status).toBe(200);

    context.advance(3_600_000);
    const expired = await send(context.fake, labels);
    expect(expired.status).toBe(401);
    expect(ErrorBody.parse(await expired.json()).message).toBe('Bad credentials');

    const fresh = await installationToken(context.fake, context.clock);
    context.fake.revokeInstallationTokens();
    expect((await send(context.fake, call(fresh, 'GET', `/repos/${REPO}/labels`))).status).toBe(401);
    expect(context.fake.calls.at(-1)?.auth).toBe('invalid');
  });

  test.concurrent('answers 401 without credentials and 404 for a repository outside the installation', async () => {
    const context = await ready();

    const anonymous = await context.fake.request(`${API}/repos/${REPO}/labels`);
    const elsewhere = await send(context.fake, call(context.token, 'GET', '/repos/acme/other/labels'));

    expect(anonymous.status).toBe(401);
    expect(context.fake.calls.at(-2)?.auth).toBe('none');
    expect(elsewhere.status).toBe(404);
  });
});

describe('fake GitHub API — labels', () => {
  test.concurrent('lists the seeded labels page by page with a Link header', async () => {
    const context = await ready();

    const first = await send(context.fake, call(context.token, 'GET', `/repos/${REPO}/labels?per_page=3&page=1`));
    const last = await send(context.fake, call(context.token, 'GET', `/repos/${REPO}/labels?per_page=3&page=3`));

    expect(first.status).toBe(200);
    expect(
      z
        .array(Label)
        .parse(await first.json())
        .map((label) => label.name),
    ).toEqual(FAKE_GITHUB_DEFAULT_LABELS.slice(0, 3).map((label) => label.name));
    expect(first.headers.get('link')).toContain(`<${API}/repos/${REPO}/labels?per_page=3&page=2>; rel="next"`);
    expect(first.headers.get('link')).toContain('page=3>; rel="last"');
    expect(z.array(Label).parse(await last.json())).toHaveLength(FAKE_GITHUB_DEFAULT_LABELS.length - 6);
    expect(last.headers.get('link')).not.toContain('rel="next"');
    expect(FAKE_GITHUB_DEFAULT_LABELS.map((label) => label.name)).not.toContain('desk-sample');
  });

  test.concurrent('creates a label once and refuses a duplicate name case-insensitively with 422', async () => {
    const context = await ready();
    const label = { name: 'desk-sample', color: 'B60205', description: 'Opened by open-desk' };

    const created = await send(context.fake, call(context.token, 'POST', `/repos/${REPO}/labels`, label));
    const duplicate = await send(
      context.fake,
      call(context.token, 'POST', `/repos/${REPO}/labels`, { ...label, name: 'Desk-Sample' }),
    );

    expect(created.status).toBe(201);
    expect(Label.parse(await created.json())).toMatchObject({ name: 'desk-sample', color: 'b60205' });
    expect(duplicate.status).toBe(422);
    expect(ErrorBody.parse(await duplicate.json()).errors?.[0]?.code).toBe('already_exists');
    expect(context.fake.labels().filter((entry) => entry.name.toLowerCase() === 'desk-sample')).toHaveLength(1);
  });

  test.concurrent('refuses a label without a name with 422 missing_field', async () => {
    const context = await ready();

    const response = await send(
      context.fake,
      call(context.token, 'POST', `/repos/${REPO}/labels`, { color: 'ffffff' }),
    );

    expect(response.status).toBe(422);
    expect(ErrorBody.parse(await response.json()).errors?.[0]?.code).toBe('missing_field');
  });
});

describe('fake GitHub API — issues and comments', () => {
  test.concurrent('creates an issue as the App bot and records the request body', async () => {
    const context = await ready();

    const issue = await createIssue(context, {
      title: 'shop-backend: AUTH_EXPIRED in flow.auth-login',
      body: 'fingerprint: ed-0123456789abcdef',
      labels: ['bug', 'backend'],
    });

    expect(issue).toMatchObject({
      number: 1,
      state: 'open',
      state_reason: null,
      html_url: `https://github.com/${REPO}/issues/1`,
      user: { login: 'open-desk[bot]', type: 'Bot' },
      comments: 0,
    });
    expect(issue.labels.map((label) => label.name)).toEqual(['bug', 'backend']);
    expect(context.fake.calls.at(-1)).toMatchObject({
      method: 'POST',
      path: `/repos/${REPO}/issues`,
      auth: 'installation',
      status: 201,
      body: { labels: ['bug', 'backend'] },
    });
  });

  test.concurrent('auto-creates an unknown label on issue create, which labels() shows', async () => {
    const context = await ready();

    await createIssue(context, { title: 't', labels: ['made-up'] });

    expect(context.fake.labels().map((label) => label.name)).toContain('made-up');
  });

  test.concurrent('refuses an issue without a title with 422', async () => {
    const context = await ready();

    const response = await send(context.fake, call(context.token, 'POST', `/repos/${REPO}/issues`, { body: 'x' }));

    expect(response.status).toBe(422);
  });

  test.concurrent('serves an issue with an ETag and answers 304 to a matching If-None-Match', async () => {
    const context = await ready();
    const issue = await createIssue(context, { title: 'etag' });
    const path = `/repos/${REPO}/issues/${issue.number}`;

    const first = await send(context.fake, call(context.token, 'GET', path));
    const etag = first.headers.get('etag') ?? '';
    const again = await context.fake.request(`${API}${path}`, {
      headers: { authorization: `Bearer ${context.token}`, 'if-none-match': etag },
    });
    context.fake.humanUpdateIssue(issue.number, { state: 'closed' });
    const changed = await context.fake.request(`${API}${path}`, {
      headers: { authorization: `Bearer ${context.token}`, 'if-none-match': etag },
    });

    expect(first.status).toBe(200);
    expect(etag).toMatch(/^W\/"[0-9a-f]{40}"$/);
    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');
    expect(again.headers.get('x-ratelimit-remaining')).toBe(first.headers.get('x-ratelimit-remaining'));
    expect(context.fake.calls.at(-1)?.headers.ifNoneMatch).toBe(etag);
    expect(changed.status).toBe(200);
    expect(Issue.parse(await changed.json()).state).toBe('closed');
  });

  test.concurrent('PATCH replaces the label set, closes with state_reason completed and reopens', async () => {
    const context = await ready();
    const issue = await createIssue(context, { title: 'patch', labels: ['bug', 'backend'] });
    const path = `/repos/${REPO}/issues/${issue.number}`;

    const closed = Issue.parse(
      await (await send(context.fake, call(context.token, 'PATCH', path, { state: 'closed', labels: ['bug'] }))).json(),
    );
    const reopened = Issue.parse(
      await (await send(context.fake, call(context.token, 'PATCH', path, { state: 'open', body: 'new body' }))).json(),
    );

    expect(closed).toMatchObject({ state: 'closed', state_reason: 'completed', closed_at: '2026-11-13T09:00:00Z' });
    expect(closed.labels.map((label) => label.name)).toEqual(['bug']);
    expect(reopened).toMatchObject({ state: 'open', state_reason: 'reopened', closed_at: null, body: 'new body' });
  });

  test.concurrent('refuses an invalid state with 422 and an unknown issue with 404', async () => {
    const context = await ready();
    const issue = await createIssue(context, { title: 'x' });

    const invalid = await send(
      context.fake,
      call(context.token, 'PATCH', `/repos/${REPO}/issues/${issue.number}`, { state: 'done' }),
    );
    const missing = await send(context.fake, call(context.token, 'GET', `/repos/${REPO}/issues/999`));

    expect(invalid.status).toBe(422);
    expect(missing.status).toBe(404);
  });

  test.concurrent('answers 410 for a deleted issue', async () => {
    const context = await ready();
    const issue = await createIssue(context, { title: 'gone' });

    context.fake.deleteIssue(issue.number);
    const response = await send(context.fake, call(context.token, 'GET', `/repos/${REPO}/issues/${issue.number}`));

    expect(response.status).toBe(410);
  });

  test.concurrent('creates and lists comments and counts them on the issue', async () => {
    const context = await ready();
    const issue = await createIssue(context, { title: 'comments' });
    const path = `/repos/${REPO}/issues/${issue.number}/comments`;

    const created = await send(context.fake, call(context.token, 'POST', path, { body: 'Now also seen in staging' }));
    const listed = await send(context.fake, call(context.token, 'GET', path));
    const empty = await send(context.fake, call(context.token, 'POST', path, {}));
    const refreshed = Issue.parse(
      await (await send(context.fake, call(context.token, 'GET', `/repos/${REPO}/issues/${issue.number}`))).json(),
    );

    expect(created.status).toBe(201);
    const comment = Comment.parse(await created.json());
    expect(comment.html_url).toBe(`https://github.com/${REPO}/issues/${issue.number}#issuecomment-${comment.id}`);
    expect(
      z
        .array(Comment)
        .parse(await listed.json())
        .map((entry) => entry.body),
    ).toEqual(['Now also seen in staging']);
    expect(empty.status).toBe(422);
    expect(refreshed.comments).toBe(1);
  });

  test.concurrent('resetIssues empties the store but never reuses an issue number', async () => {
    const context = await ready();
    await createIssue(context, { title: 'one' });

    context.fake.resetIssues();
    const next = await createIssue(context, { title: 'two' });

    expect(context.fake.issues().map((issue) => issue.number)).toEqual([2]);
    expect(next.number).toBe(2);
  });
});

describe('fake GitHub API — search', () => {
  test.concurrent('finds an issue by a phrase in its body', async () => {
    const context = await ready();
    await createIssue(context, { title: 'a', body: 'facts\n\nfingerprint: ed-0123456789abcdef' });
    await createIssue(context, { title: 'b', body: 'fingerprint: ed-fedcba9876543210' });
    const q = encodeURIComponent(`repo:${REPO} is:issue "ed-0123456789abcdef" in:body`);

    const response = await send(context.fake, call(context.token, 'GET', `/search/issues?q=${q}`));

    expect(response.status).toBe(200);
    const body = Search.parse(await response.json());
    expect(body).toMatchObject({ total_count: 1, incomplete_results: false });
    expect(body.items.map((issue) => issue.title)).toEqual(['a']);
  });

  test.concurrent.each([
    ['a phrase only in the title with in:body', `repo:${REPO} is:issue "ed-0123456789abcdef" in:body`, 0],
    ['the phrase in the title with in:title', `repo:${REPO} "ed-0123456789abcdef" in:title`, 1],
    ['a word prefix (word-bounded match)', `repo:${REPO} "ed-0123456789abcde"`, 0],
    ['pull requests only', `repo:${REPO} is:pr "ed-0123456789abcdef"`, 0],
    ['closed issues only', `repo:${REPO} is:closed "ed-0123456789abcdef"`, 0],
    ['case-insensitive and open', `repo:${REPO} is:open "ED-0123456789ABCDEF"`, 1],
    ['a label filter', `repo:${REPO} label:bug "ed-0123456789abcdef"`, 1],
  ])('search with %s', async (_case, query, count) => {
    const context = await ready();
    await createIssue(context, { title: 'fingerprint: ed-0123456789abcdef', labels: ['bug'] });

    const response = await send(
      context.fake,
      call(context.token, 'GET', `/search/issues?q=${encodeURIComponent(query)}`),
    );

    expect(Search.parse(await response.json()).total_count).toBe(count);
  });

  test.concurrent('answers 422 for a repository outside the installation instead of an empty result', async () => {
    const context = await ready();
    await createIssue(context, { title: 'fingerprint: ed-0123456789abcdef' });

    const response = await send(
      context.fake,
      call(context.token, 'GET', `/search/issues?q=${encodeURIComponent('repo:acme/other "ed-0123456789abcdef"')}`),
    );

    expect(response.status).toBe(422);
    expect(ErrorBody.parse(await response.json()).errors?.[0]?.code).toBe('invalid');
  });

  test.concurrent('search has its own 30-per-minute budget, separate from the core budget', async () => {
    const context = await ready();
    const search = call(context.token, 'GET', `/search/issues?q=${encodeURIComponent('"ed-cccccccccccccccc"')}`);

    const statuses: number[] = [];
    let lastAllowed: Response | null = null;
    for (let index = 0; index < 30; index += 1) {
      lastAllowed = await send(context.fake, search);
      statuses.push(lastAllowed.status);
    }
    const exhausted = await send(context.fake, search);
    const core = await send(context.fake, call(context.token, 'GET', `/repos/${REPO}/labels`));
    context.advance(60_000);
    const nextMinute = await send(context.fake, search);

    expect(statuses.every((status) => status === 200)).toBe(true);
    expect(lastAllowed?.headers.get('x-ratelimit-resource')).toBe('search');
    expect(lastAllowed?.headers.get('x-ratelimit-limit')).toBe('30');
    expect(exhausted.status).toBe(403);
    expect(exhausted.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(core.status).toBe(200);
    expect(core.headers.get('x-ratelimit-resource')).toBe('core');
    expect(nextMinute.status).toBe(200);
  });

  test.concurrent('a new issue becomes searchable only after searchIndexDelayMs', async () => {
    const context = await ready({ searchIndexDelayMs: 30_000 });
    await createIssue(context, { title: 'x', body: 'fingerprint: ed-aaaaaaaaaaaaaaaa' });
    const search = call(context.token, 'GET', `/search/issues?q=${encodeURIComponent('"ed-aaaaaaaaaaaaaaaa"')}`);

    const early = Search.parse(await (await send(context.fake, search)).json());
    context.advance(30_000);
    const late = Search.parse(await (await send(context.fake, search)).json());

    expect(early.total_count).toBe(0);
    expect(late.total_count).toBe(1);
  });

  test.concurrent('finds an issue inserted directly (crash simulation)', async () => {
    const context = await ready();
    context.fake.insertIssue({ title: 'pre-existing', body: 'fingerprint: ed-bbbbbbbbbbbbbbbb' });

    const response = await send(
      context.fake,
      call(context.token, 'GET', `/search/issues?q=${encodeURIComponent('"ed-bbbbbbbbbbbbbbbb" in:body')}`),
    );

    expect(Search.parse(await response.json()).items.map((issue) => issue.number)).toEqual([1]);
    expect(context.fake.calls.filter((entry) => entry.path.endsWith('/issues') && entry.method === 'POST')).toEqual([]);
  });
});

describe('fake GitHub API — failure knobs', () => {
  test.concurrent('failWith answers the status for the given number of matching requests, then recovers', async () => {
    const context = await ready();
    context.fake.failWith(500, { 'x-fake': 'yes' }, { times: 2, match: `POST /repos/${REPO}/issues` });
    const create = call(context.token, 'POST', `/repos/${REPO}/issues`, { title: 'x' });

    const labels = await send(context.fake, call(context.token, 'GET', `/repos/${REPO}/labels`));
    const first = await send(context.fake, create);
    const second = await send(context.fake, create);
    const third = await send(context.fake, create);

    expect(labels.status).toBe(200);
    expect(first.status).toBe(500);
    expect(first.headers.get('x-fake')).toBe('yes');
    expect(second.status).toBe(500);
    expect(third.status).toBe(201);
    expect(context.fake.issues()).toHaveLength(1);
  });

  test.concurrent('failWith without times lasts until failWith(null)', async () => {
    const context = await ready();
    const labels = call(context.token, 'GET', `/repos/${REPO}/labels`);

    context.fake.failWith(503);
    const statuses = [(await send(context.fake, labels)).status, (await send(context.fake, labels)).status];
    context.fake.failWith(null);

    expect(statuses).toEqual([503, 503]);
    expect((await send(context.fake, labels)).status).toBe(200);
  });

  test.concurrent('rateLimitNext answers a secondary rate limit with retry-after, then recovers', async () => {
    const context = await ready();
    context.fake.rateLimitNext(1, { retryAfterSeconds: 2 });
    const labels = call(context.token, 'GET', `/repos/${REPO}/labels`);

    const limited = await send(context.fake, labels);
    const after = await send(context.fake, labels);

    expect(limited.status).toBe(403);
    expect(limited.headers.get('retry-after')).toBe('2');
    expect(ErrorBody.parse(await limited.json()).message).toContain('secondary rate limit');
    expect(after.status).toBe(200);
    expect(Number(after.headers.get('x-ratelimit-remaining'))).toBeLessThan(5000);
  });

  test.concurrent('rateLimitNext with resetInSeconds answers a primary rate limit', async () => {
    const context = await ready();
    context.fake.rateLimitNext(1, { resetInSeconds: 30, status: 429 });

    const limited = await send(context.fake, call(context.token, 'GET', `/repos/${REPO}/labels`));

    expect(limited.status).toBe(429);
    expect(limited.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(limited.headers.get('x-ratelimit-reset')).toBe(String(Math.floor(context.clock.nowMs() / 1000) + 30));
    expect(limited.headers.get('retry-after')).toBeNull();
  });

  test.concurrent('the HTTP knobs drive the same state and are not recorded as calls', async () => {
    const context = await ready();
    await createIssue(context, { title: 'x' });

    const fail = await context.fake.request(`${API}/__failWith`, {
      method: 'POST',
      body: JSON.stringify({ status: 502, times: 1 }),
    });
    const failed = await send(context.fake, call(context.token, 'GET', `/repos/${REPO}/labels`));
    await context.fake.request(`${API}/__rateLimitNext`, {
      method: 'POST',
      body: JSON.stringify({ n: 1, retryAfter: 5 }),
    });
    const limited = await send(context.fake, call(context.token, 'GET', `/repos/${REPO}/labels`));
    await context.fake.request(`${API}/__issues/1`, { method: 'POST', body: JSON.stringify({ state: 'closed' }) });
    const closedByHuman = context.fake.issues()[0]?.state;
    await context.fake.request(`${API}/__reset-issues`, { method: 'POST' });
    const calls = z
      .array(z.object({ method: z.string(), path: z.string(), status: z.number() }))
      .parse(await (await context.fake.request(`${API}/__calls`)).json());

    expect(fail.status).toBe(200);
    expect(failed.status).toBe(502);
    expect(limited.headers.get('retry-after')).toBe('5');
    expect(closedByHuman).toBe('closed');
    expect(context.fake.issues()).toEqual([]);
    expect(calls.map((entry) => `${entry.method} ${entry.status}`)).toEqual([
      'POST 201',
      'POST 201',
      'GET 502',
      'GET 403',
    ]);
    expect(calls.every((entry) => !entry.path.startsWith('/__'))).toBe(true);
    expect((await context.fake.request(`${API}/__calls`, { method: 'DELETE' })).status).toBe(200);
    expect(context.fake.calls).toEqual([]);
  });

  test.concurrent('never records a credential in the call log', async () => {
    const context = await ready();
    await send(context.fake, call(context.token, 'GET', `/repos/${REPO}/labels`));

    const serialized = JSON.stringify(context.fake.calls);

    expect(serialized).not.toContain(context.token);
    expect(serialized).not.toContain('Bearer');
  });

  test.concurrent('redacts credential-bearing query parameters in the call log', async () => {
    const context = await ready();

    await context.fake.request(`${API}/repos/${REPO}/labels?access_token=${context.token}&per_page=5`);

    expect(context.fake.calls.at(-1)?.query).toEqual({ access_token: '[redacted]', per_page: '5' });
    expect(JSON.stringify(context.fake.calls)).not.toContain(context.token);
  });
});

describe('fake GitHub API — timeline, pull requests and pull request search', () => {
  async function knob(context: Awaited<ReturnType<typeof ready>>, path: string, body: unknown) {
    return context.fake.request(`${API}${path}`, { method: 'POST', body: JSON.stringify(body) });
  }

  async function read(context: Awaited<ReturnType<typeof ready>>, path: string) {
    return send(context.fake, call(context.token, 'GET', path));
  }

  test.concurrent('creates merged and open pull requests through a knob and serves them', async () => {
    const context = await ready();
    const created = await knob(context, '/__pulls', { title: 'fix: a', body: 'Backport of #9 (u)', files: ['a.ts'] });
    const open = await knob(context, '/__pulls', { title: 'wip', merged: false });

    expect(created.status).toBe(201);
    const merged = Pull.parse(await created.json());
    expect(merged).toMatchObject({ number: 1, state: 'closed', merged: true, body: 'Backport of #9 (u)' });
    expect(merged.merge_commit_sha).toMatch(/^[0-9a-f]{40}$/);
    expect(merged.merged_at).toBe('2026-11-13T09:00:00Z');
    expect(Pull.parse(await open.json())).toMatchObject({
      number: 2,
      state: 'open',
      merged: false,
      merged_at: null,
      merge_commit_sha: null,
    });
    const fetched = await read(context, `/repos/${REPO}/pulls/1`);
    expect(Pull.parse(await fetched.json())).toEqual(merged);
    expect(await (await read(context, `/repos/${REPO}/pulls/1/files`)).json()).toEqual([
      { filename: 'a.ts', status: 'modified' },
    ]);
    expect((await read(context, `/repos/${REPO}/pulls/99`)).status).toBe(404);
    expect((await read(context, `/repos/${REPO}/pulls/99/files`)).status).toBe(404);
    expect((await read(context, '/repos/acme/other/pulls/1')).status).toBe(404);
  });

  test.concurrent(
    'a pull request knob edits an open pull request: draft, body, close and merge, each bumping updated_at',
    async () => {
      const context = await ready();
      await knob(context, '/__pulls', { title: 'wip', merged: false, draft: true, body: 'Closes #1' });
      const list = async () =>
        z
          .array(PullListItem)
          .parse(await (await read(context, `/repos/${REPO}/pulls?state=all&sort=updated&direction=desc`)).json());
      const [created] = await list();

      context.advance(60_000);
      const ready1 = await knob(context, '/__pulls/1', { draft: false, body: 'Closes #2' });
      const [edited] = await list();
      context.advance(60_000);
      const closed = await knob(context, '/__pulls/1', { state: 'closed' });
      context.advance(60_000);
      const merged = await knob(context, '/__pulls/1', { merged: true });

      expect(created).toMatchObject({ draft: true, body: 'Closes #1' });
      expect(ready1.status).toBe(200);
      expect(edited).toMatchObject({ draft: false, body: 'Closes #2', state: 'open' });
      expect(edited?.updated_at).not.toBe(created?.updated_at);
      expect(Pull.parse(await closed.json())).toMatchObject({ state: 'closed', merged: false });
      expect(Pull.parse(await merged.json())).toMatchObject({ state: 'closed', merged: true });
      expect((await knob(context, '/__pulls/99', { draft: false })).status).toBe(404);
      expect((await knob(context, '/__pulls/1', { state: 'merged' })).status).toBe(400);
    },
  );

  test.concurrent('answers the pull requests of a commit by its merge commit sha', async () => {
    const context = await ready();
    const merged = Pull.parse(await (await knob(context, '/__pulls', { title: 'fix' })).json());
    await knob(context, '/__pulls', { title: 'other' });

    const found = await read(context, `/repos/${REPO}/commits/${merged.merge_commit_sha}/pulls`);
    const none = await read(context, `/repos/${REPO}/commits/${'0'.repeat(40)}/pulls`);

    expect(
      z
        .array(Pull)
        .parse(await found.json())
        .map((pull) => pull.number),
    ).toEqual([1]);
    expect(await none.json()).toEqual([]);
  });

  test.concurrent(
    'records closed, reopened and cross-referenced events, closing with a commit through a knob',
    async () => {
      const context = await ready();
      await createIssue(context, { title: 'x' });
      const pull = Pull.parse(await (await knob(context, '/__pulls', { title: 'fix' })).json());

      await knob(context, '/__issues/1', { state: 'closed' });
      await knob(context, '/__issues/1', { state: 'open' });
      const closed = await knob(context, '/__issues/1/close', { pull: pull.number });
      const timeline = z
        .array(TimelineEvent)
        .parse(await (await read(context, `/repos/${REPO}/issues/1/timeline`)).json());

      expect(closed.status).toBe(200);
      expect(timeline.map((event) => event.event)).toEqual(['closed', 'reopened', 'cross-referenced', 'closed']);
      expect(timeline[0]).toMatchObject({ commit_id: null, state_reason: 'completed' });
      expect(timeline[1]).toMatchObject({ state_reason: 'reopened' });
      expect(timeline[2]?.source?.issue).toEqual({
        number: pull.number,
        html_url: `https://github.com/${REPO}/pull/${pull.number}`,
        pull_request: { url: expect.stringContaining(`/pulls/${pull.number}`) },
      });
      expect(timeline[3]).toMatchObject({ commit_id: pull.merge_commit_sha, state_reason: 'completed' });
    },
  );

  test.concurrent(
    'closes without a commit or a cross reference and records a not planned reason on request',
    async () => {
      const context = await ready();
      await createIssue(context, { title: 'x' });
      const pull = Pull.parse(await (await knob(context, '/__pulls', { title: 'fix' })).json());

      await knob(context, '/__issues/1/close', {
        pull: pull.number,
        via_commit: false,
        cross_reference: false,
        state_reason: 'not_planned',
      });

      expect(context.fake.timeline(1)).toEqual([
        expect.objectContaining({ event: 'closed', commit_id: null, state_reason: 'not_planned' }),
      ]);
    },
  );

  test.concurrent('adds a cross reference without closing, and paginates the timeline', async () => {
    const context = await ready();
    await createIssue(context, { title: 'x' });
    const pull = Pull.parse(await (await knob(context, '/__pulls', { title: 'fix' })).json());
    for (let index = 0; index < 3; index += 1) {
      await knob(context, '/__issues/1/cross-references', { pull: pull.number });
    }

    const first = await read(context, `/repos/${REPO}/issues/1/timeline?per_page=2&page=1`);
    const second = await read(context, `/repos/${REPO}/issues/1/timeline?per_page=2&page=2`);

    expect(z.array(TimelineEvent).parse(await first.json())).toHaveLength(2);
    expect(first.headers.get('link')).toContain('rel="next"');
    expect(z.array(TimelineEvent).parse(await second.json())).toHaveLength(1);
    expect(second.headers.get('link')).not.toContain('rel="next"');
    expect(context.fake.issues()[0]?.state).toBe('open');
    expect((await read(context, `/repos/${REPO}/issues/9/timeline`)).status).toBe(404);
  });

  test.concurrent('refuses a bad knob, an unknown issue and an unknown pull request', async () => {
    const context = await ready();
    await createIssue(context, { title: 'x' });

    const statuses = await Promise.all([
      knob(context, '/__pulls', { merged: true }),
      knob(context, '/__pulls', { title: 'x', merge_commit_sha: 'not-a-sha' }),
      knob(context, '/__issues/1/close', { pull: 'one' }),
      knob(context, '/__issues/9/close', {}),
      knob(context, '/__issues/1/close', { pull: 99 }),
      knob(context, '/__issues/1/cross-references', { pull: 'one' }),
      knob(context, '/__issues/9/cross-references', { pull: 1 }),
      knob(context, '/__issues/1/cross-references', { pull: 99 }),
    ]).then((responses) => responses.map((response) => response.status));

    expect(statuses).toEqual([400, 400, 400, 404, 404, 400, 404, 404]);
    expect(context.fake.issues()[0]?.state).toBe('open');
  });

  test.concurrent('searches merged pull requests by a phrase of their body, word-bounded', async () => {
    const context = await ready();
    await createIssue(context, { title: 'Backport of #1 in an issue title', body: 'Backport of #1' });
    await knob(context, '/__pulls', {
      title: 'a',
      body: 'Backport of #1 (https://x, squash merge) to `release/1.1.x`.',
    });
    await knob(context, '/__pulls', { title: 'b', body: 'Backport of #10 (https://x)' });
    await knob(context, '/__pulls', { title: 'c', body: 'Backport of #1 (https://x)', merged: false });
    const search = async (query: string) =>
      PullSearch.parse(await (await read(context, `/search/issues?q=${encodeURIComponent(query)}`)).json());

    const merged = await search(`repo:${REPO} is:pr is:merged in:body "Backport of #1"`);
    const anyState = await search(`repo:${REPO} is:pr in:body "Backport of #1"`);
    const closed = await search(`repo:${REPO} is:pr is:closed in:body "Backport of #1"`);
    const inTitle = await search(`repo:${REPO} is:pr in:title "Backport of #1"`);

    expect(merged.items.map((item) => item.number)).toEqual([2]);
    expect(merged.items[0]).toMatchObject({
      state: 'closed',
      html_url: `https://github.com/${REPO}/pull/2`,
      pull_request: { merged_at: '2026-11-13T09:00:00Z' },
    });
    expect(anyState.items.map((item) => item.number)).toEqual([4, 2]);
    expect(closed.items.map((item) => item.number)).toEqual([2]);
    expect(inTitle.total_count).toBe(0);
  });

  test.concurrent('reset issues clears the pull requests as well', async () => {
    const context = await ready();
    await knob(context, '/__pulls', { title: 'a' });

    await knob(context, '/__reset-issues', {});

    expect(context.fake.pulls()).toEqual([]);
    expect((await read(context, `/repos/${REPO}/pulls/1`)).status).toBe(404);
  });

  test.concurrent('the state knob shows pull requests and timelines', async () => {
    const context = await ready();
    await createIssue(context, { title: 'x' });
    context.fake.insertPull({ title: 'fix' });
    context.fake.closeIssue(1, { pull: 2 });

    const state = z
      .object({
        issues: z.array(z.object({ timeline: z.array(TimelineEvent) })),
        pulls: z.array(Pull),
      })
      .parse(await (await context.fake.request(`${API}/__state`)).json());

    expect(state.pulls.map((pull) => pull.number)).toEqual([2]);
    expect(state.issues[0]?.timeline.map((event) => event.event)).toEqual(['cross-referenced', 'closed']);
  });

  test.concurrent('the real transport and the fix detection find a fix and its backport through it', async () => {
    const context = await ready();
    await createIssue(context, { title: 'x' });
    const fix = context.fake.insertPull({ title: 'fix: origin' });
    const backport = context.fake.insertPull({ title: 'fix(1.2): origin', body: `Backport of #${fix.number} (url)` });
    context.fake.insertPull({ title: 'unrelated', body: 'Backport of #99 (url)' });
    context.fake.closeIssue(1, { pull: fix.number });
    const transport = createGithubAppTransport(
      {
        apiBaseUrl: API,
        appId: '4242',
        privateKey: KEY.privateKeyPem,
        repo: { owner: 'acme', name: 'shop' },
      },
      (url, init) => context.fake.request(url, init),
      context.clock,
    );

    const detection = await detectFixes(
      { transport, clock: context.clock, repo: { owner: 'acme', name: 'shop' } },
      { issueNumber: 1, linkedPulls: [], excludedPulls: [] },
    );

    expect(detection).toMatchObject({
      status: 'found',
      fixes: [
        {
          prNumber: fix.number,
          mergeSha: fix.merge_commit_sha,
          source: 'close_commit',
          backports: [{ prNumber: backport.number }],
        },
      ],
    });
  });
});

describe('fake GitHub API — release tags and compare', () => {
  async function knob(context: Awaited<ReturnType<typeof ready>>, path: string, body: unknown) {
    return context.fake.request(`${API}${path}`, { method: 'POST', body: JSON.stringify(body) });
  }

  async function compare(context: Awaited<ReturnType<typeof ready>>, base: string, head: string) {
    const response = await send(context.fake, call(context.token, 'GET', `/repos/${REPO}/compare/${base}...${head}`));
    return { status: response.status, body: await response.json() };
  }

  test.concurrent('a tag knob declares what a release contains and compare answers from it', async () => {
    const context = await ready();
    const merged = Pull.parse(await (await knob(context, '/__pulls', { title: 'fix' })).json());
    const later = Pull.parse(await (await knob(context, '/__pulls', { title: 'later fix' })).json());
    const other = Pull.parse(await (await knob(context, '/__pulls', { title: 'other line' })).json());
    const tip = 'e'.repeat(40);
    const created = await knob(context, '/__tags', {
      tag: 'v1.116.0',
      tip,
      contains: [merged.merge_commit_sha],
      diverged: [other.merge_commit_sha],
    });

    expect(created.status).toBe(201);
    expect(await created.json()).toEqual({
      tag: 'v1.116.0',
      tip,
      contains: [merged.merge_commit_sha, tip],
      diverged: [other.merge_commit_sha],
    });
    expect((await compare(context, merged.merge_commit_sha ?? '', 'v1.116.0')).body).toMatchObject({ status: 'ahead' });
    expect((await compare(context, tip, 'v1.116.0')).body).toMatchObject({ status: 'identical' });
    expect((await compare(context, other.merge_commit_sha ?? '', 'v1.116.0')).body).toMatchObject({
      status: 'diverged',
    });
    expect((await compare(context, later.merge_commit_sha ?? '', 'v1.116.0')).body).toMatchObject({ status: 'behind' });
  });

  test.concurrent('compare is 404 for an unknown tag, an unknown commit and another repository', async () => {
    const context = await ready();
    const merged = Pull.parse(await (await knob(context, '/__pulls', { title: 'fix' })).json());
    await knob(context, '/__tags', { tag: 'v1.116.0', contains: [merged.merge_commit_sha] });
    const sha = merged.merge_commit_sha ?? '';

    expect((await compare(context, sha, 'v9.9.9')).status).toBe(404);
    expect((await compare(context, 'f'.repeat(40), 'v1.116.0')).status).toBe(404);
    const elsewhere = await send(
      context.fake,
      call(context.token, 'GET', `/repos/acme/other/compare/${sha}...v1.116.0`),
    );
    expect(elsewhere.status).toBe(404);
    const noCredential = await context.fake.request(`${API}/repos/${REPO}/compare/${sha}...v1.116.0`);
    expect(noCredential.status).toBe(401);
  });

  test.concurrent(
    'a tag knob replaces the tag of the same name, refuses a bad body and is cleared by reset',
    async () => {
      const context = await ready();
      const merged = Pull.parse(await (await knob(context, '/__pulls', { title: 'fix' })).json());
      const sha = merged.merge_commit_sha ?? '';
      await knob(context, '/__tags', { tag: 'v1.116.0', contains: [sha] });
      await knob(context, '/__tags', { tag: 'v1.116.0', contains: [] });

      expect((await compare(context, sha, 'v1.116.0')).body).toMatchObject({ status: 'behind' });
      expect(context.fake.tags()).toEqual([{ tag: 'v1.116.0', tip: null, contains: [], diverged: [] }]);
      const statuses = await Promise.all([
        knob(context, '/__tags', {}),
        knob(context, '/__tags', { tag: 'v1/../x' }),
        knob(context, '/__tags', { tag: 'v1.0.0', contains: ['not-a-sha'] }),
      ]).then((responses) => responses.map((response) => response.status));
      expect(statuses).toEqual([400, 400, 400]);
      const state = z
        .object({ tags: z.array(z.object({ tag: z.string() })) })
        .parse(await (await context.fake.request(`${API}/__state`)).json());
      expect(state.tags).toEqual([{ tag: 'v1.116.0' }]);

      await knob(context, '/__reset-issues', {});
      expect(context.fake.tags()).toEqual([]);
    },
  );

  test.concurrent('the real transport reads the relation through it', async () => {
    const context = await ready();
    const merged = context.fake.insertPull({ title: 'fix' });
    context.fake.setTag({ tag: 'v1.116.0', contains: [merged.merge_commit_sha ?? ''] });
    const transport = createGithubAppTransport(
      {
        apiBaseUrl: API,
        appId: '4242',
        privateKey: KEY.privateKeyPem,
        repo: { owner: 'acme', name: 'shop' },
      },
      (url, init) => context.fake.request(url, init),
      context.clock,
    );

    expect(await transport.compareCommits(merged.merge_commit_sha ?? '', 'v1.116.0')).toEqual({
      status: 'ok',
      data: { kind: 'compared', relation: 'ahead' },
    });
    expect(await transport.compareCommits(merged.merge_commit_sha ?? '', 'v2.0.0')).toEqual({
      status: 'ok',
      data: { kind: 'not_found' },
    });
  });
});

describe('fake GitHub API — lists at their limits', () => {
  test.concurrent(
    'lists at most 3,000 files of a pull request, with a next link on every page but the last',
    async () => {
      const { fake, token } = await ready();
      const wide = fake.insertPull({
        title: 'wide',
        files: Array.from({ length: 3_200 }, (_, index) => `apps/backend/f${index}.ts`),
      });

      const first = await send(
        fake,
        call(token, 'GET', `/repos/${REPO}/pulls/${wide.number}/files?per_page=100&page=1`),
      );
      const last = await send(
        fake,
        call(token, 'GET', `/repos/${REPO}/pulls/${wide.number}/files?per_page=100&page=30`),
      );
      const beyond = await send(
        fake,
        call(token, 'GET', `/repos/${REPO}/pulls/${wide.number}/files?per_page=100&page=31`),
      );

      expect(first.headers.get('link')).toContain('rel="next"');
      expect(last.headers.get('link') ?? '').not.toContain('rel="next"');
      expect(z.array(z.unknown()).parse(await last.json())).toHaveLength(100);
      expect(z.array(z.unknown()).parse(await beyond.json())).toEqual([]);
    },
  );
});

describe('fake GitHub API — issue and pull request lists', () => {
  type Context = Awaited<ReturnType<typeof ready>>;

  async function listIssues(context: Context, query = '', repo = REPO) {
    return send(context.fake, call(context.token, 'GET', `/repos/${repo}/issues${query}`));
  }

  async function listPulls(context: Context, query = '', repo = REPO) {
    return send(context.fake, call(context.token, 'GET', `/repos/${repo}/pulls${query}`));
  }

  test.concurrent(
    'lists issues and pull requests together, newest created first by default and open only',
    async () => {
      const context = await ready();
      context.fake.insertIssue({ title: 'first', assignees: ['alice'] });
      context.advance(60_000);
      context.fake.insertPull({ title: 'open pull', merged: false });
      context.advance(60_000);
      context.fake.insertIssue({ title: 'closed one', state: 'closed' });
      context.fake.insertPull({ title: 'merged pull' });
      context.advance(60_000);
      context.fake.insertIssue({ title: 'third' });

      const response = await listIssues(context);
      const items = z.array(ListedIssue).parse(await response.json());

      expect(response.status).toBe(200);
      expect(items.map((item) => item.number)).toEqual([5, 2, 1]);
      expect(items.map((item) => Boolean(item.pull_request))).toEqual([false, true, false]);
      expect(items[2]).toMatchObject({ assignees: [{ login: 'alice' }], created_at: '2026-11-13T09:00:00Z' });
    },
  );

  test.concurrent('sorts by update time in either direction, and since keeps the item at the cursor', async () => {
    const context = await ready();
    context.fake.insertIssue({ title: 'old' });
    context.advance(60_000);
    context.fake.insertPull({ title: 'at the cursor', merged: false });
    const cursor = context.fake.pulls()[0]?.updated_at ?? '';
    context.advance(60_000);
    context.fake.insertIssue({ title: 'newer' });

    const ascending = z
      .array(ListedIssue)
      .parse(await (await listIssues(context, '?sort=updated&direction=asc')).json());
    const descending = z
      .array(ListedIssue)
      .parse(await (await listIssues(context, '?sort=updated&direction=desc')).json());
    const since = z
      .array(ListedIssue)
      .parse(
        await (await listIssues(context, `?sort=updated&direction=asc&since=${encodeURIComponent(cursor)}`)).json(),
      );

    expect(cursor).toBe('2026-11-13T09:01:00Z');
    expect(ascending.map((item) => item.number)).toEqual([1, 2, 3]);
    expect(descending.map((item) => item.number)).toEqual([3, 2, 1]);
    expect(since.map((item) => item.number)).toEqual([2, 3]);
  });

  test.concurrent('an edit or a comment moves an issue to the end of the update order', async () => {
    const context = await ready();
    const first = await createIssue(context, { title: 'first' });
    context.advance(60_000);
    await createIssue(context, { title: 'second' });
    context.advance(60_000);
    await send(
      context.fake,
      call(context.token, 'POST', `/repos/${REPO}/issues/${first.number}/comments`, { body: 'hello' }),
    );

    const items = z.array(ListedIssue).parse(await (await listIssues(context, '?sort=updated&direction=asc')).json());

    expect(items.map((item) => item.number)).toEqual([2, 1]);
  });

  test.concurrent('refuses an unknown state and a since that is not a time with 422', async () => {
    const context = await ready();

    const state = await listIssues(context, '?state=bogus');
    const since = await listIssues(context, '?since=yesterday');
    const pullState = await listPulls(context, '?state=bogus');

    expect([state.status, since.status, pullState.status]).toEqual([422, 422, 422]);
  });

  test.concurrent('pages a list by per_page and the Link header, newest update last when ascending', async () => {
    const context = await ready();
    for (let index = 0; index < 5; index += 1) {
      context.fake.insertIssue({ title: ` issue ${index}` });
      context.advance(1_000);
    }
    const query = (page: number) => `?sort=updated&direction=asc&per_page=2&page=${page}`;

    const first = await listIssues(context, query(1));
    const last = await listIssues(context, query(3));

    expect(
      z
        .array(ListedIssue)
        .parse(await first.json())
        .map((item) => item.number),
    ).toEqual([1, 2]);
    expect(first.headers.get('link')).toContain('rel="next"');
    expect(
      z
        .array(ListedIssue)
        .parse(await last.json())
        .map((item) => item.number),
    ).toEqual([5]);
    expect(last.headers.get('link')).not.toContain('rel="next"');
  });

  test.concurrent(
    'answers 304 to the ETag of a list without spending the core budget, until the list changes',
    async () => {
      const context = await ready();
      context.fake.insertIssue({ title: 'one' });
      context.fake.insertPull({ title: 'a pull', merged: false });
      const conditional = (path: string, etag: string) =>
        context.fake.request(`${API}/repos/${REPO}/${path}`, {
          headers: { authorization: `Bearer ${context.token}`, 'if-none-match': etag },
        });
      const issues = await listIssues(context);
      const pulls = await listPulls(context);
      const issuesEtag = issues.headers.get('etag') ?? '';
      const pullsEtag = pulls.headers.get('etag') ?? '';

      const issuesAgain = await conditional('issues', issuesEtag);
      const pullsAgain = await conditional('pulls', pullsEtag);
      context.advance(60_000);
      context.fake.insertIssue({ title: 'two' });
      const issuesChanged = await conditional('issues', issuesEtag);
      const pullsStill = await conditional('pulls', pullsEtag);

      expect(issuesEtag).toMatch(/^W\/"[0-9a-f]{40}"$/);
      expect([issuesAgain.status, pullsAgain.status]).toEqual([304, 304]);
      expect(await issuesAgain.text()).toBe('');
      expect(issuesAgain.headers.get('x-ratelimit-remaining')).toBe(pulls.headers.get('x-ratelimit-remaining'));
      expect(issuesChanged.status).toBe(200);
      expect(issuesChanged.headers.get('etag')).not.toBe(issuesEtag);
      expect(pullsStill.status).toBe(304);
    },
  );

  test.concurrent(
    'lists pull requests newest update first with head, base, author and draft and no merged flag',
    async () => {
      const context = await ready();
      context.fake.insertPull({ title: 'merged', headRef: 'issue/7', body: 'Closes #7' });
      context.advance(60_000);
      const created = await context.fake.request(`${API}/__pulls`, {
        method: 'POST',
        body: JSON.stringify({
          title: 'draft',
          merged: false,
          draft: true,
          author: 'bob',
          head_ref: 'issue/9',
          base_ref: 'release/1.2',
        }),
      });
      context.advance(60_000);
      context.fake.insertPull({ title: 'dropped', merged: false, state: 'closed' });

      const all = z
        .array(ListedPull)
        .parse(await (await listPulls(context, '?state=all&sort=updated&direction=desc')).json());
      const open = z.array(ListedPull).parse(await (await listPulls(context)).json());
      const closed = z
        .array(ListedPull)
        .parse(await (await listPulls(context, '?state=closed&sort=updated&direction=asc')).json());
      const detail = Pull.parse(
        await (await send(context.fake, call(context.token, 'GET', `/repos/${REPO}/pulls/1`))).json(),
      );

      expect(created.status).toBe(201);
      expect(all.map((pull) => pull.title)).toEqual(['dropped', 'draft', 'merged']);
      expect(all[1]).toMatchObject({
        state: 'open',
        draft: true,
        user: { login: 'bob' },
        head: { ref: 'issue/9' },
        base: { ref: 'release/1.2' },
        merged_at: null,
      });
      expect(all[2]).toMatchObject({ state: 'closed', draft: false, head: { ref: 'issue/7' }, base: { ref: 'main' } });
      expect(all[2]?.head.sha).toMatch(/^[0-9a-f]{40}$/);
      expect(all[2]?.head.sha).not.toBe(all[2]?.merge_commit_sha);
      expect(all.every((pull) => pull.merged === undefined)).toBe(true);
      expect(open.map((pull) => pull.title)).toEqual(['draft']);
      expect(closed.map((pull) => pull.title)).toEqual(['merged', 'dropped']);
      expect(detail).toMatchObject({ merged: true, number: 1 });
    },
  );
});

describe('fake GitHub API — more than one repository', () => {
  const OTHER = 'acme/kiosk';
  type Context = Awaited<ReturnType<typeof ready>>;

  async function get(context: Context, path: string) {
    return send(context.fake, call(context.token, 'GET', path));
  }

  test.concurrent(
    'serves each repository its own numbers, labels and lists behind one installation token',
    async () => {
      const context = await ready({ repos: [OTHER] });
      const kiosk = context.fake.repo(OTHER);
      const mine = await createIssue(context, { title: 'shop issue', labels: ['only-here'] });
      const theirs = Issue.parse(
        await (
          await send(context.fake, call(context.token, 'POST', `/repos/${OTHER}/issues`, { title: 'kiosk issue' }))
        ).json(),
      );
      kiosk.insertPull({ title: 'kiosk pull', merged: false });

      const ownList = z.array(ListedIssue).parse(await (await get(context, `/repos/${REPO}/issues`)).json());
      const otherList = z.array(ListedIssue).parse(await (await get(context, `/repos/${OTHER}/issues`)).json());
      const otherPulls = z.array(ListedPull).parse(await (await get(context, `/repos/${OTHER}/pulls`)).json());
      const ownPulls = z.array(ListedPull).parse(await (await get(context, `/repos/${REPO}/pulls`)).json());

      expect([mine.number, theirs.number]).toEqual([1, 1]);
      expect(theirs.html_url).toBe(`https://github.com/${OTHER}/issues/1`);
      expect(ownList.map((item) => item.number)).toEqual([1]);
      expect(otherList.map((item) => item.number)).toEqual([2, 1]);
      expect(otherPulls.map((pull) => pull.title)).toEqual(['kiosk pull']);
      expect(ownPulls).toEqual([]);
      expect(context.fake.labels().map((label) => label.name)).toContain('only-here');
      expect(kiosk.labels().map((label) => label.name)).not.toContain('only-here');
      expect(context.fake.calls.filter((entry) => entry.path === '/app/installations/77/access_tokens')).toHaveLength(
        1,
      );
      expect(context.fake.calls.at(-1)).toMatchObject({ auth: 'installation', status: 200 });
    },
  );

  test.concurrent(
    'a repository nobody added is 404 on every route, and search keeps to the repository asked for',
    async () => {
      const context = await ready({ repos: [OTHER] });
      await createIssue(context, { title: 'x', body: 'fingerprint ed-0123456789abcdef in shop' });
      context.fake.repo(OTHER).insertIssue({ title: 'x', body: 'fingerprint ed-0123456789abcdef in kiosk' });
      const search = async (repo: string) =>
        Search.parse(
          await (
            await get(
              context,
              `/search/issues?q=${encodeURIComponent(`repo:${repo} is:issue "ed-0123456789abcdef" in:body`)}`,
            )
          ).json(),
        );

      const unknownIssues = await get(context, '/repos/acme/private-notes/issues');
      const unknownPulls = await get(context, '/repos/acme/private-notes/pulls');
      const unknownLabels = await get(context, '/repos/acme/private-notes/labels');
      const anonymous = await context.fake.request(`${API}/repos/${OTHER}/issues`);

      expect([unknownIssues.status, unknownPulls.status, unknownLabels.status, anonymous.status]).toEqual([
        404, 404, 404, 401,
      ]);
      expect((await search(REPO)).items.map((item) => item.html_url)).toEqual([`https://github.com/${REPO}/issues/1`]);
      expect((await search(OTHER)).items.map((item) => item.html_url)).toEqual([
        `https://github.com/${OTHER}/issues/1`,
      ]);
    },
  );

  test.concurrent('addRepo serves a repository later, and refuses one that is served or not owner/repo', async () => {
    const context = await ready();

    const added = context.fake.addRepo(OTHER, { labels: [{ name: 'kiosk-only', color: 'ededed' }] });
    added.insertIssue({ title: 'late' });

    expect(added.slug).toBe(OTHER);
    expect(context.fake.repo(OTHER)).toBe(added);
    expect(added.labels().map((label) => label.name)).toEqual(['kiosk-only']);
    expect(z.array(ListedIssue).parse(await (await get(context, `/repos/${OTHER}/issues`)).json())).toHaveLength(1);
    expect(() => context.fake.addRepo(OTHER)).toThrow('already served');
    expect(() => context.fake.addRepo(REPO.toUpperCase())).toThrow('already served');
    expect(() => context.fake.addRepo('no-slash')).toThrow('not <owner>/<repo>');
    expect(() => context.fake.repo('acme/missing')).toThrow('not served');
  });

  test.concurrent('the knobs take ?repo= and POST /__repos adds a repository', async () => {
    const context = await ready();
    const knob = (path: string, body: unknown) =>
      context.fake.request(`${API}${path}`, { method: 'POST', body: JSON.stringify(body) });

    const added = await knob('/__repos', { repo: OTHER });
    const again = await knob('/__repos', { repo: OTHER });
    const invalid = await knob('/__repos', { repo: 'no-slash' });
    const pull = await knob(`/__pulls?repo=${OTHER}`, { title: 'kiosk pull' });
    const unknown = await knob('/__pulls?repo=acme/missing', { title: 'x' });
    const ownPulls = context.fake.pulls();
    const state = z
      .object({ pulls: z.array(z.object({ title: z.string() })) })
      .parse(await (await context.fake.request(`${API}/__state?repo=${OTHER}`)).json());
    await knob(`/__reset-issues?repo=${OTHER}`, {});

    expect([added.status, again.status, invalid.status, pull.status, unknown.status]).toEqual([
      201, 409, 400, 201, 404,
    ]);
    expect(ownPulls).toEqual([]);
    expect(state.pulls.map((entry) => entry.title)).toEqual(['kiosk pull']);
    expect(context.fake.repo(OTHER).pulls()).toEqual([]);
  });

  test.concurrent(
    'the real transport lists the issues and pull requests of two repositories through one token, and an issue the App filed has no human author',
    async () => {
      const context = await ready({ repos: [OTHER] });
      context.fake.insertIssue({ title: 'shop issue' });
      context.fake.insertPull({ title: 'shop pull', merged: false, author: 'alice' });
      context.fake.repo(OTHER).insertIssue({ title: 'kiosk issue', assignees: ['bob'] });
      const transports = createGithubAppTransports(
        { apiBaseUrl: API, appId: '4242', privateKey: KEY.privateKeyPem },
        (url, init) => context.fake.request(url, init),
        context.clock,
      );
      const itemsOf = <T>(result: GithubResult<GithubListRead<T>>): T[] => {
        if (result.status !== 'ok' || result.data.kind !== 'page') throw new Error('not a page');
        return result.data.items;
      };
      const mints = () =>
        context.fake.calls.filter((entry) => entry.path === '/app/installations/77/access_tokens').length;
      const mintedBefore = mints();

      const own = await transports
        .forRepo({ owner: 'acme', name: 'shop' })
        .listIssues({ state: 'open', since: null, page: 1, etag: null });
      const ownPulls = await transports
        .forRepo({ owner: 'acme', name: 'shop' })
        .listPulls({ state: 'open', page: 1, etag: null });
      const other = await transports
        .forRepo({ owner: 'acme', name: 'kiosk' })
        .listIssues({ state: 'open', since: null, page: 1, etag: null });
      const missing = await transports
        .forRepo({ owner: 'acme', name: 'private-notes' })
        .listIssues({ state: 'open', since: null, page: 1, etag: null });

      expect(itemsOf(own).map((issue) => issue.title)).toEqual(['shop issue']);
      expect(itemsOf(ownPulls)).toMatchObject([{ title: 'shop pull', headRef: 'branch-2', author: 'alice' }]);
      expect(itemsOf(other)).toMatchObject([{ title: 'kiosk issue', authorLogin: null }]);
      expect(itemsOf(other)[0]).not.toHaveProperty('assignees');
      expect(missing).toEqual({ status: 'http_error', code: 404 });
      expect(mints() - mintedBefore).toBe(1);
    },
  );
});

describe('fake GitHub API — checks, reviews and closing references', () => {
  const OTHER = 'acme/kiosk';
  type Context = Awaited<ReturnType<typeof ready>>;
  const CheckRuns = z.object({
    total_count: z.number(),
    check_runs: z.array(
      z.object({
        id: z.number(),
        name: z.string(),
        head_sha: z.string(),
        status: z.string(),
        conclusion: z.string().nullable(),
      }),
    ),
  });
  const CombinedStatus = z.object({
    state: z.string(),
    sha: z.string(),
    total_count: z.number(),
    statuses: z.array(z.object({ id: z.number(), state: z.string(), context: z.string() })),
  });
  const Reviews = z.array(
    z.object({
      id: z.number(),
      user: z.object({ login: z.string(), type: z.string() }).nullable(),
      state: z.string(),
      submitted_at: z.string(),
      commit_id: z.string(),
    }),
  );
  const Graphql = z.object({
    data: z
      .object({
        repository: z
          .object({
            pullRequest: z
              .object({
                closingIssuesReferences: z.object({
                  nodes: z.array(z.object({ number: z.number(), repository: z.object({ nameWithOwner: z.string() }) })),
                }),
              })
              .nullable(),
          })
          .nullable(),
      })
      .nullish(),
    errors: z.array(z.object({ type: z.string(), message: z.string() })).nullish(),
  });

  async function knob(context: Context, path: string, body: unknown) {
    return context.fake.request(`${API}${path}`, { method: 'POST', body: JSON.stringify(body) });
  }

  async function read(context: Context, path: string) {
    return send(context.fake, call(context.token, 'GET', path));
  }

  async function graphql(
    context: Context,
    variables: Record<string, unknown>,
    query = 'closingIssuesReferences',
    token = context.token,
  ) {
    return send(context.fake, call(token, 'POST', '/graphql', { query, variables }));
  }

  test.concurrent('the installation token carries the Checks and Commit statuses read permissions', async () => {
    const time = await movableClock();
    const fake = createFakeGithubApi(time.clock, seed());

    const response = await fake.request(`${API}/app/installations/77/access_tokens`, {
      method: 'POST',
      headers: { authorization: `Bearer ${appJwt(time.clock.nowMs())}`, accept: 'application/vnd.github+json' },
    });

    expect(TokenBody.parse(await response.json()).permissions).toMatchObject({
      pull_requests: 'read',
      checks: 'read',
      statuses: 'read',
    });
  });

  test.concurrent(
    'serves the check runs and the statuses of the head sha a knob set, and pages them by the Link header',
    async () => {
      const context = await ready();
      const pull = context.fake.insertPull({ title: 'wip', merged: false });
      const set = await knob(context, '/__checks', {
        pull: pull.number,
        runs: [
          { name: 'lint', status: 'completed', conclusion: 'success' },
          { status: 'in_progress' },
          { status: 'completed', conclusion: 'failure' },
        ],
        statuses: [{ context: 'ci/legacy', state: 'success' }, { state: 'error' }],
      });

      const runs = CheckRuns.parse(
        await (await read(context, `/repos/${REPO}/commits/${pull.head.sha}/check-runs?per_page=2`)).json(),
      );
      const second = await read(context, `/repos/${REPO}/commits/${pull.head.sha}/check-runs?per_page=2&page=2`);
      const first = await read(context, `/repos/${REPO}/commits/${pull.head.sha}/check-runs?per_page=2`);
      const status = CombinedStatus.parse(
        await (await read(context, `/repos/${REPO}/commits/${pull.head.sha}/status`)).json(),
      );

      expect(set.status).toBe(201);
      expect(runs).toMatchObject({
        total_count: 3,
        check_runs: [
          { name: 'lint', head_sha: pull.head.sha, status: 'completed', conclusion: 'success' },
          { name: 'check-2', status: 'in_progress', conclusion: null },
        ],
      });
      expect(first.headers.get('link')).toContain('rel="next"');
      expect(CheckRuns.parse(await second.json()).check_runs).toMatchObject([
        { status: 'completed', conclusion: 'failure' },
      ]);
      expect(status).toMatchObject({
        state: 'failure',
        sha: pull.head.sha,
        total_count: 2,
        statuses: [
          { state: 'success', context: 'ci/legacy' },
          { state: 'error', context: 'ci/status-2' },
        ],
      });
    },
  );

  test.concurrent(
    'a sha nobody set has no check run and a pending combined state, and a bad knob is refused',
    async () => {
      const context = await ready();
      const sha = 'c'.repeat(40);

      const runs = CheckRuns.parse(await (await read(context, `/repos/${REPO}/commits/${sha}/check-runs`)).json());
      const status = CombinedStatus.parse(await (await read(context, `/repos/${REPO}/commits/${sha}/status`)).json());

      expect(runs).toEqual({ total_count: 0, check_runs: [] });
      expect(status).toMatchObject({ state: 'pending', total_count: 0, statuses: [] });
      expect((await knob(context, '/__checks', { pull: 99, runs: [] })).status).toBe(404);
      expect((await knob(context, '/__checks', { pull: 1, runs: [{ name: 'no status' }] })).status).toBe(400);
    },
  );

  test.concurrent(
    'a pull request knob push gives a new head sha and bumps updated_at, the old sha keeps its checks',
    async () => {
      const context = await ready();
      const pull = context.fake.insertPull({ title: 'wip', merged: false });
      await knob(context, '/__checks', { pull: pull.number, runs: [{ status: 'completed', conclusion: 'failure' }] });
      context.advance(60_000);

      const pushed = await knob(context, `/__pulls/${pull.number}`, { push: true });
      const after = ListedPull.parse(await pushed.json());
      const olderRuns = CheckRuns.parse(
        await (await read(context, `/repos/${REPO}/commits/${pull.head.sha}/check-runs`)).json(),
      );
      const newerRuns = CheckRuns.parse(
        await (await read(context, `/repos/${REPO}/commits/${after.head.sha}/check-runs`)).json(),
      );
      const listed = z.array(PullListItem).parse(await (await read(context, `/repos/${REPO}/pulls?state=open`)).json());

      expect(after.head.sha).toMatch(/^[0-9a-f]{40}$/);
      expect(after.head.sha).not.toBe(pull.head.sha);
      expect(olderRuns.total_count).toBe(1);
      expect(newerRuns.total_count).toBe(0);
      expect(listed[0]?.updated_at).toBe('2026-11-13T09:01:00Z');
    },
  );

  test.concurrent(
    'serves the reviews of a pull request in the order they were submitted, a deleted account as null',
    async () => {
      const context = await ready();
      const pull = context.fake.insertPull({ title: 'wip', merged: false });
      await knob(context, '/__reviews', { pull: pull.number, user: 'alice', state: 'CHANGES_REQUESTED' });
      context.advance(60_000);
      await knob(context, '/__reviews', { pull: pull.number, user: null, state: 'APPROVED' });
      context.fake.addReview(pull.number, { user: 'alice', state: 'DISMISSED' });

      const reviews = Reviews.parse(await (await read(context, `/repos/${REPO}/pulls/${pull.number}/reviews`)).json());

      expect(reviews.map((review) => [review.user?.login ?? null, review.state, review.commit_id])).toEqual([
        ['alice', 'CHANGES_REQUESTED', pull.head.sha],
        [null, 'APPROVED', pull.head.sha],
        ['alice', 'DISMISSED', pull.head.sha],
      ]);
      expect(reviews.map((review) => review.submitted_at)).toEqual([
        '2026-11-13T09:00:00Z',
        '2026-11-13T09:01:00Z',
        '2026-11-13T09:01:00Z',
      ]);
      expect((await read(context, `/repos/${REPO}/pulls/99/reviews`)).status).toBe(404);
      expect((await knob(context, '/__reviews', { pull: 99, user: 'alice', state: 'APPROVED' })).status).toBe(404);
      expect((await knob(context, '/__reviews', { pull: pull.number, state: 'APPROVED' })).status).toBe(400);
    },
  );

  test.concurrent(
    'GraphQL answers closingIssuesReferences of a pull request: a number is this repository, owner/repo#n is another',
    async () => {
      const context = await ready({ repos: [OTHER] });
      const pull = context.fake.insertPull({ title: 'wip', merged: false });
      const set = await knob(context, '/__closing', { pull: pull.number, issues: [5, `${OTHER}#7`] });

      const answer = Graphql.parse(
        await (await graphql(context, { owner: 'acme', name: 'shop', number: pull.number })).json(),
      );

      expect(set.status).toBe(201);
      expect(answer.data?.repository?.pullRequest?.closingIssuesReferences.nodes).toEqual([
        { number: 5, repository: { nameWithOwner: REPO } },
        { number: 7, repository: { nameWithOwner: OTHER } },
      ]);
      expect(context.fake.calls.at(-1)).toMatchObject({
        method: 'POST',
        path: '/graphql',
        auth: 'installation',
        status: 200,
      });
      expect((await knob(context, '/__closing', { pull: pull.number, issues: ['not-a-reference'] })).status).toBe(400);
      expect((await knob(context, '/__closing', { pull: 99, issues: [1] })).status).toBe(404);
    },
  );

  test.concurrent(
    'GraphQL refuses a missing or invalid token, names an unknown pull request or repository NOT_FOUND and a foreign query a parse error',
    async () => {
      const context = await ready();

      const anonymous = await context.fake.request(`${API}/graphql`, { method: 'POST', body: '{}' });
      const forged = await graphql(
        context,
        { owner: 'acme', name: 'shop', number: 1 },
        'closingIssuesReferences',
        'ghs_fake_forged',
      );
      const unknownPull = Graphql.parse(
        await (await graphql(context, { owner: 'acme', name: 'shop', number: 99 })).json(),
      );
      const unknownRepo = Graphql.parse(
        await (await graphql(context, { owner: 'acme', name: 'nowhere', number: 1 })).json(),
      );
      const foreign = Graphql.parse(
        await (await graphql(context, { owner: 'acme', name: 'shop', number: 1 }, '{ viewer { login } }')).json(),
      );

      expect(anonymous.status).toBe(401);
      expect(forged.status).toBe(401);
      expect(unknownPull.errors?.map((error) => error.type)).toEqual(['NOT_FOUND']);
      expect(unknownPull.data?.repository?.pullRequest).toBeNull();
      expect(unknownRepo.errors?.map((error) => error.type)).toEqual(['NOT_FOUND']);
      expect(unknownRepo.data?.repository).toBeNull();
      expect(foreign.errors?.map((error) => error.type)).toEqual(['GRAPHQL_PARSE_FAILED']);
    },
  );

  test.concurrent(
    'each repository answers its own checks, reviews and closing issues, and the knobs take ?repo=',
    async () => {
      const context = await ready({ repos: [OTHER] });
      const kiosk = context.fake.repo(OTHER);
      const mine = context.fake.insertPull({ title: 'own', merged: false });
      const theirs = kiosk.insertPull({ title: 'kiosk', merged: false });
      expect(mine.number).toBe(theirs.number);
      await knob(context, `/__checks?repo=${OTHER}`, {
        pull: theirs.number,
        runs: [{ status: 'completed', conclusion: 'success' }],
      });
      await knob(context, `/__reviews?repo=${OTHER}`, { pull: theirs.number, user: 'bob', state: 'APPROVED' });
      await knob(context, `/__closing?repo=${OTHER}`, { pull: theirs.number, issues: [3] });

      const mineRuns = CheckRuns.parse(
        await (await read(context, `/repos/${REPO}/commits/${mine.head.sha}/check-runs`)).json(),
      );
      const theirRuns = CheckRuns.parse(
        await (await read(context, `/repos/${OTHER}/commits/${theirs.head.sha}/check-runs`)).json(),
      );
      const theirReviews = Reviews.parse(
        await (await read(context, `/repos/${OTHER}/pulls/${theirs.number}/reviews`)).json(),
      );
      const mineReviews = Reviews.parse(
        await (await read(context, `/repos/${REPO}/pulls/${mine.number}/reviews`)).json(),
      );
      const theirClosing = Graphql.parse(
        await (await graphql(context, { owner: 'acme', name: 'kiosk', number: theirs.number })).json(),
      );
      const mineClosing = Graphql.parse(
        await (await graphql(context, { owner: 'acme', name: 'shop', number: mine.number })).json(),
      );

      expect(mine.head.sha).not.toBe(theirs.head.sha);
      expect([mineRuns.total_count, theirRuns.total_count]).toEqual([0, 1]);
      expect([mineReviews.length, theirReviews.length]).toEqual([0, 1]);
      expect(theirClosing.data?.repository?.pullRequest?.closingIssuesReferences.nodes).toEqual([
        { number: 3, repository: { nameWithOwner: OTHER } },
      ]);
      expect(mineClosing.data?.repository?.pullRequest?.closingIssuesReferences.nodes).toEqual([]);
    },
  );

  test.concurrent(
    'reset issues forgets the checks, reviews and closing references with the pull requests',
    async () => {
      const context = await ready();
      const pull = context.fake.insertPull({ title: 'wip', merged: false });
      context.fake.setChecks(pull.number, { runs: [{ status: 'completed', conclusion: 'success' }] });
      context.fake.addReview(pull.number, { user: 'alice', state: 'APPROVED' });
      context.fake.setClosingIssues(pull.number, [{ number: 4 }]);

      await context.fake.request(`${API}/__reset-issues`, { method: 'POST' });
      const runs = CheckRuns.parse(
        await (await read(context, `/repos/${REPO}/commits/${pull.head.sha}/check-runs`)).json(),
      );
      const reviews = await read(context, `/repos/${REPO}/pulls/${pull.number}/reviews`);
      const closing = Graphql.parse(
        await (await graphql(context, { owner: 'acme', name: 'shop', number: pull.number })).json(),
      );

      expect(runs.total_count).toBe(0);
      expect(reviews.status).toBe(404);
      expect(closing.errors?.map((error) => error.type)).toEqual(['NOT_FOUND']);
    },
  );

  test.concurrent(
    'the real transport reads the verdict, the review decision and the closing issues through it',
    async () => {
      const context = await ready({ repos: [OTHER] });
      const pull = context.fake.insertPull({ title: 'wip', merged: false });
      context.fake.setChecks(pull.number, {
        runs: [{ status: 'completed', conclusion: 'success' }, { status: 'queued' }],
        statuses: [{ state: 'success' }],
      });
      context.fake.addReview(pull.number, { user: 'alice', state: 'APPROVED' });
      context.fake.addReview(pull.number, { user: 'bob', state: 'CHANGES_REQUESTED' });
      context.fake.setClosingIssues(pull.number, [{ number: 8 }, { repo: OTHER, number: 2 }]);
      const transport = createGithubAppTransport(
        {
          apiBaseUrl: API,
          appId: '4242',
          privateKey: KEY.privateKeyPem,
          repo: { owner: 'acme', name: 'shop' },
        },
        (url, init) => context.fake.request(url, init),
        context.clock,
      );

      expect(await transport.getCommitChecks(pull.head.sha)).toEqual({
        status: 'ok',
        data: { kind: 'counted', verdict: 'pending', passed: 2, failed: 0, pending: 1, failing: [] },
      });
      expect(await transport.getPullReviews(pull.number)).toEqual({
        status: 'ok',
        data: { decision: 'changes_requested', approvals: 1, changesRequested: 1 },
      });
      expect(await transport.listClosingIssues(pull.number)).toEqual({
        status: 'ok',
        data: [
          { repo: REPO, number: 8 },
          { repo: OTHER, number: 2 },
        ],
      });
      expect(await transport.listClosingIssues(99)).toEqual({ status: 'http_error', code: 404 });
    },
  );
});

const AssigneesAnswer = z.object({ assignees: z.array(z.object({ login: z.string(), id: z.number() })) });

async function addAssignees(context: Awaited<ReturnType<typeof ready>>, number: number, logins: string[]) {
  const response = await send(
    context.fake,
    call(context.token, 'POST', `/repos/${REPO}/issues/${number}/assignees`, { assignees: logins }),
  );
  expect(response.status).toBe(201);
  return AssigneesAnswer.parse(await response.json()).assignees;
}

describe('fake GitHub API — who can be assigned', () => {
  test.concurrent(
    'the assignable knob decides the list, the single check and the add, for its repository only',
    async () => {
      const { fake, token } = await ready();
      fake.addRepo('acme/tools');
      const assignable = (path: string) => send(fake, call(token, 'GET', path));

      expect((await knob(fake, '/__assignable', { logins: ['Alice', 'bob'] })).status).toBe(200);
      expect((await knob(fake, '/__assignable?repo=nobody/none', { logins: [] })).status).toBe(404);

      const listed = z
        .array(z.object({ login: z.string() }))
        .parse(await (await assignable(`/repos/${REPO}/assignees`)).json());
      expect(listed.map((user) => user.login).sort()).toEqual(['alice', 'bob']);
      expect((await assignable(`/repos/${REPO}/assignees/alice`)).status).toBe(204);
      expect((await assignable(`/repos/${REPO}/assignees/mallory`)).status).toBe(404);
      expect((await assignable('/repos/acme/tools/assignees/mallory')).status).toBe(204);

      expect((await knob(fake, '/__assignable', { logins: null })).status).toBe(200);
      expect((await assignable(`/repos/${REPO}/assignees/mallory`)).status).toBe(204);
    },
  );

  test.concurrent(
    'GET /user/:id names the account of a sign-in persona or of a login the fake handed an id to, and refuses an installation-less call and an unknown id',
    async () => {
      const context = await ready();
      const { fake, token } = context;
      await knob(fake, '/__assignable', { logins: null });
      const issue = await createIssue(context, { title: 'x', body: 'y' });
      const danaId = (await addAssignees(context, issue.number, ['dana-new']))[0]?.id ?? 0;
      const account = async (id: number | string, bearer: string | null = token) =>
        send(fake, bearer === null ? { url: `${API}/user/${id}`, method: 'GET' } : call(bearer, 'GET', `/user/${id}`));

      const persona = await account(1001);
      const handed = await account(danaId);

      expect(await persona.json()).toMatchObject({ login: 'alice', id: 1001 });
      expect(await handed.json()).toMatchObject({ login: 'dana-new', id: danaId });
      expect((await account(31)).status).toBe(404);
      expect((await account('abc')).status).toBe(404);
      expect((await account(1001, null)).status).toBe(401);
    },
  );

  test.concurrent(
    'the accounts knob renames an account, hands its old login to another one, and deletes an account, and the routes show each',
    async () => {
      const context = await ready();
      const { fake, token } = context;
      await knob(fake, '/__assignable', { logins: null });
      const issue = await createIssue(context, { title: 'x', body: 'y' });
      const account = async (id: number) => send(fake, call(token, 'GET', `/user/${id}`));

      expect((await knob(fake, '/__accounts', { id: 1001, login: 'alice-renamed' })).status).toBe(200);
      expect((await knob(fake, '/__accounts', { id: 9001, login: 'alice' })).status).toBe(200);
      expect((await knob(fake, '/__accounts', { id: 1002, login: null })).status).toBe(200);
      const renamed = await account(1001);
      const deleted = await account(1002);
      const reused = await addAssignees(context, issue.number, ['alice']);

      expect(await renamed.json()).toMatchObject({ login: 'alice-renamed', id: 1001 });
      expect(deleted.status).toBe(404);
      expect(reused.map((assignee) => [assignee.login, assignee.id])).toEqual([['alice', 9001]]);
      expect((await knob(fake, '/__accounts', { id: 'x', login: 'y' })).status).toBe(400);
    },
  );

  test.concurrent('an assignable knob without a list of logins or null is refused', async () => {
    const { fake } = await ready();

    expect((await knob(fake, '/__assignable', { logins: 'alice' })).status).toBe(400);
    expect((await knob(fake, '/__assignable', {})).status).toBe(400);
  });
});
