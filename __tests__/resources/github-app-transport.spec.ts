import {
  createGithubAppTransport,
  createGithubAppTransports,
  type GithubAppTransport,
  type GithubIssueRead,
  type GithubListRead,
  type GithubResult,
  searchPhrase,
} from '@desk/resources/github-app-transport.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { createScope } from '@pumped-fn/lite';
import { createFakeGithubApi, type FakeGithubApi } from '@tests/fixtures/fake-github-api.ts';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { Temporal } from 'temporal-polyfill';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const START = Temporal.Instant.from('2026-11-13T10:00:00Z');
const BASE = 'http://fake-github.test';
const REPO = { owner: 'acme', name: 'shop' };

type Harness = { fake: FakeGithubApi; clock: MutableClock; transport: GithubAppTransport };

const ISSUE_PATH = '/repos/acme/shop/issues/1';

const WRITE_METHODS = [
  'createIssue',
  'updateIssue',
  'createIssueComment',
  'listIssueComments',
  'createLabel',
  'listLabels',
  'addAssignees',
  'checkAssignee',
  'getUserById',
  'listAssignees',
];

async function readable(options: Parameters<typeof harness>[0] = {}): Promise<Harness> {
  const seeded = await harness(options);
  seeded.fake.seedIssue({ title: 'Readable issue', body: 'Readable body' });
  return seeded;
}

function readIssue(transport: GithubAppTransport) {
  return transport.getIssue(1, { etag: null });
}

async function harness(
  options: {
    privateKey?: (pem: string) => string;
    fetchFails?: boolean;
    intercept?: (url: string) => Response | null;
    repos?: string[];
    repo?: { owner: string; name: string };
  } = {},
): Promise<Harness> {
  const scope = createScope();
  const base = await scope.resolve(dateUtility);
  await scope.dispose();
  const clock = mutableClock(base, START);
  const fake = createFakeGithubApi(clock, {
    ...(options.repos === undefined ? {} : { repos: options.repos }),
  });
  const transport = createGithubAppTransport(
    {
      apiBaseUrl: BASE,
      appId: '1',
      privateKey: (options.privateKey ?? ((pem) => pem))(fake.privateKeyPem),
      repo: options.repo ?? REPO,
    },
    (url, init) => {
      if (options.fetchFails === true) return Promise.reject(new Error('socket hang up'));
      const intercepted = options.intercept?.(url) ?? null;
      return intercepted === null ? fake.request(url, init) : Promise.resolve(intercepted);
    },
    clock,
  );
  return { fake, clock, transport };
}

function pageOf<T>(result: GithubResult<GithubListRead<T>>): { items: T[]; hasNext: boolean; etag: string | null } {
  if (result.status !== 'ok' || result.data.kind !== 'page') throw new Error('not a page');
  return result.data;
}

const Claims = z.object({ iat: z.number(), exp: z.number(), iss: z.string() });
const Header = z.object({ alg: z.string(), typ: z.string() });

function decode(segment: string | undefined): unknown {
  return JSON.parse(Buffer.from(segment ?? '', 'base64url').toString('utf8'));
}

describe('githubAppTransport', () => {
  test.concurrent(
    'mints an RS256 app JWT with iat 60 s back and exp 9 min ahead, then uses the installation token',
    async () => {
      const { fake, transport } = await readable();

      const result = await readIssue(transport);

      expect(result.status).toBe('ok');
      const mint = fake.calls.find((call) => call.path === '/app/installations/1/access_tokens');
      const jwt = mint?.authorization?.replace('Bearer ', '') ?? '';
      const [header, claims] = jwt.split('.');
      expect(Header.parse(decode(header))).toEqual({ alg: 'RS256', typ: 'JWT' });
      const nowS = START.epochMilliseconds / 1_000;
      expect(Claims.parse(decode(claims))).toEqual({ iat: nowS - 60, exp: nowS + 540, iss: '1' });
      const read = fake.calls.find((call) => call.path === ISSUE_PATH);
      expect(read?.authorization).toBe('Bearer ghs_fake_1');
    },
  );

  test.concurrent('reuses the installation token and refreshes it 5 minutes before it expires', async () => {
    const { fake, clock, transport } = await readable();

    await readIssue(transport);
    clock.advance(54 * 60_000);
    await readIssue(transport);
    expect(fake.tokensIssued()).toBe(1);

    clock.advance(2 * 60_000);
    await readIssue(transport);
    expect(fake.tokensIssued()).toBe(2);
  });

  test.concurrent('a 401 re-mints the token once and retries; a second 401 fails without another mint', async () => {
    const { fake, transport } = await readable();
    await readIssue(transport);

    fake.expireTokens();
    expect((await readIssue(transport)).status).toBe('ok');
    expect(fake.tokensIssued()).toBe(2);

    fake.failWith(401, { times: 2 });
    expect(await readIssue(transport)).toEqual({ status: 'http_error', code: 401 });
    expect(fake.tokensIssued()).toBe(3);
  });

  test.concurrent('a 429 with Retry-After is rate_limited with that delay', async () => {
    const { fake, transport } = await readable();
    await readIssue(transport);
    fake.rateLimitNext(1, 7);

    expect(await readIssue(transport)).toEqual({
      status: 'rate_limited',
      retryAfterMs: 7_000,
    });
  });

  test.concurrent('a 403 with x-ratelimit-remaining 0 waits until x-ratelimit-reset', async () => {
    const { fake, transport } = await readable();
    await readIssue(transport);
    const resetS = START.epochMilliseconds / 1_000 + 90;
    fake.failWith(403, { headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetS) } });

    expect(await readIssue(transport)).toEqual({ status: 'rate_limited', retryAfterMs: 90_000 });
  });

  test.concurrent('a 403 with Retry-After is a secondary rate limit; a plain 403 is an http error', async () => {
    const { fake, clock, transport } = await readable();
    await readIssue(transport);
    fake.failWith(403, { headers: { 'retry-after': '3' } });
    expect(await readIssue(transport)).toEqual({ status: 'rate_limited', retryAfterMs: 3_000 });

    clock.advance(3_000);
    fake.failWith(403);
    expect(await readIssue(transport)).toEqual({ status: 'http_error', code: 403 });
  });

  test.concurrent('errors carry only the status code, never the response body or the private key', async () => {
    const { fake, transport } = await readable();
    fake.failWith(500);
    const failed = await readIssue(transport);
    expect(failed).toEqual({ status: 'http_error', code: 500 });
    expect(JSON.stringify(failed)).not.toContain('injected');

    const broken = await readable({ privateKey: () => 'not a pem' });
    const refused = await readIssue(broken.transport);
    expect(refused).toEqual({ status: 'http_error', code: null });
    expect(JSON.stringify(refused)).not.toContain('not a pem');

    const offline = await readable({ fetchFails: true });
    expect(await readIssue(offline.transport)).toEqual({ status: 'http_error', code: null });
  });

  test.concurrent('accepts a private key whose newlines arrive escaped as \\n in one env line', async () => {
    const { transport } = await readable({ privateKey: (pem) => pem.replaceAll('\n', '\\n') });
    expect((await readIssue(transport)).status).toBe('ok');
  });

  test.concurrent('has no method that writes to GitHub: no issue, comment, label or assignee call', async () => {
    const { transport } = await harness();

    expect(WRITE_METHODS.filter((name) => name in transport)).toEqual([]);
  });

  test.concurrent('reads an issue with its ETag until it changes, and searches by body text', async () => {
    const { fake, transport } = await harness();
    const seeded = fake.seedIssue({ title: 'svc: CODE_X in op.x', body: 'body ed-0011', labels: ['bug'] });

    const read = await transport.getIssue(seeded.number, { etag: null });
    if (read.status !== 'ok' || read.data.kind !== 'issue') throw new Error('no issue');
    expect(read.data.issue).toMatchObject({ number: 1, state: 'open', labels: ['bug'], nodeId: 'I_fake_1' });
    expect(read.data.issue.url).toBe('https://github.com/acme/shop/issues/1');
    expect(await transport.getIssue(seeded.number, { etag: read.data.etag })).toEqual({
      status: 'ok',
      data: { kind: 'not_modified' },
    });
    fake.humanSetState(seeded.number, 'closed');
    const changed = await transport.getIssue(seeded.number, { etag: read.data.etag });
    expect(changed).toMatchObject({ status: 'ok', data: { kind: 'issue', issue: { state: 'closed' } } });

    const found = await transport.searchIssues('repo:acme/shop is:issue "ed-0011" in:body');
    expect(found.status === 'ok' ? found.data.map((issue) => issue.number) : []).toEqual([1]);
    expect(fake.calls.filter((call) => call.method !== 'GET' && !call.path.endsWith('/access_tokens'))).toEqual([]);
  });

  test.concurrent(
    'reads the issue timeline, keeping closes and PR cross-references from this repository only',
    async () => {
      const { fake, transport } = await harness();
      const issue = fake.seedIssue({ title: 't', body: 'b' });
      const ours = fake.seedPull({ title: 'fix', files: ['apps/a.ts'] });
      const theirs = fake.seedPull({ title: 'elsewhere', files: [] });
      fake.crossReference(issue.number, theirs.number, { repo: 'someone/else' });
      fake.closeByPull(issue.number, ours.number);

      const timeline = await transport.listIssueTimeline(issue.number);

      expect(timeline).toEqual({
        status: 'ok',
        data: [
          { kind: 'cross_referenced', pullNumber: ours.number, at: expect.any(String) },
          { kind: 'closed', commitId: ours.mergeCommitSha, stateReason: 'completed', at: expect.any(String) },
        ],
      });
    },
  );

  test.concurrent('reads a pull request and every page of its changed files', async () => {
    const { fake, transport } = await harness();
    const files = Array.from({ length: 150 }, (_, index) => `apps/backend/f${index}.ts`);
    const pull = fake.seedPull({ title: 'fix', files });

    expect(await transport.getPullRequest(pull.number)).toEqual({
      status: 'ok',
      data: {
        number: pull.number,
        title: 'fix',
        body: null,
        state: 'closed',
        draft: false,
        author: 'alice',
        headRef: 'branch-1',
        headSha: pull.headSha,
        baseRef: 'main',
        merged: true,
        mergedAt: pull.mergedAt,
        mergeCommitSha: pull.mergeCommitSha,
        updatedAt: pull.updatedAt,
      },
    });
    expect(await transport.listPullRequestFiles(pull.number)).toEqual({ status: 'ok', data: files });
    expect(await transport.getPullRequest(9_999)).toEqual({ status: 'http_error', code: 404 });
  });

  test.concurrent('a rate-limited timeline read reports the wait', async () => {
    const { fake, transport } = await harness();
    const issue = fake.seedIssue({ title: 't', body: 'b' });
    await transport.getPullRequest(9_999);
    fake.rateLimitNext(1, 45);

    expect(await transport.listIssueTimeline(issue.number)).toEqual({ status: 'rate_limited', retryAfterMs: 45_000 });
  });
});

