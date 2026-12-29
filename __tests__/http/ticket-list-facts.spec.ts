import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { attachTicket, ticketIdByKey } from '@desk/domain/canonical-tickets.ts';
import { ingestEvents } from '@desk/domain/ingest.ts';
import { type ProjectAccess, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import {
  createTicketEvents,
  SYSTEM_JOB_ACTOR,
  type TicketActor,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import { recordReleaseRegression } from '@desk/domain/ticket-fixes.ts';
import { addTicketRelation } from '@desk/domain/ticket-relations.ts';
import { addComment, createTicket, markRegression, moveTicket } from '@desk/domain/tickets.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { defaultProjectId, insertProjects } from '@tests/fixtures/projects.ts';
import { createTestDatabase, insertErrorSource, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import type { Temporal } from 'temporal-polyfill';
import { describe, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'https://desk.example.test';
const HOUR = 3_600_000;

type World = {
  deps: TicketDeps;
  clock: MutableClock;
  start: Temporal.Instant;
  alice: string;
  bob: string;
  get(path: string, as?: 'alice' | 'bob'): Promise<unknown>;
  tool(name: string, args: Record<string, unknown>): Promise<unknown>;
  report(naturalKey: string, hoursAgo: number, failure?: string): Promise<void>;
  file(title: string, project?: string): Promise<string>;
  move(key: string, to: string, via?: TicketActor['via']): Promise<void>;
};

async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const fingerprint = await scope.resolve(fingerprintUtility);
    const start = auth.clock.now().round({ smallestUnit: 'second' });
    const clock = mutableClock(auth.clock, start);
    const events = createTicketEvents({ onListenerError: () => undefined });
    const deps: TicketDeps = { db: auth.db, clock, ids: auth.ids, events, access: SYSTEM_ACCESS };
    await insertProjects(deps, [{ key: 'ZZQ', name: 'quokka', isDefault: false, repos: [] }]);
    await insertErrorSource({ ...auth, clock }, 'dev');
    const alice = await insertUser({ ...auth, clock }, { login: 'alice', role: 'admin', internalTeam: true });
    const bob = await insertUser({ ...auth, clock }, { login: 'bob', role: 'member', internalTeam: true });
    const onlyDesk: ProjectAccess = { kind: 'projects', projectIds: new Set([await defaultProjectId(auth.db)]) };
    const projectAccess = async (principal: { userId: string }): Promise<ProjectAccess> =>
      principal.userId === bob ? onlyDesk : { kind: 'all' };
    const app = createApp({
      login: UNUSED_LOGIN,
      ...auth,
      clock,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: null,
      resolveSession: noSession,
      deskTickets: { redact },
      projectAccess,
    });
    const endpoint = createDeskMcpEndpoint({
      auth: { ...auth, clock },
      tickets: { db: auth.db, clock, ids: auth.ids, events },
      version: 'test',
      redact,
      sourceKinds: auth.sourceKinds,
      log: silentLog,
      projectAccess,
    });
    const tokens = {
      alice: await mintTokenFor({ ...auth, clock }, alice),
      bob: await mintTokenFor({ ...auth, clock }, bob),
    };
    const ingestDeps = { ...deps, redact, fingerprint, sourceKinds: auth.sourceKinds };
    let call = 0;
    try {
      await run({
        deps,
        clock,
        start,
        alice,
        bob,
        get: async (path, as = 'alice') => {
          const response = await app.request(`${PUBLIC_URL}${path}`, {
            headers: { authorization: `Bearer ${tokens[as]}` },
          });
          if (response.status !== 200) throw new Error(`${path} answered ${response.status}`);
          return response.json();
        },
        tool: async (name, args) => {
          call += 1;
          const response = await endpoint.fetch(
            new Request(`${PUBLIC_URL}/mcp?toolsets=all`, {
              method: 'POST',
              headers: {
                authorization: `Bearer ${tokens.alice}`,
                accept: 'application/json, text/event-stream',
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: call,
                method: 'tools/call',
                params: { name, arguments: args },
              }),
            }),
          );
          const text = await response.text();
          const json = text.startsWith('event:') ? (/^data:(.*)$/m.exec(text)?.[1] ?? '') : text;
          const answer = z
            .object({ result: z.object({ content: z.array(z.object({ text: z.string() })) }) })
            .parse(JSON.parse(json));
          return JSON.parse(answer.result.content[0]?.text ?? '{}');
        },
        report: async (naturalKey, hoursAgo, failure = 'ORDER_READ_FAILED') => {
          const occurredAt = clock.now().subtract({ milliseconds: hoursAgo * HOUR });
          const result = await ingestEvents(ingestDeps, {
            errorSourceKey: 'dev',
            events: [
              erroredSpanEvent({
                naturalKey,
                errorCode: failure,
                occurredAt: occurredAt.toString(),
                traceId: naturalKey.replace(/\W/g, '').padEnd(32, '0').slice(0, 32),
              }),
            ],
          });
          if (result.status !== 'ok') throw new Error(`ingest: ${result.status}`);
        },
        file: async (title, project) => {
          const made = await createTicket(deps, {
            source: 'desk',
            fields: { title },
            actor: { kind: 'user', userId: alice, via: 'ui', canForce: true },
            ...(project === undefined ? {} : { project: { key: project } }),
          });
          if (made.status !== 'created') throw new Error(`createTicket: ${made.status}`);
          return made.ticket.key;
        },
        move: async (key, to, via = 'ui') => {
          const moved = await moveTicket(deps, {
            key,
            to,
            force: true,
            comment: null,
            actor: { kind: 'user', userId: alice, via, canForce: true },
          });
          if (moved.status !== 'moved') throw new Error(`move: ${moved.status}`);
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

const Item = z.object({
  key: z.string(),
  errorsDay: z.object({ now: z.number(), before: z.number() }).nullish(),
  statusSince: z.string().nullish(),
  blockedBy: z.array(z.string()).nullish(),
  closedBy: z
    .object({ kind: z.string(), handle: z.string().nullable(), via: z.string(), withoutComment: z.boolean().nullish() })
    .nullish(),
});
const List = z.object({ tickets: z.array(Item) });

const BOARD = '/api/tickets?view=board&sort=key&direction=asc';
const ARCHIVE = '/api/tickets?boardVisibility=archive&sort=key&direction=asc';

async function items(world: World, path: string, as: 'alice' | 'bob' = 'alice') {
  const listed = List.parse(await world.get(path, as));
  return new Map(listed.tickets.map((ticket) => [ticket.key, ticket]));
}

describe('what the board and the archive know about their tickets', () => {
  test.concurrent('the counted errors of the last 24 hours and of the 24 before', async ({ expect }) => {
    await withWorld(async (world) => {
      for (const [index, hoursAgo] of [1, 2, 23, 30, 47, 49, 80].entries()) {
        await world.report(`order-${index}`, hoursAgo);
      }
      await world.report('quiet-0', 60, 'PAY_DECLINED');
      const desk = await world.file('filed by hand');
      const reportedAt = (hoursAgo: number) =>
        eq(errorEvents.occurredAt, world.clock.toDate(world.clock.now().subtract({ milliseconds: hoursAgo * HOUR })));
      await world.deps.db.update(errorEvents).set({ counted: false }).where(reportedAt(23));
      await world.deps.db.update(errorEvents).set({ deletedAt: world.clock.nowDate() }).where(reportedAt(30));

      const board = await items(world, BOARD);

      expect(board.get('DESK-1')?.errorsDay).toEqual({ now: 2, before: 1 });
      expect(board.get('DESK-2')?.errorsDay).toEqual({ now: 0, before: 0 });
      expect(board.get(desk)?.errorsDay).toBeNull();
    });
  });

  test.concurrent('the version a ticket came back in, when its last return names one', async ({ expect }) => {
    await withWorld(async (world) => {
      const cameBack = async (title: string, serviceVersion: string | null) => {
        const key = await world.file(title);
        const marked = await markRegression(world.deps, { key, actor: SYSTEM_JOB_ACTOR });
        if (marked.status !== 'marked') throw new Error(marked.status);
        await recordReleaseRegression(world.deps, {
          ticketId: marked.ticket.id,
          environment: 'production',
          serviceVersion,
          fixVersion: '5.2.0',
          prNumber: 7,
          actor: SYSTEM_JOB_ACTOR,
        });
        return key;
      };
      const named = await cameBack('came back with a version', '5.2.1');
      const unnamed = await cameBack('came back without a version', null);
      const later = await cameBack('came back again by hand', '5.1.0');
      world.clock.advance(HOUR);
      await markRegression(world.deps, { key: later, actor: SYSTEM_JOB_ACTOR });
      const never = await world.file('never came back');

      const Back = z.object({ key: z.string(), regressedIn: z.string().nullable() });
      const board = z.object({ tickets: z.array(Back) }).parse(await world.get(BOARD)).tickets;
      const page = z.object({ ticket: Back }).parse(await world.get(`/api/tickets/${named}`));
      const versions = new Map(board.map((ticket) => [ticket.key, ticket.regressedIn]));

      expect([named, unnamed, later, never].map((key) => versions.get(key))).toEqual(['5.2.1', null, null, null]);
      expect(page.ticket.regressedIn).toBe('5.2.1');
    });
  });

  test.concurrent('since when each ticket has its status', async ({ expect }) => {
    await withWorld(async (world) => {
      const key = await world.file('moved later');
      const still = await world.file('never moved');
      world.clock.advance(5 * HOUR);
      await world.move(key, 'ready');

      const board = await items(world, BOARD);

      expect(board.get(key)?.statusSince).toBe(world.start.add({ milliseconds: 5 * HOUR }).toString());
      expect(board.get(still)?.statusSince).toBe(world.start.toString());
    });
  });

  test.concurrent('the open blockers the caller may see', async ({ expect }) => {
    await withWorld(async (world) => {
      const blocked = await world.file('blocked');
      const open = await world.file('open blocker');
      const done = await world.file('finished blocker');
      const merged = await world.file('merged blocker');
      const hidden = await world.file('blocker elsewhere', 'ZZQ');
      const free = await world.file('not blocked');
      for (const relatedKey of [open, done, merged, hidden]) {
        const added = await addTicketRelation(world.deps, {
          key: blocked,
          kind: 'blocked_by',
          relatedKey,
          actor: { kind: 'user', userId: world.alice, via: 'ui', canForce: true },
        });
        expect(added.status).toBe('added');
      }
      await world.move(done, 'closed');
      await world.move(merged, 'fix-merged');

      expect((await items(world, BOARD)).get(blocked)?.blockedBy).toEqual([open, hidden]);
      expect((await items(world, BOARD)).get(free)?.blockedBy).toEqual([]);
      expect((await items(world, BOARD, 'bob')).get(blocked)?.blockedBy).toEqual([open]);
    });
  });

  test.concurrent(
    'who closed a finished ticket and through what, on the board and in the archive',
    async ({ expect }) => {
      await withWorld(async (world) => {
        const byClient = await world.file('closed by an AI client');
        const byHand = await world.file('closed by hand');
        const open = await world.file('still open');
        const explained = await world.file('closed by an AI client that said why');
        await world.move(byClient, 'closed', 'mcp');
        await world.move(byHand, 'closed', 'ui');
        await world.move(explained, 'closed', 'mcp');
        await addComment(world.deps, {
          key: explained,
          body: 'Nothing to do, the data was wrong.',
          kind: 'comment',
          actor: { kind: 'user', userId: world.alice, via: 'mcp', canForce: true },
        });
        world.clock.advance(HOUR);
        await world.move(byHand, 'archived', 'ui');

        const board = await items(world, BOARD);
        const archive = await items(world, ARCHIVE);

        expect(board.get(byClient)?.closedBy).toEqual({
          kind: 'user',
          handle: 'alice',
          via: 'mcp',
          withoutComment: true,
        });
        expect(board.get(explained)?.closedBy).toEqual({ kind: 'user', handle: 'alice', via: 'mcp' });
        expect(board.get(open)).not.toHaveProperty('closedBy');
        expect(archive.get(byHand)?.closedBy).toEqual({ kind: 'user', handle: 'alice', via: 'ui' });
        expect(archive.get(byHand)?.errorsDay).toBeNull();
        expect(archive.get(byHand)?.blockedBy).toEqual([]);
        expect(archive.get(byHand)?.statusSince).toBe(world.start.add({ milliseconds: HOUR }).toString());
      });
    },
  );

  test.concurrent('are only in these two lists, and no MCP answer grows by them', async ({ expect }) => {
    await withWorld(async (world) => {
      await world.report('order-0', 1);
      const key = await world.file('closed');
      await world.move(key, 'closed');

      const plain = await items(world, '/api/tickets');
      for (const ticket of plain.values()) {
        expect(Object.keys(ticket)).not.toContain('errorsDay');
        expect(Object.keys(ticket)).not.toContain('statusSince');
        expect(Object.keys(ticket)).not.toContain('blockedBy');
      }
      const Found = z.object({ tickets: z.array(z.record(z.string(), z.unknown())) });
      for (const args of [{}, { boardVisibility: 'column' }, { boardVisibility: 'archive' }]) {
        for (const ticket of Found.parse(await world.tool('search_tickets', args)).tickets) {
          expect(Object.keys(ticket)).not.toContain('errorsDay');
          expect(Object.keys(ticket)).not.toContain('statusSince');
          expect(Object.keys(ticket)).not.toContain('blockedBy');
          expect(Object.keys(ticket)).not.toContain('closedBy');
        }
      }
      const detail = z.object({ ticket: z.record(z.string(), z.unknown()) });
      expect(Object.keys(detail.parse(await world.tool('get_ticket', { key })).ticket)).not.toContain('statusSince');
    });
  });
});

const CLOSED = '/api/tickets?closedOnBoard=true';

const Page = z.object({ tickets: z.array(Item), total: z.number() });

async function page(world: World, path: string, as: 'alice' | 'bob' = 'alice') {
  const listed = Page.parse(await world.get(path, as));
  return {
    keys: listed.tickets.map((ticket) => ticket.key),
    total: listed.total,
    rows: new Map(listed.tickets.map((ticket) => [ticket.key, ticket])),
  };
}

async function group(world: World, key: string, under: string): Promise<void> {
  const idOf = async (of: string) => (await ticketIdByKey(world.deps.db, of, SYSTEM_ACCESS)) ?? '';
  const attached = await attachTicket(world.deps, {
    ticketId: await idOf(key),
    canonicalTicketId: await idOf(under),
    reason: 'one failure',
    actor: { kind: 'user', userId: world.alice, via: 'ui', canForce: true },
  });
  if (attached.status !== 'attached') throw new Error(`attachTicket: ${attached.status}`);
}

async function closedWorld(world: World) {
  const byHand = await world.file('closed by hand');
  const elsewhere = await world.file('closed in another project', 'ZZQ');
  const open = await world.file('still open');
  const merged = await world.file('fix merged');
  const shelved = await world.file('in the archive');
  await world.report('order-0', 1);
  await world.report('pay-0', 1, 'PAY_DECLINED');
  const [canonical, grouped] = ['DESK-5', 'DESK-6'];
  await group(world, grouped, canonical);
  for (const key of [byHand, shelved, elsewhere, grouped, canonical]) {
    world.clock.advance(HOUR);
    await world.move(key, 'closed');
  }
  await world.move(shelved, 'archived');
  await world.move(merged, 'fix-merged');
  return { byHand, elsewhere, open, merged, shelved, canonical, grouped };
}

describe('the closed tickets that still stand on the board', () => {
  test.concurrent('are those in a done column that are not grouped, newest change first', async ({ expect }) => {
    await withWorld(async (world) => {
      const made = await closedWorld(world);

      const found = await page(world, CLOSED);
      const first = await page(world, `${CLOSED}&limit=1`);

      expect(found.keys).toEqual([made.canonical, made.elsewhere, made.byHand]);
      expect([found.total, first.total, first.keys]).toEqual([3, 3, [made.canonical]]);
      expect((await page(world, `${CLOSED}&project=ZZQ`)).keys).toEqual([made.elsewhere]);
      expect((await page(world, `${CLOSED}&source=error`)).keys).toEqual([made.canonical]);
      const rest = await page(world, '/api/tickets?closedOnBoard=false');
      expect(rest.keys.sort()).toEqual([made.open, made.merged, made.shelved, made.grouped].sort());
    });
  });

  test.concurrent('are none of a project the reader cannot see', async ({ expect }) => {
    await withWorld(async (world) => {
      const made = await closedWorld(world);

      const found = await page(world, CLOSED, 'bob');

      expect([found.keys, found.total]).toEqual([[made.canonical, made.byHand], 2]);
      expect((await page(world, `${CLOSED}&project=ZZQ`, 'bob')).total).toBe(0);
    });
  });

  test.concurrent('say who closed them and carry the facts of the archive rows', async ({ expect }) => {
    await withWorld(async (world) => {
      await world.report('order-0', 1);
      const key = await world.file('closed by an AI client');
      world.clock.advance(HOUR);
      await world.move(key, 'closed', 'mcp');
      await world.move('DESK-1', 'closed');

      const found = await page(world, CLOSED);

      expect(found.rows.get(key)).toEqual({
        key,
        closedBy: { kind: 'user', handle: 'alice', via: 'mcp', withoutComment: true },
        statusSince: world.start.add({ milliseconds: HOUR }).toString(),
        errorsDay: null,
        blockedBy: [],
      });
      expect(found.rows.get('DESK-1')?.errorsDay).toEqual({ now: 1, before: 0 });
      await expect(world.get('/api/tickets?closedOnBoard=yes')).rejects.toThrow('400');
    });
  });
});
