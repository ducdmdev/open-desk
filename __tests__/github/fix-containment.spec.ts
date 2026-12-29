import { releaseContainmentCache } from '@desk/database/schemas/release-containment-cache.ts';
import type { ContainmentCheck } from '@desk/domain/release-containment.ts';
import { createBackportFinder, createContainmentCheck } from '@desk/github/fix-containment.ts';
import { createGithubAppTransports } from '@desk/resources/github-app-transport.ts';
import { createFakeGithubApi, type FakeGithubApi } from '@tests/fixtures/fake-github-api.ts';
import { type ReleaseHarness, withRelease } from '@tests/fixtures/release-harness.ts';
import { describe, expect, test } from 'vitest';

const REPO = 'acme/shop';

type Wired = {
  fake: FakeGithubApi;
  check: ContainmentCheck;
  compares(): number;
  transports: ReturnType<typeof transportsOf>;
};

function transportsOf(h: ReleaseHarness, fake: FakeGithubApi) {
  return createGithubAppTransports(
    { apiBaseUrl: 'http://fake-github.test', appId: '1', privateKey: fake.privateKeyPem },
    (url, init) => fake.request(url, init),
    h.clock,
  );
}

async function warm(transports: Wired['transports']): Promise<void> {
  await transports.forRepo({ owner: 'acme', name: 'shop' }).getPullRequest(1);
}

function wire(h: ReleaseHarness): Wired {
  const fake = createFakeGithubApi(h.clock);
  const transports = transportsOf(h, fake);
  return {
    fake,
    transports,
    check: createContainmentCheck({ db: h.db, clock: h.clock, ids: h.auth.ids, transports }),
    compares: () => fake.calls.filter((call) => call.path.includes('/compare/')).length,
  };
}

async function cached(h: ReleaseHarness) {
  const rows = await h.db.select().from(releaseContainmentCache);
  return rows.map((row) => ({ repo: row.repo, sha: row.sha, version: row.version, contained: row.contained }));
}

