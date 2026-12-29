import type { SyncNowResult } from '@desk/domain/issues.ts';
import { everyProject } from '@desk/domain/project-access.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import type { IssueControl } from '@desk/http/routes/issues.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { createTestDatabase, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';

type Harness = {
  syncNow(key: string, bearer: string): Promise<Response>;
  request(method: string, path: string, bearer: string): Promise<Response>;
  adminToken: string;
  memberToken: string;
  asked: string[];
};

async function withIssueRoutes(answer: SyncNowResult | null, run: (harness: Harness) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('migrated');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const deps = await resolveAuthDeps(scope);
    const asked: string[] = [];
    const control: IssueControl | null =
      answer === null
        ? null
        : {
            syncNow: async (_access, key) => {
              asked.push(key);
              return answer;
            },
          };
    const app = createApp({
      login: UNUSED_LOGIN,
      ...deps,
      version: 'test',
      publicUrl: 'http://localhost:3600',
      bootstrapToken: null,
      resolveSession: noSession,
      issueControl: control,
      projectAccess: everyProject,
    });
    const adminId = await insertUser(deps, { login: 'alice', role: 'admin' });
    const memberId = await insertUser(deps, { login: 'bob', role: 'member' });
    await run({
      adminToken: await mintTokenFor(deps, adminId),
      memberToken: await mintTokenFor(deps, memberId),
      asked,
      syncNow: async (key, bearer) =>
        app.request(`/api/issues/${key}/sync-now`, { method: 'POST', headers: { authorization: `Bearer ${bearer}` } }),
      request: async (method, path, bearer) =>
        app.request(path, { method, headers: { authorization: `Bearer ${bearer}` } }),
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

describe('POST /api/issues/:key/sync-now', () => {
  test.concurrent('an admin gets the mirrored GitHub state; a member is refused', async () => {
    await withIssueRoutes({ status: 'synced', issueState: 'closed' }, async (h) => {
      const member = await h.syncNow('DESK-1', h.memberToken);
      expect(member.status).toBe(403);
      expect(h.asked).toEqual([]);

      const admin = await h.syncNow('DESK-1', h.adminToken);
      expect(admin.status).toBe(200);
      expect(await admin.json()).toEqual({ status: 'synced', issueState: 'closed' });
      expect(h.asked).toEqual(['DESK-1']);
    });
  });

  test.concurrent('a rate-limited poll answers 503 with the wait, an unknown key 404', async () => {
    await withIssueRoutes({ status: 'rate_limited', retryAfterMs: 2_000 }, async (h) => {
      const limited = await h.syncNow('DESK-1', h.adminToken);
      expect(limited.status).toBe(503);
      expect(await limited.json()).toEqual({ error: 'rate_limited', retryAfterMs: 2_000 });
    });
    await withIssueRoutes({ status: 'not_found' }, async (h) => {
      expect((await h.syncNow('DESK-9', h.adminToken)).status).toBe(404);
    });
  });

  test.concurrent('an unchanged issue answers 200 not_modified; a GitHub error answers 502', async () => {
    await withIssueRoutes({ status: 'not_modified' }, async (h) => {
      const unchanged = await h.syncNow('DESK-1', h.adminToken);
      expect(unchanged.status).toBe(200);
      expect(await unchanged.json()).toEqual({ status: 'not_modified' });
    });
    await withIssueRoutes({ status: 'http_error', code: 404 }, async (h) => {
      const failed = await h.syncNow('DESK-1', h.adminToken);
      expect(failed.status).toBe(502);
      expect(await failed.json()).toEqual({ error: 'github_error', code: 404 });
    });
  });

  test.concurrent('without a GitHub App the route answers 409 github_disabled', async () => {
    await withIssueRoutes(null, async (h) => {
      const response = await h.syncNow('DESK-1', h.adminToken);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'github_disabled' });
    });
  });
});

describe('the routes that wrote to or read the publication of a GitHub issue', () => {
  test.concurrent('GET /api/issues/:key and POST /api/issues/:key/publish-now are gone, for an admin too', async () => {
    await withIssueRoutes({ status: 'not_modified' }, async (h) => {
      const status = await h.request('GET', '/api/issues/DESK-1', h.adminToken);
      const publish = await h.request('POST', '/api/issues/DESK-1/publish-now', h.adminToken);
      const publishWithReset = await h.request('POST', '/api/issues/DESK-1/publish-now?reset=true', h.adminToken);

      expect([status.status, publish.status, publishWithReset.status]).toEqual([404, 404, 404]);
      expect(await status.json()).toEqual({ error: 'not_found' });
      expect(h.asked).toEqual([]);
    });
  });
});
