import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { recordDeployment } from '@desk/domain/release-rollout.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { supersedeAfterMoveBack } from '@desk/domain/ticket-fixes.ts';
import { ticketLifecycle } from '@desk/domain/ticket-lifecycle.ts';
import { updateFields } from '@desk/domain/tickets.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { type ReleaseHarness, type SeededTicket, withRelease } from '@tests/fixtures/release-harness.ts';
import { insertUser, mintTokenFor } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const LifecycleBody = z.object({
  lifecycle: z.object({
    configured: z.boolean(),
    fixes: z.array(z.unknown()),
    fixesHidden: z.boolean(),
    fixMergedAt: z.string().nullable(),
    environments: z.array(z.unknown()),
  }),
});

const ListBody = z.object({
  tickets: z.array(z.object({ key: z.string(), lifecycle: z.unknown() })),
  total: z.number(),
  limit: z.number(),
  offset: z.number(),
});

const LifecycleSummary = z.object({
  fixMergedAt: z.string().nullable(),
  environments: z.array(
    z.object({
      key: z.string(),
      name: z.string(),
      statusKey: z.string().nullable(),
      isClosing: z.boolean(),
      runningVersion: z.string().nullable(),
      runningSince: z.string().nullable(),
      fixed: z.boolean(),
      lapsed: z.boolean(),
      covered: z.number(),
      total: z.number(),
      fixedAt: z.string().nullish(),
      fixedVersion: z.string().nullish(),
    }),
  ),
});

const TicketAnswer = z.object({
  ticket: z.object({ key: z.string(), status: z.object({ key: z.string() }), lifecycle: LifecycleSummary.nullable() }),
});

const MoveAnswer = TicketAnswer.extend({ forced: z.boolean(), unchanged: z.boolean() });

type Api = {
  h: ReleaseHarness;
  adminToken: string;
  memberToken: string;
  outsiderToken: string;
  call(path: string, init?: { method?: string; bearer?: string; body?: unknown; raw?: string }): Promise<Response>;
};

async function withApi(run: (api: Api) => Promise<void>): Promise<void> {
  await withRelease(async (h) => {
    const deps = { ...h.auth, clock: h.clock };
    const ticketEvents = createTicketEvents({ onListenerError: () => undefined });
    ticketEvents.onStatusChanged(async (event) => {
      await supersedeAfterMoveBack({ db: h.db, clock: h.clock, ids: h.auth.ids }, event);
    });
    const app = createApp({
      login: UNUSED_LOGIN,
      ...deps,
      version: 'test',
      publicUrl: 'http://localhost:3600',
      bootstrapToken: null,
      resolveSession: noSession,
      ticketEvents,
      projectAccess: everyProject,
    });
    const adminToken = await mintTokenFor(deps, await insertUser(deps, { login: 'alice', role: 'admin' }));
    const memberToken = await mintTokenFor(
      deps,
      await insertUser(deps, { login: 'bob', role: 'member', internalTeam: true }),
    );
    const outsiderToken = await mintTokenFor(deps, await insertUser(deps, { login: 'carol', role: 'member' }));
    await run({
      h,
      adminToken,
      memberToken,
      outsiderToken,
      call: async (path, init = {}) => {
        const headers = new Headers();
        if (init.bearer !== undefined) headers.set('authorization', `Bearer ${init.bearer}`);
        if (init.body !== undefined || init.raw !== undefined) headers.set('content-type', 'application/json');
        const body = init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body));
        return app.request(path, { method: init.method ?? 'GET', headers, ...(body === undefined ? {} : { body }) });
      },
    });
  });
}

async function deployedTicket(h: ReleaseHarness): Promise<SeededTicket> {
  await h.configure();
  const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 601 }] });
  await recordDeployment(
    { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
    {
      ticketId: ticket.id,
      environmentId: h.environmentIds.dev ?? '',
      version: '1.116.0',
      deployedAt: h.clock.nowDate(),
      fixIds: ticket.fixIds,
      mode: 'apply',
    },
  );
  return ticket;
}

