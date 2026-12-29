import { users } from '@desk/database/schemas/users.ts';
import { everyProject } from '@desk/domain/project-access.ts';
import { createTicketEvents, type StatusChangedEvent } from '@desk/domain/ticket-context.ts';
import { setTicketAssignees, updateFields } from '@desk/domain/tickets.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { silentLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { addBareKioskOfShop, issueTicket, projectsOfKeys } from '@tests/fixtures/project-move.ts';
import { type ReleaseHarness, withRelease } from '@tests/fixtures/release-harness.ts';
import { insertUser, mintTokenFor } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, test } from 'vitest';
import { z } from 'zod';

const PROTOCOL = '2026-07-28';
const PUBLIC_URL = 'https://desk.example.test';
const PATH = '/api/projects/KIOSK/move-matching';

const Preview = z.object({ preview: z.object({ count: z.number(), digest: z.string() }).loose() });
const RpcEnvelope = z.object({ result: z.record(z.string(), z.unknown()) });
const ToolResult = z.object({ structuredContent: z.record(z.string(), z.unknown()), isError: z.boolean().nullish() });

type Api = {
  h: ReleaseHarness;
  told: StatusChangedEvent[];
  rest(path: string, body?: unknown, role?: 'admin' | 'member'): Promise<Response>;
  tool(args: Record<string, unknown>): Promise<z.infer<typeof ToolResult>>;
};

