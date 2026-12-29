import { TOOLSETS } from '@desk/domain/mcp-address.ts';
import { everyProject } from '@desk/domain/project-access.ts';
import { type AttachmentSurface, createBufferGate } from '@desk/domain/ticket-attachments.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { ATTACHMENT_MCP_TOOL_NAMES } from '@desk/mcp/attachment-tools.ts';
import { createDeskMcpEndpoint, type DeskMcpEndpoint } from '@desk/mcp/server.ts';
import { TELEMETRY_MCP_TOOL_NAMES } from '@desk/mcp/telemetry-tools.ts';
import { DESK_MCP_TOOL_NAMES } from '@desk/mcp/tools.ts';
import { TOOLSET_OF } from '@desk/mcp/toolsets.ts';
import { WORK_MCP_TOOL_NAMES } from '@desk/mcp/work-tools.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createFakeAttachmentStore } from '@tests/fixtures/fake-attachment-store.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { createTestDatabase, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'https://desk.example.test';
const LEGACY_VERSION = '2025-06-18';
const MODERN_VERSION = '2026-07-28';
const ADMIN_TOOLS = [
  'create_ignore_rule',
  'create_project',
  'delete_ignore_rule',
  'delete_workflow_status',
  'list_ignore_rules',
  'move_matching_tickets',
  'remove_project',
  'set_release_tracking_rules',
  'set_workflow',
  'sync_issue_now',
  'update_project',
];
const GROUP_MARKERS = [...ADMIN_TOOLS, 'list_statuses', 'add_attachment', 'query_logs'];
const EVERY_TOOL = [
  ...DESK_MCP_TOOL_NAMES,
  ...WORK_MCP_TOOL_NAMES,
  ...ATTACHMENT_MCP_TOOL_NAMES,
  ...TELEMETRY_MCP_TOOL_NAMES,
];

type Era = 'legacy' | 'modern';

const EVERY_SET = '?toolsets=all';
const SELECTIONS = [
  '',
  EVERY_SET,
  ...TOOLSETS.map((toolset) => `?toolsets=${toolset}`),
  '?toolsets=core,workflow',
  '?read_only=true',
  '?toolsets=all&read_only=true',
  ...TOOLSETS.map((toolset) => `?toolsets=${toolset}&read_only=true`),
  '?project=DESK',
  '?project=DESK&toolsets=all',
  '?toolsets=admin&project=DESK&read_only=true',
];

type Profile = { name: string; groups: boolean };

const EVERY_GROUP: Profile = { name: 'every optional group on', groups: true };

const PROFILES: Profile[] = [{ name: 'the default profile', groups: false }, EVERY_GROUP];

const Envelope = z.object({
  result: z.record(z.string(), z.unknown()).nullish(),
  error: z.object({ code: z.number() }).nullish(),
});
const ToolList = z.object({ tools: z.array(z.object({ name: z.string() })) });
const AnnotatedToolList = z.object({
  tools: z.array(
    z.object({
      name: z.string(),
      annotations: z.object({
        readOnlyHint: z.boolean(),
        destructiveHint: z.boolean(),
        idempotentHint: z.boolean().nullish(),
        openWorldHint: z.boolean(),
      }),
    }),
  ),
});
const DESTRUCTIVE_TOOLS = [
  'delete_ignore_rule',
  'delete_workflow_status',
  'move_matching_tickets',
  'remove_attachment',
  'remove_project',
  'set_release_tracking_rules',
  'set_workflow',
  'update_project',
];
const OPEN_WORLD_TOOLS = ['get_trace', 'query_logs', 'search_traces', 'sync_issue_now'];
const Initialize = z.object({ instructions: z.string() });

async function readEnvelope(response: Response) {
  const text = await response.text();
  const json = (response.headers.get('content-type') ?? '').startsWith('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length).trim())
        .at(-1)
    : text;
  return Envelope.parse(JSON.parse(json ?? 'null'));
}

async function rpc(
  endpoint: DeskMcpEndpoint,
  token: string,
  method: string,
  params: Record<string, unknown>,
  era: Era,
  query = EVERY_SET,
) {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
  };
  if (era === 'modern') {
    headers['mcp-protocol-version'] = MODERN_VERSION;
    headers['mcp-method'] = method;
    if (method === 'tools/call' && typeof params.name === 'string') headers['mcp-name'] = params.name;
  }
  const meta =
    era === 'modern'
      ? {
          'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
          'io.modelcontextprotocol/clientInfo': { name: 'tool-instructions-spec', version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        }
      : {};
  const response = await endpoint.fetch(
    new Request(`${PUBLIC_URL}/mcp${query}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: meta } }),
    }),
  );
  return { status: response.status, envelope: await readEnvelope(response) };
}

async function listed(endpoint: DeskMcpEndpoint, token: string, era: Era, query = EVERY_SET): Promise<string[]> {
  const outcome = await rpc(endpoint, token, 'tools/list', {}, era, query);
  return ToolList.parse(outcome.envelope.result)
    .tools.map((entry) => entry.name)
    .sort();
}

async function instructionsOf(endpoint: DeskMcpEndpoint, token: string, query = EVERY_SET): Promise<string> {
  const outcome = await rpc(
    endpoint,
    token,
    'initialize',
    { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: 'spec', version: '1' } },
    'legacy',
    query,
  );
  return Initialize.parse(outcome.envelope.result).instructions;
}

function namedIn(instructions: string): string[] {
  return EVERY_TOOL.filter((name) => new RegExp(`\\b${name}\\b`).test(instructions)).sort();
}

const unread = async (): Promise<never> => {
  throw new Error('the instructions spec reads no source');
};

type Desk = {
  open(profile: Profile): DeskMcpEndpoint;
  admin: string;
  member: string;
  adminScopedToMember: string;
};

async function withDesk(run: (desk: Desk) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  const opened: DeskMcpEndpoint[] = [];
  try {
    const auth = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const tickets = { ...auth, events: createTicketEvents({ onListenerError: () => undefined }) };
    const surface: AttachmentSurface = {
      deps: {
        db: auth.db,
        clock: auth.clock,
        ids: auth.ids,
        store: createFakeAttachmentStore(),
        limits: { maxBytes: 1_048_576, perTicket: 5 },
        redact,
      },
      gate: createBufferGate(2),
    };
    const open: Desk['open'] = (profile) => {
      const endpoint = createDeskMcpEndpoint({
        auth,
        tickets,
        version: 'test',
        redact,
        sourceKinds: auth.sourceKinds,
        ...(profile.groups
          ? {
              attachments: surface,
              telemetry: { fetch: unread },
            }
          : {}),
        log: silentLog,
        projectAccess: everyProject,
      });
      opened.push(endpoint);
      return endpoint;
    };
    const adminId = await insertUser(auth, { login: 'alice', role: 'admin' });
    await run({
      open,
      admin: await mintTokenFor(auth, adminId),
      member: await mintTokenFor(auth, await insertUser(auth, { login: 'bob', role: 'member' })),
      adminScopedToMember: await mintTokenFor(auth, adminId, { scope: 'member' }),
    });
  } finally {
    await Promise.all(opened.map((endpoint) => endpoint.close()));
    await scope.dispose();
    await database.dispose();
  }
}

describe('the initialize instructions follow what the tool list registers', () => {
  test.concurrent.each(PROFILES)('$name: the instructions name a tool only where it is listed', async (profile) => {
    await withDesk(async (desk) => {
      const endpoint = desk.open(profile);

      for (const token of [desk.admin, desk.member, desk.adminScopedToMember]) {
        const names = await listed(endpoint, token, 'legacy');
        const mentioned = namedIn(await instructionsOf(endpoint, token));

        const advertised = GROUP_MARKERS.filter(
          (name) => names.includes(name) && (name !== 'add_attachment' || profile.groups),
        );

        expect(mentioned.filter((name) => !names.includes(name))).toEqual([]);
        expect(GROUP_MARKERS.filter((name) => mentioned.includes(name))).toEqual(advertised);
      }
    });
  });

  test.concurrent.each(PROFILES)(
    '$name: an admin is offered the admin tools and a member, or an admin token scoped to member, is not',
    async (profile) => {
      await withDesk(async (desk) => {
        const endpoint = desk.open(profile);

        for (const era of ['legacy', 'modern'] as const) {
          const admin = await listed(endpoint, desk.admin, era);
          const member = await listed(endpoint, desk.member, era);
          const scoped = await listed(endpoint, desk.adminScopedToMember, era);

          expect(
            admin.filter((name) => !member.includes(name)),
            era,
          ).toEqual([...ADMIN_TOOLS].sort());
          expect(
            member.filter((name) => !admin.includes(name)),
            era,
          ).toEqual([]);
          expect(scoped, era).toEqual(member);
        }
        expect(await instructionsOf(endpoint, desk.adminScopedToMember)).toBe(
          await instructionsOf(endpoint, desk.member),
        );
      });
    },
  );

  test.concurrent.each(PROFILES)(
    '$name: an admin tool that is not listed is refused as an unknown tool, to a member and to a scoped admin',
    async (profile) => {
      await withDesk(async (desk) => {
        const endpoint = desk.open(profile);
        const admin = await listed(endpoint, desk.admin, 'legacy');

        for (const era of ['legacy', 'modern'] as const) {
          for (const token of [desk.member, desk.adminScopedToMember]) {
            for (const name of ADMIN_TOOLS) {
              const outcome = await rpc(endpoint, token, 'tools/call', { name, arguments: {} }, era);
              expect(outcome.status, `${era} ${name}`).toBe(200);
              expect(outcome.envelope.error?.code, `${era} ${name}`).toBe(-32602);
            }
          }
          for (const name of ADMIN_TOOLS.filter((entry) => !admin.includes(entry))) {
            const outcome = await rpc(endpoint, desk.admin, 'tools/call', { name, arguments: {} }, era);
            expect(outcome.envelope.error?.code, `${era} ${name} for an admin`).toBe(-32602);
          }
        }
      });
    },
  );
});

describe('the tool sets', () => {
  test.concurrent(
    'every tool is in exactly one set, no set is empty and the sets are the whole list',
    async ({ expect }) => {
      await withDesk(async (desk) => {
        const endpoint = desk.open(EVERY_GROUP);
        const whole = await listed(endpoint, desk.admin, 'legacy', EVERY_SET);
        const perSet = await Promise.all(
          TOOLSETS.map((toolset) => listed(endpoint, desk.admin, 'legacy', `?toolsets=${toolset}`)),
        );

        expect(Object.keys(TOOLSET_OF).sort()).toEqual([...EVERY_TOOL].sort());
        expect(whole).toEqual([...EVERY_TOOL].sort());
        expect(perSet.flat().sort()).toEqual(whole);
        expect(TOOLSETS.filter((_toolset, index) => perSet[index]?.length === 0)).toEqual([]);
        for (const [index, toolset] of TOOLSETS.entries()) {
          const wrong = (perSet[index] ?? []).filter((name) => Reflect.get(TOOLSET_OF, name) !== toolset);
          expect(wrong, toolset).toEqual([]);
        }
      });
    },
  );

  test.concurrent('the default list is the sets core, errors and attachments', async ({ expect }) => {
    await withDesk(async (desk) => {
      const endpoint = desk.open(EVERY_GROUP);
      for (const token of [desk.admin, desk.member]) {
        expect(await listed(endpoint, token, 'modern', '')).toEqual(
          await listed(endpoint, token, 'modern', '?toolsets=core,errors,attachments'),
        );
      }
      const usual = await listed(endpoint, desk.member, 'legacy', '');
      expect(usual).toEqual(
        expect.arrayContaining([
          'get_implementation_brief',
          'get_error',
          'get_evidence',
          'add_comment',
          'update_ticket_status',
          'link_pr',
          'get_attachment',
        ]),
      );
      expect(usual).not.toContain('create_ticket');
    });
  });

  test.concurrent.each(PROFILES)(
    '$name: the instructions name only tools the list holds, for each role and each selection',
    async (profile) => {
      await withDesk(async (desk) => {
        const endpoint = desk.open(profile);

        for (const query of SELECTIONS) {
          for (const [role, token] of Object.entries({ admin: desk.admin, member: desk.member })) {
            const names = await listed(endpoint, token, 'legacy', query);
            const instructions = await instructionsOf(endpoint, token, query);
            const where = `${role} ${query}`;

            expect(
              namedIn(instructions).filter((name) => !names.includes(name)),
              where,
            ).toEqual([]);
            expect(instructions, where).toContain('add toolsets=all to its query for every tool');
            expect(instructions.includes('This connection is read-only'), where).toBe(query.includes('read_only=true'));
          }
        }
      });
    },
  );

  test.concurrent('the instructions of the default list say where to read errors and tickets', async ({ expect }) => {
    await withDesk(async (desk) => {
      const instructions = await instructionsOf(desk.open(EVERY_GROUP), desk.member, '');

      expect(namedIn(instructions)).toEqual(
        expect.arrayContaining(['search_errors', 'get_error', 'search_tickets', 'link_pr', 'list_statuses']),
      );
      expect(namedIn(instructions)).not.toContain('query_logs');
    });
  });
});

describe('the tool annotations', () => {
  test.concurrent(
    'every tool states whether it reads, removes data and leaves the desk, and every write whether a repeat is safe',
    async () => {
      await withDesk(async (desk) => {
        const endpoint = desk.open(EVERY_GROUP);
        const outcome = await rpc(endpoint, desk.admin, 'tools/list', {}, 'legacy');
        const tools = AnnotatedToolList.parse(outcome.envelope.result).tools;
        const names = (keep: (entry: (typeof tools)[number]) => boolean) =>
          tools
            .filter(keep)
            .map((entry) => entry.name)
            .sort();

        expect(names(() => true)).toEqual([...EVERY_TOOL].sort());
        expect(names((entry) => !entry.annotations.readOnlyHint && entry.annotations.idempotentHint == null)).toEqual(
          [],
        );
        expect(names((entry) => entry.annotations.destructiveHint)).toEqual(DESTRUCTIVE_TOOLS);
        expect(names((entry) => entry.annotations.openWorldHint)).toEqual(OPEN_WORLD_TOOLS);
        expect(tools.find((entry) => entry.name === 'retriage')?.annotations.idempotentHint).toBe(false);
      });
    },
  );
});
