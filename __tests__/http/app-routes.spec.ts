import { everyProject } from '@desk/domain/project-access.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { createTestDatabase, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';

async function withApp(run: (app: ReturnType<typeof createApp>) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('migrated');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const app = createApp({
      ...(await resolveAuthDeps(scope)),
      version: 'test',
      publicUrl: 'http://localhost:3600',
      bootstrapToken: null,
      resolveSession: noSession,
      login: UNUSED_LOGIN,
      projectAccess: everyProject,
    });
    await run(app);
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

describe('the routes of a desk', () => {
  test.concurrent('tickets, workflow and projects are always there and require credentials', async () => {
    await withApp(async (app) => {
      expect((await app.request('/api/tickets')).status).toBe(401);
      expect((await app.request('/api/workflow')).status).toBe(401);
      expect((await app.request('/api/release-tracking/rules')).status).toBe(401);
      expect((await app.request('/api/projects')).status).toBe(401);
      expect((await app.request('/api/projects/DESK')).status).toBe(401);
      expect((await app.request('/api/projects', { method: 'POST' })).status).toBe(401);
      expect((await app.request('/api/projects/DESK', { method: 'PATCH' })).status).toBe(401);
      expect((await app.request('/api/projects/DESK?revision=1', { method: 'DELETE' })).status).toBe(401);
      expect((await app.request('/api/release-environments')).status).toBe(401);
      expect((await app.request('/api/tickets/DESK-1/brief')).status).toBe(401);
      expect((await app.request('/api/tickets/DESK-1/comments/c1', { method: 'PATCH' })).status).toBe(401);
      expect((await app.request('/api/tickets/DESK-2/relations/parent/DESK-1', { method: 'PUT' })).status).toBe(401);
      expect((await app.request('/api/tickets/DESK-2/relations/parent/DESK-1', { method: 'DELETE' })).status).toBe(401);
      expect((await app.request('/api/people')).status).toBe(401);
      expect((await app.request('/api/me/queue')).status).toBe(401);
      expect((await app.request('/api/me/board-views')).status).toBe(401);
      expect((await app.request('/api/me/board-views/v-1', { method: 'DELETE' })).status).toBe(401);
    });
  });

  test.concurrent(
    '/health works, / answers 404 because the server serves no web UI, and the issue routes keep their surface',
    async () => {
      await withApp(async (app) => {
        expect((await app.request('/health')).status).toBe(200);
        expect((await app.request('/api/issues/DESK-1/sync-now', { method: 'POST' })).status).toBe(401);
        expect((await app.request('/api/issues/DESK-1')).status).toBe(404);
        expect((await app.request('/api/issues/DESK-1/publish-now', { method: 'POST' })).status).toBe(404);
        const root = await app.request('/');
        expect([root.status, await root.json()]).toEqual([404, { error: 'not_found' }]);
      });
    },
  );
});
