import { projects } from '@desk/database/schemas/projects.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import type { ProjectAccessPort } from '@desk/domain/project-access.ts';
import { createDeskMcpEndpoint, type DeskMcpEndpoint } from '@desk/mcp/server.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { logCaptures, traceIds } from '@tests/fixtures/correlated-events.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { insertUser, mintTokenFor } from '@tests/foundation.ts';
import { type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PROTOCOL = '2026-07-28';
const DESK_URL = 'https://desk.example.test';
const EVERYWHERE = '/mcp';
const KIOSK_ONLY = '/mcp?project=kiosk';

const Envelope = z.object({
  result: z.record(z.string(), z.unknown()).nullish(),
  error: z.object({ code: z.number(), message: z.string() }).nullish(),
});
const ToolResult = z.object({
  content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
  structuredContent: z.record(z.string(), z.unknown()).nullish(),
  isError: z.boolean().nullish(),
});
const Discovered = z.object({ instructions: z.string() });
const Listed = z.object({ tools: z.array(z.object({ name: z.string(), inputSchema: z.unknown() })) });
const ProjectRows = z.array(z.object({ project: z.string() }));
const TicketRows = z.array(z.object({ key: z.string(), project: z.object({ key: z.string() }) }));
const Created = z.object({ ticket: z.object({ key: z.string(), project: z.object({ key: z.string() }) }) });
const Found = z.object({ errors: z.array(z.object({ key: z.string(), project: z.string() })) });
const Queue = z.object({ assigned: z.object({ total: z.number(), tickets: TicketRows }) });
const Workflow = z.object({
  revision: z.string(),
  statuses: z.array(z.record(z.string(), z.unknown())),
  transitions: z.array(z.record(z.string(), z.unknown())),
});

type Outcome = { isError: boolean; data: Record<string, unknown> };
type Who = { admin: string; kiosk: string; nobody: string };

type Desk = {
  h: WatcherHarness;
  who: Who;
  send(path: string, token: string, method: string, params?: Record<string, unknown>): Promise<Response>;
  tool(path: string, token: string, name: string, args?: Record<string, unknown>): Promise<Outcome>;
  instructions(path: string, token: string): Promise<string>;
  toolList(path: string, token: string): Promise<z.infer<typeof Listed>['tools']>;
};

function request(path: string, token: string, method: string, params: Record<string, unknown>): Request {
  const _meta = {
    'io.modelcontextprotocol/protocolVersion': PROTOCOL,
    'io.modelcontextprotocol/clientInfo': { name: 'connection-spec', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const headers = new Headers({
    authorization: `Bearer ${token}`,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    'mcp-protocol-version': PROTOCOL,
    'mcp-method': method,
  });
  if (method === 'tools/call' && typeof params.name === 'string') headers.set('mcp-name', params.name);
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta } });
  return new Request(`${DESK_URL}${path}`, { method: 'POST', headers, body });
}

function deskOf(h: WatcherHarness, endpoint: DeskMcpEndpoint, who: Who): Desk {
  const send: Desk['send'] = (path, token, method, params = {}) => endpoint.fetch(request(path, token, method, params));
  const result = async (path: string, token: string, method: string, params: Record<string, unknown> = {}) => {
    const response = await send(path, token, method, params);
    return Envelope.parse(await response.json()).result;
  };
  return {
    h,
    who,
    send,
    tool: async (path, token, name, args = {}) => {
      const called = ToolResult.parse(await result(path, token, 'tools/call', { name, arguments: args }));
      const text = called.content.map((item) => item.text).join('\n');
      return { isError: called.isError ?? false, data: called.structuredContent ?? { text } };
    },
    instructions: async (path, token) => Discovered.parse(await result(path, token, 'server/discover')).instructions,
    toolList: async (path, token) => Listed.parse(await result(path, token, 'tools/list')).tools,
  };
}

