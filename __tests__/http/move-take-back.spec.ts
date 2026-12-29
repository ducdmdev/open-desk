import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { recordDeployment } from '@desk/domain/release-rollout.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { supersedeAfterMoveBack } from '@desk/domain/ticket-fixes.ts';
import { moveTicket } from '@desk/domain/tickets.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { type ReleaseHarness, type SeededTicket, withRelease } from '@tests/fixtures/release-harness.ts';
import { insertUser, mintTokenFor } from '@tests/foundation.ts';
import { type ApiClient, createApiClient } from '@web/api.ts';
import type { StoryInput } from '@web/story-beat.ts';
import { mergedHistory, storyOf } from '@web/story-model.ts';
import { eq } from 'drizzle-orm';
import { describe, test } from 'vitest';
import { z } from 'zod';

const Lifecycle = z.object({ lifecycle: z.unknown() });

const Activity = z.object({
  tickets: z.array(z.object({ changes: z.array(z.object({ field: z.string(), to: z.unknown() })) })),
  totals: z.object({ changes: z.number() }),
});

const ToolAnswer = z.object({
  result: z.object({ content: z.array(z.object({ text: z.string() })), isError: z.boolean().nullish() }),
});

type Who = 'alice' | 'bob';

type Api = {
  h: ReleaseHarness;
  move(who: Who, key: string, body: object): Promise<void>;
  read(path: string): Promise<unknown>;
  web(who: Who): ApiClient;
  tool(who: Who, name: string, args: object): Promise<unknown>;
};

async function withApi(run: (api: Api) => Promise<void>): Promise<void> {
  await withRelease(async (h) => {
    const deps = { ...h.auth, clock: h.clock };
    const events = createTicketEvents({ onListenerError: () => undefined });
    events.onStatusChanged(async (event) => {
      await supersedeAfterMoveBack({ db: h.db, clock: h.clock, ids: h.auth.ids }, event);
    });
    const app = createApp({
      login: UNUSED_LOGIN,
      ...deps,
      version: 'test',
      publicUrl: 'http://localhost:3600',
      bootstrapToken: null,
      resolveSession: noSession,
      ticketEvents: events,
      projectAccess: everyProject,
    });
    const tokens = {
      alice: await mintTokenFor(deps, await insertUser(deps, { login: 'alice', role: 'admin' })),
      bob: await mintTokenFor(deps, await insertUser(deps, { login: 'bob', role: 'member', internalTeam: true })),
    };
    const endpoint = createDeskMcpEndpoint({
      auth: deps,
      tickets: { db: h.db, clock: h.clock, ids: h.auth.ids, events },
      version: 'test',
      redact: h.redact,
      sourceKinds: h.auth.sourceKinds,
      log: silentLog,
      projectAccess: everyProject,
    });
    const answered = async (response: Response) => {
      if (response.status !== 200) throw new Error(`answered ${response.status}: ${await response.text()}`);
      return response.json();
    };
    await run({
      h,
      web: (who) =>
        createApiClient({
          fetch: async (path, init) =>
            app.request(path, { ...init, headers: { ...init.headers, authorization: `Bearer ${tokens[who]}` } }),
          onUnauthorized: () => undefined,
        }),
      tool: async (who, name, args) => {
        h.clock.advance(1_000);
        const response = await endpoint.fetch(
          new Request('http://localhost:3600/mcp', {
            method: 'POST',
            headers: {
              authorization: `Bearer ${tokens[who]}`,
              accept: 'application/json, text/event-stream',
              'content-type': 'application/json',
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
          }),
        );
        const text = await response.text();
        const json = text.startsWith('event:') ? (/^data:(.*)$/m.exec(text)?.[1] ?? '') : text;
        const { result } = ToolAnswer.parse(JSON.parse(json));
        const answer: unknown = JSON.parse(result.content[0]?.text ?? '');
        if (result.isError === true) throw new Error(`${name}: ${JSON.stringify(answer)}`);
        return answer;
      },
      move: async (who, key, body) => {
        h.clock.advance(1_000);
        const headers = { authorization: `Bearer ${tokens[who]}`, 'content-type': 'application/json' };
        const init = { method: 'POST', headers, body: JSON.stringify(body) };
        await answered(await app.request(`/api/tickets/${key}/status`, init));
      },
      read: async (path) => answered(await app.request(path, { headers: { authorization: `Bearer ${tokens.alice}` } })),
    });
  });
}

async function shipped(h: ReleaseHarness): Promise<SeededTicket> {
  await h.configure();
  const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 203 }] });
  await recordDeployment(
    { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS },
    {
      ticketId: ticket.id,
      environmentId: h.environmentIds.production ?? '',
      version: '5.2.0',
      deployedAt: h.clock.nowDate(),
      fixIds: ticket.fixIds,
      mode: 'apply',
    },
  );
  h.clock.advance(60_000);
  return ticket;
}