describe('githubAppTransport.compareCommits', () => {
  test.concurrent('reads how a release tag relates to a commit, asking for one commit only', async () => {
    const { fake, transport } = await harness();
    const merged = fake.seedPull({ title: 'fix', files: [] });
    const behind = fake.seedPull({ title: 'later fix', files: [] });
    const rebased = fake.seedPull({ title: 'other line', files: [] });
    const tip = 'e'.repeat(40);
    fake.setTag('v1.116.0', { tip, contains: [merged.mergeCommitSha ?? ''], diverged: [rebased.mergeCommitSha ?? ''] });
    const sha = (value: string | null): string => value ?? '';

    expect(await transport.compareCommits(sha(merged.mergeCommitSha), 'v1.116.0')).toEqual({
      status: 'ok',
      data: { kind: 'compared', relation: 'ahead' },
    });
    expect(await transport.compareCommits(tip, 'v1.116.0')).toEqual({
      status: 'ok',
      data: { kind: 'compared', relation: 'identical' },
    });
    expect(await transport.compareCommits(sha(behind.mergeCommitSha), 'v1.116.0')).toEqual({
      status: 'ok',
      data: { kind: 'compared', relation: 'behind' },
    });
    expect(await transport.compareCommits(sha(rebased.mergeCommitSha), 'v1.116.0')).toEqual({
      status: 'ok',
      data: { kind: 'compared', relation: 'diverged' },
    });
    const call = fake.calls.find((candidate) => candidate.path.includes('/compare/'));
    expect(call?.path).toBe(`/repos/acme/shop/compare/${merged.mergeCommitSha}...v1.116.0`);
    expect(call?.search).toBe('?per_page=1');
  });

  test.concurrent('a missing tag or an unknown commit is a distinct not_found result, not an error', async () => {
    const { fake, transport } = await harness();
    const merged = fake.seedPull({ title: 'fix', files: [] });
    fake.setTag('v1.116.0', { contains: [] });

    expect(await transport.compareCommits(merged.mergeCommitSha ?? '', 'v1.117.0')).toEqual({
      status: 'ok',
      data: { kind: 'not_found' },
    });
    expect(await transport.compareCommits('f'.repeat(40), 'v1.116.0')).toEqual({
      status: 'ok',
      data: { kind: 'not_found' },
    });
  });

  test.concurrent('refs that could escape the path are refused before any request', async () => {
    const { fake, transport } = await harness();

    expect(await transport.compareCommits('abc/../x', 'v1.0.0')).toEqual({ status: 'http_error', code: null });
    expect(await transport.compareCommits('abc', 'v1.0.0?x=1')).toEqual({ status: 'http_error', code: null });
    expect(fake.calls).toEqual([]);
  });

  test.concurrent('a server error, a rate limit and an answer without a status are reported as such', async () => {
    const { fake, transport } = await harness();
    const merged = fake.seedPull({ title: 'fix', files: [] });
    fake.setTag('v1.116.0', { contains: [merged.mergeCommitSha ?? ''] });
    await transport.getPullRequest(9_999);

    fake.failWith(500, { match: 'GET /repos/acme/shop/compare' });
    expect(await transport.compareCommits(merged.mergeCommitSha ?? '', 'v1.116.0')).toEqual({
      status: 'http_error',
      code: 500,
    });
    fake.rateLimitNext(1, 30);
    expect(await transport.compareCommits(merged.mergeCommitSha ?? '', 'v1.116.0')).toEqual({
      status: 'rate_limited',
      retryAfterMs: 30_000,
    });
  });
});

