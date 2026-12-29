import { projects } from '@desk/database/schemas/projects.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { ticketLinks } from '@desk/database/schemas/ticket-links.ts';
import { ticketRelations } from '@desk/database/schemas/ticket-relations.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { oauthEndpoints } from '@desk/domain/oauth-endpoints.ts';
import { everyProject } from '@desk/domain/project-access.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { createDeskMcpEndpoint } from '@desk/mcp/server.ts';
import { TOOLSET_OF } from '@desk/mcp/toolsets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { silentLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { createTestDatabase, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'https://desk.example.test';
const PUBLIC_HOST = 'desk.example.test';
const PROTOCOL = '2026-07-28';
const METADATA = `${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp`;
const SETS = 'core, errors, attachments, workflow, triage, releases, telemetry, admin';
const TOOLSETS_FORM = `toolsets takes all alone, or names from ${SETS}, each once and separated by commas`;
const UNKNOWN_SET = `Unknown or repeated tool set in the address; ${TOOLSETS_FORM}.`;
const UNKNOWN_READ_ONLY = 'Unknown value of read_only in the address; read_only takes true or false.';
const UNKNOWN_PARAMETER =
  'Unknown parameter in the address; the MCP address takes only project=<key>, toolsets=<sets> and read_only=true or false.';

const Envelope = z.object({
  result: z
    .object({
      structuredContent: z.record(z.string(), z.unknown()).nullish(),
      isError: z.boolean().nullish(),
      instructions: z.string().nullish(),
      tools: z.array(z.object({ name: z.string(), annotations: z.object({ readOnlyHint: z.boolean() }) })).nullish(),
    })
    .nullish(),
  error: z.object({ code: z.number(), message: z.string() }).nullish(),
});
const Created = z.object({ ticket: z.object({ key: z.string(), project: z.object({ key: z.string() }) }) });

type Outcome = { rpcError: number | null; isError: boolean; data: Record<string, unknown> };

type Desk = {
  admin: string;
  member: string;
  keys: { desk: string; kiosk: string };
  send(search: string, token: string | null, method: string, params?: Record<string, unknown>): Promise<Response>;
  tool(search: string, token: string, name: string, args?: Record<string, unknown>): Promise<Outcome>;
  names(search: string, token: string): Promise<string[]>;
  writers(token: string): Promise<string[]>;
  state(): Promise<unknown>;
};