async function cameBack(h: ReleaseHarness): Promise<SeededTicket> {
  const ticket = await shipped(h);
  const back = await moveTicket(h.ticketDeps, {
    key: ticket.key,
    to: 'ready',
    force: true,
    comment: null,
    actor: SYSTEM_JOB_ACTOR,
  });
  if (back.status !== 'moved') throw new Error(back.status);
  return ticket;
}

const counts = async (h: ReleaseHarness) =>
  (await h.db.select({ superseded: ticketFixes.supersededAt }).from(ticketFixes)).map((fix) => fix.superseded === null);

const closedAtOf = async (h: ReleaseHarness, ticket: SeededTicket) =>
  (await h.db.select({ closedAt: tickets.closedAt }).from(tickets).where(eq(tickets.id, ticket.id)))[0]?.closedAt;

async function pageOf(web: ApiClient, key: string) {
  const [ticket, older, lifecycle, workflow, me] = await Promise.all([
    web.getTicket(key),
    web.history(key),
    web.getTicketLifecycle(key),
    web.workflow(),
    web.me(),
  ]);
  if (!ticket.ok || !older.ok || !lifecycle.ok || !workflow.ok || !me.ok) throw new Error(`${key} has no page`);
  const input: StoryInput = {
    ticket: ticket.data,
    history: mergedHistory(older.data, ticket.data.history),
    lifecycle: lifecycle.data,
    files: [],
    template: null,
    workflow: workflow.data,
    people: [],
    projectName: (project) => project,
    deskName: 'desk',
    me: { id: me.data.id, seesGithub: me.data.githubVisible !== false },
    now: '2026-11-26T08:00:00Z',
    timeZone: 'UTC',
  };
  const story = storyOf(input);
  const pulls = story.flatMap((beat) => beat.parts.flatMap((part) => (part.kind === 'pull' ? [part.pull] : [])));
  return { titles: story.map((beat) => beat.title), pulls, seesGithub: input.me.seesGithub };
}

