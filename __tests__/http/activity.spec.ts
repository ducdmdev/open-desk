import { users } from '@desk/database/schemas/users.ts';
import { ensureCollectorUser, getUser } from '@desk/domain/auth.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, type TicketActor, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { addComment, addLink, createTicket, moveTicket } from '@desk/domain/tickets.ts';
import { createApp } from '@desk/http/app.ts';
import type { SessionResolver } from '@desk/http/auth-middleware.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { silentLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { createTestDatabase, insertErrorSource, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'https://desk.example.test';
const HOUR = 3_600_000;

type Caller = 'alice' | 'outsider' | 'collector' | 'nobody';

type World = {
  deps: TicketDeps;
  clock: MutableClock;
  alice: string;
  get(
    query: string,
    as?: Caller,
    through?: 'session' | 'token',
  ): Promise<{ status: number; headers: Headers; body: unknown }>;
  tool(args: Record<string, unknown>, query?: string): Promise<{ isError: boolean; body: unknown }>;
  file(title: string): Promise<string>;
  comment(key: string, body: string, via?: TicketActor['via']): Promise<void>;
};

async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const clock = mutableClock(auth.clock, auth.clock.now().round({ smallestUnit: 'second' }));
    const events = createTicketEvents({ onListenerError: () => undefined });
    const deps: TicketDeps = { db: auth.db, clock, ids: auth.ids, events, access: SYSTEM_ACCESS };
    const timed = { ...auth, clock };
    const alice = await insertUser(timed, { login: 'alice', role: 'admin', internalTeam: true });
    const outsider = await insertUser(timed, { login: 'carol', role: 'member' });
    await insertErrorSource(timed, 'dev');
    const collector = await ensureCollectorUser(
      { ...timed, access: SYSTEM_ACCESS },
      { errorSourceKey: 'dev', actor: 'test' },
    );
    if (collector.status !== 'ok') throw new Error(`collector: ${collector.status}`);
    const tokens = {
      alice: await mintTokenFor(timed, alice),
      outsider: await mintTokenFor(timed, outsider),
      collector: await mintTokenFor(timed, collector.userId, {
        scope: 'collector',
        errorSourceId: collector.errorSourceId,
      }),
    };
    const sessions: Record<string, string> = { alice, outsider };
    const resolveSession: SessionResolver = async (cookie) => {
      const userId = sessions[cookie];
      const user = userId === undefined ? null : await getUser(timed, userId);
      return user === null
        ? null
        : {
            via: 'session',
            sessionId: cookie,
            userId: user.id,
            handle: user.handle,
            role: user.role,
            expiresAt: clock.now().add({ hours: 24 }),
          };
    };
    const app = createApp({
      login: UNUSED_LOGIN,
      ...timed,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: null,
      resolveSession,
      deskTickets: { redact },
      projectAccess: everyProject,
    });
    const endpoint = createDeskMcpEndpoint({
      auth: timed,
      tickets: { db: auth.db, clock, ids: auth.ids, events },
      version: 'test',
      redact,
      sourceKinds: auth.sourceKinds,
      log: silentLog,
      projectAccess: everyProject,
    });
    let calls = 0;
    const actor = (via: TicketActor['via']): TicketActor => ({ kind: 'user', userId: alice, via, canForce: true });
    try {
      await run({
        deps,
        clock,
        alice,
        get: async (query, as = 'alice', through = 'session') => {
          const headers = new Headers();
          if (as !== 'nobody') {
            if (through === 'session' && as !== 'collector') headers.set('cookie', `desk_session=${as}`);
            else headers.set('authorization', `Bearer ${tokens[as]}`);
          }
          const response = await app.request(`${PUBLIC_URL}/api/activity${query}`, { headers });
          return { status: response.status, headers: response.headers, body: await response.json() };
        },
        tool: async (args, query = '') => {
          calls += 1;
          const response = await endpoint.fetch(
            new Request(`${PUBLIC_URL}/mcp${query}`, {
              method: 'POST',
              headers: {
                authorization: `Bearer ${tokens.alice}`,
                accept: 'application/json, text/event-stream',
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: calls,
                method: 'tools/call',
                params: { name: 'list_activity', arguments: args },
              }),
            }),
          );
          const text = await response.text();
          const json = text.startsWith('event:') ? (/^data:(.*)$/m.exec(text)?.[1] ?? '') : text;
          const { result } = z
            .object({
              result: z.object({ isError: z.boolean().nullish(), content: z.array(z.object({ text: z.string() })) }),
            })
            .parse(JSON.parse(json));
          const [block] = result.content;
          const said = block?.text ?? '';
          return { isError: result.isError === true, body: said.startsWith('{') ? JSON.parse(said) : said };
        },
        file: async (title) => {
          const made = await createTicket(deps, { source: 'desk', fields: { title }, actor: actor('ui') });
          if (made.status !== 'created') throw new Error(`createTicket: ${made.status}`);
          return made.ticket.key;
        },
        comment: async (key, body, via = 'ui') => {
          await addComment(deps, { key, body, kind: 'comment', actor: actor(via) });
        },
      });
    } finally {
      await endpoint.close();
    }
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