describe('githubAppTransports', () => {
  test.concurrent(
    'one installation token serves every repository of an owner, each call goes to its own repository path',
    async () => {
      const scope = createScope();
      const base = await scope.resolve(dateUtility);
      await scope.dispose();
      const clock = mutableClock(base, START);
      const fake = createFakeGithubApi(clock);
      const seen: { path: string; authorization: string | null }[] = [];
      const transports = createGithubAppTransports(
        { apiBaseUrl: BASE, appId: '1', privateKey: fake.privateKeyPem },
        async (url, init) => {
          const path = new URL(url).pathname;
          const authorization = new Headers(init.headers).get('authorization');
          seen.push({ path, authorization });
          if (path.startsWith('/repos/acme/kiosk/')) return Response.json([]);
          return fake.request(url, init);
        },
        clock,
      );

      const first = await transports.forRepo(REPO).listPulls({ state: 'all', page: 1, etag: null });
      const second = await transports
        .forRepo({ owner: 'acme', name: 'kiosk' })
        .listPulls({ state: 'all', page: 1, etag: null });

      expect(first.status).toBe('ok');
      expect(second.status).toBe('ok');
      expect(transports.forRepo({ owner: 'Acme', name: 'Shop' })).toBe(transports.forRepo(REPO));
      expect(seen.filter((call) => call.path === '/app/installations/1/access_tokens')).toHaveLength(1);
      const kiosk = seen.find((call) => call.path === '/repos/acme/kiosk/pulls');
      const shop = seen.find((call) => call.path === '/repos/acme/shop/pulls');
      expect(kiosk?.authorization).toBe('Bearer ghs_fake_1');
      expect(shop?.authorization).toBe('Bearer ghs_fake_1');
    },
  );
});

describe('githubAppTransport lists', () => {
  const KIOSK = { owner: 'acme', name: 'kiosk' };

  test.concurrent('listIssues reads one page oldest update first and leaves pull requests out', async () => {
    const { fake, clock, transport } = await harness();
    const first = fake.seedIssue({
      title: 'first',
      body: 'b1',
      labels: ['bug'],
      assignees: ['alice'],
      author: 'carol',
    });
    clock.advance(60_000);
    fake.seedPull({ title: 'a pull request', files: [] });
    clock.advance(60_000);
    const second = fake.seedIssue({ title: 'second', body: 'b2' });
    fake.closeWithoutPull(second.number, 'not_planned');

    const all = pageOf(await transport.listIssues({ state: 'all', since: null, page: 1, etag: null }));
    const closed = pageOf(await transport.listIssues({ state: 'closed', since: null, page: 1, etag: null }));

    expect(all.items.map((issue) => issue.number)).toEqual([first.number, second.number]);
    expect(all.items[0]).toEqual({
      number: first.number,
      nodeId: 'I_fake_1',
      url: 'https://github.com/acme/shop/issues/1',
      state: 'open',
      stateReason: null,
      title: 'first',
      body: 'b1',
      labels: ['bug'],
      authorLogin: 'carol',
      isPullRequest: false,
      createdAt: '2026-11-13T10:00:00Z',
      updatedAt: '2026-11-13T10:00:00Z',
      closedAt: null,
    });
    expect(all.items[1]).toMatchObject({
      state: 'closed',
      stateReason: 'not_planned',
      createdAt: '2026-11-13T10:02:00Z',
      closedAt: '2026-11-13T10:02:00Z',
    });
    expect(all.hasNext).toBe(false);
    expect(closed.items.map((issue) => issue.number)).toEqual([second.number]);
    const call = fake.calls.find((candidate) => candidate.path.endsWith('/issues'));
    expect(call?.path).toBe('/repos/acme/shop/issues');
    expect(call?.search).toBe('?state=all&sort=updated&direction=asc&per_page=100&page=1');
  });

  test.concurrent(
    'listIssues since is inclusive, so the item at the cursor comes back and the caller dedupes',
    async () => {
      const { fake, clock, transport } = await harness();
      const before = fake.seedIssue({ title: 'before', body: '' });
      clock.advance(60_000);
      const at = fake.seedIssue({ title: 'at the cursor', body: '' });
      clock.advance(60_000);
      const after = fake.seedIssue({ title: 'after', body: '' });

      const read = pageOf(await transport.listIssues({ state: 'open', since: at.updatedAt, page: 1, etag: null }));

      expect(read.items.map((issue) => issue.number)).toEqual([at.number, after.number]);
      expect(read.items.map((issue) => issue.number)).not.toContain(before.number);
      const call = fake.calls.find((candidate) => candidate.path.endsWith('/issues'));
      expect(call?.search).toBe(
        '?state=open&since=2026-11-13T10%3A01%3A00Z&sort=updated&direction=asc&per_page=100&page=1',
      );
    },
  );

  test.concurrent('listIssues pages past 100 by the Link header, each issue once, in update order', async () => {
    const { fake, clock, transport } = await harness();
    const numbers = Array.from({ length: 250 }, (_, index) => {
      clock.advance(1_000 * (index + 1));
      return fake.seedIssue({ title: `issue ${index}`, body: '' }).number;
    });

    const first = pageOf(await transport.listIssues({ state: 'open', since: null, page: 1, etag: null }));
    const second = pageOf(await transport.listIssues({ state: 'open', since: null, page: 2, etag: null }));
    const third = pageOf(await transport.listIssues({ state: 'open', since: null, page: 3, etag: null }));

    expect([first.items.length, second.items.length, third.items.length]).toEqual([100, 100, 50]);
    expect([first.hasNext, second.hasNext, third.hasNext]).toEqual([true, true, false]);
    expect([...first.items, ...second.items, ...third.items].map((issue) => issue.number)).toEqual(numbers);
  });

  test.concurrent('listIssues reports a next page even when the whole page was pull requests', async () => {
    const { fake, clock, transport } = await harness();
    for (let index = 0; index < 100; index += 1) {
      clock.advance(1_000);
      fake.seedPull({ title: `pull ${index}`, files: [], merged: false });
    }
    clock.advance(1_000);
    const issue = fake.seedIssue({ title: 'the only issue', body: '' });

    const first = pageOf(await transport.listIssues({ state: 'open', since: null, page: 1, etag: null }));
    const second = pageOf(await transport.listIssues({ state: 'open', since: null, page: 2, etag: null }));

    expect(first).toMatchObject({ items: [], hasNext: true });
    expect(second.items.map((item) => item.number)).toEqual([issue.number]);
    expect(second.hasNext).toBe(false);
  });

  test.concurrent('listIssues answers not_modified to the ETag of page 1 until something changes', async () => {
    const { fake, clock, transport } = await harness();
    fake.seedIssue({ title: 'one', body: '' });
    const first = pageOf(await transport.listIssues({ state: 'open', since: null, page: 1, etag: null }));
    const etag = first.etag ?? '';

    const unchanged = await transport.listIssues({ state: 'open', since: null, page: 1, etag });
    clock.advance(60_000);
    fake.seedIssue({ title: 'two', body: '' });
    const changed = pageOf(await transport.listIssues({ state: 'open', since: null, page: 1, etag }));

    expect(etag).toMatch(/^W\/"[0-9a-f]{40}"$/);
    expect(unchanged).toEqual({ status: 'ok', data: { kind: 'not_modified' } });
    expect(changed.items).toHaveLength(2);
    expect(changed.etag).not.toBe(etag);
    expect(fake.calls.filter((call) => call.path.endsWith('/issues')).map((call) => call.ifNoneMatch)).toEqual([
      null,
      etag,
      etag,
    ]);
  });

  test.concurrent(
    'a rate limit on page 2 is reported with its wait and page 1 stays read; the retry succeeds',
    async () => {
      const { fake, clock, transport } = await harness();
      for (let index = 0; index < 150; index += 1) {
        clock.advance(1_000);
        fake.seedIssue({ title: `issue ${index}`, body: '' });
      }
      const first = pageOf(await transport.listIssues({ state: 'open', since: null, page: 1, etag: null }));
      fake.rateLimitNext(1, 30);

      const limited = await transport.listIssues({ state: 'open', since: null, page: 2, etag: null });
      clock.advance(30_000);
      const retried = pageOf(await transport.listIssues({ state: 'open', since: null, page: 2, etag: null }));

      expect(first.items).toHaveLength(100);
      expect(limited).toEqual({ status: 'rate_limited', retryAfterMs: 30_000 });
      expect(retried.items).toHaveLength(50);
    },
  );

  test.concurrent('listPulls reads pull requests newest update first with head, base, author and draft', async () => {
    const { fake, clock, transport } = await harness();
    const merged = fake.seedPull({ title: 'merged', files: [], body: 'Closes #4', headRef: 'issue/4' });
    clock.advance(60_000);
    const draft = fake.seedPull({
      title: 'draft',
      files: [],
      merged: false,
      draft: true,
      author: 'bob',
      baseRef: 'release/1.2',
    });
    clock.advance(60_000);
    const dropped = fake.seedPull({ title: 'dropped', files: [], merged: false, state: 'closed' });

    const all = pageOf(await transport.listPulls({ state: 'all', page: 1, etag: null }));
    const open = pageOf(await transport.listPulls({ state: 'open', page: 1, etag: null }));

    expect(all.items.map((pull) => pull.number)).toEqual([dropped.number, draft.number, merged.number]);
    expect(all.items[2]).toEqual({
      number: merged.number,
      title: 'merged',
      body: 'Closes #4',
      state: 'closed',
      draft: false,
      author: 'alice',
      headRef: 'issue/4',
      headSha: merged.headSha,
      baseRef: 'main',
      merged: true,
      mergedAt: '2026-11-13T10:00:00Z',
      mergeCommitSha: merged.mergeCommitSha,
      updatedAt: '2026-11-13T10:00:00Z',
    });
    expect(all.items[1]).toMatchObject({
      state: 'open',
      draft: true,
      author: 'bob',
      baseRef: 'release/1.2',
      merged: false,
    });
    expect(all.items[0]).toMatchObject({ state: 'closed', merged: false, mergedAt: null, mergeCommitSha: null });
    expect(open.items.map((pull) => pull.number)).toEqual([draft.number]);
    const call = fake.calls.find((candidate) => candidate.path.endsWith('/pulls'));
    expect(call?.search).toBe('?state=all&sort=updated&direction=desc&per_page=100&page=1');
  });

  test.concurrent('listPulls pages past 100 and answers not_modified to the ETag of page 1', async () => {
    const { fake, clock, transport } = await harness();
    for (let index = 0; index < 101; index += 1) {
      clock.advance(1_000);
      fake.seedPull({ title: `pull ${index}`, files: [] });
    }

    const first = pageOf(await transport.listPulls({ state: 'all', page: 1, etag: null }));
    const second = pageOf(await transport.listPulls({ state: 'all', page: 2, etag: null }));
    const unchanged = await transport.listPulls({ state: 'all', page: 1, etag: first.etag });

    expect([first.items.length, second.items.length]).toEqual([100, 1]);
    expect([first.hasNext, second.hasNext]).toEqual([true, false]);
    expect(second.items[0]?.title).toBe('pull 0');
    expect(unchanged).toEqual({ status: 'ok', data: { kind: 'not_modified' } });
  });

  test.concurrent('one installation token reads the lists of two repositories, each with its own numbers', async () => {
    const { fake, clock } = await harness({ repos: ['acme/kiosk'] });
    fake.seedIssue({ title: 'shop issue', body: '' });
    const kiosk = fake.repo('acme/kiosk');
    kiosk.seedIssue({ title: 'kiosk issue', body: '' });
    kiosk.seedPull({ title: 'kiosk pull', files: [], merged: false });
    const transports = createGithubAppTransports(
      { apiBaseUrl: BASE, appId: '1', privateKey: fake.privateKeyPem },
      (url, init) => fake.request(url, init),
      clock,
    );

    const own = pageOf(await transports.forRepo(REPO).listIssues({ state: 'open', since: null, page: 1, etag: null }));
    const theirs = pageOf(
      await transports.forRepo(KIOSK).listIssues({ state: 'open', since: null, page: 1, etag: null }),
    );
    const theirPulls = pageOf(await transports.forRepo(KIOSK).listPulls({ state: 'open', page: 1, etag: null }));

    expect(own.items.map((issue) => [issue.number, issue.title])).toEqual([[1, 'shop issue']]);
    expect(theirs.items.map((issue) => [issue.number, issue.title])).toEqual([[1, 'kiosk issue']]);
    expect(theirs.items[0]?.url).toBe('https://github.com/acme/kiosk/issues/1');
    expect(theirPulls.items.map((pull) => [pull.number, pull.title])).toEqual([[2, 'kiosk pull']]);
    expect(fake.tokensIssued()).toBe(1);
  });

  test.concurrent(
    'a repository the App is not installed on is refused with 403, never 404, on both lists',
    async () => {
      const { fake, transport } = await harness({ repo: { owner: 'acme', name: 'private-notes' } });

      expect(await transport.listIssues({ state: 'open', since: null, page: 1, etag: null })).toEqual({
        status: 'http_error',
        code: 403,
      });
      expect(await transport.listPulls({ state: 'open', page: 1, etag: null })).toEqual({
        status: 'http_error',
        code: 403,
      });
      expect(fake.calls.map((call) => call.path)).toEqual(['/repos/acme/private-notes/installation', '/app']);
    },
  );
});

