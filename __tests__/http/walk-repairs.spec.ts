import { tickets } from '@desk/database/schemas/tickets.ts';
import { everyProject } from '@desk/domain/project-access.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { updateFields } from '@desk/domain/tickets.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { type ReleaseHarness, withRelease } from '@tests/fixtures/release-harness.ts';
import { insertUser, mintTokenFor } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, test } from 'vitest';
import { z } from 'zod';

const MoveAnswer = z.object({
  ticket: z.object({ status: z.object({ key: z.string() }), releaseTracking: z.string() }),
  from: z.string(),
  trackingWas: z.string().nullish(),
  unchanged: z.boolean(),
});

const BoardAnswer = z.object({
  total: z.number(),
  statusTotals: z.record(z.string(), z.number()).nullish(),
});

const OverviewAnswer = z.object({
  projects: z.array(
    z.object({
      key: z.string(),
      environments: z.array(z.object({ key: z.string(), tags: z.array(z.string()) })),
    }),
  ),
});

type Api = {
  h: ReleaseHarness;
  get(path: string): Promise<unknown>;
  post(path: string, body: unknown): Promise<unknown>;
};

async function withApi(run: (api: Api) => Promise<void>): Promise<void> {
  await withRelease(async (h) => {
    const deps = { ...h.auth, clock: h.clock };
    const app = createApp({
      login: UNUSED_LOGIN,
      ...deps,
      version: 'test',
      publicUrl: 'http://localhost:3600',
      bootstrapToken: null,
      resolveSession: noSession,
      ticketEvents: createTicketEvents({ onListenerError: () => undefined }),
      projectAccess: everyProject,
    });
    const token = await mintTokenFor(deps, await insertUser(deps, { login: 'alice', role: 'admin' }));
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const answered = async (response: Response) => {
      if (response.status !== 200) throw new Error(`answered ${response.status}: ${await response.text()}`);
      return response.json();
    };
    await run({
      h,
      get: async (path) => answered(await app.request(path, { headers })),
      post: async (path, body) =>
        answered(await app.request(path, { method: 'POST', headers, body: JSON.stringify(body) })),
    });
  });
}

describe('the answer of a move', () => {
  test.concurrent('says where the ticket came from', async ({ expect }) => {
    await withApi(async ({ h, post }) => {
      const ticket = await h.ticket({ status: 'backlog' });
      const move = async (status: string) =>
        MoveAnswer.parse(await post(`/api/tickets/${ticket.key}/status`, { status, force: true }));

      expect(await move('ready')).toMatchObject({ from: 'backlog', unchanged: false });
      expect(await move('in-progress')).toMatchObject({ from: 'ready', unchanged: false });
      expect(await move('in-progress')).toMatchObject({ from: 'in-progress', unchanged: true });
    });
  });

  test.concurrent('says what the move turned release tracking on from', async ({ expect }) => {
    await withApi(async ({ h, post }) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'backlog' });
      await updateFields(h.ticketDeps, {
        key: ticket.key,
        patch: { releaseTracking: 'untracked' },
        actor: SYSTEM_JOB_ACTOR,
      });
      const move = async (status: string) =>
        MoveAnswer.parse(await post(`/api/tickets/${ticket.key}/status`, { status, force: true }));

      const merged = await move('fix-merged');
      expect(merged).toMatchObject({ from: 'backlog', trackingWas: 'untracked' });
      expect(merged.ticket.releaseTracking).toBe('tracked');
      expect((await move('closed')).trackingWas).toBeUndefined();
    });
  });
});

describe('the board list', () => {
  test.concurrent('counts the tickets of every status, without those grouped under another', async ({ expect }) => {
    await withApi(async ({ h, get }) => {
      await insertProjects(h.ticketDeps, [{ key: 'ZZQ', name: 'quokka', isDefault: false, repos: [] }]);
      const first = await h.ticket({ status: 'backlog' });
      const second = await h.ticket({ status: 'backlog' });
      const grouped = await h.ticket({ status: 'backlog' });
      await h.ticket({ status: 'ready' });
      await h.db.update(tickets).set({ canonicalTicketId: first.id }).where(eq(tickets.id, grouped.id));
      await updateFields(h.ticketDeps, { key: second.key, patch: { project: 'ZZQ' }, actor: SYSTEM_JOB_ACTOR });

      const board = async (query: string) =>
        BoardAnswer.parse(await get(`/api/tickets?view=board&boardVisibility=column&limit=1${query}`));

      expect(await board('')).toEqual({ total: 4, statusTotals: { backlog: 2, ready: 1 } });
      expect(await board('&project=ZZQ')).toEqual({ total: 1, statusTotals: { backlog: 1 } });
      expect((await board('&offset=1')).statusTotals).toEqual({ backlog: 2, ready: 1 });
      expect((await BoardAnswer.parseAsync(await get('/api/tickets?limit=1'))).statusTotals).toBeUndefined();
    });
  });
});

describe('the project overview', () => {
  test.concurrent('names what events call each environment', async ({ expect }) => {
    await withApi(async ({ h, get }) => {
      await h.configure();
      await h.addErrorSource('dev-logs', { environmentTag: 'development', environment: 'dev' });
      await h.addErrorSource('dev-too', { environmentTag: 'development', environment: 'dev' });
      await h.addErrorSource('eu-logs', { environmentTag: 'prod-eu', environment: 'production' });

      const overview = OverviewAnswer.parse(await get('/api/project-overview'));

      const desk = overview.projects.find((project) => project.key === 'DESK');
      expect(desk?.environments.map(({ key, tags }) => [key, tags])).toEqual([
        ['dev', ['development']],
        ['staging', []],
        ['production', ['prod-eu']],
      ]);
    });
  });
});