describe('taking a move to closed back', () => {
  test.concurrent('drops no fix and leaves the releases as they were', async ({ expect }) => {
    await withApi(async ({ h, move, read }) => {
      const ticket = await cameBack(h);
      const before = Lifecycle.parse(await read(`/api/tickets/${ticket.key}/lifecycle`));
      const earlier = Activity.parse(await read('/api/activity')).totals.changes;

      await move('alice', ticket.key, { status: 'closed', force: true });
      await move('alice', ticket.key, { status: 'ready', force: true, takeBack: true });

      expect(await h.statusOf(ticket.key)).toBe('ready');
      expect(await counts(h)).toEqual([true]);
      expect(Lifecycle.parse(await read(`/api/tickets/${ticket.key}/lifecycle`))).toEqual(before);
      expect(await h.historyOf(ticket.key, 'status_taken_back')).toEqual([
        { from: 'closed', to: 'ready', actorKind: 'user', forced: false },
      ]);
      const told = Activity.parse(await read('/api/activity?by=me'));
      expect(told.tickets[0]?.changes.map((change) => [change.field, change.to])).toEqual([
        ['status', 'closed'],
        ['status_taken_back', 'ready'],
      ]);
      expect(told.totals.changes).toBe(earlier + 2);
    });
  });

  test.concurrent('is believed only for a move of the reader that leads back', async ({ expect }) => {
    await withApi(async ({ h, move }) => {
      const ticket = await cameBack(h);
      await move('bob', ticket.key, { status: 'closed' });
      await move('alice', ticket.key, { status: 'ready', force: true, takeBack: true });

      expect(await counts(h)).toEqual([false]);
      expect(await h.historyOf(ticket.key, 'status_taken_back')).toEqual([]);
    });
  });

  test.concurrent('is not believed where it leads somewhere else', async ({ expect }) => {
    await withApi(async ({ h, move }) => {
      const ticket = await cameBack(h);
      await move('alice', ticket.key, { status: 'closed', force: true });
      await move('alice', ticket.key, { status: 'in-progress', force: true, takeBack: true });

      expect(await counts(h)).toEqual([false]);
      expect(await h.historyOf(ticket.key, 'status_taken_back')).toEqual([]);
    });
  });

  test.concurrent(
    'says nothing of fixes that stopped and count again, on Today or on the ticket',
    async ({ expect }) => {
      await withApi(async ({ h, move, read, web }) => {
        const ticket = await shipped(h);
        const earlier = Activity.parse(await read('/api/activity')).totals.changes;

        await move('alice', ticket.key, { status: 'in-progress', force: true });
        await move('alice', ticket.key, { status: 'closed', force: true, takeBack: true });

        expect(await counts(h)).toEqual([true]);
        const told = Activity.parse(await read('/api/activity?by=me'));
        expect(told.tickets[0]?.changes.map((change) => change.field)).toEqual(['status', 'status_taken_back']);
        expect(told.totals.changes).toBe(earlier + 2);
        const sees = [];
        for (const who of ['alice', 'bob'] as const) {
          const page = await pageOf(web(who), ticket.key);
          sees.push(page.seesGithub);
          expect(page.titles.join('\n')).not.toMatch(/dropped|counted|recorded a fix/);
          expect(page.pulls.map((pull) => pull.out)).toEqual(page.seesGithub ? [null] : []);
        }
        expect(sees).toEqual([false, true]);
      });
    },
  );

  test.concurrent('keeps who closed the ticket and when', async ({ expect }) => {
    await withApi(async ({ h, move, read }) => {
      const ticket = await shipped(h);
      const Board = z.object({
        tickets: z.array(z.object({ closedBy: z.unknown(), closedAt: z.string().nullish() })),
      });
      const before = Board.parse(await read('/api/tickets?view=board&limit=10')).tickets;
      expect(before).toEqual([
        { closedBy: { kind: 'system', handle: null, via: 'job' }, closedAt: expect.any(String) },
      ]);

      await move('alice', ticket.key, { status: 'in-progress', force: true });
      await move('alice', ticket.key, { status: 'closed', force: true, takeBack: true });

      expect(Board.parse(await read('/api/tickets?view=board&limit=10')).tickets).toEqual(before);
    });
  });

  test.concurrent(
    'is a move an AI client takes back too, and nothing moves where there is none',
    async ({ expect }) => {
      await withApi(async ({ h, tool }) => {
        const ticket = await shipped(h);
        const closed = await closedAtOf(h, ticket);
        const status = (to: string, more: object = {}) => ({ key: ticket.key, status: to, ...more });

        const moved = await tool('alice', 'update_ticket_status', status('in-progress', { force: true }));
        expect(moved).not.toHaveProperty('takenBack');
        const back = await tool('alice', 'update_ticket_status', status('closed', { takeBack: true }));

        expect(back).toMatchObject({ unchanged: false, ticket: { status: { key: 'closed' } } });
        expect(back).not.toHaveProperty('takenBack');
        expect(await counts(h)).toEqual([true]);
        expect(await closedAtOf(h, ticket)).toEqual(closed);

        await tool('bob', 'update_ticket_status', status('backlog'));
        const history = await h.historyOf(ticket.key, 'status');
        const refused = status('closed', { takeBack: true, force: true, comment: 'Sorry' });
        await expect(tool('alice', 'update_ticket_status', refused)).rejects.toThrow(
          'update_ticket_status: {"error":"nothing_to_take_back","status":"backlog"}',
        );

        expect(await h.statusOf(ticket.key)).toBe('backlog');
        expect(await h.historyOf(ticket.key, 'status')).toEqual(history);
        expect(await h.commentsOf(ticket.key)).not.toContain('Sorry');
        const there = await tool('alice', 'update_ticket_status', status('backlog', { takeBack: true }));
        expect(there).toMatchObject({ unchanged: true });
        expect(there).not.toHaveProperty('takenBack');
      });
    },
  );

  test.concurrent('leaves a ticket opened without it as before: the earlier fix does not count', async ({ expect }) => {
    await withApi(async ({ h, move }) => {
      const ticket = await cameBack(h);
      await move('alice', ticket.key, { status: 'closed', force: true });
      await move('alice', ticket.key, { status: 'ready', force: true });

      expect(await counts(h)).toEqual([false]);
      expect((await h.historyOf(ticket.key, 'fixes')).at(-1)).toMatchObject({
        to: { live: [], reason: 'moved_back_on_board' },
      });
    });
  });
});