describe('githubAppTransport.listPullRequestFiles', () => {
  const files = (count: number): string[] => Array.from({ length: count }, (_, index) => `apps/backend/f${index}.ts`);

  test.concurrent('reads every page of the files of a pull request', async () => {
    const { fake, transport } = await harness();
    const wide = fake.seedPull({ title: 'wide', files: files(2_999) });

    expect(await transport.listPullRequestFiles(wide.number)).toEqual({ status: 'ok', data: files(2_999) });
    expect(fake.calls.filter((call) => call.path.endsWith(`/pulls/${wide.number}/files`))).toHaveLength(30);
  });

  test.concurrent('stops at 30 pages', async () => {
    const { fake, transport } = await harness();
    const over = fake.seedPull({ title: 'over', files: files(3_400) });

    expect(await transport.listPullRequestFiles(over.number)).toEqual({ status: 'ok', data: files(3_000) });
  });

  test.concurrent('an unknown pull request is a 404', async () => {
    const { transport } = await harness();

    expect(await transport.listPullRequestFiles(9_999)).toEqual({ status: 'http_error', code: 404 });
  });
});

const SHA_ONE = 'a'.repeat(40);
const SHA_TWO = 'b'.repeat(40);

describe('githubAppTransport.getCommitChecks', () => {
  test.concurrent(
    'reads the legacy statuses and the check runs of one sha and reduces them to a verdict and counts',
    async () => {
      const { fake, transport } = await harness();
      fake.setChecks(SHA_ONE, {
        runs: [
          { status: 'completed', conclusion: 'success' },
          { status: 'completed', conclusion: 'success' },
        ],
        statuses: [{ state: 'success' }],
      });

      const result = await transport.getCommitChecks(SHA_ONE);

      expect(result).toEqual({
        status: 'ok',
        data: { kind: 'counted', verdict: 'success', passed: 3, failed: 0, pending: 0, failing: [] },
      });
      expect(fake.calls.map((call) => `${call.method} ${call.path}${call.search}`)).toEqual(
        expect.arrayContaining([
          `GET /repos/acme/shop/commits/${SHA_ONE}/status?per_page=100&page=1`,
          `GET /repos/acme/shop/commits/${SHA_ONE}/check-runs?filter=latest&per_page=100&page=1`,
        ]),
      );
    },
  );

  test.concurrent.each([
    {
      name: 'a sha with no check and no status is none, not success',
      runs: [],
      statuses: [],
      expected: { verdict: 'none', passed: 0, failed: 0, pending: 0, failing: [] },
    },
    {
      name: 'neutral and skipped runs pass',
      runs: [
        { status: 'completed', conclusion: 'neutral' },
        { status: 'completed', conclusion: 'skipped' },
      ],
      statuses: [],
      expected: { verdict: 'success', passed: 2, failed: 0, pending: 0, failing: [] },
    },
    {
      name: 'queued and in progress runs and a pending status are pending',
      runs: [
        { status: 'queued', conclusion: null },
        { status: 'in_progress', conclusion: null },
        { status: 'completed', conclusion: 'success' },
      ],
      statuses: [{ state: 'pending' }],
      expected: { verdict: 'pending', passed: 1, failed: 0, pending: 3, failing: [] },
    },
    {
      name: 'one failure is a failure even while other checks still run',
      runs: [
        { status: 'completed', conclusion: 'failure' },
        { status: 'in_progress', conclusion: null },
        { status: 'completed', conclusion: 'success' },
      ],
      statuses: [],
      expected: { verdict: 'failure', passed: 1, failed: 1, pending: 1, failing: ['check-1'] },
    },
    {
      name: 'cancelled, timed out, action required, startup failure and stale runs and an error status fail',
      runs: [
        { status: 'completed', conclusion: 'cancelled' },
        { status: 'completed', conclusion: 'timed_out' },
        { status: 'completed', conclusion: 'action_required' },
        { status: 'completed', conclusion: 'startup_failure' },
        { status: 'completed', conclusion: 'stale' },
      ],
      statuses: [{ state: 'error' }, { state: 'failure' }],
      expected: {
        verdict: 'failure',
        passed: 0,
        failed: 7,
        pending: 0,
        failing: ['ci/status-1', 'ci/status-2', 'check-1', 'check-2', 'check-3', 'check-4', 'check-5'],
      },
    },
    {
      name: 'a completed run with a conclusion this desk does not know is pending, never success',
      runs: [{ status: 'completed', conclusion: 'a_future_conclusion' }],
      statuses: [],
      expected: { verdict: 'pending', passed: 0, failed: 0, pending: 1, failing: [] },
    },
  ])('$name', async ({ runs, statuses, expected }) => {
    const { fake, transport } = await harness();
    fake.setChecks(SHA_ONE, { runs, statuses });

    expect(await transport.getCommitChecks(SHA_ONE)).toEqual({ status: 'ok', data: { kind: 'counted', ...expected } });
  });

  test.concurrent('reads every page of check runs and statuses by the Link header', async () => {
    const { fake, transport } = await harness();
    fake.setChecks(SHA_ONE, {
      runs: Array.from({ length: 120 }, () => ({ status: 'completed', conclusion: 'success' })),
      statuses: Array.from({ length: 105 }, () => ({ state: 'success' })),
    });

    const result = await transport.getCommitChecks(SHA_ONE);

    expect(result).toEqual({
      status: 'ok',
      data: { kind: 'counted', verdict: 'success', passed: 225, failed: 0, pending: 0, failing: [] },
    });
    expect(fake.calls.filter((call) => call.path.includes('/check-runs')).map((call) => call.search)).toEqual([
      '?filter=latest&per_page=100&page=1',
      '?filter=latest&per_page=100&page=2',
    ]);
  });

  test.concurrent(
    'a new head sha has its own result: the old sha keeps its failure, the new one has none yet',
    async () => {
      const { fake, transport } = await harness();
      fake.setChecks(SHA_ONE, { runs: [{ status: 'completed', conclusion: 'failure' }] });

      const old = await transport.getCommitChecks(SHA_ONE);
      const next = await transport.getCommitChecks(SHA_TWO);

      expect(old).toMatchObject({ status: 'ok', data: { verdict: 'failure' } });
      expect(next).toEqual({
        status: 'ok',
        data: { kind: 'counted', verdict: 'none', passed: 0, failed: 0, pending: 0, failing: [] },
      });
    },
  );

  test.concurrent(
    'names the failed commit statuses and check runs in the order GitHub gives them, nothing else',
    async () => {
      const { fake, transport } = await harness();
      fake.setChecks(SHA_ONE, {
        runs: [
          { name: 'lint', status: 'completed', conclusion: 'success' },
          { name: 'unit', status: 'completed', conclusion: 'failure' },
          { name: 'e2e', status: 'in_progress', conclusion: null },
          { name: 'ci/build', status: 'completed', conclusion: 'timed_out' },
        ],
        statuses: [
          { context: 'ci/build', state: 'failure' },
          { context: 'deploy/preview', state: 'pending' },
          { context: 'security', state: 'error' },
          { context: 'coverage', state: 'success' },
        ],
      });

      expect(await transport.getCommitChecks(SHA_ONE)).toMatchObject({
        status: 'ok',
        data: { failed: 4, failing: ['ci/build', 'security', 'unit', 'ci/build'] },
      });
    },
  );

  test.concurrent.each([
    { request: 'statuses', endpoint: 'status', read: ['status'] },
    { request: 'check_runs', endpoint: 'check-runs', read: ['status', 'check-runs'] },
  ])('a 403 on the $endpoint read is a denied read of $request, not a failed one', async (row) => {
    const { fake, transport } = await harness();
    fake.setChecks(SHA_ONE, { statuses: [{ state: 'success' }] });
    fake.failWith(403, { match: `GET /repos/acme/shop/commits/${SHA_ONE}/${row.endpoint}` });

    const result = await transport.getCommitChecks(SHA_ONE);

    expect(result).toEqual({ status: 'ok', data: { kind: 'denied', request: row.request } });
    expect(fake.calls.flatMap((call) => call.path.split(`${SHA_ONE}/`).slice(1))).toEqual(row.read);
  });

  test.concurrent(
    'refuses a ref that is not a full sha before any request, and reports a rate limit, a server error, an unreadable repository and a refused token',
    async () => {
      const { fake, clock, transport } = await harness();
      const refused = await transport.getCommitChecks('main');
      expect(refused).toEqual({ status: 'http_error', code: null });
      expect(fake.calls).toHaveLength(0);

      fake.rateLimitNext(1, 120);
      const limited = await transport.getCommitChecks(SHA_ONE);
      clock.advance(120_000);
      fake.failWith(502, { match: 'GET /repos/acme/shop/commits' });
      const failed = await transport.getCommitChecks(SHA_ONE);
      fake.failWith(403, { headers: { 'retry-after': '3' }, match: 'GET /repos/acme/shop/commits' });
      const secondaryLimit = await transport.getCommitChecks(SHA_ONE);
      const unreadable = (await harness({ repo: { owner: 'acme', name: 'private-notes' } })).transport;
      const suspended = await harness({
        intercept: (url) =>
          url.endsWith('/access_tokens') ? Response.json({ message: 'forbidden' }, { status: 403 }) : null,
      });

      expect(limited).toEqual({ status: 'rate_limited', retryAfterMs: 120_000 });
      expect(failed).toEqual({ status: 'http_error', code: 502 });
      expect(secondaryLimit).toEqual({ status: 'rate_limited', retryAfterMs: 3_000 });
      expect(await unreadable.getCommitChecks(SHA_ONE)).toEqual({ status: 'http_error', code: 403 });
      expect(await suspended.transport.getCommitChecks(SHA_ONE)).toEqual({ status: 'http_error', code: 403 });
    },
  );

  test.concurrent(
    'an answer that does not match the documented shape is an http error carrying the status code only',
    async () => {
      const { fake, clock } = await harness();
      const transport = createGithubAppTransport(
        { apiBaseUrl: BASE, appId: '1', privateKey: fake.privateKeyPem, repo: REPO },
        (url, init) =>
          url.includes('/status')
            ? Promise.resolve(Response.json({ statuses: [{ state: 5 }], secret: 'must not leak' }))
            : fake.request(url, init),
        clock,
      );

      expect(await transport.getCommitChecks(SHA_ONE)).toEqual({ status: 'http_error', code: 200 });
    },
  );
});