describe('GET /api/tickets/:key/lifecycle', () => {
  test.concurrent('gives a human the fixes and the environments of the ticket', async () => {
    await withApi(async ({ h, call, memberToken }) => {
      const ticket = await deployedTicket(h);

      const response = await call(`/api/tickets/${ticket.key}/lifecycle`, { bearer: memberToken });

      expect(response.status).toBe(200);
      const body = LifecycleBody.parse(await response.json());
      expect(body).toEqual({
        lifecycle: await ticketLifecycle({ db: h.db, clock: h.clock, access: SYSTEM_ACCESS }, ticket.id),
      });
      expect(body.lifecycle.configured).toBe(true);
      expect(body.lifecycle.fixes).toEqual([
        expect.objectContaining({ prNumber: 601, url: 'https://github.com/acme/shop/pull/601' }),
      ]);
      expect(body.lifecycle.environments[0]).toMatchObject({
        key: 'dev',
        fixed: { version: '1.116.0', prNumber: 601 },
      });
    });
  });

  test.concurrent('keeps the environments and the merge time for an account outside the team', async () => {
    await withApi(async ({ h, call, memberToken, outsiderToken }) => {
      const ticket = await deployedTicket(h);
      const read = async (bearer: string) => (await call(`/api/tickets/${ticket.key}/lifecycle`, { bearer })).json();
      const Seen = z.object({ lifecycle: z.object({ fixMergedAt: z.string() }).passthrough() });

      const outside = await read(outsiderToken);

      expect(outside).toMatchObject({
        lifecycle: { fixes: [], fixesHidden: true, environments: [{ key: 'dev', fixed: { prNumber: null } }, {}, {}] },
      });
      expect(JSON.stringify(outside)).not.toContain('/pull/601');
      expect(Seen.parse(outside).lifecycle.fixMergedAt).toBe(Seen.parse(await read(memberToken)).lifecycle.fixMergedAt);
    });
  });

  test.concurrent('needs a token and knows the ticket', async () => {
    await withApi(async ({ h, call, memberToken }) => {
      const ticket = await h.ticket({ status: 'backlog' });

      expect((await call(`/api/tickets/${ticket.key}/lifecycle`)).status).toBe(401);
      const missing = await call('/api/tickets/DESK-999999/lifecycle', { bearer: memberToken });
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ error: 'ticket_not_found' });
      expect((await call('/api/tickets/nope/lifecycle', { bearer: memberToken })).status).toBe(404);
    });
  });
});

function summary(key: string, name: string, fields: object) {
  return {
    key,
    name,
    statusKey: `ready-on-${key}`,
    isClosing: false,
    runningVersion: null,
    runningSince: null,
    fixed: false,
    lapsed: false,
    covered: 0,
    total: 1,
    ...fields,
  };
}

const PRODUCTION = { statusKey: null, isClosing: true };

const DEV_FIXED = {
  fixMergedAt: '2026-11-25T08:00:00Z',
  environments: [
    summary('dev', 'Dev', { fixed: true, covered: 1, fixedAt: '2026-11-25T08:00:00Z', fixedVersion: '1.116.0' }),
    summary('staging', 'Staging', {}),
    summary('production', 'Production', PRODUCTION),
  ],
};

describe('GET /api/tickets lifecycle summary', () => {
  test.concurrent('carries one compact summary per ticket with live fixes and null for the others', async () => {
    await withApi(async ({ h, call, memberToken }) => {
      const fixed = await deployedTicket(h);
      const waiting = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 602 }] });
      const plain = await h.ticket({ status: 'backlog' });

      const response = await call('/api/tickets?limit=50', { bearer: memberToken });

      expect(response.status).toBe(200);
      const body = ListBody.parse(await response.json());
      const byKey = new Map(body.tickets.map((ticket) => [ticket.key, ticket.lifecycle]));
      expect(byKey.get(fixed.key)).toEqual(DEV_FIXED);
      expect(byKey.get(waiting.key)).toEqual({
        fixMergedAt: '2026-11-25T08:00:00Z',
        environments: [
          summary('dev', 'Dev', {}),
          summary('staging', 'Staging', {}),
          summary('production', 'Production', PRODUCTION),
        ],
      });
      expect(byKey.get(plain.key)).toBeNull();
      expect(body).toMatchObject({ total: 3, limit: 50, offset: 0 });
    });
  });
});