async function withDesk(run: (desk: Desk) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    await insertProjects(auth, [{ key: 'KIOSK', name: 'kiosk', isDefault: false, repos: [] }]);
    const app = createApp({
      login: UNUSED_LOGIN,
      ...auth,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: null,
      resolveSession: noSession,
      ticketEvents: createTicketEvents({ onListenerError: () => undefined }),
      deskTickets: { redact },
      mcp: (ticketDeps) =>
        createDeskMcpEndpoint({
          auth,
          tickets: ticketDeps,
          version: 'test',
          sourceKinds: SOURCE_KINDS,
          redact,
          resourceMetadataUrl: oauthEndpoints(PUBLIC_URL).resourceMetadataUrl,
          log: silentLog,
          projectAccess: everyProject,
        }),
      projectAccess: everyProject,
    });
    const admin = await mintTokenFor(auth, await insertUser(auth, { login: 'alice', role: 'admin' }));
    const member = await mintTokenFor(auth, await insertUser(auth, { login: 'bob', role: 'member' }));
    let nextId = 1;
    const send: Desk['send'] = async (search, token, method, params = {}) => {
      const headers = new Headers({
        host: PUBLIC_HOST,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        'mcp-protocol-version': PROTOCOL,
        'mcp-method': method,
      });
      if (token !== null) headers.set('authorization', `Bearer ${token}`);
      if (typeof params.name === 'string') headers.set('mcp-name', params.name);
      const _meta = {
        'io.modelcontextprotocol/protocolVersion': PROTOCOL,
        'io.modelcontextprotocol/clientInfo': { name: 'mcp-address-spec', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
      };
      const body = JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params: { ...params, _meta } });
      return app.request(`${PUBLIC_URL}/mcp${search}`, { method: 'POST', headers, body });
    };
    const answered = async (search: string, token: string, method: string, params: Record<string, unknown>) => {
      const response = await send(search, token, method, params);
      return Envelope.parse(await response.json());
    };
    const tool: Desk['tool'] = async (search, token, name, args = {}) => {
      const { result, error } = await answered(search, token, 'tools/call', { name, arguments: args });
      return {
        rpcError: error?.code ?? null,
        isError: result?.isError ?? false,
        data: result?.structuredContent ?? {},
      };
    };
    const listed = async (search: string, token: string) =>
      (await answered(search, token, 'tools/list', {})).result?.tools ?? [];
    const file = async (project: string) => {
      const made = await tool('', admin, 'create_ticket', {
        type: 'task',
        title: `${project.toLowerCase()} task`,
        summary: 'why',
        acceptanceCriteria: 'done',
        project,
      });
      return Created.parse(made.data).ticket.key;
    };
    const keys = { desk: await file('DESK'), kiosk: await file('KIOSK') };
    await run({
      admin,
      member,
      keys,
      send,
      tool,
      names: async (search, token) => (await listed(search, token)).map((entry) => entry.name).sort(),
      writers: async (token) =>
        (await listed('?toolsets=all', token))
          .filter((entry) => !entry.annotations.readOnlyHint)
          .map((entry) => entry.name),
      state: async () => ({
        tickets: await auth.db.select().from(tickets).orderBy(tickets.id),
        comments: await auth.db.select().from(ticketComments).orderBy(ticketComments.id),
        history: await auth.db.select().from(ticketHistory).orderBy(ticketHistory.id),
        links: await auth.db.select().from(ticketLinks).orderBy(ticketLinks.id),
        relations: await auth.db.select().from(ticketRelations).orderBy(ticketRelations.id),
        projects: await auth.db.select().from(projects).orderBy(projects.id),
        statuses: await auth.db.select().from(workflowStatuses).orderBy(workflowStatuses.key),
      }),
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

function orders(parts: readonly string[]): string[][] {
  if (parts.length === 0) return [[]];
  return parts.flatMap((first) => orders(parts.filter((part) => part !== first)).map((rest) => [first, ...rest]));
}

describe('a project together with tool sets and read-only', () => {
  test.concurrent('keeps its limit in every combination and order of the parameters', async ({ expect }) => {
    await withDesk(async (desk) => {
      const others = [['toolsets=all'], ['read_only=true'], ['toolsets=core,admin', 'read_only=false']];
      const combinations = [...others, ['toolsets=errors,core', 'read_only=true']].flatMap((extra) =>
        orders(['project=KIOSK', ...extra]),
      );

      for (const combination of combinations) {
        const search = `?${combination.join('&')}`;
        const whoami = await desk.tool(search, desk.admin, 'whoami');
        const own = await desk.tool(search, desk.admin, 'get_ticket', { key: desk.keys.kiosk });
        const other = await desk.tool(search, desk.admin, 'get_ticket', { key: desk.keys.desk });
        const found = await desk.tool(search, desk.admin, 'search_tickets', {});

        expect(whoami.data, search).toMatchObject({
          limitedToProject: 'KIOSK',
          projects: [{ key: 'KIOSK', name: 'kiosk' }],
        });
        expect(own.isError, search).toBe(false);
        expect(other.data, search).toEqual({ error: 'ticket_not_found' });
        expect(found.data.total, search).toBe(1);
        expect(await desk.names(search, desk.admin), search).not.toEqual([]);
      }
    });
  });

  test.concurrent('files into the project by a tool the list does not hold', async ({ expect }) => {
    await withDesk(async (desk) => {
      const search = '?project=kiosk&toolsets=core';

      expect(await desk.names(search, desk.member)).not.toContain('create_ticket');
      const made = await desk.tool(search, desk.member, 'create_ticket', {
        type: 'task',
        title: 'filed by name',
        summary: 'why',
        acceptanceCriteria: 'done',
      });

      expect(made.isError).toBe(false);
      expect(Created.parse(made.data).ticket.project.key).toBe('KIOSK');
    });
  });

  test.concurrent('names the whole address in the challenge and the metadata', async ({ expect }) => {
    await withDesk(async (desk) => {
      for (const search of [
        '?toolsets=all',
        '?read_only=true',
        '?toolsets=core,workflow&project=kiosk',
        '?read_only=true&project=KIOSK&toolsets=all',
      ]) {
        const challenged = await desk.send(search, null, 'tools/list');
        const refusedToken = await desk.send(search, `dsk_${'A'.repeat(43)}`, 'tools/list');

        for (const response of [challenged, refusedToken]) {
          expect(response.status, search).toBe(401);
          expect(response.headers.get('www-authenticate'), search).toContain(
            `resource_metadata="${METADATA}${search}"`,
          );
        }
      }
    });
  });
});

describe('a wrong address', () => {
  const refusals: [string, string][] = [
    ['?toolsets=', UNKNOWN_SET],
    ['?toolsets', UNKNOWN_SET],
    ['?toolsets=bogus', UNKNOWN_SET],
    ['?toolsets=Core', UNKNOWN_SET],
    ['?toolsets=core,', UNKNOWN_SET],
    ['?toolsets=core%20errors', UNKNOWN_SET],
    ['?toolsets=core,core', UNKNOWN_SET],
    ['?toolsets=all,core', UNKNOWN_SET],
    ['?toolsets=all,all', UNKNOWN_SET],
    ['?toolsets=all%26project%3DKIOSK', UNKNOWN_SET],
    ['?project=KIOSK&toolsets=bogus', UNKNOWN_SET],
    ['?toolsets=core&toolsets=errors', `The address sends toolsets twice; send it once: ${TOOLSETS_FORM}.`],
    ['?toolsets=all&toolsets=all', `The address sends toolsets twice; send it once: ${TOOLSETS_FORM}.`],
    [
      '?read_only=true&read_only=false',
      'The address sends read_only twice; send it once: read_only takes true or false.',
    ],
    ['?read_only=', UNKNOWN_READ_ONLY],
    ['?read_only', UNKNOWN_READ_ONLY],
    ['?read_only=1', UNKNOWN_READ_ONLY],
    ['?read_only=yes', UNKNOWN_READ_ONLY],
    ['?read_only=TRUE', UNKNOWN_READ_ONLY],
    ['?project=KIOSK&read_only=on', UNKNOWN_READ_ONLY],
    ['?readonly=true', UNKNOWN_PARAMETER],
    ['?Toolsets=all', UNKNOWN_PARAMETER],
    ['?project=KIOSK&toolset=all', UNKNOWN_PARAMETER],
    ['?project=KIOSK&toolsets=all&project=DESK', 'The address names more than one project; name one: ?project=<key>.'],
    [
      '?read_only=true&project=NOPE&toolsets=all',
      'Unknown project in the address. The projects you can name: DESK, KIOSK.',
    ],
  ];

  test.concurrent(
    'is refused with 400 and a sentence that says what is allowed, and runs nothing',
    async ({ expect }) => {
      await withDesk(async (desk) => {
        const before = await desk.state();

        for (const [search, message] of refusals) {
          const response = await desk.send(search, desk.admin, 'tools/call', {
            name: 'add_comment',
            arguments: { key: desk.keys.kiosk, body: 'never stored' },
          });

          expect([response.status, await response.json()], search).toEqual([
            400,
            { jsonrpc: '2.0', id: null, error: { code: -32602, message } },
          ]);
        }
        expect(await desk.state()).toEqual(before);
      });
    },
  );
});

describe('read-only', () => {
  test.concurrent('lists only tools that change nothing', async ({ expect }) => {
    await withDesk(async (desk) => {
      for (const token of [desk.admin, desk.member]) {
        const writers = await desk.writers(token);
        const reading = await desk.names('?read_only=true&toolsets=all', token);
        const usual = await desk.names('?read_only=true', token);

        expect(writers).toContain('add_comment');
        expect(reading).toEqual((await desk.names('?toolsets=all', token)).filter((name) => !writers.includes(name)));
        expect(usual).toEqual((await desk.names('', token)).filter((name) => !writers.includes(name)));
        expect(reading).toEqual(expect.arrayContaining(['get_ticket', 'list_projects']));
      }
    });
  });

  test.concurrent('refuses every writing tool as an unknown tool and changes nothing', async ({ expect }) => {
    await withDesk(async (desk) => {
      const search = '?read_only=true&toolsets=all';
      const writers = await desk.writers(desk.admin);
      const key = desk.keys.desk;
      const real: Record<string, Record<string, unknown>> = {
        add_comment: { key, body: 'never stored' },
        update_ticket_status: { key, status: 'in-progress', force: true, comment: 'never stored' },
        update_ticket_fields: { key, patch: { title: 'never stored' } },
        create_ticket: { type: 'task', title: 't', summary: 's', acceptanceCriteria: 'a', project: 'DESK' },
        link_pr: { key, url: 'https://github.com/acme/shop/pull/1' },
        add_ticket_relation: { key, kind: 'parent', relatedKey: desk.keys.kiosk },
        create_project: { key: 'NOPE', name: 'never made' },
      };
      const before = await desk.state();
      const unknown = await desk.tool(search, desk.admin, 'no_such_tool');

      for (const address of [search, '?read_only=true']) {
        for (const name of writers) {
          const outcome = await desk.tool(address, desk.admin, name, real[name] ?? {});

          expect(outcome.rpcError, `${address} ${name}`).toBe(unknown.rpcError);
        }
      }
      expect(unknown.rpcError).toBe(-32602);
      expect(await desk.state()).toEqual(before);
      expect((await desk.tool(search, desk.admin, 'get_ticket', { key })).isError).toBe(false);
      expect((await desk.tool('?read_only=true', desk.member, 'list_projects')).isError).toBe(false);
    });
  });

  test.concurrent('read_only=false changes nothing about the address', async ({ expect }) => {
    await withDesk(async (desk) => {
      expect(await desk.names('?read_only=false', desk.member)).toEqual(await desk.names('', desk.member));
      expect(
        (await desk.tool('?read_only=false', desk.member, 'add_comment', { key: desk.keys.desk, body: 'seen' }))
          .isError,
      ).toBe(false);
    });
  });
});

describe('a call by name', () => {
  test.concurrent('runs a tool the list does not hold, with the rights of the token', async ({ expect }) => {
    await withDesk(async (desk) => {
      const key = desk.keys.desk;

      expect(await desk.names('', desk.member)).not.toContain('update_ticket_fields');
      const renamed = await desk.tool('', desk.member, 'update_ticket_fields', { key, patch: { title: 'by name' } });

      expect(renamed.isError).toBe(false);
      expect(renamed.data.changed).toEqual(['title']);
      expect((await desk.tool('', desk.member, 'create_project', { key: 'NOPE', name: 'no' })).rpcError).toBe(-32602);
    });
  });

  test.concurrent('a member who asks for the admin set gets no tool and no right from it', async ({ expect }) => {
    await withDesk(async (desk) => {
      const admins = Object.entries(TOOLSET_OF)
        .filter(([, toolset]) => toolset === 'admin')
        .map(([name]) => name);
      const before = await desk.state();

      expect(await desk.names('?toolsets=admin', desk.member)).toEqual([]);
      expect(await desk.names('?toolsets=admin', desk.admin)).toEqual([...admins].sort());
      expect((await desk.names('?toolsets=all', desk.member)).filter((name) => admins.includes(name))).toEqual([]);
      for (const name of admins) {
        const outcome = await desk.tool('?toolsets=admin', desk.member, name, { key: 'NOPE', name: 'no' });

        expect(outcome.rpcError, name).toBe(-32602);
      }
      expect(await desk.state()).toEqual(before);
      expect((await desk.tool('?toolsets=admin', desk.member, 'whoami')).data).toMatchObject({ role: 'member' });
    });
  });
});