describe('githubAppTransport.getPullReviews', () => {
  async function reviewed(reviews: { user: string | null; state: string }[]) {
    const context = await harness();
    const pull = context.fake.seedPull({ title: 'change', files: [], merged: false });
    for (const review of reviews) context.fake.addReview(pull.number, review);
    return { ...context, pull };
  }

  test.concurrent.each([
    { name: 'no review is none', reviews: [], expected: { decision: 'none', approvals: 0, changesRequested: 0 } },
    {
      name: 'comments alone are none',
      reviews: [{ user: 'alice', state: 'COMMENTED' }],
      expected: { decision: 'none', approvals: 0, changesRequested: 0 },
    },
    {
      name: 'one approval is approved',
      reviews: [{ user: 'alice', state: 'APPROVED' }],
      expected: { decision: 'approved', approvals: 1, changesRequested: 0 },
    },
    {
      name: 'a reviewer who asked for changes and then approved counts once, as approved',
      reviews: [
        { user: 'alice', state: 'CHANGES_REQUESTED' },
        { user: 'alice', state: 'APPROVED' },
      ],
      expected: { decision: 'approved', approvals: 1, changesRequested: 0 },
    },
    {
      name: 'an approval stays when the same reviewer only comments afterwards',
      reviews: [
        { user: 'alice', state: 'APPROVED' },
        { user: 'alice', state: 'COMMENTED' },
      ],
      expected: { decision: 'approved', approvals: 1, changesRequested: 0 },
    },
    {
      name: 'a dismissed review is ignored: the reviewer has no stance left',
      reviews: [{ user: 'alice', state: 'DISMISSED' }],
      expected: { decision: 'none', approvals: 0, changesRequested: 0 },
    },
    {
      name: 'a dismissed request for changes does not block another reviewer approval',
      reviews: [
        { user: 'alice', state: 'DISMISSED' },
        { user: 'bob', state: 'APPROVED' },
      ],
      expected: { decision: 'approved', approvals: 1, changesRequested: 0 },
    },
    {
      name: 'a request for changes from one reviewer outweighs an approval from another',
      reviews: [
        { user: 'alice', state: 'APPROVED' },
        { user: 'bob', state: 'CHANGES_REQUESTED' },
      ],
      expected: { decision: 'changes_requested', approvals: 1, changesRequested: 1 },
    },
    {
      name: 'a review by a deleted account is counted as one reviewer, and a pending draft is ignored',
      reviews: [
        { user: null, state: 'APPROVED' },
        { user: 'alice', state: 'PENDING' },
      ],
      expected: { decision: 'approved', approvals: 1, changesRequested: 0 },
    },
  ])('$name', async ({ reviews, expected }) => {
    const { transport, pull } = await reviewed(reviews);

    expect(await transport.getPullReviews(pull.number)).toEqual({ status: 'ok', data: expected });
  });

  test.concurrent(
    'reads every page of reviews and keeps the latest decisive review of a reviewer across pages',
    async () => {
      const { transport, pull } = await reviewed([
        { user: 'alice', state: 'CHANGES_REQUESTED' },
        ...Array.from({ length: 100 }, (_, index) => ({ user: `reviewer-${index}`, state: 'APPROVED' })),
        { user: 'alice', state: 'APPROVED' },
      ]);

      const result = await transport.getPullReviews(pull.number);

      expect(result).toEqual({ status: 'ok', data: { decision: 'approved', approvals: 101, changesRequested: 0 } });
    },
  );

  test.concurrent('an unknown pull request is a 404 and a rate limit reports the wait', async () => {
    const { fake, transport } = await harness();

    expect(await transport.getPullReviews(99)).toEqual({ status: 'http_error', code: 404 });
    fake.rateLimitNext(1, 30);
    expect(await transport.getPullReviews(99)).toEqual({ status: 'rate_limited', retryAfterMs: 30_000 });
  });
});