describe('lifecycle summary on a ticket write answer', () => {
  test.concurrent('a move answers with the same summary the list carries, so the board needs no reload', async () => {
    await withApi(async ({ h, call, memberToken }) => {
      const ticket = await deployedTicket(h);

      const moved = await call(`/api/tickets/${ticket.key}/status`, {
        method: 'POST',
        bearer: memberToken,
        body: { status: 'fix-merged' },
      });

      expect(moved.status).toBe(200);
      const body = MoveAnswer.parse(await moved.json());
      expect(body).toMatchObject({ forced: false, unchanged: false, ticket: { status: { key: 'fix-merged' } } });
      expect(body.ticket.lifecycle).toEqual(DEV_FIXED);
      const listed = ListBody.parse(await (await call('/api/tickets?limit=50', { bearer: memberToken })).json());
      expect(listed.tickets.find((entry) => entry.key === ticket.key)?.lifecycle).toEqual(body.ticket.lifecycle);
    });
  });

  test.concurrent('a move to the status the ticket already has still carries the summary', async () => {
    await withApi(async ({ h, call, memberToken }) => {
      const ticket = await deployedTicket(h);

      const response = await call(`/api/tickets/${ticket.key}/status`, {
        method: 'POST',
        bearer: memberToken,
        body: { status: 'ready-on-dev' },
      });

      expect(response.status).toBe(200);
      const body = MoveAnswer.parse(await response.json());
      expect(body).toMatchObject({ unchanged: true, forced: false });
      expect(body.ticket.lifecycle).toEqual(DEV_FIXED);
    });
  });

  test.concurrent('a ticket without live fixes answers null, on a move and on a patch', async () => {
    await withApi(async ({ h, call, memberToken }) => {
      await h.configure();
      const plain = await h.ticket({ status: 'backlog' });

      const moved = await call(`/api/tickets/${plain.key}/status`, {
        method: 'POST',
        bearer: memberToken,
        body: { status: 'ready' },
      });
      const patched = await call(`/api/tickets/${plain.key}`, {
        method: 'PATCH',
        bearer: memberToken,
        body: { title: 'Renamed' },
      });

      expect(MoveAnswer.parse(await moved.json()).ticket.lifecycle).toBeNull();
      expect(TicketAnswer.parse(await patched.json()).ticket.lifecycle).toBeNull();
    });
  });

  test.concurrent('a patch answers with the summary, also when it changed nothing', async () => {
    await withApi(async ({ h, call, memberToken }) => {
      const ticket = await deployedTicket(h);

      const changed = await call(`/api/tickets/${ticket.key}`, {
        method: 'PATCH',
        bearer: memberToken,
        body: { title: 'A better title' },
      });
      const repeated = await call(`/api/tickets/${ticket.key}`, {
        method: 'PATCH',
        bearer: memberToken,
        body: { title: 'A better title' },
      });

      expect(changed.status).toBe(200);
      expect(TicketAnswer.parse(await changed.json()).ticket.lifecycle).toEqual(DEV_FIXED);
      const repeatedBody = await repeated.json();
      expect(repeatedBody).toMatchObject({ changed: [] });
      expect(TicketAnswer.parse(repeatedBody).ticket.lifecycle).toEqual(DEV_FIXED);
    });
  });

  test.concurrent(
    'a forced move back before fix merged answers with the fixes already superseded and queues nothing for GitHub',
    async () => {
      await withApi(async ({ h, call, adminToken }) => {
        const ticket = await deployedTicket(h);

        const response = await call(`/api/tickets/${ticket.key}/status`, {
          method: 'POST',
          bearer: adminToken,
          body: { status: 'in-progress', force: true },
        });

        expect(response.status).toBe(200);
        const body = MoveAnswer.parse(await response.json());
        expect(body).toMatchObject({ forced: true, ticket: { status: { key: 'in-progress' } } });
        expect(body.ticket.lifecycle).toBeNull();
        const stored = await h.db.select({ supersededAt: ticketFixes.supersededAt }).from(ticketFixes);
        expect(stored.map((fix) => fix.supersededAt !== null)).toEqual([true]);
        expect((await h.historyOf(ticket.key, 'fixes')).at(-1)).toMatchObject({
          to: { live: [], reason: 'moved_back_on_board' },
          actorKind: 'user',
        });
      });
    },
  );
});