async function withDesk(run: (desk: Desk) => Promise<void>): Promise<void> {
  await withWatcher(async (h) => {
    await insertProjects(h.auth, [{ key: 'KIOSK', name: 'kiosk', isDefault: false, repos: [] }]);
    const [kiosk] = await h.db.select({ id: projects.id }).from(projects).where(eq(projects.key, 'KIOSK'));
    if (kiosk === undefined) throw new Error('no KIOSK project');
    const adminId = await insertUser(h.auth, { login: 'alice', role: 'admin' });
    const kioskId = await insertUser(h.auth, { login: 'kim', role: 'member' });
    const nobodyId = await insertUser(h.auth, { login: 'noor', role: 'member' });
    const restricted = new Map([
      [kioskId, new Set([kiosk.id])],
      [nobodyId, new Set<string>()],
    ]);
    const projectAccess: ProjectAccessPort = async (principal) => {
      const projectIds = restricted.get(principal.userId);
      return projectIds === undefined ? { kind: 'all' } : { kind: 'projects', projectIds };
    };
    const endpoint = createDeskMcpEndpoint({
      auth: h.auth,
      tickets: { db: h.db, clock: h.clock, ids: h.ids, events: h.ingestDeps.events },
      version: 'test',
      sourceKinds: SOURCE_KINDS,
      redact: h.redact,
      log: silentLog,
      projectAccess,
    });
    try {
      const who = {
        admin: await mintTokenFor(h.auth, adminId),
        kiosk: await mintTokenFor(h.auth, kioskId),
        nobody: await mintTokenFor(h.auth, nobodyId),
      };
      await run(deskOf(h, endpoint, who));
    } finally {
      await endpoint.close();
    }
  });
}

async function errorInEachProject(h: WatcherHarness): Promise<{ desk: string; kiosk: string }> {
  await h.addErrorSource('kiosk-dev', { project: 'KIOSK', environment: 'dev' });
  const [desk] = await h.ingest(logCaptures(traceIds('a', 1)));
  const [kiosk] = await h.ingestInto('kiosk-dev', [erroredSpanEvent()]);
  if (desk === undefined || kiosk === undefined) throw new Error('ingest created no ticket');
  return { desk, kiosk };
}

async function file(desk: Desk, title: string, project: string): Promise<string> {
  const created = await desk.tool(EVERYWHERE, desk.who.admin, 'create_ticket', {
    type: 'task',
    title,
    summary: 'why',
    acceptanceCriteria: 'done',
    assignees: ['alice'],
    project,
  });
  return Created.parse(created.data).ticket.key;
}

describe('where a connection is', () => {
  test.concurrent('instructions, whoami and examples name only what the person sees', async () => {
    await withDesk(async (desk) => {
      const { admin, kiosk, nobody } = desk.who;

      const everything = await desk.instructions(EVERYWHERE, admin);
      expect(everything).toContain('Projects: DESK (Default), KIOSK (kiosk).');
      expect(everything).toContain('e.g. DESK-12');
      expect(everything).toContain('Where an answer has a headline, the pages show it in place of the title');
      expect(everything).not.toContain('create_ticket');
      expect(await desk.instructions('/mcp?toolsets=all', admin)).toContain('create_ticket needs it');

      const one = await desk.instructions(EVERYWHERE, kiosk);
      expect(one).toContain('Project: KIOSK (kiosk).');
      expect(one).toContain('e.g. KIOSK-12');
      expect(one).not.toMatch(/DESK|Default/);

      const none = await desk.instructions(EVERYWHERE, nobody);
      expect(none).toContain('You see no project yet.');
      expect(none).toContain('e.g. SHOP-12');

      const schemas = JSON.stringify(await desk.toolList(EVERYWHERE, kiosk));
      expect(schemas).toContain('Ticket key, e.g. KIOSK-12');
      expect(schemas).not.toMatch(/SHOP|DESK-/);
      expect(JSON.stringify(await desk.toolList(EVERYWHERE, nobody))).toContain('Ticket key, e.g. SHOP-12');

      expect((await desk.tool(EVERYWHERE, admin, 'whoami')).data).toMatchObject({
        projects: [
          { key: 'DESK', name: 'Default' },
          { key: 'KIOSK', name: 'kiosk' },
        ],
      });
      const own = (await desk.tool(EVERYWHERE, kiosk, 'whoami')).data;
      expect(own.projects).toEqual([{ key: 'KIOSK', name: 'kiosk' }]);
      expect(own).not.toHaveProperty('limitedToProject');
    });
  });

  test.concurrent('the instructions name twenty projects and count the rest', async () => {
    await withDesk(async (desk) => {
      const more = Array.from({ length: 22 }, (_, index) => {
        const key = `P${String(index + 1).padStart(2, '0')}`;
        return { key, name: `product ${key}`, isDefault: false, repos: [] };
      });
      await insertProjects(desk.h.auth, more);

      const instructions = await desk.instructions(EVERYWHERE, desk.who.admin);

      expect(instructions.match(/\(product P\d\d\)/g)).toHaveLength(18);
      expect(instructions).toContain('and 4 more (whoami)');
      const withoutCore = await desk.instructions('/mcp?toolsets=errors', desk.who.admin);
      expect(withoutCore).toContain('and 4 more.');
      expect(withoutCore).not.toContain('whoami');
    });
  });
});