describe('githubAppTransport.listClosingIssues', () => {
  async function withPull() {
    const context = await harness({ repos: ['acme/kiosk'] });
    const pull = context.fake.seedPull({ title: 'change', files: [], merged: false });
    return { ...context, pull };
  }

  test.concurrent(
    'asks GraphQL for the closing references of one pull request and keeps the repository and number of each',
    async () => {
      const { fake, transport, pull } = await withPull();
      fake.setClosingIssues(pull.number, [{ number: 11 }, { repo: 'acme/kiosk', number: 7 }]);

      const result = await transport.listClosingIssues(pull.number);

      expect(result).toEqual({
        status: 'ok',
        data: [
          { repo: 'acme/shop', number: 11 },
          { repo: 'acme/kiosk', number: 7 },
        ],
      });
      const call = fake.calls.find((entry) => entry.path === '/graphql');
      expect(call).toMatchObject({ method: 'POST', authorization: expect.stringMatching(/^Bearer ghs_fake_/) });
      expect(JSON.parse(call?.body ?? '{}')).toEqual({
        query: expect.stringContaining('closingIssuesReferences(first: 20)'),
        variables: { owner: 'acme', name: 'shop', number: pull.number },
      });
    },
  );

  test.concurrent(
    'a pull request with no closing reference answers an empty list, and no more than 20 are kept',
    async () => {
      const { fake, transport, pull } = await withPull();
      const none = await transport.listClosingIssues(pull.number);
      fake.setClosingIssues(
        pull.number,
        Array.from({ length: 25 }, (_, index) => ({ number: index + 1 })),
      );
      const many = await transport.listClosingIssues(pull.number);

      expect(none).toEqual({ status: 'ok', data: [] });
      expect(many.status === 'ok' ? many.data.map((issue) => issue.number) : []).toEqual(
        Array.from({ length: 20 }, (_, index) => index + 1),
      );
    },
  );

  test.concurrent('an unknown pull request is a 404 even though GraphQL answers 200', async () => {
    const { transport } = await withPull();
    const elsewhere = (await harness({ repo: { owner: 'acme', name: 'private-notes' } })).transport;

    expect(await transport.listClosingIssues(404)).toEqual({ status: 'http_error', code: 404 });
    expect(await elsewhere.listClosingIssues(1)).toEqual({ status: 'http_error', code: 403 });
  });

  test.concurrent(
    'a GraphQL RATE_LIMITED error is a rate limit, FORBIDDEN is 403 and any other error is the status code',
    async () => {
      const { fake, clock, transport, pull } = await withPull();

      fake.graphqlErrorNext('RATE_LIMITED');
      const limited = await transport.listClosingIssues(pull.number);
      clock.advance(60_000);
      fake.graphqlErrorNext('FORBIDDEN');
      const forbidden = await transport.listClosingIssues(pull.number);
      fake.graphqlErrorNext('INTERNAL');
      const other = await transport.listClosingIssues(pull.number);

      expect(limited).toEqual({ status: 'rate_limited', retryAfterMs: 60_000 });
      expect(forbidden).toEqual({ status: 'http_error', code: 403 });
      expect(other).toEqual({ status: 'http_error', code: 200 });
    },
  );

  test.concurrent('an HTTP rate limit and a 502 on /graphql are reported like any other call', async () => {
    const { fake, clock, transport, pull } = await withPull();

    fake.rateLimitNext(1, 45);
    const limited = await transport.listClosingIssues(pull.number);
    clock.advance(45_000);
    fake.failWith(502, { match: 'POST /graphql' });
    const failed = await transport.listClosingIssues(pull.number);

    expect(limited).toEqual({ status: 'rate_limited', retryAfterMs: 45_000 });
    expect(failed).toEqual({ status: 'http_error', code: 502 });
  });
});