describe('containment check', () => {
  test.concurrent('a tag that is ahead of the commit contains it, and the answer is cached for good', async () => {
    await withRelease(async (h) => {
      const { fake, check, compares } = wire(h);
      const pull = fake.seedPull({ title: 'fix', files: [] });
      const sha = pull.mergeCommitSha ?? '';
      fake.setTag('v1.116.0', { contains: [sha] });

      expect(await check({ repo: REPO, sha, version: '1.116.0' })).toEqual({ status: 'contained', cached: false });
      expect(await check({ repo: REPO, sha, version: '1.116.0' })).toEqual({ status: 'contained', cached: true });

      expect(compares()).toBe(1);
      expect(await cached(h)).toEqual([{ repo: REPO, sha, version: '1.116.0', contained: true }]);
    });
  });

  test.concurrent('a tag that is the commit itself contains it', async () => {
    await withRelease(async (h) => {
      const { fake, check } = wire(h);
      const sha = 'd'.repeat(40);
      fake.setTag('v1.116.0', { tip: sha });

      expect(await check({ repo: REPO, sha, version: '1.116.0' })).toEqual({ status: 'contained', cached: false });
    });
  });

  test.concurrent('a behind or diverged tag does not contain it, cached per commit and version', async () => {
    await withRelease(async (h) => {
      const { fake, check, compares } = wire(h);
      const pull = fake.seedPull({ title: 'fix', files: [] });
      const other = fake.seedPull({ title: 'line', files: [] });
      const sha = pull.mergeCommitSha ?? '';
      fake.setTag('v1.116.0', { contains: [] });
      fake.setTag('v1.115.9', { diverged: [other.mergeCommitSha ?? ''] });

      expect(await check({ repo: REPO, sha, version: '1.116.0' })).toEqual({ status: 'not_contained', cached: false });
      expect(await check({ repo: REPO, sha, version: '1.116.0' })).toEqual({ status: 'not_contained', cached: true });
      expect(await check({ repo: REPO, sha: other.mergeCommitSha ?? '', version: '1.115.9' })).toEqual({
        status: 'not_contained',
        cached: false,
      });
      expect(compares()).toBe(2);

      fake.setTag('v1.116.1', { contains: [sha] });
      expect(await check({ repo: REPO, sha, version: '1.116.1' })).toEqual({ status: 'contained', cached: false });
      expect(compares()).toBe(3);
      expect(await cached(h)).toHaveLength(3);
    });
  });

  test.concurrent('a tag that is not found yet is not cached and is asked again', async () => {
    await withRelease(async (h) => {
      const { fake, check, compares } = wire(h);
      const pull = fake.seedPull({ title: 'fix', files: [] });
      const sha = pull.mergeCommitSha ?? '';

      expect(await check({ repo: REPO, sha, version: '1.117.0' })).toEqual({ status: 'tag_not_found' });
      expect(await check({ repo: REPO, sha, version: '1.117.0' })).toEqual({ status: 'tag_not_found' });
      expect(compares()).toBe(2);
      expect(await cached(h)).toEqual([]);

      fake.setTag('v1.117.0', { contains: [sha] });
      expect(await check({ repo: REPO, sha, version: '1.117.0' })).toEqual({ status: 'contained', cached: false });
      expect(await cached(h)).toHaveLength(1);
    });
  });

  test.concurrent('a GitHub error or a rate limit is passed on and nothing is cached', async () => {
    await withRelease(async (h) => {
      const { fake, check, transports } = wire(h);
      const pull = fake.seedPull({ title: 'fix', files: [] });
      const sha = pull.mergeCommitSha ?? '';
      fake.setTag('v1.116.0', { contains: [sha] });
      await warm(transports);

      fake.failWith(502, { match: 'GET /repos/acme/shop/compare' });
      expect(await check({ repo: REPO, sha, version: '1.116.0' })).toEqual({ status: 'http_error', code: 502 });
      fake.rateLimitNext(1, 20);
      expect(await check({ repo: REPO, sha, version: '1.116.0' })).toEqual({
        status: 'rate_limited',
        retryAfterMs: 20_000,
      });
      expect(await cached(h)).toEqual([]);
    });
  });

  test.concurrent('a repository that is not owner/name is an error without a request', async () => {
    await withRelease(async (h) => {
      const { fake, check } = wire(h);

      expect(await check({ repo: 'not a slug', sha: 'a'.repeat(40), version: '1.116.0' })).toEqual({
        status: 'http_error',
        code: null,
      });
      expect(fake.calls).toEqual([]);
    });
  });

  test.concurrent('the cache key ignores the case of the repository', async () => {
    await withRelease(async (h) => {
      const { fake, check, compares } = wire(h);
      const pull = fake.seedPull({ title: 'fix', files: [] });
      const sha = pull.mergeCommitSha ?? '';
      fake.setTag('v1.116.0', { contains: [sha] });

      await check({ repo: REPO, sha, version: '1.116.0' });

      expect(await check({ repo: 'Acme/Shop', sha, version: '1.116.0' })).toEqual({
        status: 'contained',
        cached: true,
      });
      expect(compares()).toBe(1);
    });
  });
});

describe('backport finder', () => {
  test.concurrent('lists the merged pull requests that say they backport the fix, minus the known ones', async () => {
    await withRelease(async (h) => {
      const { fake, transports } = wire(h);
      const origin = fake.seedPull({ title: 'fix', files: [] });
      const body = `Backport of #${origin.number} (https://github.com/${REPO}/pull/${origin.number}) to \`release/1.115.x\`.`;
      const wanted = fake.seedPull({ title: 'fix(1.115)', files: [], body });
      const known = fake.seedPull({ title: 'fix(1.114)', files: [], body });
      fake.seedPull({ title: 'open', files: [], merged: false, body });
      const find = createBackportFinder({ transports, clock: h.clock });

      const found = await find({ repo: REPO, prNumber: origin.number, excludedPulls: [known.number] });

      expect(found).toEqual({
        status: 'ok',
        data: [{ prNumber: wanted.number, mergeSha: wanted.mergeCommitSha, mergedAt: new Date(wanted.mergedAt ?? '') }],
      });
    });
  });

  test.concurrent('passes a failing search on and refuses a repository that is not owner/name', async () => {
    await withRelease(async (h) => {
      const { fake, transports } = wire(h);
      const find = createBackportFinder({ transports, clock: h.clock });
      await warm(transports);

      fake.failWith(503, { match: 'GET /search/issues' });
      expect(await find({ repo: REPO, prNumber: 1, excludedPulls: [] })).toEqual({ status: 'http_error', code: 503 });
      expect(await find({ repo: 'nope', prNumber: 1, excludedPulls: [] })).toEqual({
        status: 'http_error',
        code: null,
      });
    });
  });
});
