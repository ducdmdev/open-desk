import { notifications } from '@desk/database/schemas/notifications.ts';
import { getUser } from '@desk/domain/auth.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createBufferGate } from '@desk/domain/ticket-attachments.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { createTicket } from '@desk/domain/tickets.ts';
import { createApp } from '@desk/http/app.ts';
import type { SessionResolver } from '@desk/http/auth-middleware.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createFakeAttachmentStore } from '@tests/fixtures/fake-attachment-store.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { createTestDatabase, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'https://desk.example.test';

type Json = Record<string, unknown>;

type Desk = {
  deps: TicketDeps;
  alice: string;
  bob: string;
  web(
    path: string,
    init?: { method?: string; body?: unknown; form?: FormData; as?: 'alice' | 'bob' },
  ): Promise<Response>;
  api(path: string, body?: unknown): Promise<Response>;
  tool(name: string, args: Json): Promise<Json>;
};

async function withDesk(run: (desk: Desk) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const events = createTicketEvents({ onListenerError: () => undefined });
    const deps: TicketDeps = { db: auth.db, clock: auth.clock, ids: auth.ids, events, access: SYSTEM_ACCESS };
    const sessions = new Map<string, string>();
    const resolveSession: SessionResolver = async (cookie) => {
      const userId = sessions.get(cookie);
      const user = userId === undefined ? null : await getUser(auth, userId);
      if (user === null) return null;
      return {
        via: 'session',
        sessionId: cookie,
        userId: user.id,
        handle: user.handle,
        role: user.role,
        expiresAt: auth.clock.now().add({ hours: 1 }),
      };
    };
    const attachments = {
      deps: {
        db: auth.db,
        clock: auth.clock,
        ids: auth.ids,
        store: createFakeAttachmentStore(),
        limits: { maxBytes: 1_048_576, perTicket: 9 },
        redact,
      },
      gate: createBufferGate(2),
    };
    const app = createApp({
      login: UNUSED_LOGIN,
      ...auth,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: null,
      resolveSession,
      ticketEvents: events,
      deskTickets: { redact },
      attachments,
      projectAccess: everyProject,
    });
    const endpoint = createDeskMcpEndpoint({
      auth,
      tickets: { db: auth.db, clock: auth.clock, ids: auth.ids, events },
      version: 'test',
      redact,
      sourceKinds: SOURCE_KINDS,
      attachments,
      log: silentLog,
      projectAccess: everyProject,
    });
    const alice = await insertUser(auth, { login: 'alice', role: 'admin', internalTeam: true });
    const bob = await insertUser(auth, { login: 'bob', role: 'member', internalTeam: true });
    sessions.set('alice', alice);
    sessions.set('bob', bob);
    const aliceToken = await mintTokenFor(auth, alice);
    let nextId = 0;
    try {
      await run({
        deps,
        alice,
        bob,
        web: async (path, init = {}) => {
          const headers = new Headers({ cookie: `desk_session=${init.as ?? 'alice'}`, origin: PUBLIC_URL });
          if (init.body !== undefined) headers.set('content-type', 'application/json');
          const body = init.form ?? (init.body === undefined ? null : JSON.stringify(init.body));
          return app.request(`${PUBLIC_URL}${path}`, { method: init.method ?? 'GET', headers, body });
        },
        api: async (path, body) => {
          const headers = new Headers({ authorization: `Bearer ${aliceToken}`, 'content-type': 'application/json' });
          return app.request(`${PUBLIC_URL}${path}`, {
            method: body === undefined ? 'GET' : 'POST',
            headers,
            body: body === undefined ? null : JSON.stringify(body),
          });
        },
        tool: async (name, args) => {
          nextId += 1;
          const response = await endpoint.fetch(
            new Request(`${PUBLIC_URL}/mcp?toolsets=all`, {
              method: 'POST',
              headers: {
                authorization: `Bearer ${aliceToken}`,
                accept: 'application/json, text/event-stream',
                'content-type': 'application/json',
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: nextId,
                method: 'tools/call',
                params: { name, arguments: args },
              }),
            }),
          );
          const text = await response.text();
          const json = text.startsWith('event:') ? (/^data:(.*)$/m.exec(text)?.[1] ?? '') : text;
          const answer = Result.parse(JSON.parse(json));
          if (answer.result.isError === true) throw new Error(answer.result.content[0]?.text ?? name);
          return JSON.parse(answer.result.content[0]?.text ?? '{}');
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

const Result = z.object({
  result: z.object({ isError: z.boolean().nullish(), content: z.array(z.object({ text: z.string().nullish() })) }),
});

const Comment = z.object({ id: z.string().nonempty(), body: z.string(), via: z.string().nullable() });
const Author = z.object({ kind: z.string(), via: z.string().nullable() });
const Detail = z.object({ ticket: z.object({ author: Author, comments: z.array(Comment) }) });
const Brief = z.object({ brief: z.object({ comments: z.array(Comment) }) });
const Created = z.object({ ticket: z.object({ key: z.string(), author: Author }) });
const Added = z.object({ comment: Comment });
const Files = z.object({ attachments: z.array(z.object({ fileName: z.string(), via: z.string().nullable() })) });
const Listed = z.object({ tickets: z.array(z.object({ key: z.string(), author: Author })) });
const Notices = z.object({
  notifications: z.array(z.object({ kind: z.string(), ticketKey: z.string(), via: z.string().nullable() })),
});

function upload(fileName: string): FormData {
  const form = new FormData();
  form.set('file', new File([`# ${fileName}`], fileName, { type: 'text/markdown' }));
  return form;
}

const work = (title: string) => ({ type: 'task', title, summary: 'why', acceptanceCriteria: 'done' });

async function ticketFrom(desk: Desk, title: string): Promise<string> {
  const response = await desk.web('/api/tickets', { method: 'POST', body: work(title) });
  return Created.parse(await response.json()).ticket.key;
}

const viaOf = <T extends { via: string | null }>(rows: readonly T[]) => rows.map((row) => row.via);

describe('how things came to the desk', () => {
  test.concurrent('a comment says whether a person, an AI client or a token wrote it', async ({ expect }) => {
    await withDesk(async (desk) => {
      const key = await ticketFrom(desk, 'Checkout fails');
      const web = await desk.web(`/api/tickets/${key}/comments`, { method: 'POST', body: { body: 'by hand' } });
      expect(Added.parse(await web.json()).comment.via).toBe('ui');
      await desk.tool('add_comment', { key, body: 'by the client' });
      await desk.api(`/api/tickets/${key}/comments`, { body: 'by a script' });
      const moved = await desk.web(`/api/tickets/${key}/status`, {
        method: 'POST',
        body: { status: 'ready', comment: 'with the move' },
      });
      expect(Added.parse(await moved.json()).comment.via).toBe('ui');

      const detail = Detail.parse(await (await desk.web(`/api/tickets/${key}`)).json()).ticket;
      expect(detail.comments.map((comment) => [comment.body, comment.via])).toEqual([
        ['by hand', 'ui'],
        ['by the client', 'mcp'],
        ['by a script', 'api'],
        ['with the move', 'ui'],
      ]);
      const brief = Brief.parse(await (await desk.web(`/api/tickets/${key}/brief`)).json()).brief;
      expect(viaOf(brief.comments)).toEqual(['ui', 'mcp', 'api', 'ui']);
      const read = z.object({ ticket: z.object({ comments: z.array(Comment) }) });
      expect(viaOf(read.parse(await desk.tool('get_ticket', { key })).ticket.comments)).toEqual([
        'ui',
        'mcp',
        'api',
        'ui',
      ]);
      const built = z.object({ comments: z.array(Comment) });
      expect(viaOf(built.parse(await desk.tool('get_implementation_brief', { key })).comments)).toEqual([
        'ui',
        'mcp',
        'api',
        'ui',
      ]);
    });
  });

  test.concurrent('a comment keeps the way it was written when it is edited another way', async ({ expect }) => {
    await withDesk(async (desk) => {
      const key = await ticketFrom(desk, 'Export fails');
      const written = await desk.tool('add_comment', { key, body: 'first words' });
      const { id } = Added.parse(written).comment;
      const edited = await desk.web(`/api/tickets/${key}/comments/${id}`, {
        method: 'PATCH',
        body: { body: 'better words' },
      });
      expect(Added.parse(await edited.json()).comment).toMatchObject({ body: 'better words', via: 'mcp' });
    });
  });

  test.concurrent('a file says how it was added, and MCP answers stay as they were', async ({ expect }) => {
    await withDesk(async (desk) => {
      const key = await ticketFrom(desk, 'Receipt is blank');
      const posted = await desk.web(`/api/tickets/${key}/attachments`, { method: 'POST', form: upload('hand.md') });
      expect(posted.status).toBe(201);
      expect(z.object({ attachment: z.object({ via: z.string() }) }).parse(await posted.json()).attachment.via).toBe(
        'ui',
      );
      const added = await desk.tool('add_attachment', {
        key,
        fileName: 'client.md',
        contentBase64: Buffer.from('# client').toString('base64'),
      });
      const listed = Files.parse(await (await desk.web(`/api/tickets/${key}/attachments`)).json()).attachments;
      expect(listed.map((file) => [file.fileName, file.via])).toEqual([
        ['hand.md', 'ui'],
        ['client.md', 'mcp'],
      ]);
      expect(added.attachment).not.toHaveProperty('via');
      const asked = z.object({ attachments: z.array(z.record(z.string(), z.unknown())) });
      for (const file of asked.parse(await desk.tool('list_attachments', { key })).attachments) {
        expect(file).not.toHaveProperty('via');
      }
    });
  });

  test.concurrent('the author of a ticket says how they filed it, everywhere the web reads one', async ({ expect }) => {
    await withDesk(async (desk) => {
      const hand = await desk.web('/api/tickets', { method: 'POST', body: work('by hand') });
      expect(Created.parse(await hand.json()).ticket.author).toMatchObject({ kind: 'user', via: 'ui' });
      const client = z.object({ ticket: z.object({ key: z.string(), author: z.record(z.string(), z.unknown()) }) });
      const filed = client.parse(await desk.tool('create_ticket', work('by the client'))).ticket;
      expect(filed.author).not.toHaveProperty('via');
      const byDesk = await createTicket(desk.deps, {
        source: 'error',
        fields: { title: 'from an error' },
        actor: SYSTEM_JOB_ACTOR,
      });
      expect(byDesk.status).toBe('created');

      const board = Listed.parse(await (await desk.web('/api/tickets?view=board&sort=key&direction=asc')).json());
      expect(board.tickets.map((ticket) => [ticket.author.kind, ticket.author.via])).toEqual([
        ['user', 'ui'],
        ['user', 'mcp'],
        ['system', 'job'],
      ]);
      const page = Detail.parse(await (await desk.web(`/api/tickets/${filed.key}`)).json()).ticket;
      expect(page.author.via).toBe('mcp');
      const found = z.object({ tickets: z.array(z.object({ author: z.record(z.string(), z.unknown()) })) });
      for (const ticket of found.parse(await desk.tool('search_tickets', {})).tickets) {
        expect(ticket.author).not.toHaveProperty('via');
      }
      const read = z.object({ ticket: z.object({ author: z.record(z.string(), z.unknown()) }) });
      expect(read.parse(await desk.tool('get_ticket', { key: filed.key })).ticket.author).not.toHaveProperty('via');
      for (const changed of [
        await desk.tool('update_ticket_fields', { key: filed.key, patch: { priority: 'P2' } }),
        await desk.tool('set_ticket_assignees', { key: filed.key, assignees: ['bob'] }),
      ]) {
        expect(read.parse(changed).ticket.author).not.toHaveProperty('via');
      }
    });
  });

  test.concurrent('a notice says how its cause came, and one from before says nothing', async ({ expect }) => {
    await withDesk(async (desk) => {
      const key = await ticketFrom(desk, 'Login loops');
      await desk.tool('set_ticket_assignees', { key, assignees: ['bob'] });
      await desk.tool('add_comment', { key, body: 'by the client' });
      await desk.web(`/api/tickets/${key}/status`, { method: 'POST', body: { status: 'ready' } });
      const read = async () =>
        Notices.parse(await (await desk.web('/api/me/notifications', { as: 'bob' })).json()).notifications;
      expect((await read()).map((notice) => [notice.kind, notice.via])).toEqual([
        ['moved', 'ui'],
        ['commented', 'mcp'],
        ['assigned', 'mcp'],
      ]);

      await desk.deps.db.update(notifications).set({ via: null }).where(eq(notifications.kind, 'moved'));
      expect((await read()).map((notice) => notice.via)).toEqual([null, 'mcp', 'mcp']);
    });
  });
});