describe('githubAppTransport issue author', () => {
  const ISSUE_JSON = {
    number: 1,
    node_id: 'I_fake_1',
    html_url: 'https://github.com/acme/shop/issues/1',
    state: 'open',
    title: 'An issue',
    body: 'Body',
    labels: [],
    created_at: '2026-11-13T10:00:00Z',
    updated_at: '2026-11-13T10:00:00Z',
  };

  const authorOf = (read: GithubResult<GithubIssueRead>): string | null | undefined => {
    if (read.status !== 'ok' || read.data.kind !== 'issue') return undefined;
    return read.data.issue.authorLogin;
  };

  test.concurrent('getIssue, listIssues and searchIssues carry the login of the issue author', async () => {
    const { fake, transport } = await harness();
    const issue = fake.seedIssue({ title: 'Export is slow', body: 'x ed-0044', author: 'carol' });

    const read = await transport.getIssue(issue.number, { etag: null });
    const listed = pageOf(await transport.listIssues({ state: 'all', since: null, page: 1, etag: null }));
    const found = await transport.searchIssues('repo:acme/shop is:issue "ed-0044" in:body');

    expect(authorOf(read)).toBe('carol');
    expect(listed.items.map((entry) => entry.authorLogin)).toEqual(['carol']);
    expect(found.status === 'ok' ? found.data.map((entry) => entry.authorLogin) : null).toEqual(['carol']);
  });

  test.concurrent('a login that is not a GitHub login becomes null instead of reaching a ticket', async () => {
    const { fake, transport } = await harness();
    const rows = ['Erika Mustermann', 'erika@example.org', '-leading', `${'a'.repeat(40)}`, ''];
    for (const author of rows) fake.seedIssue({ title: `Author ${author}`, body: 'x', author });

    const listed = pageOf(await transport.listIssues({ state: 'all', since: null, page: 1, etag: null }));

    expect(listed.items.map((entry) => entry.authorLogin)).toEqual(rows.map(() => null));
  });

  test.concurrent('an issue with no user, or a null user, has a null author', async () => {
    const withoutUser = await harness({
      intercept: (url) => (url.endsWith(ISSUE_PATH) ? Response.json(ISSUE_JSON) : null),
    });
    const nullUser = await harness({
      intercept: (url) => (url.endsWith(ISSUE_PATH) ? Response.json({ ...ISSUE_JSON, user: null }) : null),
    });
    const valid = await harness({
      intercept: (url) =>
        url.endsWith(ISSUE_PATH) ? Response.json({ ...ISSUE_JSON, user: { login: 'carol-dev' } }) : null,
    });

    expect(authorOf(await readIssue(withoutUser.transport))).toBeNull();
    expect(authorOf(await readIssue(nullUser.transport))).toBeNull();
    expect(authorOf(await readIssue(valid.transport))).toBe('carol-dev');
  });

  test.concurrent('the assignees of an issue are not read', async () => {
    const { fake, transport } = await harness();
    const issue = fake.seedIssue({ title: 'Export is slow', body: 'x', assignees: ['alice', 'bob'] });

    const read = await transport.getIssue(issue.number, { etag: null });
    const listed = pageOf(await transport.listIssues({ state: 'all', since: null, page: 1, etag: null }));

    expect(read.status === 'ok' && read.data.kind === 'issue' ? Object.keys(read.data.issue) : []).not.toEqual([]);
    for (const item of [read.status === 'ok' && read.data.kind === 'issue' ? read.data.issue : null, ...listed.items]) {
      expect(item).not.toHaveProperty('assignees');
      expect(item).not.toHaveProperty('assigneeIds');
    }
  });
});

type SearchHarness = {
  fake: FakeGithubApi;
  clock: MutableClock;
  transports: ReturnType<typeof createGithubAppTransports>;
};

type Intercept = (url: string, init: RequestInit) => Promise<Response> | null;

type SearchOptions = { repos?: string[]; intercept?: Intercept | undefined };

async function searchHarness(options: SearchOptions = {}): Promise<SearchHarness> {
  const scope = createScope();
  const base = await scope.resolve(dateUtility);
  await scope.dispose();
  const clock = mutableClock(base, START);
  const fake = createFakeGithubApi(clock, { repos: options.repos ?? [] });
  const transports = createGithubAppTransports(
    { apiBaseUrl: BASE, appId: '1', privateKey: fake.privateKeyPem },
    (url, init) => options.intercept?.(url, init) ?? fake.request(url, init),
    clock,
  );
  return { fake, clock, transports };
}

function searchCalls(fake: FakeGithubApi) {
  return fake.calls.filter((call) => call.path === '/search/issues');
}

function searching(response: () => Response): Intercept {
  return (url) => (new URL(url).pathname === '/search/issues' ? Promise.resolve(response()) : null);
}

const FIVE_SECONDS = 5_000;