describe('PUT /api/tickets/:key/fixes/required', () => {
  const PULL = (number: number) => `https://github.com/acme/shop/pull/${number}`;

  test.concurrent('excludes a fix with a reason, shows it in the lifecycle and puts it back', async () => {
    await withApi(async ({ h, call, memberToken, outsiderToken }) => {
      await h.configure();
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 611 }, { prNumber: 612 }] });
      await recordDeployment(
        { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
        {
          ticketId: ticket.id,
          environmentId: h.environmentIds.dev ?? '',
          version: '1.116.0',
          deployedAt: h.clock.nowDate(),
          fixIds: ticket.fixIds.slice(0, 1),
          mode: 'apply',
        },
      );
      const lifecycle = async () =>
        (await ticketLifecycle({ db: h.db, clock: h.clock, access: SYSTEM_ACCESS }, ticket.id)).environments.find(
          (environment) => environment.key === 'dev',
        );
      expect(await lifecycle()).toMatchObject({ fixed: null, coverage: { covered: 1, total: 2 } });

      const excluded = await call(`/api/tickets/${ticket.key}/fixes/required`, {
        method: 'PUT',
        bearer: memberToken,
        body: { url: PULL(612), required: false, reason: 'only mentions the issue' },
      });

      expect(excluded.status).toBe(200);
      expect(await excluded.json()).toEqual({
        changed: true,
        fix: {
          repo: 'acme/shop',
          prNumber: 612,
          required: false,
          excludedReason: 'only mentions the issue',
        },
        requiredFixes: 1,
      });
      expect(await lifecycle()).toMatchObject({ fixed: { prNumber: 611 }, coverage: { covered: 1, total: 1 } });
      const listed = (await ticketLifecycle({ db: h.db, clock: h.clock, access: SYSTEM_ACCESS }, ticket.id)).fixes;
      expect(
        listed.map((fix) => [fix.prNumber, fix.required, fix.excluded?.reason ?? null, fix.excluded?.bySystem]),
      ).toEqual([
        [611, true, null, undefined],
        [612, false, 'only mentions the issue', false],
      ]);
      expect((await h.historyOf(ticket.key, 'fix_required')).map((entry) => [entry.to, entry.actorKind])).toEqual([
        [{ fix: 'acme/shop#612', required: false, reason: 'only mentions the issue' }, 'user'],
      ]);

      const included = await call(`/api/tickets/${ticket.key}/fixes/required`, {
        method: 'PUT',
        bearer: memberToken,
        body: { url: PULL(612), required: true },
      });

      expect(included.status).toBe(200);
      expect(await included.json()).toMatchObject({ changed: true, fix: { required: true }, requiredFixes: 2 });
      expect(await lifecycle()).toMatchObject({ fixed: null, coverage: { covered: 1, total: 2 } });

      const outside = await call(`/api/tickets/${ticket.key}/fixes/required`, {
        method: 'PUT',
        bearer: outsiderToken,
        body: { url: PULL(612), required: true },
      });
      expect(await outside.json()).toEqual({ changed: false, requiredFixes: 2 });
    });
  });

  test.concurrent(
    'an exclusion that completes the closing environment closes the ticket and keeps hotfix and production like any other label',
    async () => {
      await withApi(async ({ h, call, memberToken, outsiderToken }) => {
        await h.configure();
        const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 641 }, { prNumber: 642 }] });
        await updateFields(h.ticketDeps, {
          key: ticket.key,
          patch: { labels: ['hotfix', 'production', 'billing'] },
          actor: SYSTEM_JOB_ACTOR,
        });
        await h.db
          .update(tickets)
          .set({ githubLabels: ['hotfix'] })
          .where(eq(tickets.id, ticket.id));
        await recordDeployment(
          { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
          {
            ticketId: ticket.id,
            environmentId: h.environmentIds.production ?? '',
            version: '1.116.1',
            deployedAt: h.clock.nowDate(),
            fixIds: ticket.fixIds.slice(0, 1),
            mode: 'apply',
          },
        );
        expect(await h.statusOf(ticket.key)).toBe('fix-merged');

        const excluded = await call(`/api/tickets/${ticket.key}/fixes/required`, {
          method: 'PUT',
          bearer: memberToken,
          body: { url: PULL(642), required: false, reason: 'only mentions the issue' },
        });

        expect(excluded.status).toBe(200);
        expect(await h.statusOf(ticket.key)).toBe('closed');
        expect((await h.historyOf(ticket.key, 'status')).at(-1)).toMatchObject({ to: 'closed', actorKind: 'system' });
        const [stored] = await h.db.select().from(tickets).where(eq(tickets.id, ticket.id));
        expect(stored).toMatchObject({ labels: ['billing', 'hotfix', 'production'], githubLabels: ['hotfix'] });
        expect(await h.historyOf(ticket.key, 'labels')).toHaveLength(1);

        const commentsSeenBy = async (bearer: string) =>
          z
            .object({ ticket: z.object({ comments: z.array(z.object({ body: z.string() })) }) })
            .parse(await (await call(`/api/tickets/${ticket.key}`, { bearer })).json())
            .ticket.comments.map((comment) => comment.body);
        expect(await commentsSeenBy(memberToken)).toContainEqual(expect.stringContaining('Fix #642 does not count.'));
        const outside = await commentsSeenBy(outsiderToken);
        expect(outside).toContainEqual(expect.stringContaining('Fix (hidden) does not count.'));
        expect(outside.join('\n')).not.toMatch(/#64[12]/);
      });
    },
  );

  test.concurrent('refuses what it cannot do with a code of its own', async () => {
    await withApi(async ({ h, call, memberToken }) => {
      await h.configure();
      const ticket = await h.ticket({
        status: 'fix-merged',
        fixes: [{ prNumber: 621 }, { prNumber: 622, source: 'backport', backportOf: 621 }],
      });
      const put = (key: string, body: unknown, bearer: string | null = memberToken) =>
        call(`/api/tickets/${key}/fixes/required`, { method: 'PUT', ...(bearer === null ? {} : { bearer }), body });
      const answer = async (response: Response) => [response.status, await response.json()];

      expect(await answer(await put(ticket.key, { url: PULL(621), required: false }))).toEqual([
        400,
        { error: 'reason_required' },
      ]);
      expect(await answer(await put(ticket.key, { url: PULL(621), required: false, reason: '  ' }))).toEqual([
        400,
        { error: 'reason_required' },
      ]);
      expect(await answer(await put(ticket.key, { url: PULL(621), required: false, reason: 'no' }))).toEqual([
        409,
        { error: 'last_required_fix' },
      ]);
      expect(await answer(await put(ticket.key, { url: PULL(622), required: false, reason: 'no' }))).toEqual([
        409,
        { error: 'backport_not_required' },
      ]);
      expect(await answer(await put(ticket.key, { url: PULL(999), required: false, reason: 'no' }))).toEqual([
        404,
        { error: 'fix_not_found' },
      ]);
      expect(await answer(await put(ticket.key, { url: 'https://example.com/x', required: true }))).toEqual([
        400,
        { error: 'invalid_pull_url' },
      ]);
      for (const url of [
        'https://example.com/acme/shop/pull/621',
        'http://github.com/acme/shop/pull/621',
        'https://github.com:8443/acme/shop/pull/621',
      ]) {
        expect(await answer(await put(ticket.key, { url, required: true })), url).toEqual([
          400,
          { error: 'invalid_pull_url' },
        ]);
      }
      expect(await answer(await put('DESK-999999', { url: PULL(621), required: true }))).toEqual([
        404,
        { error: 'ticket_not_found' },
      ]);
      expect((await put(ticket.key, { url: PULL(621), required: true, extra: 1 })).status).toBe(400);
      expect((await put(ticket.key, { url: PULL(621) })).status).toBe(400);
      expect((await put(ticket.key, { url: PULL(621), required: true }, null)).status).toBe(401);
      expect(await answer(await put(ticket.key, { url: PULL(621), required: true }))).toMatchObject([
        200,
        { changed: false },
      ]);
    });
  });
});