describe('working in one project', () => {
  test.concurrent('list and search tools take a project in any case and answer it in each row', async () => {
    await withDesk(async (desk) => {
      const errors = await errorInEachProject(desk.h);
      const inDesk = await file(desk, 'desk task', 'DESK');
      const inKiosk = await file(desk, 'kiosk task', 'kiosk');
      const ask = async (name: string, args: Record<string, unknown>) =>
        (await desk.tool(EVERYWHERE, desk.who.admin, name, args)).data;

      expect(Found.parse(await ask('search_errors', { project: 'Kiosk' })).errors).toEqual([
        { key: errors.kiosk, project: 'KIOSK' },
      ]);
      expect(Found.parse(await ask('search_errors', {})).errors.map((row) => row.project)).toEqual(
        expect.arrayContaining(['DESK', 'KIOSK']),
      );

      const searched = TicketRows.parse((await ask('search_tickets', { project: 'kiosk' })).tickets);
      expect(searched.map((row) => row.key).sort()).toEqual([errors.kiosk, inKiosk].sort());
      expect(new Set(searched.map((row) => row.project.key))).toEqual(new Set(['KIOSK']));

      expect(Queue.parse(await ask('my_queue', { project: 'kiosk' })).assigned).toEqual({
        total: 1,
        tickets: [{ key: inKiosk, project: { key: 'KIOSK' } }],
      });
      expect(Queue.parse(await ask('my_queue', {})).assigned.tickets.map((row) => row.key)).toEqual(
        expect.arrayContaining([inDesk, inKiosk]),
      );

      for (const name of ['list_error_sources', 'get_error_source_status']) {
        const listed = ProjectRows.parse(
          z
            .array(z.unknown())
            .parse((await ask(name, { project: 'kiosk' })).errorSources)
            .map((row) =>
              name === 'get_error_source_status' ? z.object({ errorSource: z.unknown() }).parse(row).errorSource : row,
            ),
        );
        expect(new Set(listed.map((row) => row.project)), name).toEqual(new Set(['KIOSK']));
      }
      expect(await ask('get_error_source_status', { key: 'dev', project: 'kiosk' })).toEqual({
        error: 'error_source_not_found',
      });
      expect(await ask('list_release_environments', { project: 'kiosk' })).toEqual({ environments: [] });
      expect((await ask('lessons_stats', { project: 'kiosk' })).months).toEqual([]);
    });
  });

  test.concurrent('an unknown or hidden project is refused with the keys the person sees', async () => {
    await withDesk(async (desk) => {
      const tools = [
        'search_tickets',
        'search_errors',
        'my_queue',
        'lessons_stats',
        'list_error_sources',
        'get_error_source_status',
        'list_release_environments',
      ];
      for (const name of tools) {
        const unknown = await desk.tool(EVERYWHERE, desk.who.admin, name, { project: 'NOPE' });
        const hidden = await desk.tool(EVERYWHERE, desk.who.kiosk, name, { project: 'DESK' });
        const made = await desk.tool(EVERYWHERE, desk.who.kiosk, name, { project: 'NOPE' });

        expect(unknown, name).toMatchObject({
          isError: true,
          data: { error: 'unknown_project', keys: ['DESK', 'KIOSK'] },
        });
        expect(hidden, name).toEqual(made);
        expect(hidden.data, name).toMatchObject({ error: 'unknown_project', keys: ['KIOSK'] });
      }
    });
  });

  test.concurrent('create_ticket asks for the project only when the person sees several', async () => {
    await withDesk(async (desk) => {
      const fields = { type: 'task', title: 'a task', summary: 'why', acceptanceCriteria: 'done' };

      const unnamed = await desk.tool(EVERYWHERE, desk.who.admin, 'create_ticket', fields);
      expect(unnamed).toMatchObject({
        isError: true,
        data: { error: 'project_required', keys: ['DESK', 'KIOSK'] },
      });
      expect(await desk.h.db.select({ id: tickets.id }).from(tickets)).toEqual([]);

      const own = await desk.tool(EVERYWHERE, desk.who.kiosk, 'create_ticket', fields);
      expect(Created.parse(own.data).ticket.project.key).toBe('KIOSK');

      const none = await desk.tool(EVERYWHERE, desk.who.nobody, 'create_ticket', fields);
      expect(none).toMatchObject({ isError: true, data: { error: 'unknown_project', keys: [] } });
    });
  });

  test.concurrent('a ticket that moves to another project keeps its key, and the answer says so', async () => {
    await withDesk(async (desk) => {
      const key = await file(desk, 'moving task', 'DESK');

      const moved = await desk.tool(EVERYWHERE, desk.who.admin, 'update_ticket_fields', {
        key,
        patch: { project: 'kiosk' },
      });
      const renamed = await desk.tool(EVERYWHERE, desk.who.admin, 'update_ticket_fields', {
        key,
        patch: { title: 'moved task' },
      });

      expect(moved.data).toMatchObject({
        ticket: { key, project: { key: 'KIOSK' } },
        note: `${key} keeps its key in project KIOSK.`,
      });
      expect(renamed.data).not.toHaveProperty('note');
    });
  });
});