describe('githubAppTransports.searchIssueReferences', () => {
  test.concurrent(
    'asks for the words in the body of issues of one repository and keeps only the identity of each match',
    async () => {
      const { fake, transports } = await searchHarness({ repos: ['acme/kiosk'] });
      const hit = fake.seedIssue({
        title: 'Export is slow',
        body: 'The nightly export stalls. Seen with Erika Mustermann, A123456789.',
      });
      fake.seedIssue({ title: 'Unrelated', body: 'Nothing to see' });
      fake.repo('acme/kiosk').seedIssue({ title: 'Other repository', body: 'The nightly export stalls too' });

      const result = await transports.searchIssueReferences({
        repo: REPO,
        terms: ['nightly export'],
        signal: AbortSignal.timeout(FIVE_SECONDS),
      });

      expect(result).toEqual({
        status: 'ok',
        data: {
          references: [{ repo: 'acme/shop', number: hit.number, nodeId: `I_fake_${hit.number}` }],
          complete: true,
        },
      });
      const sent = searchCalls(fake);
      const params = new URLSearchParams(sent[0]?.search);
      expect(sent).toHaveLength(1);
      expect(params.get('q')).toBe('"nightly export" repo:acme/shop is:issue in:body');
      expect(params.get('per_page')).toBe('100');
      expect(JSON.stringify(result)).not.toMatch(/Mustermann|A123456789|stalls/);
    },
  );

  test.concurrent('quotes each word on its own, so each may stand anywhere in the body', async () => {
    const { fake, transports } = await searchHarness();
    const hit = fake.seedIssue({ title: 'Stalls', body: 'The nightly export stalls' });

    const result = await transports.searchIssueReferences({
      repo: REPO,
      terms: ['stalls', 'nightly export'],
      signal: AbortSignal.timeout(FIVE_SECONDS),
    });

    expect(result).toMatchObject({ status: 'ok', data: { references: [{ number: hit.number }] } });
    expect(new URLSearchParams(searchCalls(fake)[0]?.search).get('q')).toBe(
      '"stalls" "nightly export" repo:acme/shop is:issue in:body',
    );
  });

  test.concurrent('keeps issues of the repository only: pull requests and other repositories are dropped', async () => {
    const { transports } = await searchHarness({
      intercept: searching(() =>
        Response.json({
          total_count: 4,
          incomplete_results: false,
          items: [
            { number: 3, node_id: 'I_3', html_url: 'https://github.com/acme/shop/issues/3' },
            {
              number: 4,
              node_id: 'PR_4',
              html_url: 'https://github.com/acme/shop/pull/4',
              pull_request: { url: 'https://api.github.com/repos/acme/shop/pulls/4' },
            },
            { number: 5, node_id: 'I_5', html_url: 'https://github.com/acme/other/issues/5' },
            { number: 6, node_id: 'I_6', html_url: 'https://github.com/Acme/Shop/issues/6' },
          ],
        }),
      ),
    });

    const result = await transports.searchIssueReferences({
      repo: REPO,
      terms: ['nightly export'],
      signal: AbortSignal.timeout(FIVE_SECONDS),
    });

    expect(result).toEqual({
      status: 'ok',
      data: {
        references: [
          { repo: 'acme/shop', number: 3, nodeId: 'I_3' },
          { repo: 'acme/shop', number: 6, nodeId: 'I_6' },
        ],
        complete: true,
      },
    });
  });

  test.concurrent.each([
    {
      name: 'GitHub says the results are incomplete',
      respond: () =>
        Response.json({
          total_count: 1,
          incomplete_results: true,
          items: [{ number: 3, node_id: 'I_3', html_url: 'https://github.com/acme/shop/issues/3' }],
        }),
    },
    {
      name: 'there are more matches than the page holds',
      respond: () =>
        Response.json({
          total_count: 150,
          incomplete_results: false,
          items: [{ number: 3, node_id: 'I_3', html_url: 'https://github.com/acme/shop/issues/3' }],
        }),
    },
    {
      name: 'the response links to a next page',
      respond: () =>
        Response.json(
          {
            total_count: 1,
            incomplete_results: false,
            items: [{ number: 3, node_id: 'I_3', html_url: 'https://github.com/acme/shop/issues/3' }],
          },
          {
            headers: { link: '<https://api.github.com/search/issues?page=2>; rel="next"' },
          },
        ),
    },
    {
      name: 'one item cannot be read',
      respond: () =>
        Response.json({
          total_count: 2,
          incomplete_results: false,
          items: [
            { number: 3, node_id: 'I_3', html_url: 'https://github.com/acme/shop/issues/3' },
            { number: 'four', node_id: 7 },
          ],
        }),
    },
  ])('keeps the readable matches and reports the page as not complete when $name', async ({ respond }) => {
    const { transports } = await searchHarness({ intercept: searching(respond) });

    const result = await transports.searchIssueReferences({
      repo: REPO,
      terms: ['nightly export'],
      signal: AbortSignal.timeout(FIVE_SECONDS),
    });

    expect(result).toEqual({
      status: 'ok',
      data: { references: [{ repo: 'acme/shop', number: 3, nodeId: 'I_3' }], complete: false },
    });
  });

  test.concurrent('a response that is not a search page is an http error, not an empty page', async () => {
    const { transports } = await searchHarness({ intercept: searching(() => Response.json({ message: 'odd' })) });

    const result = await transports.searchIssueReferences({
      repo: REPO,
      terms: ['nightly export'],
      signal: AbortSignal.timeout(FIVE_SECONDS),
    });

    expect(result.status).toBe('http_error');
  });

  test.concurrent('reports a rate limit with its wait and an upstream failure with its status only', async () => {
    const { fake, clock, transports } = await searchHarness();
    const search = () =>
      transports.searchIssueReferences({
        repo: REPO,
        terms: ['nightly export'],
        signal: AbortSignal.timeout(FIVE_SECONDS),
      });
    await transports.forRepo(REPO).getPullRequest(9_999);
    fake.rateLimitNext(1, 7);
    const limited = await search();
    clock.advance(7_000);
    fake.failWith(503);
    const failed = await search();

    expect(limited).toEqual({ status: 'rate_limited', retryAfterMs: 7_000 });
    expect(failed).toEqual({ status: 'http_error', code: 503 });
  });

  test.concurrent('a signal that is already aborted sends nothing', async () => {
    const { fake, transports } = await searchHarness();

    const result = await transports.searchIssueReferences({
      repo: REPO,
      terms: ['nightly export'],
      signal: AbortSignal.abort(),
    });

    expect(result).toEqual({ status: 'http_error', code: null });
    expect(fake.calls).toHaveLength(0);
  });

  test.concurrent('aborting the signal ends a request that is still waiting for GitHub', async () => {
    const started = Promise.withResolvers<void>();
    const { transports } = await searchHarness({
      intercept: (url, init) => {
        if (new URL(url).pathname !== '/search/issues') return null;
        started.resolve();
        return new Promise<Response>((_, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      },
    });
    const controller = new AbortController();

    const pending = transports.searchIssueReferences({
      repo: REPO,
      terms: ['nightly export'],
      signal: controller.signal,
    });
    await started.promise;
    controller.abort();

    expect(await pending).toEqual({ status: 'http_error', code: null });
  });

  test.concurrent.each([
    { terms: ['repo:elsewhere/project', 'nightly'] },
    { terms: ['nightly export', 'is:pr'] },
    { terms: ['"nightly"', 'export'] },
    { terms: ['nightly\nexport'] },
    { terms: ['12345'] },
    { terms: ['nightly', ''] },
    { terms: [] },
    { terms: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] },
    { terms: ['a'.repeat(100), 'b'.repeat(100)] },
  ])('refuses the words $terms before any request is sent', async ({ terms }) => {
    const { fake, transports } = await searchHarness();

    const result = await transports.searchIssueReferences({
      repo: REPO,
      terms,
      signal: AbortSignal.timeout(FIVE_SECONDS),
    });

    expect(result).toEqual({ status: 'http_error', code: null });
    expect(fake.calls).toHaveLength(0);
  });
});

describe('searchPhrase', () => {
  test.each([
    { text: 'timeout', phrase: 'timeout' },
    { text: '  Nightly   export  ', phrase: 'Nightly export' },
    { text: 'error 500 page', phrase: 'error 500 page' },
    { text: 'cafe\u0301 closed', phrase: 'caf\u00e9 closed' },
    { text: 'Überweisung fehlgeschlagen', phrase: 'Überweisung fehlgeschlagen' },
    { text: 'a'.repeat(200), phrase: 'a'.repeat(200) },
  ])('turns $text into one plain phrase', ({ text, phrase }) => {
    expect(searchPhrase(text)).toBe(phrase);
  });

  test.each([
    '',
    '   ',
    '12345',
    'repo:elsewhere/project',
    'label:bug',
    'say "quoted"',
    'nightly-export',
    'nightly\texport',
    'nightly\nexport',
    'user@example',
    'a'.repeat(201),
  ])('refuses %j: not words GitHub can search as one phrase', (text) => {
    expect(searchPhrase(text)).toBeNull();
  });
});