const Page = z.object({
  since: z.string(),
  until: z.string(),
  totals: z.object({ changes: z.number(), throughClients: z.number(), tickets: z.number() }),
  tickets: z.array(z.record(z.string(), z.unknown())),
  nextCursor: z.string().nullable(),
});
const Rows = z.object({
  since: z.string(),
  totals: z.object({ changes: z.number(), throughClients: z.number(), tickets: z.number() }),
  tickets: z.array(z.looseObject({ key: z.string(), changes: z.array(z.record(z.string(), z.unknown())) })),
  nextCursor: z.string().nullish(),
});

describe('GET /api/activity', () => {
  test.concurrent('answers members and admins, over the web and with a token, and nobody else', async ({ expect }) => {
    await withWorld(async (world) => {
      await world.file('Checkout fails');
      for (const [as, through] of [
        ['alice', 'session'],
        ['alice', 'token'],
        ['outsider', 'session'],
      ] as const) {
        const answer = await world.get('', as, through);
        expect(answer.status, `${as} ${through}`).toBe(200);
        expect(Page.parse(answer.body).totals).toEqual({ changes: 1, throughClients: 0, tickets: 1 });
        expect(answer.headers.get('cache-control')).toBe('private, no-store');
      }
      expect((await world.get('', 'nobody')).status).toBe(401);
      expect((await world.get('', 'collector', 'token')).status).toBe(403);
    });
  });

  test.concurrent(
    'refuses a query it does not understand, a project nobody has and a span over 35 days',
    async ({ expect }) => {
      await withWorld(async (world) => {
        for (const query of [
          '?since=yesterday',
          '?limit=0',
          '?limit=101',
          '?by=bob',
          '?cursor=abc',
          '?page=2',
          `?since=${world.clock.now().toString()}&limit=ten`,
        ]) {
          const answer = await world.get(query);
          expect([answer.status, answer.body], query).toEqual([
            400,
            expect.objectContaining({ error: 'invalid_request' }),
          ]);
        }
        expect((await world.get('?project=NONE')).body).toEqual({ error: 'unknown_project' });
        const old = world.clock.now().subtract({ hours: 24 * 35, seconds: 1 });
        expect((await world.get(`?since=${old}`)).body).toEqual({ error: 'since_too_old', maxDays: 35 });
        expect((await world.get(`?since=${old}`)).status).toBe(400);
        expect((await world.get('?limit=100&by=clients&project=DESK')).status).toBe(200);
      });
    },
  );

  test.concurrent('starts where the last visit of the caller ended', async ({ expect }) => {
    await withWorld(async (world) => {
      await world.file('Before the visit ended');
      world.clock.advance(2 * HOUR);
      const ended = world.clock.now();
      world.clock.advance(HOUR);
      await world.file('After the visit ended');
      await world.deps.db
        .update(users)
        .set({ visitLastAt: world.clock.nowDate(), previousVisitAt: world.clock.toDate(ended) })
        .where(eq(users.id, world.alice));

      const page = Page.parse((await world.get('')).body);

      expect(page.since).toBe(ended.toString());
      expect(page.tickets.map((ticket) => ticket.title)).toEqual(['After the visit ended']);
    });
  });

  test.concurrent('reads on with nextCursor over the same span', async ({ expect }) => {
    await withWorld(async (world) => {
      const filed: string[] = [];
      for (const title of ['One', 'Two', 'Three']) {
        world.clock.advance(1000);
        filed.push(await world.file(title));
      }
      const since = world.clock.now().subtract({ hours: 1 }).toString();
      const first = Page.parse((await world.get(`?since=${since}&limit=2`)).body);
      const second = Page.parse((await world.get(`?limit=2&cursor=${first.nextCursor}`)).body);

      expect([...first.tickets, ...second.tickets].map((ticket) => ticket.key)).toEqual(filed.reverse());
      expect([second.since, second.until]).toEqual([first.since, first.until]);
      expect(second.nextCursor).toBeNull();
      expect(first.totals).toEqual({ changes: 3, throughClients: 0, tickets: 3 });
    });
  });

  test.concurrent('leaves out what a person without GitHub rights may not see', async ({ expect }) => {
    await withWorld(async (world) => {
      const key = await world.file('Export fails');
      await addLink(world.deps, {
        key,
        kind: 'pr',
        url: 'https://github.com/acme/shop/pull/74321',
        number: 74321,
        state: 'open',
        actor: { kind: 'user', userId: world.alice, via: 'ui', canForce: true },
      });

      expect(JSON.stringify((await world.get('', 'alice')).body)).toMatch(/pull\/74321/);
      expect(JSON.stringify((await world.get('', 'outsider')).body)).not.toMatch(
        /(?<![0-9a-f-])74321(?![0-9a-f-])|github\.com\/acme/,
      );
    });
  });
});