describe('an address with a project', () => {
  test.concurrent('limits the whole connection to that project, also for a person who sees all', async () => {
    await withDesk(async (desk) => {
      const errors = await errorInEachProject(desk.h);
      const inDesk = await file(desk, 'desk task', 'DESK');
      const { admin } = desk.who;
      const ask = (name: string, args: Record<string, unknown> = {}) => desk.tool(KIOSK_ONLY, admin, name, args);

      expect((await ask('whoami')).data).toMatchObject({
        projects: [{ key: 'KIOSK', name: 'kiosk' }],
        limitedToProject: 'KIOSK',
      });
      const instructions = await desk.instructions(KIOSK_ONLY, admin);
      expect(instructions).toContain('This connection is limited to project KIOSK (kiosk)');
      expect(instructions).not.toMatch(/DESK|Default/);

      expect(Found.parse((await ask('search_errors')).data).errors).toEqual([{ key: errors.kiosk, project: 'KIOSK' }]);
      expect(await ask('get_error', { key: errors.desk })).toEqual(await ask('get_error', { key: 'KIOSK-999' }));
      expect((await ask('get_ticket', { key: inDesk })).data).toEqual({ error: 'ticket_not_found' });
      expect((await ask('search_tickets', { project: 'DESK' })).data).toMatchObject({
        error: 'unknown_project',
        keys: ['KIOSK'],
      });
      const created = await ask('create_ticket', {
        type: 'task',
        title: 'filed from the kiosk repository',
        summary: 'why',
        acceptanceCriteria: 'done',
      });
      expect(Created.parse(created.data).ticket.project.key).toBe('KIOSK');

      const { revision, statuses, transitions } = Workflow.parse((await ask('list_statuses')).data);
      expect((await ask('set_workflow', { revision, statuses, transitions })).data).toMatchObject({
        error: 'forbidden',
        hint: expect.stringContaining('without ?project'),
      });
      expect((await desk.tool(EVERYWHERE, admin, 'get_ticket', { key: inDesk })).isError).toBe(false);
    });
  });

  test.concurrent('that does not name one project the person sees opens nothing', async () => {
    await withDesk(async (desk) => {
      const { admin, kiosk, nobody } = desk.who;
      const refusals: [string, string, string][] = [
        ['?project=NOPE', admin, 'Unknown project in the address. The projects you can name: DESK, KIOSK.'],
        ['?project=desk', kiosk, 'Unknown project in the address. The projects you can name: KIOSK.'],
        ['?project=KIOSK', nobody, 'Unknown project in the address; you see no project yet.'],
        ['?project=', admin, 'The address names no project: ?project=<key>.'],
        ['?project=KIOSK&project=DESK', admin, 'The address names more than one project; name one: ?project=<key>.'],
        ['?project=KIOSK&project=KIOSK', admin, 'The address names more than one project; name one: ?project=<key>.'],
        [
          '?projects=KIOSK',
          admin,
          'Unknown parameter in the address; the MCP address takes only project=<key>, toolsets=<sets> and read_only=true or false.',
        ],
        [
          '?project=KIOSK&limit=1',
          admin,
          'Unknown parameter in the address; the MCP address takes only project=<key>, toolsets=<sets> and read_only=true or false.',
        ],
      ];

      for (const [query, token, message] of refusals) {
        for (const method of ['server/discover', 'tools/list']) {
          const response = await desk.send(`/mcp${query}`, token, method);
          expect([response.status, await response.json()], query).toEqual([
            400,
            { jsonrpc: '2.0', id: null, error: { code: -32602, message } },
          ]);
        }
      }
    });
  });
});