async function withApi(run: (api: Api) => Promise<void>): Promise<void> {
  await withRelease(async (h) => {
    const scope = createScope({ presets: [preset(deskDatabaseUrl, h.url)] });
    try {
      const redact = await scope.resolve(redactUtility);
      const deps = { ...h.auth, clock: h.clock };
      const told: StatusChangedEvent[] = [];
      const ticketEvents = createTicketEvents({ onListenerError: () => undefined });
      ticketEvents.onStatusChanged((event) => {
        told.push(event);
      });
      const app = createApp({
        login: UNUSED_LOGIN,
        ...deps,
        version: 'test',
        publicUrl: PUBLIC_URL,
        bootstrapToken: null,
        resolveSession: noSession,
        ticketEvents,
        mcp: (ticketDeps) =>
          createDeskMcpEndpoint({
            auth: deps,
            tickets: ticketDeps,
            version: 'test',
            sourceKinds: SOURCE_KINDS,
            redact,
            log: silentLog,
            projectAccess: everyProject,
          }),
        projectAccess: everyProject,
      });
      const tokens = {
        admin: await mintTokenFor(deps, await insertUser(deps, { login: 'alice', role: 'admin' })),
        member: await mintTokenFor(deps, await insertUser(deps, { login: 'bob', role: 'member' })),
      };
      await h.configure();
      await addBareKioskOfShop(h);
      await run({
        h,
        told,
        rest: async (path, body, role = 'admin') =>
          app.request(`${PUBLIC_URL}${path}`, {
            method: body === undefined ? 'GET' : 'POST',
            headers: { authorization: `Bearer ${tokens[role]}`, 'content-type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          }),
        tool: async (args) => {
          const meta = {
            'io.modelcontextprotocol/protocolVersion': PROTOCOL,
            'io.modelcontextprotocol/clientInfo': { name: 'move-matching-spec', version: '1' },
            'io.modelcontextprotocol/clientCapabilities': {},
          };
          const name = 'move_matching_tickets';
          const response = await app.request(`${PUBLIC_URL}/mcp?toolsets=all`, {
            method: 'POST',
            headers: {
              host: new URL(PUBLIC_URL).host,
              accept: 'application/json, text/event-stream',
              'content-type': 'application/json',
              authorization: `Bearer ${tokens.admin}`,
              'mcp-protocol-version': PROTOCOL,
              'mcp-method': 'tools/call',
              'mcp-name': name,
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: { name, arguments: args, _meta: meta },
            }),
          });
          return ToolResult.parse(RpcEnvelope.parse(await response.json()).result);
        },
      });
    } finally {
      await scope.dispose();
    }
  });
}

async function seeded(h: ReleaseHarness) {
  const merged = await issueTicket(h, { number: 1, status: 'fix-merged', fixes: [{ prNumber: 11 }] });
  const waiting = await issueTicket(h, { number: 2 });
  return [merged.key, waiting.key];
}

describe('moving the matching tickets over REST', () => {
  test.concurrent(
    'the preview, the yes to closing, the move and a preview that no longer holds',
    async ({ expect }) => {
      await withApi(async (api) => {
        const keys = await seeded(api.h);
        const { preview } = Preview.parse(await (await api.rest(PATH)).json());
        expect(preview).toMatchObject({ count: 2, closes: { count: 1 }, from: [{ key: 'DESK', count: 2 }] });

        const unasked = await api.rest(PATH, { digest: preview.digest });
        expect(unasked.status).toBe(409);
        expect(await unasked.json()).toEqual({ error: 'closes_tickets', count: 1, tickets: [keys[0]] });
        const stale = await api.rest(PATH, { digest: 'stale', closeTickets: true });
        expect(stale.status).toBe(409);
        expect(await stale.json()).toMatchObject({ error: 'preview_changed', preview: { digest: preview.digest } });
        expect(await projectsOfKeys(api.h, keys)).toEqual(['DESK', 'DESK']);
        expect(api.told).toEqual([]);

        const moved = await api.rest(PATH, { digest: preview.digest, closeTickets: true });

        expect(moved.status).toBe(200);
        expect(await moved.json()).toMatchObject({ moved: { moved: 2, closed: 1, left: { count: 0 } } });
        expect(await projectsOfKeys(api.h, keys)).toEqual(['KIOSK', 'KIOSK']);
        expect(api.told.map((event) => event.to.key)).toEqual(['closed']);
      });
    },
  );

  test.concurrent('a member is refused, an unknown project is not found, a bad body is refused', async ({ expect }) => {
    await withApi(async (api) => {
      await seeded(api.h);
      expect((await api.rest(PATH, undefined, 'member')).status).toBe(403);
      expect((await api.rest(PATH, { digest: 'x' }, 'member')).status).toBe(403);
      expect((await api.rest('/api/projects/NOPE/move-matching')).status).toBe(404);
      expect((await api.rest('/api/projects/NOPE/move-matching', { digest: 'x' })).status).toBe(404);
      expect((await api.rest(PATH, {})).status).toBe(400);
      expect((await api.rest(`${PATH}?includeFinished=perhaps`)).status).toBe(400);
    });
  });
});

const Rows = z.object({
  rows: z.object({
    total: z.number(),
    offset: z.number(),
    limit: z.number(),
    tickets: z.array(
      z.object({
        key: z.string(),
        from: z.string(),
        status: z.object({ key: z.string(), name: z.string() }),
        assignees: z.array(z.object({ handle: z.string() })),
        outcome: z.enum(['moves', 'closes', 'finished', 'chosen']),
        to: z.object({ key: z.string() }).nullable(),
        chosenBy: z.object({ by: z.string().nullable(), via: z.string() }).nullable(),
      }),
    ),
  }),
});

async function everyKind(api: Api) {
  const [merged, waiting] = await seeded(api.h);
  const finished = await issueTicket(api.h, { number: 3, status: 'closed' });
  const chosen = await issueTicket(api.h, { number: 4, project: 'KIOSK' });
  const carla = await insertUser(api.h.auth, { login: 'carla', role: 'member' });
  const actor = { kind: 'user', userId: carla, via: 'ui', canForce: false } as const;
  await updateFields(api.h.ticketDeps, { key: chosen.key, patch: { project: 'DESK' }, actor });
  await setTicketAssignees(api.h.ticketDeps, { key: merged ?? '', assignees: ['carla'], actor });
  return { merged, waiting, finished: finished.key, chosen: chosen.key };
}

describe('the preview of a move', () => {
  test.concurrent(
    'lists every ticket page by page with its status, people and what happens to it',
    async ({ expect }) => {
      await withApi(async (api) => {
        const keys = await everyKind(api);
        const page = async (query: string) =>
          Rows.parse(Preview.parse(await (await api.rest(`${PATH}?${query}`)).json()).preview).rows;

        const first = await page('limit=3');
        const rest = await page('limit=3&offset=3');
        const withFinished = await page('includeFinished=true&limit=10');
        const beyond = await page('offset=40');

        expect([first.total, first.offset, first.limit, rest.offset]).toEqual([4, 0, 3, 3]);
        expect([...first.tickets, ...rest.tickets]).toEqual([
          {
            key: keys.merged,
            from: 'DESK',
            status: { key: 'fix-merged', name: 'Fix merged' },
            assignees: [{ handle: 'carla' }],
            outcome: 'closes',
            to: { key: 'closed' },
            chosenBy: null,
          },
          expect.objectContaining({ key: keys.waiting, outcome: 'moves', to: null, assignees: [] }),
          expect.objectContaining({ key: keys.finished, outcome: 'finished', to: null }),
          expect.objectContaining({ key: keys.chosen, outcome: 'chosen', chosenBy: { by: 'carla', via: 'ui' } }),
        ]);
        expect(withFinished.tickets.map((ticket) => [ticket.key, ticket.outcome])).toEqual([
          [keys.merged, 'closes'],
          [keys.waiting, 'moves'],
          [keys.finished, 'moves'],
          [keys.chosen, 'chosen'],
        ]);
        expect(beyond).toMatchObject({ total: 4, tickets: [] });
        for (const query of ['limit=0', 'limit=201', 'offset=-1', 'offset=a']) {
          expect((await api.rest(`${PATH}?${query}`)).status).toBe(400);
        }
      });
    },
  );

  test.concurrent('pages the same over MCP, and a page does not change the digest', async ({ expect }) => {
    await withApi(async (api) => {
      const keys = await everyKind(api);

      const whole = Preview.parse((await api.tool({ project: 'KIOSK' })).structuredContent);
      const paged = Preview.parse((await api.tool({ project: 'KIOSK', offset: 1, limit: 1 })).structuredContent);

      expect(Rows.parse(paged.preview).rows).toMatchObject({ total: 4, tickets: [{ key: keys.waiting }] });
      expect(paged.preview.digest).toBe(whole.preview.digest);
    });
  });

  test.concurrent('counts and lists 250 tickets', async ({ expect }) => {
    await withApi(async (api) => {
      for (let number = 1; number <= 250; number += 1) await issueTicket(api.h, { number });

      const pages = await Promise.all(
        [0, 200].map(async (offset) =>
          Rows.parse(Preview.parse(await (await api.rest(`${PATH}?limit=200&offset=${offset}`)).json()).preview),
        ),
      );
      const keys = pages.flatMap((entry) => entry.rows.tickets.map((ticket) => ticket.key));

      expect(pages.map((entry) => entry.rows.tickets.length)).toEqual([200, 50]);
      expect(new Set(keys).size).toBe(250);
    });
  });
});

const Titled = z.object({ key: z.string(), title: z.string() });
const Titles = z.object({
  tickets: z.array(Titled),
  rows: z.object({ tickets: z.array(Titled) }),
  skipped: z.object({ tickets: z.array(Titled) }),
});

function titlesOf(answer: unknown): string[] {
  const { tickets: examples, rows, skipped } = Titles.parse(answer);
  return [...new Set([...examples, ...rows.tickets, ...skipped.tickets].map((ticket) => ticket.title))].sort();
}

async function placeholders(api: Api) {
  await issueTicket(api.h, { number: 4711, title: 'Issue #4711' });
  const chosen = await issueTicket(api.h, { number: 4712, title: 'Issue #4712', project: 'KIOSK' });
  const carla = await insertUser(api.h.auth, { login: 'carla', role: 'member' });
  const actor = { kind: 'user', userId: carla, via: 'ui', canForce: false } as const;
  await updateFields(api.h.ticketDeps, { key: chosen.key, patch: { project: 'DESK' }, actor });
}

describe('the titles of a preview', () => {
  test.concurrent('carry no issue number for an admin who sees no GitHub links', async ({ expect }) => {
    await withApi(async (api) => {
      await placeholders(api);
      const read = async () => Preview.parse(await (await api.rest(PATH)).json()).preview;

      const over = await read();
      const stale = await (await api.rest(PATH, { digest: 'stale' })).json();
      const client = Preview.parse((await api.tool({ project: 'KIOSK' })).structuredContent).preview;
      const refused = (await api.tool({ project: 'KIOSK', mode: 'move', digest: 'stale' })).structuredContent;

      for (const preview of [over, Preview.parse(stale).preview, client, Preview.parse(refused).preview]) {
        expect(titlesOf(preview)).toEqual(['Issue']);
      }
      expect(Preview.parse(stale).preview.digest).toBe(over.digest);
    });
  });

  test.concurrent('carry it for an admin who sees GitHub links', async ({ expect }) => {
    await withApi(async (api) => {
      await placeholders(api);
      await api.h.db.update(users).set({ internalTeam: true }).where(eq(users.handle, 'alice'));

      const over = Preview.parse(await (await api.rest(PATH)).json()).preview;
      const client = Preview.parse((await api.tool({ project: 'KIOSK' })).structuredContent).preview;

      expect([titlesOf(over), titlesOf(client)]).toEqual([
        ['Issue #4711', 'Issue #4712'],
        ['Issue #4711', 'Issue #4712'],
      ]);
    });
  });
});

describe('moving the matching tickets over MCP', () => {
  test.concurrent('a call without a mode is a preview; the move needs its digest and the yes', async ({ expect }) => {
    await withApi(async (api) => {
      const keys = await seeded(api.h);

      const previewed = await api.tool({ project: 'KIOSK' });

      const { preview } = Preview.parse(previewed.structuredContent);
      expect(preview.count).toBe(2);
      expect(await projectsOfKeys(api.h, keys)).toEqual(['DESK', 'DESK']);
      expect((await api.tool({ project: 'KIOSK', mode: 'move' })).structuredContent).toMatchObject({
        error: 'preview_first',
      });
      expect(
        (await api.tool({ project: 'KIOSK', mode: 'move', digest: preview.digest })).structuredContent,
      ).toMatchObject({ error: 'closes_tickets', count: 1 });
      expect(await projectsOfKeys(api.h, keys)).toEqual(['DESK', 'DESK']);

      const moved = await api.tool({ project: 'KIOSK', mode: 'move', digest: preview.digest, closeTickets: true });

      expect(moved.structuredContent).toMatchObject({ moved: { moved: 2, closed: 1 } });
      expect(await projectsOfKeys(api.h, keys)).toEqual(['KIOSK', 'KIOSK']);
    });
  });
});