describe('the MCP tool list_activity', () => {
  test.concurrent('answers what happened in compact rows, and the next page', async ({ expect }) => {
    await withWorld(async (world) => {
      const key = await world.file('Checkout fails');
      world.clock.advance(1000);
      await world.comment(key, 'x'.repeat(400), 'mcp');
      await moveTicket(world.deps, {
        key,
        to: 'closed',
        force: true,
        comment: null,
        actor: { kind: 'user', userId: world.alice, via: 'mcp', canForce: true },
      });
      const other = await world.file(`A title that is ${'very '.repeat(30)}long`);
      const since = world.clock.now().subtract({ hours: 1 }).toString();

      const first = Rows.parse((await world.tool({ since, limit: 1 })).body);
      const second = Rows.parse((await world.tool({ limit: 1, cursor: first.nextCursor })).body);

      expect([first.tickets[0]?.key, second.tickets[0]?.key]).toEqual([other, key]);
      expect(first.totals).toEqual({ changes: 4, throughClients: 2, tickets: 2 });
      const [row] = second.tickets;
      expect(row).toMatchObject({ key, project: 'DESK', status: 'closed', source: 'desk' });
      expect(row?.changes).toEqual([
        { at: expect.any(String), by: 'alice', via: 'ui', field: 'created', to: expect.any(Object) },
        { at: expect.any(String), by: 'alice', via: 'mcp', field: 'comment', text: 'x'.repeat(300), textCut: true },
        { at: expect.any(String), by: 'alice', via: 'mcp', field: 'status', from: 'backlog', to: 'closed' },
      ]);
      const [created] = first.tickets[0]?.changes ?? [];
      expect(String(created?.to)).toHaveLength(81);
      expect(String(created?.to)).toMatch(/…$/);
      expect(second.nextCursor).toBeUndefined();
    });
  });

  test.concurrent('takes project and by, and refuses what it cannot answer', async ({ expect }) => {
    await withWorld(async (world) => {
      const key = await world.file('Checkout fails');
      await world.comment(key, 'by a client', 'mcp');

      const clients = Rows.parse((await world.tool({ by: 'clients', project: 'desk' })).body);
      expect(clients.tickets[0]?.changes.map((change) => change.field)).toEqual(['comment']);
      expect((await world.tool({ project: 'NONE' })).body).toMatchObject({ error: 'unknown_project', keys: ['DESK'] });
      const old = world.clock
        .now()
        .subtract({ hours: 24 * 36 })
        .toString();
      expect((await world.tool({ since: old })).body).toEqual({ error: 'since_too_old', maxDays: 35 });
      expect((await world.tool({ by: 'bob' })).isError).toBe(true);
      expect((await world.tool({ unknown: true })).isError).toBe(true);
      const readOnly = await world.tool({}, '?read_only=true');
      expect(Rows.parse(readOnly.body).totals.changes).toBe(2);
    });
  });
});
