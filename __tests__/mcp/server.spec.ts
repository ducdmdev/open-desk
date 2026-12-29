import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { pullEvidence } from '@desk/database/schemas/pull-evidence.ts';
import { ticketSourceEnum, tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { type AuthDeps, revokeToken, updateUser, verifyToken } from '@desk/domain/auth.ts';
import { ingestEvents } from '@desk/domain/ingest.ts';
import { upsertLesson } from '@desk/domain/lessons.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import {
  createTicketEvents,
  GITHUB_MIRROR_ACTOR,
  type IssueBodySearch,
  type StatusChangedEvent,
  SYSTEM_JOB_ACTOR,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import { recordFixes } from '@desk/domain/ticket-fixes.ts';
import { TICKET_TITLE } from '@desk/domain/ticket-templates.ts';
import { addComment, addLink, createTicket, getTicketHistory, updateFields } from '@desk/domain/tickets.ts';
import type { TriageJob, TriageQueue } from '@desk/domain/triage-queue.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import type { RateLimitPolicy } from '@desk/http/rate-limit.ts';
import { ATTACHMENT_MCP_TOOL_NAMES } from '@desk/mcp/attachment-tools.ts';
import { createDeskMcpEndpoint, DESK_MCP_SERVER_NAME } from '@desk/mcp/server.ts';
import { DESK_MCP_TOOL_NAMES } from '@desk/mcp/tools.ts';
import { WORK_MCP_TOOL_NAMES } from '@desk/mcp/work-tools.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { backendLogEvent } from '@tests/fixtures/error-events.ts';
import { CALL_EVENT, type LoggedLine, recordingLog, silentLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import {
  clockAt,
  createTestDatabase,
  insertErrorSource,
  insertUser,
  mintTokenFor,
  resolveAuthDeps,
} from '@tests/foundation.ts';
import { REMOVED_MCP_TOOLS } from '@tests/mcp/removed-tools.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'https://desk.example.test';
const PUBLIC_HOST = 'desk.example.test';
const LEGACY_VERSION = '2025-06-18';
const MODERN_VERSION = '2026-07-28';
const ACCEPT = 'application/json, text/event-stream';

const EXPECTED_TOOLS = [
  'add_attachment',
  'add_comment',
  'add_ticket_relation',
  'ask_person',
  'create_ignore_rule',
  'create_project',
  'create_ticket',
  'delete_ignore_rule',
  'delete_workflow_status',
  'edit_comment',
  'get_attachment',
  'get_error',
  'get_error_source_status',
  'get_evidence',
  'get_implementation_brief',
  'get_ticket',
  'get_ticket_history',
  'get_work_context',
  'group_ticket',
  'lessons_stats',
  'link_pr',
  'link_ticket',
  'list_activity',
  'list_assignable_users',
  'list_attachments',
  'list_error_sources',
  'list_ignore_rules',
  'list_occurrences',
  'list_people',
  'list_projects',
  'list_release_environments',
  'list_release_tracking_rules',
  'list_statuses',
  'list_ticket_templates',
  'list_triage_runs',
  'move_matching_tickets',
  'mute_fingerprint',
  'my_queue',
  'remove_attachment',
  'remove_project',
  'remove_ticket_relation',
  'retriage',
  'search_errors',
  'search_tickets',
  'set_fix_required',
  'set_release_tracking_rules',
  'set_ticket_assignees',
  'set_workflow',
  'sync_issue_now',
  'triage_feedback',
  'ungroup_ticket',
  'update_project',
  'update_ticket_fields',
  'update_ticket_status',
  'whoami',
];

const ADMIN_ONLY_TOOLS = [
  'create_ignore_rule',
  'create_project',
  'delete_ignore_rule',
  'delete_workflow_status',
  'list_ignore_rules',
  'remove_project',
  'move_matching_tickets',
  'set_release_tracking_rules',
  'set_workflow',
  'sync_issue_now',
  'update_project',
];

const MEMBER_TOOLS = EXPECTED_TOOLS.filter((name) => !ADMIN_ONLY_TOOLS.includes(name));

type Era = 'legacy' | 'modern';

type RawInit = {
  method?: string;
  bearer?: string;
  headers?: Record<string, string>;
  withoutAccept?: boolean;
  body?: string;
};

type Harness = {
  deps: AuthDeps;
  ticketDeps: TicketDeps;
  events: StatusChangedEvent[];
  adminId: string;
  memberId: string;
  adminToken: string;
  memberToken: string;
  outsiderId: string;
  outsiderToken: string;
  logs: LoggedLine[];
  raw(init?: RawInit): Promise<Response>;
  rpc(bearer: string, method: string, params?: Record<string, unknown>, era?: Era): Promise<RpcOutcome>;
  tool(bearer: string, name: string, args?: Record<string, unknown>): Promise<ToolOutcome>;
};

type HarnessOptions = {
  rateLimit?: { perClient: RateLimitPolicy; perToken: RateLimitPolicy };
  triage?: TriageQueue;
  bodySearch?: IssueBodySearch;
};

const RpcEnvelope = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.number(), z.string(), z.null()]),
  result: z.record(z.string(), z.unknown()).nullish(),
  error: z.object({ code: z.number(), message: z.string() }).nullish(),
});

type RpcOutcome = { status: number; contentType: string | null; envelope: z.infer<typeof RpcEnvelope> };

const ToolResult = z.object({
  content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
  structuredContent: z.record(z.string(), z.unknown()).nullish(),
  isError: z.boolean().nullish(),
});

type ToolOutcome = { isError: boolean; data: Record<string, unknown>; text: string };

function metaFor(era: Era): Record<string, unknown> {
  if (era === 'legacy') return {};
  return {
    'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
    'io.modelcontextprotocol/clientInfo': { name: 'desk-spec', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
}

async function readEnvelope(response: Response): Promise<z.infer<typeof RpcEnvelope>> {
  const text = await response.text();
  const contentType = response.headers.get('content-type') ?? '';
  const json = contentType.startsWith('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length).trim())
        .at(-1)
    : text;
  return RpcEnvelope.parse(JSON.parse(json ?? 'null'));
}

async function withMcp(run: (harness: Harness) => Promise<void>, options: HarnessOptions = {}): Promise<void> {
  const database = await createTestDatabase('seeded', 'healthcare-de');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const deps = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const events: StatusChangedEvent[] = [];
    const ticketEvents = createTicketEvents({ onListenerError: () => undefined });
    ticketEvents.onStatusChanged((event) => {
      events.push(event);
    });
    const captured: { ticketDeps: TicketDeps | null } = { ticketDeps: null };
    const recorded = recordingLog();
    const app = createApp({
      login: UNUSED_LOGIN,
      ...deps,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: null,
      resolveSession: noSession,
      ticketEvents,
      ...(options.bodySearch === undefined ? {} : { bodySearch: options.bodySearch }),
      mcp: (ticketDeps) => {
        captured.ticketDeps = { ...ticketDeps, access: SYSTEM_ACCESS };
        return createDeskMcpEndpoint({
          auth: deps,
          tickets: ticketDeps,
          version: 'test',
          sourceKinds: SOURCE_KINDS,
          redact,
          log: recorded.log,
          ...(options.triage === undefined ? {} : { triage: options.triage }),
          projectAccess: everyProject,
        });
      },
      ...(options.rateLimit === undefined ? {} : { mcpRateLimit: options.rateLimit }),
      projectAccess: everyProject,
    });
    const adminId = await insertUser(deps, { login: 'alice', role: 'admin' });
    const memberId = await insertUser(deps, { login: 'bob', role: 'member', internalTeam: true });
    const adminToken = await mintTokenFor(deps, adminId);
    const memberToken = await mintTokenFor(deps, memberId);
    const outsiderId = await insertUser(deps, { login: 'carol', role: 'member' });
    const outsiderToken = await mintTokenFor(deps, outsiderId);
    const ticketDeps = captured.ticketDeps;
    if (ticketDeps === null) throw new Error('createApp did not build the MCP endpoint');

    const raw = async (init: RawInit = {}): Promise<Response> => {
      const headers = new Headers({ host: PUBLIC_HOST, accept: ACCEPT, ...init.headers });
      if (init.bearer !== undefined) headers.set('authorization', `Bearer ${init.bearer}`);
      if (init.withoutAccept === true) headers.delete('accept');
      if (init.body !== undefined && !headers.has('content-type')) headers.set('content-type', 'application/json');
      return app.request(`${PUBLIC_URL}/mcp?toolsets=all`, {
        method: init.method ?? 'POST',
        headers,
        ...(init.body === undefined ? {} : { body: init.body }),
      });
    };

    let nextId = 1;
    const rpc = async (
      bearer: string,
      method: string,
      params: Record<string, unknown> = {},
      era: Era = 'modern',
    ): Promise<RpcOutcome> => {
      const meta = metaFor(era);
      const headers: Record<string, string> =
        era === 'modern' ? { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': method } : {};
      const toolName = params.name;
      if (era === 'modern' && method === 'tools/call' && typeof toolName === 'string') headers['mcp-name'] = toolName;
      const body = { jsonrpc: '2.0', id: nextId++, method, params: { ...params, _meta: meta } };
      const response = await raw({ bearer, headers, body: JSON.stringify(body) });
      return {
        status: response.status,
        contentType: response.headers.get('content-type'),
        envelope: await readEnvelope(response),
      };
    };

    const tool = async (bearer: string, name: string, args: Record<string, unknown> = {}): Promise<ToolOutcome> => {
      const outcome = await rpc(bearer, 'tools/call', { name, arguments: args });
      expect(outcome.status).toBe(200);
      const result = ToolResult.parse(outcome.envelope.result);
      const text = result.content.map((item) => item.text).join('\n');
      return { isError: result.isError ?? false, data: result.structuredContent ?? {}, text };
    };

    await run({
      deps,
      ticketDeps,
      events,
      adminId,
      memberId,
      adminToken,
      memberToken,
      outsiderId,
      outsiderToken,
      logs: recorded.lines,
      raw,
      rpc,
      tool,
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function seedTicket(harness: Harness, title: string, extra: { environments?: string[] } = {}): Promise<string> {
  const created = await createTicket(harness.ticketDeps, {
    source: 'desk',
    fields: { title, summary: `${title} summary`, severity: 'S2', environments: extra.environments ?? ['dev'] },
    actor: SYSTEM_JOB_ACTOR,
  });
  if (created.status !== 'created') throw new Error(`seed ticket failed: ${created.status}`);
  return created.ticket.key;
}

async function seedFixes(harness: Harness, key: string, prNumbers: number[]): Promise<void> {
  const [row] = await harness.ticketDeps.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.key, key));
  if (row === undefined) throw new Error('seeded ticket not found');
  await recordFixes(harness.ticketDeps, {
    ticketId: row.id,
    repo: 'acme/shop',
    fixes: prNumbers.map((prNumber) => ({
      prNumber,
      mergeSha: String(prNumber).padStart(40, 'a'),
      mergedAt: null,
      source: 'pr_link' as const,
      backportOfPr: null,
    })),
    actor: SYSTEM_JOB_ACTOR,
  });
}

const ToolSchemas = z.object({
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
      inputSchema: z.object({ properties: z.record(z.string(), z.unknown()) }),
    }),
  ),
});

async function toolSchema(harness: Harness, name: string) {
  const outcome = await harness.rpc(harness.memberToken, 'tools/list', {});
  const tool = ToolSchemas.parse(outcome.envelope.result).tools.find((entry) => entry.name === name);
  if (tool === undefined) throw new Error(`tool ${name} is not listed`);
  return tool;
}

function acceptsNull(schema: unknown): boolean {
  return JSON.stringify(schema).includes('"type":"null"');
}

const ToolList = z.object({
  tools: z.array(
    z.object({
      name: z.string(),
      description: z.string().nonempty(),
      inputSchema: z.object({ type: z.literal('object'), additionalProperties: z.literal(false) }),
    }),
  ),
});

describe('MCP server over /mcp', () => {
  test.concurrent('initialize over the 2025 handshake names the desk server', async () => {
    await withMcp(async (harness) => {
      const outcome = await harness.rpc(
        harness.memberToken,
        'initialize',
        { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: 'spec', version: '1' } },
        'legacy',
      );
      expect(outcome.status).toBe(200);
      const result = z
        .object({ serverInfo: z.object({ name: z.string(), version: z.string() }), capabilities: z.object({}) })
        .parse(outcome.envelope.result);
      expect(result.serverInfo).toEqual({ name: DESK_MCP_SERVER_NAME, version: 'test' });
    });
  });

  test.concurrent(
    'tools/list returns the tools of the caller role: an admin sees the admin tools, a member and an outsider do not',
    async () => {
      await withMcp(async (harness) => {
        expect([...DESK_MCP_TOOL_NAMES, ...WORK_MCP_TOOL_NAMES, ...ATTACHMENT_MCP_TOOL_NAMES].sort()).toEqual(
          EXPECTED_TOOLS,
        );
        const expectations = [
          [harness.adminToken, EXPECTED_TOOLS],
          [harness.memberToken, MEMBER_TOOLS],
          [harness.outsiderToken, MEMBER_TOOLS],
        ] as const;
        for (const era of ['legacy', 'modern'] as const) {
          for (const [bearer, expected] of expectations) {
            const outcome = await harness.rpc(bearer, 'tools/list', {}, era);
            expect(outcome.status).toBe(200);
            const list = ToolList.parse(outcome.envelope.result);
            expect(list.tools.map((entry) => entry.name).sort()).toEqual(expected);
          }
        }
      });
    },
  );

  test.concurrent('the arguments that stand for the yes of a person say that they have to be asked first', async () => {
    await withMcp(async (harness) => {
      const outcome = await harness.rpc(harness.adminToken, 'tools/list', {});
      const tools = ToolSchemas.parse(outcome.envelope.result).tools;
      const listed = (name: string) => tools.find((entry) => entry.name === name);
      const yes = z.object({ description: z.string() });
      const rules = listed('set_release_tracking_rules');
      const update = listed('update_project');

      const closing = yes.parse(rules?.inputSchema.properties.closeTickets).description;
      const weaker = yes.parse(update?.inputSchema.properties.weakenPrivacy).description;

      expect(closing).toContain(
        "the person's yes first, as nothing reopens them: ask them, then send closeTickets: true",
      );
      expect(weaker).toContain("the person's yes first: ask them, then send weakenPrivacy: true");
      expect(rules?.description).toContain('ask the person, then send closeTickets: true');
      expect(update?.description).toContain('ask the person, then send weakenPrivacy: true');
      expect(Object.keys(listed('create_project')?.inputSchema.properties ?? {})).not.toContain('weakenPrivacy');
    });
  });

  test.concurrent(
    'the texts say when a take back is refused and that a rule of the desk holds everywhere',
    async () => {
      await withMcp(async (harness) => {
        const outcome = await harness.rpc(harness.adminToken, 'tools/list', {});
        const tools = ToolSchemas.parse(outcome.envelope.result).tools;
        const listed = (name: string) => tools.find((entry) => entry.name === name);
        const move = listed('update_ticket_status');

        const takeBack = z.object({ description: z.string() }).parse(move?.inputSchema.properties.takeBack).description;

        expect(takeBack).toContain('else refused');
        expect(move?.description).toContain('nothing_to_take_back');
        expect(listed('delete_ignore_rule')?.description).toContain('every project');
      });
    },
  );

  test.concurrent('every tool description of every role is at most 250 characters', async () => {
    await withMcp(async (harness) => {
      const Described = z.object({ tools: z.array(z.object({ name: z.string(), description: z.string() })) });
      for (const bearer of [harness.adminToken, harness.memberToken]) {
        const outcome = await harness.rpc(bearer, 'tools/list', {});
        const tooLong = Described.parse(outcome.envelope.result)
          .tools.filter((entry) => entry.description.length > 250)
          .map((entry) => [entry.name, entry.description.length]);
        expect(tooLong).toEqual([]);
      }
    });
  });

  test.concurrent(
    'a hidden admin tool is not callable by a member: it is refused as an unknown tool and changes nothing',
    async () => {
      await withMcp(async (harness) => {
        const key = await seedTicket(harness, 'Hidden tool target');
        const before = await harness.ticketDeps.db.select().from(workflowStatuses);
        const calls: [string, Record<string, unknown>][] = [
          ['set_workflow', { revision: 'x', statuses: [], transitions: [] }],
          ['delete_workflow_status', { key: 'backlog', revision: 'x' }],
          ['set_release_tracking_rules', { revision: 'x', rules: [] }],
          ['create_project', { key: 'SHOP', name: 'shop' }],
          ['update_project', { key: 'DESK', revision: 1, name: 'other' }],
          ['remove_project', { key: 'DESK', revision: 1 }],
          ['move_matching_tickets', { project: 'DESK' }],
          ['sync_issue_now', { key }],
          ['list_ignore_rules', {}],
          ['create_ignore_rule', { project: 'DESK', field: 'service', pattern: 'x', reason: 'y' }],
          ['delete_ignore_rule', { id: 'x' }],
        ];

        for (const era of ['legacy', 'modern'] as const) {
          for (const [name, args] of calls) {
            const outcome = await harness.rpc(harness.memberToken, 'tools/call', { name, arguments: args }, era);
            expect(outcome.envelope.error?.code, `${era} ${name}`).toBe(-32602);
            expect(outcome.envelope.result ?? null, `${era} ${name}`).toBeNull();
          }
        }

        expect(await harness.ticketDeps.db.select().from(workflowStatuses)).toEqual(before);
      });
    },
  );

  test.concurrent('an admin still calls the admin tools', async () => {
    await withMcp(async (harness) => {
      const listed = await harness.tool(harness.adminToken, 'list_statuses', {});
      const revision = z.object({ revision: z.string() }).parse(listed.data).revision;

      const stale = await harness.tool(harness.adminToken, 'delete_workflow_status', {
        key: 'backlog',
        revision: `${revision}-stale`,
      });
      const rules = await harness.tool(harness.adminToken, 'list_release_tracking_rules', {});
      const staleRules = await harness.tool(harness.adminToken, 'set_release_tracking_rules', {
        revision: `${z.object({ revision: z.string() }).parse(rules.data).revision}-stale`,
        rules: [],
      });
      const sync = await harness.tool(harness.adminToken, 'sync_issue_now', { key: 'DESK-9999' });

      expect(stale).toMatchObject({ isError: true, data: { error: 'workflow_changed' } });
      expect(staleRules).toMatchObject({ isError: true, data: { error: 'rules_changed' } });
      expect(sync).toMatchObject({ isError: true, data: { error: 'github_disabled' } });
    });
  });

  test.concurrent(
    'the instructions promise a record for changes to tickets and for nothing else',
    async ({ expect }) => {
      await withMcp(async (harness) => {
        const initialized = await harness.rpc(
          harness.adminToken,
          'initialize',
          { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: 'spec', version: '1' } },
          'legacy',
        );
        const { instructions } = z.object({ instructions: z.string() }).parse(initialized.envelope.result);

        expect(instructions).toContain('Changes to tickets are recorded under your name, with via: mcp.');
        expect(instructions).not.toContain('Every change');
      });
    },
  );

  test.concurrent('the instructions name an admin tool only to a caller who is offered it', async () => {
    await withMcp(async (harness) => {
      const instructionsFor = async (bearer: string) => {
        const initialized = await harness.rpc(
          bearer,
          'initialize',
          { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: 'spec', version: '1' } },
          'legacy',
        );
        return z.object({ instructions: z.string() }).parse(initialized.envelope.result).instructions;
      };
      const admin = await instructionsFor(harness.adminToken);
      const member = await instructionsFor(harness.memberToken);
      const outsider = await instructionsFor(harness.outsiderToken);

      expect(ADMIN_ONLY_TOOLS.filter((name) => !admin.includes(name))).toEqual([]);
      expect(ADMIN_ONLY_TOOLS.filter((name) => member.includes(name))).toEqual([]);
      expect(ADMIN_ONLY_TOOLS.filter((name) => outsider.includes(name))).toEqual([]);
      expect(member).not.toMatch(/\badmin\b/i);
      expect(member).toContain('list_statuses shows the workflow with its revision');
      expect(member).toContain('list_projects');
    });
  });

  test.concurrent('triage_feedback refuses a note with patient data and records a clean verdict', async () => {
    await withMcp(async (harness) => {
      const { db, clock, ids } = harness.ticketDeps;
      const made = await createTicket(harness.ticketDeps, {
        source: 'desk',
        fields: { title: 'Closed with a fix' },
        actor: SYSTEM_JOB_ACTOR,
      });
      if (made.status !== 'created') throw new Error(`createTicket: ${made.status}`);
      const { key } = made.ticket;
      await upsertLesson(
        { db, clock, ids, access: SYSTEM_ACCESS },
        {
          ticketId: made.ticket.id,
          closedAt: clock.nowDate(),
          triageRunId: null,
          prediction: {
            fingerprintRef: 'ed-aaaaaaaaaaaaaaaa',
            service: 'shop-backend',
            operation: 'flow.stock-get',
            errorCode: 'STOCK-GET_NOT_FOUND',
            exceptionType: null,
            component: null,
            framePaths: ['apps/backend/flows/stock-get.ts'],
            predictedArea: 'backend',
            predictedSeverity: 'S2',
            predictedConfidence: 'high',
          },
          fix: { prNumber: 78, prTitle: null, mergedSha: null, paths: ['apps/backend/flows/stock-get.ts'] },
        },
      );

      const refused = await harness.tool(harness.memberToken, 'triage_feedback', {
        key,
        verdict: 'wrong',
        note: 'fails for Erika Mustermann born 12.04.1980',
      });
      expect(refused.isError).toBe(true);
      expect(refused.data).toMatchObject({ error: 'text_refused' });
      expect(refused.text).not.toContain('Erika');

      const recorded = await harness.tool(harness.memberToken, 'triage_feedback', { key, verdict: 'wrong' });
      expect(recorded.data).toEqual({ ticketKey: key, verdict: 'missed', computedVerdict: 'confirmed' });

      const stats = await harness.tool(harness.memberToken, 'lessons_stats', {});
      expect(stats.data).toMatchObject({ overall: { total: 1, missed: 1, confirmed: 0, accuracy: 0 } });

      for (const other of ['DESK-999', 'ed-0000000000000000']) {
        const missing = await harness.tool(harness.memberToken, 'triage_feedback', { key: other, verdict: 'correct' });
        expect(missing.data, other).toMatchObject({ error: 'lesson_not_found' });
      }
    });
  });

  test.concurrent('modern requests are answered as a single JSON body', async () => {
    await withMcp(async (harness) => {
      const outcome = await harness.rpc(harness.memberToken, 'tools/call', { name: 'whoami', arguments: {} });
      expect(outcome.status).toBe(200);
      expect(outcome.contentType).toMatch(/^application\/json/);
    });
  });

  test.concurrent('whoami reports the token owner and the role it carries', async () => {
    await withMcp(async (harness) => {
      const member = await harness.tool(harness.memberToken, 'whoami');
      expect(member.isError).toBe(false);
      expect(member.data).toMatchObject({ userId: harness.memberId, handle: 'bob', role: 'member', via: 'mcp' });
      expect(z.iso.datetime({ offset: true }).safeParse(member.data.tokenExpiresAt).success).toBe(true);
      const admin = await harness.tool(harness.adminToken, 'whoami');
      expect(admin.data).toMatchObject({ handle: 'alice', role: 'admin' });
      const scopedDown = await mintTokenFor(harness.deps, harness.adminId, { scope: 'member' });
      const capped = await harness.tool(scopedDown, 'whoami');
      expect(capped.data).toMatchObject({ handle: 'alice', role: 'member' });
    });
  });

  test.concurrent('list_statuses returns the workflow statuses and transitions', async () => {
    await withMcp(async (harness) => {
      const result = await harness.tool(harness.memberToken, 'list_statuses');
      const parsed = z
        .object({
          statuses: z.array(
            z.object({
              key: z.string(),
              name: z.string(),
              category: z.string(),
              lifecycleRole: z.string().nullable(),
            }),
          ),
          transitions: z.array(z.object({ from: z.string(), to: z.string() })),
        })
        .parse(result.data);
      expect(parsed.statuses.map((status) => status.key)).toEqual([
        'backlog',
        'ready',
        'in-progress',
        'in-review',
        'fix-merged',
        'ready-on-dev',
        'ready-on-staging',
        'closed',
        'archived',
      ]);
      expect(parsed.transitions).toContainEqual(expect.objectContaining({ from: 'backlog', to: 'ready' }));
      expect(parsed.transitions).toContainEqual(expect.objectContaining({ from: 'in-progress', to: 'in-review' }));
      expect(
        parsed.statuses
          .filter((status) => status.lifecycleRole !== null)
          .map((status) => [status.key, status.lifecycleRole]),
      ).toEqual([
        ['in-review', 'in_review'],
        ['fix-merged', 'fix_merged'],
        ['ready-on-dev', 'deployed'],
        ['ready-on-staging', 'deployed'],
      ]);
    });
  });

  test.concurrent('list_release_environments names the project of each environment and takes one project', async () => {
    await withMcp(async (harness) => {
      await insertProjects(harness.deps, [{ key: 'KIOSK', name: 'kiosk', isDefault: false, repos: [] }]);
      const read = async (args: Record<string, unknown> = {}) =>
        harness.tool(harness.memberToken, 'list_release_environments', args);
      const listed = z.object({
        environments: z.array(z.object({ project: z.string(), key: z.string(), statusKey: z.string().nullable() })),
      });
      const rows = async (args: Record<string, unknown> = {}) =>
        listed
          .parse((await read(args)).data)
          .environments.map((environment) => [environment.project, environment.key, environment.statusKey]);
      const desk = [
        ['DESK', 'dev', 'ready-on-dev'],
        ['DESK', 'staging', 'ready-on-staging'],
        ['DESK', 'production', null],
      ];

      expect(await rows()).toEqual(desk);
      expect(await rows({ project: 'DESK' })).toEqual(desk);
      expect(await rows({ project: 'KIOSK' })).toEqual([]);
      expect(await read({ project: 'NOPE' })).toMatchObject({ isError: true, data: { error: 'unknown_project' } });
    });
  });

  test.concurrent('list_release_environments returns the environments in rollout order', async () => {
    await withMcp(async (harness) => {
      const result = await harness.tool(harness.memberToken, 'list_release_environments');

      expect(result.isError).toBe(false);
      expect(result.data).toEqual({
        environments: [
          expect.objectContaining({ key: 'dev', position: 0, isClosing: false }),
          expect.objectContaining({ key: 'staging', position: 1, isClosing: false }),
          expect.objectContaining({
            key: 'production',
            position: 2,
            isClosing: true,
            enabled: false,
            versionUrl: null,
            versionField: 'appVersion',
            repo: '',
            graceMs: 600_000,
            pollIntervalMs: 300_000,
            lastPolledAt: null,
            lastPollError: null,
            lastVersion: null,
          }),
        ],
      });
    });
  });

  test.concurrent('search_tickets filters by text, status and environment', async () => {
    await withMcp(async (harness) => {
      const login = await seedTicket(harness, 'Login button crashes', { environments: ['staging'] });
      await seedTicket(harness, 'Invoice export slow', { environments: ['dev'] });
      const Search = z.object({
        tickets: z.array(z.object({ key: z.string(), title: z.string(), status: z.object({ key: z.string() }) })),
        total: z.number(),
      });

      const byText = Search.parse((await harness.tool(harness.memberToken, 'search_tickets', { text: 'login' })).data);
      expect(byText.tickets.map((ticket) => ticket.key)).toEqual([login]);

      const byEnv = Search.parse(
        (await harness.tool(harness.memberToken, 'search_tickets', { environment: 'staging' })).data,
      );
      expect(byEnv.tickets.map((ticket) => ticket.key)).toEqual([login]);

      const byStatus = Search.parse(
        (await harness.tool(harness.memberToken, 'search_tickets', { status: ['backlog'], limit: 1 })).data,
      );
      expect(byStatus.total).toBe(2);
      expect(byStatus.tickets).toHaveLength(1);

      const closed = Search.parse(
        (await harness.tool(harness.memberToken, 'search_tickets', { status: ['closed'] })).data,
      );
      expect(closed.tickets).toEqual([]);
    });
  });

  test.concurrent(
    'search_tickets advertises the source and repo filters, the source taken from the database enum',
    async () => {
      await withMcp(async (harness) => {
        const outcome = await harness.rpc(harness.memberToken, 'tools/list', {});
        const list = z
          .object({
            tools: z.array(
              z.object({
                name: z.string(),
                inputSchema: z.object({
                  properties: z.record(z.string(), z.unknown()),
                }),
              }),
            ),
          })
          .parse(outcome.envelope.result);
        const search = list.tools.find((entry) => entry.name === 'search_tickets');
        const SourceProperty = z.object({ anyOf: z.array(z.object({ enum: z.array(z.string()).nullish() })) });

        const source = SourceProperty.parse(search?.inputSchema.properties.source);

        expect(source.anyOf.flatMap((branch) => branch.enum ?? [])).toEqual([...ticketSourceEnum.enumValues]);
        expect(Object.keys(search?.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(['repo', 'project']));
      });
    },
  );

  test.concurrent(
    'create_ticket tells a client how to write the title, in its description and its title field',
    async () => {
      await withMcp(async (harness) => {
        const outcome = await harness.rpc(harness.memberToken, 'tools/list', {});
        const list = z
          .object({
            tools: z.array(
              z.object({
                name: z.string(),
                description: z.string(),
                inputSchema: z.object({ properties: z.record(z.string(), z.unknown()) }),
              }),
            ),
          })
          .parse(outcome.envelope.result);
        const create = list.tools.find((entry) => entry.name === 'create_ticket');
        const title = z.object({ description: z.string() }).parse(create?.inputSchema.properties.title);

        expect(title.description).toContain(TICKET_TITLE.help);
        expect(create?.description).toContain('lower case except the first word');
        expect(create?.description).toContain('proper_noun');
      });
    },
  );

  test.concurrent(
    'the create_ticket description names its refusals, says the ticket is desk-only and that patient data fails the gate, and the schema has no repo',
    async () => {
      await withMcp(async (harness) => {
        const create = await toolSchema(harness, 'create_ticket');
        const title = z.object({ description: z.string() }).parse(create.inputSchema.properties.title);
        const refusals = [
          'template_section_missing',
          'template_section_unknown',
          'unknown_project',
          'assignee_invalid',
          'no_initial_status',
          'text_refused',
        ];

        expect(refusals.filter((code) => !create.description.includes(code))).toEqual([]);
        expect(create.description).toContain('no patient data');
        expect(create.description).toContain('desk-only ticket');
        expect(create.description).not.toContain('Every text must contain no patient data');
        expect(create.description).not.toMatch(/publish|publication|GitHub issue|shop-desk/);
        expect(title.description).not.toContain('GitHub');
        expect(Object.keys(create.inputSchema.properties)).not.toContain('repo');
        expect(Object.keys(create.inputSchema.properties)).toEqual(
          expect.arrayContaining(['type', 'title', 'assignees', 'labels', 'project']),
        );
      });
    },
  );

  test.concurrent(
    'the tools that wrote to GitHub issues are not listed and the server instructions name none of them',
    async () => {
      await withMcp(async (harness) => {
        const instructionsOf = async (bearer: string) => {
          const initialized = await harness.rpc(
            bearer,
            'initialize',
            { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: 'spec', version: '1' } },
            'legacy',
          );
          return z.object({ instructions: z.string() }).parse(initialized.envelope.result).instructions;
        };
        const admin = await instructionsOf(harness.adminToken);
        const member = await instructionsOf(harness.memberToken);

        for (const era of ['legacy', 'modern'] as const) {
          for (const [bearer, offered] of [
            [harness.adminToken, ['sync_issue_now', 'list_triage_runs', 'create_ticket']],
            [harness.memberToken, ['list_triage_runs', 'create_ticket']],
          ] as const) {
            const outcome = await harness.rpc(bearer, 'tools/list', {}, era);
            const names = ToolList.parse(outcome.envelope.result).tools.map((entry) => entry.name);
            for (const name of REMOVED_MCP_TOOLS) expect(names, `${era} ${name}`).not.toContain(name);
            expect(names).toEqual(expect.arrayContaining([...offered]));
          }
        }
        for (const instructions of [admin, member]) {
          for (const name of REMOVED_MCP_TOOLS) expect(instructions, name).not.toContain(name);
          expect(instructions).toContain('writes nothing to GitHub issues');
        }
        expect(admin).toContain('sync_issue_now');
        expect(member).not.toContain('sync_issue_now');
      });
    },
  );

  test.concurrent(
    'web-13 residual: list_ticket_templates on a desk without GitHub routing does not say the title becomes a GitHub issue title',
    async () => {
      await withMcp(async (harness) => {
        const listed = await harness.tool(harness.memberToken, 'list_ticket_templates', {});

        expect(listed.data).toMatchObject({ title: { help: TICKET_TITLE.help }, repositories: null });
        expect(JSON.stringify(listed.data)).not.toContain('title of the GitHub issue');
        expect(TICKET_TITLE.help).not.toContain('GitHub');
      });
    },
  );

  test.concurrent(
    'search_tickets filters by source and repository and rows carry both with the GitHub labels',
    async () => {
      await withMcp(async (harness) => {
        const desk = await seedTicket(harness, 'Filed by hand');
        const created = await createTicket(harness.ticketDeps, {
          source: 'github',
          fields: { title: 'Kiosk idle screen' },
          actor: GITHUB_MIRROR_ACTOR,
          github: {
            repo: 'acme/kiosk',
            issueNumber: 88,
            issueUrl: 'https://github.com/acme/kiosk/issues/88',
            labels: ['bug'],
            updatedAt: harness.ticketDeps.clock.nowDate(),
          },
        });
        if (created.status !== 'created') throw new Error(created.status);
        const Search = z.object({
          tickets: z.array(
            z.object({
              key: z.string(),
              source: z.enum(['error', 'github', 'desk']),
              githubRepo: z.string().nullish(),
              githubLabels: z.array(z.string()),
            }),
          ),
          total: z.number(),
        });
        const search = async (args: Record<string, unknown>) =>
          Search.parse(
            (await harness.tool(harness.memberToken, 'search_tickets', { sort: 'key', direction: 'asc', ...args }))
              .data,
          );

        const all = await search({});
        const mirrored = await search({ source: 'github' });
        const byRepo = await search({ repo: 'Acme/Kiosk' });
        const noError = await search({ source: 'error' });
        const badSource = await harness.tool(harness.memberToken, 'search_tickets', { source: 'jira' });
        const badRepo = await harness.tool(harness.memberToken, 'search_tickets', { repo: 'kiosk' });

        expect(all.tickets).toEqual([
          { key: desk, source: 'desk', githubLabels: [] },
          { key: created.ticket.key, source: 'github', githubRepo: 'acme/kiosk', githubLabels: ['bug'] },
        ]);
        expect(mirrored.tickets.map((row) => row.key)).toEqual([created.ticket.key]);
        expect(byRepo.tickets.map((row) => row.key)).toEqual([created.ticket.key]);
        expect(noError).toEqual({ tickets: [], total: 0 });
        expect([badSource.isError, badRepo.isError]).toEqual([true, true]);
      });
    },
  );

  test.concurrent(
    'search_tickets takes a project key and its rows carry the project for a reader who sees no GitHub details',
    async () => {
      await withMcp(async (harness) => {
        const older = await seedTicket(harness, 'Filed in the default project');
        await insertProjects(harness.ticketDeps);
        const mirrored = await createTicket(harness.ticketDeps, {
          source: 'github',
          fields: { title: 'Kiosk idle screen' },
          actor: GITHUB_MIRROR_ACTOR,
          github: {
            repo: 'acme/kiosk',
            issueNumber: 88,
            issueUrl: 'https://github.com/acme/kiosk/issues/88',
            labels: [],
            updatedAt: harness.ticketDeps.clock.nowDate(),
          },
        });
        if (mirrored.status !== 'created') throw new Error(mirrored.status);
        const Search = z.object({
          tickets: z.array(
            z.object({
              key: z.string(),
              githubIssueUrl: z.string().nullish(),
              project: z.object({ key: z.string(), name: z.string() }),
            }),
          ),
          total: z.number(),
        });
        const search = async (bearer: string, args: Record<string, unknown>) =>
          Search.parse((await harness.tool(bearer, 'search_tickets', args)).data);

        const kiosk = await search(harness.outsiderToken, { project: 'KIOSK' });
        const teamKiosk = await search(harness.memberToken, { project: 'KIOSK' });
        const main = await search(harness.memberToken, { project: 'DESK' });
        const unknown = await harness.tool(harness.memberToken, 'search_tickets', { project: 'NOPE' });
        const empty = await harness.tool(harness.memberToken, 'search_tickets', { project: '' });

        const project = { key: 'KIOSK', name: 'kiosk' };
        expect(kiosk).toEqual({ tickets: [{ key: mirrored.ticket.key, project }], total: 1 });
        expect(teamKiosk.tickets).toEqual([
          { key: mirrored.ticket.key, githubIssueUrl: 'https://github.com/acme/kiosk/issues/88', project },
        ]);
        expect(main.tickets).toEqual([{ key: older, project: { key: 'DESK', name: 'Default' } }]);
        expect(unknown).toMatchObject({
          isError: true,
          data: { error: 'unknown_project', keys: ['SHOP', 'DESK', 'KIOSK'] },
        });
        expect(empty.isError).toBe(true);
      });
    },
  );

  test.concurrent(
    'search_tickets rows carry the CI and review of the newest open pull request, and get_ticket the evidence of each',
    async () => {
      await withMcp(async (harness) => {
        const key = await seedTicket(harness, 'Has a pull request');
        const bare = await seedTicket(harness, 'Has none');
        const url = 'https://github.com/acme/shop/pull/55';
        await harness.tool(harness.memberToken, 'link_pr', { key, url, state: 'open' });
        const now = harness.ticketDeps.clock.nowDate();
        await harness.deps.db.insert(pullEvidence).values({
          id: harness.deps.ids.generate(),
          repo: 'acme/shop',
          number: 55,
          url,
          state: 'open',
          headSha: 'd'.repeat(40),
          ciVerdict: 'pending',
          ciPassed: 3,
          ciFailed: 0,
          ciPending: 2,
          ciFetchedAt: now,
          reviewDecision: 'none',
          reviewApprovals: 0,
          reviewChangesRequested: 0,
          reviewFetchedAt: now,
          createdAt: now,
          createdBy: 'github',
        });
        const Search = z.object({
          tickets: z.array(z.object({ key: z.string() }).catchall(z.unknown())),
        });

        const rows = Search.parse(
          (await harness.tool(harness.memberToken, 'search_tickets', { sort: 'key', direction: 'asc' })).data,
        );
        const detail = await harness.tool(harness.memberToken, 'get_ticket', { key });

        expect(Object.fromEntries(rows.tickets.map((row) => [row.key, row.pullRequest]))).toEqual({
          [key]: { url, state: 'open', ci: 'pending', review: 'none' },
        });
        expect(rows.tickets.find((row) => row.key === bare)).not.toHaveProperty('pullRequest');
        expect(detail.data).toMatchObject({
          ticket: {
            links: [
              {
                url,
                evidence: {
                  headSha: 'd'.repeat(40),
                  checks: { verdict: 'pending', passed: 3, failed: 0, pending: 2 },
                  reviews: { decision: 'none', approvals: 0, changesRequested: 0 },
                  closingIssues: [],
                  error: null,
                },
              },
            ],
          },
        });
      });
    },
  );

  test.concurrent(
    'a pull request linked with another letter case than the stored evidence still gets its CI and review in get_ticket and search_tickets',
    async () => {
      await withMcp(async (harness) => {
        const key = await seedTicket(harness, 'Linked in capitals');
        const stored = 'https://github.com/acme/shop/pull/56';
        const linked = 'https://github.com/Acme/Shop/pull/56';
        await harness.tool(harness.memberToken, 'link_pr', { key, url: linked, state: 'open' });
        const now = harness.ticketDeps.clock.nowDate();
        await harness.deps.db.insert(pullEvidence).values({
          id: harness.deps.ids.generate(),
          repo: 'acme/shop',
          number: 56,
          url: stored,
          state: 'open',
          headSha: 'e'.repeat(40),
          ciVerdict: 'success',
          ciPassed: 4,
          ciFailed: 0,
          ciPending: 0,
          ciFetchedAt: now,
          reviewDecision: 'approved',
          reviewApprovals: 1,
          reviewChangesRequested: 0,
          reviewFetchedAt: now,
          createdAt: now,
          createdBy: 'github',
        });
        const Search = z.object({ tickets: z.array(z.object({ key: z.string(), pullRequest: z.unknown() })) });

        const rows = Search.parse((await harness.tool(harness.memberToken, 'search_tickets', {})).data);
        const detail = await harness.tool(harness.memberToken, 'get_ticket', { key });

        expect(rows.tickets.find((row) => row.key === key)?.pullRequest).toEqual({
          url: stored,
          state: 'open',
          ci: 'success',
          review: 'approved',
        });
        expect(detail.data).toMatchObject({
          ticket: {
            links: [
              {
                url: linked,
                evidence: {
                  headSha: 'e'.repeat(40),
                  checks: { verdict: 'success', passed: 4, failed: 0, pending: 0 },
                  reviews: { decision: 'approved', approvals: 1, changesRequested: 0 },
                },
              },
            ],
          },
        });
      });
    },
  );

  test.concurrent('the ticket tools give an account outside the team no GitHub numbers or links', async () => {
    await withMcp(async (harness) => {
      const repo = 'acme/shop';
      const created = await createTicket(harness.ticketDeps, {
        source: 'github',
        fields: { title: 'GitHub issue #86421' },
        actor: GITHUB_MIRROR_ACTOR,
        github: {
          repo,
          issueNumber: 86421,
          issueUrl: `https://github.com/${repo}/issues/86421`,
          labels: ['bug'],
          updatedAt: harness.ticketDeps.clock.nowDate(),
        },
      });
      if (created.status !== 'created') throw new Error(created.status);
      const { key } = created.ticket;
      await harness.tool(harness.memberToken, 'link_pr', { key, url: `https://github.com/${repo}/pull/74321` });
      await addLink(harness.ticketDeps, {
        key,
        kind: 'trace',
        url: `https://github.com/${repo}/issues/86421`,
        number: null,
        state: null,
        actor: SYSTEM_JOB_ACTOR,
      });
      await addComment(harness.ticketDeps, {
        key,
        body: `Pull request ${repo}#74321 is open for review.`,
        kind: 'comment',
        actor: SYSTEM_JOB_ACTOR,
      });
      const answersTo = async (bearer: string) => {
        const read = async (name: string, args: Record<string, unknown>) =>
          (await harness.tool(bearer, name, args)).data;
        return [
          await read('search_tickets', {}),
          await read('get_ticket', { key }),
          await read('get_ticket_history', { key }),
          await read('get_work_context', { key }),
        ];
      };
      const numbers = /(?<![0-9a-f-])(?:86421|74321)(?![0-9a-f-])|github\.com\/acme\/shop\/(?:issues|pull)/;

      const outside = await answersTo(harness.outsiderToken);
      const byReference = await harness.tool(harness.outsiderToken, 'get_work_context', { key: `${repo}#86421` });

      expect(JSON.stringify(outside)).not.toMatch(numbers);
      expect(outside[1]).toMatchObject({
        ticket: { title: 'GitHub issue', githubIssueUrl: null, links: [], hiddenLinks: { count: 2 } },
      });
      expect(outside[3]).toMatchObject({
        issue: null,
        pullRequests: [],
        hiddenLinks: { count: 2, why: expect.stringContaining('does not see GitHub links') },
      });
      expect(byReference.data).toMatchObject({ error: 'ticket_not_found' });
      const team = await answersTo(harness.memberToken);
      expect(team.map((answer) => numbers.test(JSON.stringify(answer)))).toEqual([true, true, true, true]);
      const search = async (bearer: string, text: string) =>
        (await harness.tool(bearer, 'search_tickets', { text })).data;
      expect(await search(harness.outsiderToken, '86421')).toMatchObject({ tickets: [], total: 0 });
      expect(await search(harness.outsiderToken, 'GitHub issue')).toMatchObject({ tickets: [{ key }], total: 1 });
      expect(await search(harness.memberToken, '86421')).toMatchObject({ tickets: [{ key }], total: 1 });
    });
  });

  test.concurrent('search_tickets rejects unknown arguments', async () => {
    await withMcp(async (harness) => {
      const result = await harness.tool(harness.memberToken, 'search_tickets', { text: 'x', evil: true });
      expect(result.isError).toBe(true);
    });
  });

  test.concurrent('get_ticket returns the detail, the rendered template, and a not-found error', async () => {
    await withMcp(async (harness) => {
      const key = await seedTicket(harness, 'Detail ticket');
      const result = await harness.tool(harness.memberToken, 'get_ticket', { key });
      expect(result.isError).toBe(false);
      const detail = z
        .object({
          ticket: z.object({
            key: z.string(),
            comments: z.array(z.unknown()),
            history: z.array(z.unknown()),
            links: z.array(z.unknown()),
          }),
          markdown: z.string(),
        })
        .parse(result.data);
      expect(detail.ticket.key).toBe(key);
      expect(detail.markdown).toContain(key);
      expect(detail.ticket.history.length).toBeGreaterThan(0);
      expect(result.data.lifecycle).toMatchObject({ configured: true, fixes: [] });
      const missing = await harness.tool(harness.memberToken, 'get_ticket', { key: 'DESK-999999' });
      expect(missing.isError).toBe(true);
      expect(missing.data).toMatchObject({ error: 'ticket_not_found' });

      const malformed = await harness.tool(harness.memberToken, 'get_ticket', { key: 'not-a-key' });
      expect(malformed.isError).toBe(true);
    });
  });

  test.concurrent('get_ticket carries the fixes of the ticket and the environments they reached', async () => {
    await withMcp(async (harness) => {
      const key = await seedTicket(harness, 'Fixed ticket');
      const [row] = await harness.ticketDeps.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.key, key));
      if (row === undefined) throw new Error('seeded ticket not found');
      await recordFixes(harness.ticketDeps, {
        ticketId: row.id,
        repo: 'acme/shop',
        fixes: [
          { prNumber: 77, mergeSha: 'a'.repeat(40), mergedAt: null, source: 'cross_reference', backportOfPr: null },
        ],
        actor: SYSTEM_JOB_ACTOR,
      });

      const result = await harness.tool(harness.memberToken, 'get_ticket', { key });

      const { lifecycle } = z
        .object({
          lifecycle: z.object({
            configured: z.boolean(),
            fixes: z.array(
              z.object({
                prNumber: z.number(),
                url: z.string(),
                source: z.string(),
                backportOfPrNumber: z.number().nullable(),
                supersededAt: z.string().nullable(),
              }),
            ),
            environments: z.array(
              z.object({
                key: z.string(),
                enabled: z.boolean(),
                fixed: z.unknown(),
                runningVersion: z.string().nullable(),
              }),
            ),
          }),
        })
        .parse(result.data);
      expect(lifecycle.configured).toBe(true);
      expect(lifecycle.fixes).toEqual([
        {
          prNumber: 77,
          url: 'https://github.com/acme/shop/pull/77',
          source: 'cross_reference',
          backportOfPrNumber: null,
          supersededAt: null,
        },
      ]);
      expect(
        lifecycle.environments.map((environment) => [environment.key, environment.enabled, environment.fixed]),
      ).toEqual([
        ['dev', false, null],
        ['staging', false, null],
        ['production', false, null],
      ]);
    });
  });

  test.concurrent(
    'update_ticket_status moves along a transition and attributes the move to the token user via mcp',
    async () => {
      await withMcp(async (harness) => {
        const key = await seedTicket(harness, 'Move me');
        const moved = await harness.tool(harness.memberToken, 'update_ticket_status', {
          key,
          status: 'ready',
          comment: 'Looks real, ready to build',
        });
        expect(moved.isError).toBe(false);
        expect(moved.data).toMatchObject({ ticket: { key, status: { key: 'ready' } }, forced: false });

        const again = await harness.tool(harness.memberToken, 'update_ticket_status', {
          key,
          status: 'ready',
        });
        expect(again.data).toMatchObject({ unchanged: true });

        expect(harness.events).toHaveLength(1);
        expect(harness.events[0]?.actor).toMatchObject({ kind: 'user', userId: harness.memberId, via: 'mcp' });
        const history = (await getTicketHistory(harness.ticketDeps, key, { limit: 50, offset: 0 })) ?? [];
        const statusRow = history.find((row) => row.field === 'status');
        expect(statusRow).toMatchObject({ via: 'mcp', actor: { userId: harness.memberId }, to: 'ready' });
        expect(history.find((row) => row.field === 'comment')).toMatchObject({ via: 'mcp' });
      });
    },
  );

  test.concurrent(
    'update_ticket_status surfaces a refused transition as a tool error, and only admins may force',
    async () => {
      await withMcp(async (harness) => {
        const key = await seedTicket(harness, 'Skip ahead');
        const refused = await harness.tool(harness.memberToken, 'update_ticket_status', {
          key,
          status: 'ready-on-staging',
        });
        expect(refused.isError).toBe(true);
        expect(refused.data).toMatchObject({
          error: 'transition_not_allowed',
          from: 'backlog',
          to: 'ready-on-staging',
        });
        expect(refused.data.allowed).toEqual(expect.arrayContaining(['ready', 'closed']));

        const memberForce = await harness.tool(harness.memberToken, 'update_ticket_status', {
          key,
          status: 'ready-on-staging',
          force: true,
        });
        expect(memberForce.isError).toBe(true);
        expect(memberForce.data).toMatchObject({ error: 'force_not_permitted' });

        const adminForce = await harness.tool(harness.adminToken, 'update_ticket_status', {
          key,
          status: 'ready-on-staging',
          force: true,
        });
        expect(adminForce.isError).toBe(false);
        expect(adminForce.data).toMatchObject({ forced: true, ticket: { status: { key: 'ready-on-staging' } } });

        const unknown = await harness.tool(harness.adminToken, 'update_ticket_status', { key, status: 'nowhere' });
        expect(unknown.isError).toBe(true);
        expect(unknown.data).toMatchObject({ error: 'unknown_status' });
      });
    },
  );

  test.concurrent('update_ticket_fields patches allowed fields and refuses the agent-only ones', async () => {
    await withMcp(async (harness) => {
      const key = await seedTicket(harness, 'Patch me');
      const patched = await harness.tool(harness.memberToken, 'update_ticket_fields', {
        key,
        patch: { priority: 'P1', labels: ['auth', 'frontend'], assigneeUserId: harness.memberId },
      });
      expect(patched.isError).toBe(false);
      expect(patched.data).toMatchObject({ ticket: { priority: 'P1', assignee: { id: harness.memberId } } });
      expect(patched.data.changed).toEqual(expect.arrayContaining(['priority', 'labels', 'assigneeUserId']));

      const evidence = await harness.tool(harness.memberToken, 'update_ticket_fields', {
        key,
        patch: { evidence: { sample: 'x' } },
      });
      expect(evidence.isError).toBe(true);

      const empty = await harness.tool(harness.memberToken, 'update_ticket_fields', { key, patch: {} });
      expect(empty.isError).toBe(true);

      const badAssignee = await harness.tool(harness.memberToken, 'update_ticket_fields', {
        key,
        patch: { assigneeUserId: 'nobody' },
      });
      expect(badAssignee.data).toMatchObject({ error: 'assignee_invalid' });

      const history = (await getTicketHistory(harness.ticketDeps, key, { limit: 50, offset: 0 })) ?? [];
      const priorityRow = history.find((row) => row.field === 'priority');
      expect(priorityRow).toMatchObject({ via: 'mcp', actor: { userId: harness.memberId }, to: 'P1' });
    });
  });

  test.concurrent(
    'update_ticket_fields refuses each agent-only and mirror-owned field even beside a valid change',
    async () => {
      await withMcp(async (harness) => {
        const key = await seedTicket(harness, 'Protected fields');
        const protectedFields: Record<string, unknown> = {
          evidence: { sample: 'x' },
          triageModel: 'claude-opus-5-5',
          source: 'github',
          githubRepo: 'evil/repo',
          githubLabels: ['hijack'],
          githubUpdatedAt: '2026-01-01T00:00:00.000Z',
        };
        for (const [field, value] of Object.entries(protectedFields)) {
          const result = await harness.tool(harness.memberToken, 'update_ticket_fields', {
            key,
            patch: { priority: 'P2', [field]: value },
          });
          expect(result.isError, field).toBe(true);
        }
        const after = await harness.tool(harness.memberToken, 'get_ticket', { key });
        expect(after.data).toMatchObject({
          ticket: {
            priority: null,
            evidence: null,
            triageModel: null,
            source: 'desk',
            githubRepo: null,
            githubLabels: [],
          },
        });
        const history = (await getTicketHistory(harness.ticketDeps, key, { limit: 50, offset: 0 })) ?? [];
        expect(history.map((row) => row.field)).toEqual(['created']);
      });
    },
  );

  test.concurrent('add_comment stores comments and feedback attributed via mcp', async () => {
    await withMcp(async (harness) => {
      const key = await seedTicket(harness, 'Comment on me');
      const comment = await harness.tool(harness.memberToken, 'add_comment', { key, body: 'Reproduced on dev' });
      expect(comment.isError).toBe(false);
      expect(comment.data).toMatchObject({ comment: { kind: 'comment', body: 'Reproduced on dev' } });
      const feedback = await harness.tool(harness.memberToken, 'add_comment', {
        key,
        body: 'Root cause is wrong',
        kind: 'feedback',
      });
      expect(feedback.data).toMatchObject({ comment: { kind: 'feedback', author: { userId: harness.memberId } } });

      const blank = await harness.tool(harness.memberToken, 'add_comment', { key, body: '   ' });
      expect(blank.isError).toBe(true);

      const history = (await getTicketHistory(harness.ticketDeps, key, { limit: 50, offset: 0 })) ?? [];
      const commentRows = history.filter((row) => row.field === 'comment');
      expect(commentRows).toHaveLength(2);
      expect(commentRows.every((row) => row.via === 'mcp' && row.actor.userId === harness.memberId)).toBe(true);
    });
  });

  test.concurrent(
    'edit_comment changes your own comment via mcp, keeps the previous text in history and answers the REST codes',
    async () => {
      await withMcp(async (harness) => {
        const key = await seedTicket(harness, 'Edit a comment');
        const added = await harness.tool(harness.memberToken, 'add_comment', { key, body: 'First draft' });
        const commentId = z.object({ comment: z.object({ id: z.string().nonempty() }) }).parse(added.data).comment.id;

        const edited = await harness.tool(harness.memberToken, 'edit_comment', {
          key,
          commentId,
          body: 'Second draft',
        });
        const unchanged = await harness.tool(harness.memberToken, 'edit_comment', {
          key,
          commentId,
          body: 'Second draft',
        });
        const byAdmin = await harness.tool(harness.adminToken, 'edit_comment', { key, commentId, body: 'Rewritten' });
        const unknownComment = await harness.tool(harness.memberToken, 'edit_comment', {
          key,
          commentId: 'no-such-comment',
          body: 'New',
        });
        const unknownTicket = await harness.tool(harness.memberToken, 'edit_comment', {
          key: 'DESK-99999',
          commentId,
          body: 'New',
        });
        const blank = await harness.tool(harness.memberToken, 'edit_comment', { key, commentId, body: '   ' });
        await harness.tool(harness.adminToken, 'add_comment', { key, body: 'A reply from alice' });
        const afterReply = await harness.tool(harness.memberToken, 'edit_comment', {
          key,
          commentId,
          body: 'Too late',
        });

        expect(edited.isError).toBe(false);
        expect(edited.data).toMatchObject({
          comment: { id: commentId, body: 'Second draft', author: { userId: harness.memberId } },
        });
        expect(edited.data.comment).toEqual(expect.objectContaining({ editedAt: expect.any(String) }));
        expect(unchanged.isError).toBe(false);
        expect(unchanged.data).toMatchObject({ comment: { id: commentId, body: 'Second draft' } });
        expect([byAdmin.isError, byAdmin.data]).toEqual([true, { error: 'not_comment_author' }]);
        expect([unknownComment.isError, unknownComment.data]).toEqual([true, { error: 'comment_not_found' }]);
        expect([unknownTicket.isError, unknownTicket.data]).toEqual([true, { error: 'ticket_not_found' }]);
        expect(blank.isError).toBe(true);
        expect([afterReply.isError, afterReply.data]).toEqual([true, { error: 'comment_has_reply' }]);

        const history = (await getTicketHistory(harness.ticketDeps, key, { limit: 50, offset: 0 })) ?? [];
        const editRows = history.filter((row) => row.field === 'comment_edited');
        expect(editRows).toHaveLength(1);
        expect(editRows[0]).toMatchObject({
          via: 'mcp',
          actor: { userId: harness.memberId },
          from: { commentId, body: 'First draft' },
          to: { commentId },
        });
      });
    },
  );

  test.concurrent(
    'add_ticket_relation and remove_ticket_relation relate and unrelate two tickets via mcp, and get_ticket shows both directions',
    async () => {
      await withMcp(async (harness) => {
        const parent = await seedTicket(harness, 'The epic');
        const child = await seedTicket(harness, 'The slice');
        const blocker = await seedTicket(harness, 'Do this first');
        const Peer = z.object({ key: z.string(), title: z.string(), status: z.object({ key: z.string() }) });
        const Related = z.object({
          ticket: z.object({
            relations: z.object({
              parent: Peer.nullable(),
              subTickets: z.array(Peer),
              openSubTicketCount: z.number(),
              blockedBy: z.array(Peer),
              blocks: z.array(Peer),
            }),
          }),
        });
        const relationsOf = async (key: string) =>
          Related.parse((await harness.tool(harness.memberToken, 'get_ticket', { key })).data).ticket.relations;

        const asParent = await harness.tool(harness.memberToken, 'add_ticket_relation', {
          key: child,
          kind: 'parent',
          relatedKey: parent,
        });
        const asBlocked = await harness.tool(harness.memberToken, 'add_ticket_relation', {
          key: child.toLowerCase(),
          kind: 'blocked_by',
          relatedKey: blocker.toLowerCase(),
        });
        const again = await harness.tool(harness.memberToken, 'add_ticket_relation', {
          key: child,
          kind: 'parent',
          relatedKey: parent,
        });

        expect([asParent.isError, asParent.data]).toEqual([false, { changed: true }]);
        expect([asBlocked.isError, asBlocked.data]).toEqual([false, { changed: true }]);
        expect([again.isError, again.data]).toEqual([false, { changed: false }]);
        expect(await relationsOf(child)).toMatchObject({
          parent: { key: parent, title: 'The epic' },
          blockedBy: [{ key: blocker, title: 'Do this first' }],
        });
        expect(await relationsOf(parent)).toMatchObject({
          subTickets: [{ key: child, title: 'The slice' }],
          openSubTicketCount: 1,
        });
        expect((await relationsOf(blocker)).blocks.map((peer) => peer.key)).toEqual([child]);

        const removed = await harness.tool(harness.memberToken, 'remove_ticket_relation', {
          key: child,
          kind: 'parent',
          relatedKey: parent,
        });
        const removedAgain = await harness.tool(harness.memberToken, 'remove_ticket_relation', {
          key: child,
          kind: 'parent',
          relatedKey: parent,
        });

        expect([removed.isError, removed.data]).toEqual([false, { changed: true }]);
        expect([removedAgain.isError, removedAgain.data]).toEqual([false, { changed: false }]);
        expect((await relationsOf(child)).parent).toBeNull();
        expect((await relationsOf(parent)).subTickets).toEqual([]);
        const history = (await getTicketHistory(harness.ticketDeps, child, { limit: 50, offset: 0 })) ?? [];
        expect(history.filter((row) => row.field === 'relation').map((row) => [row.from, row.to, row.via])).toEqual([
          [null, { kind: 'parent', direction: 'outgoing', key: parent }, 'mcp'],
          [null, { kind: 'blocked_by', direction: 'outgoing', key: blocker }, 'mcp'],
          [{ kind: 'parent', direction: 'outgoing', key: parent }, null, 'mcp'],
        ]);
      });
    },
  );

  test.concurrent('add_ticket_relation with replace takes the old parent away in the same step', async () => {
    await withMcp(async (harness) => {
      const first = await seedTicket(harness, 'The first epic');
      const second = await seedTicket(harness, 'The second epic');
      const child = await seedTicket(harness, 'The slice');
      const add = (parent: string, replace: boolean, kind = 'parent') =>
        harness.tool(harness.memberToken, 'add_ticket_relation', { key: child, kind, relatedKey: parent, replace });
      await add(first, false);

      const results = [await add(second, false), await add(second, true), await add(first, true, 'blocked_by')];

      expect(results.map((result) => [result.isError, result.data])).toEqual([
        [true, { error: 'parent_exists' }],
        [false, { changed: true }],
        [true, { error: 'replace_needs_parent' }],
      ]);
      const history = (await getTicketHistory(harness.ticketDeps, child, { limit: 50, offset: 0 })) ?? [];
      expect(history.filter((row) => row.field === 'relation').map((row) => [row.from, row.to, row.via])).toEqual([
        [null, { kind: 'parent', direction: 'outgoing', key: first }, 'mcp'],
        [{ kind: 'parent', direction: 'outgoing', key: first }, null, 'mcp'],
        [null, { kind: 'parent', direction: 'outgoing', key: second }, 'mcp'],
      ]);
    });
  });

  test.concurrent('the relation tools answer the REST codes and refuse a kind they do not know', async () => {
    await withMcp(async (harness) => {
      const a = await seedTicket(harness, 'A');
      const b = await seedTicket(harness, 'B');
      const c = await seedTicket(harness, 'C');
      await harness.tool(harness.memberToken, 'add_ticket_relation', { key: b, kind: 'parent', relatedKey: a });
      const call = (tool: string, key: string, kind: string, relatedKey: string) =>
        harness.tool(harness.memberToken, tool, { key, kind, relatedKey });

      const results = [
        await call('add_ticket_relation', a, 'parent', a),
        await call('add_ticket_relation', a, 'parent', b),
        await call('add_ticket_relation', b, 'parent', c),
        await call('add_ticket_relation', a, 'blocked_by', 'DESK-99999'),
        await call('remove_ticket_relation', 'DESK-99999', 'parent', a),
        await call('remove_ticket_relation', a, 'blocked_by', a),
      ];
      const unknownKind = await call('add_ticket_relation', a, 'sibling', b);

      expect(results.map((result) => [result.isError, result.data])).toEqual([
        [true, { error: 'relation_self' }],
        [true, { error: 'relation_cycle' }],
        [true, { error: 'parent_exists' }],
        [true, { error: 'ticket_not_found' }],
        [true, { error: 'ticket_not_found' }],
        [true, { error: 'relation_self' }],
      ]);
      expect(unknownKind.isError).toBe(true);
      expect(unknownKind.text).toContain('Input validation error');
    });
  });

  test.concurrent('the relation tools write, and are listed beside the other workflow tools', async () => {
    await withMcp(async (harness) => {
      const outcome = await harness.rpc(harness.memberToken, 'tools/list', {});
      const listed = z
        .object({
          tools: z.array(
            z.object({ name: z.string(), annotations: z.object({ readOnlyHint: z.boolean().nullish() }).nullish() }),
          ),
        })
        .parse(outcome.envelope.result).tools;

      expect(
        listed
          .filter((entry) => ['add_ticket_relation', 'remove_ticket_relation'].includes(entry.name))
          .map((entry) => [entry.name, entry.annotations?.readOnlyHint ?? false])
          .sort(),
      ).toEqual([
        ['add_ticket_relation', false],
        ['remove_ticket_relation', false],
      ]);
    });
  });

  test.concurrent('link_pr records a pull request once and derives its number from the URL', async () => {
    await withMcp(async (harness) => {
      const key = await seedTicket(harness, 'Link me');
      const url = 'https://github.com/acme/shop/pull/1234';
      const first = await harness.tool(harness.memberToken, 'link_pr', { key, url });
      expect(first.isError).toBe(false);
      expect(first.data).toMatchObject({ created: true, link: { kind: 'pr', url, number: 1234 } });
      const second = await harness.tool(harness.memberToken, 'link_pr', { key, url });
      expect(second.data).toMatchObject({ created: false });
      const insecure = await harness.tool(harness.memberToken, 'link_pr', { key, url: 'javascript:alert(1)' });
      expect(insecure.isError).toBe(true);
      const history = (await getTicketHistory(harness.ticketDeps, key, { limit: 50, offset: 0 })) ?? [];
      expect(history.find((row) => row.field === 'link')).toMatchObject({ via: 'mcp' });
    });
  });

  test.concurrent(
    'get_implementation_brief answers the ticket, its sections in template order, links by kind, the work context and the comments, in any key case',
    async () => {
      await withMcp(async (harness) => {
        const created = await harness.tool(harness.memberToken, 'create_ticket', {
          type: 'feature',
          title: 'Export the order list',
          summary: 'Staff copy rows by hand',
          expectedResult: 'The list can be exported',
          acceptanceCriteria: '- The export has all rows',
        });
        const key = z.object({ ticket: z.object({ key: z.string() }) }).parse(created.data).ticket.key;
        await harness.tool(harness.memberToken, 'link_ticket', {
          key,
          kind: 'issue',
          url: 'https://github.com/acme/shop/issues/12',
        });
        await harness.tool(harness.memberToken, 'add_comment', { key, body: 'First question' });
        await harness.tool(harness.adminToken, 'add_comment', { key, body: 'First answer' });

        const brief = await harness.tool(harness.memberToken, 'get_implementation_brief', { key: key.toLowerCase() });
        const since = await harness.tool(harness.memberToken, 'get_implementation_brief', {
          key,
          commentsSince: '2999-01-01T00:00:00Z',
        });
        const unknown = await harness.tool(harness.memberToken, 'get_implementation_brief', { key: 'DESK-99999' });
        const badDate = await harness.tool(harness.memberToken, 'get_implementation_brief', {
          key,
          commentsSince: 'yesterday',
        });
        const beyondNanoseconds = await harness.tool(harness.memberToken, 'get_implementation_brief', {
          key,
          commentsSince: '2026-12-14T08:00:00.1234567890Z',
        });
        const nanoseconds = await harness.tool(harness.memberToken, 'get_implementation_brief', {
          key,
          commentsSince: '2026-12-14T08:00:00.123456789Z',
        });

        expect(brief.isError).toBe(false);
        expect(brief.data).toMatchObject({
          ticket: { key, type: 'feature', source: 'desk', acceptanceCriteria: '- The export has all rows' },
          links: {
            pr: [],
            issue: [{ url: 'https://github.com/acme/shop/issues/12' }],
            commit: [],
            trace: [],
          },
          workContext: { key },
          omittedComments: 0,
        });
        expect(
          z
            .array(z.object({ id: z.string().nonempty() }))
            .parse(brief.data.sections)
            .map((section) => section.id),
        ).toEqual(['problem', 'desired_outcome', 'acceptance_criteria', 'component']);
        expect(brief.data.comments).toMatchObject([
          { body: 'First question', editedAt: null },
          { body: 'First answer', editedAt: null },
        ]);
        expect(since.data).toMatchObject({ comments: [], omittedComments: 0 });
        expect([unknown.isError, unknown.data]).toEqual([true, { error: 'ticket_not_found' }]);
        expect(badDate.isError).toBe(true);
        expect(badDate.text).toContain('Input validation error');
        expect(beyondNanoseconds.isError).toBe(true);
        expect(beyondNanoseconds.text).toContain('Input validation error');
        expect(nanoseconds.isError).toBe(false);
      });
    },
  );

  test.concurrent(
    'list_people lists enabled people without e-mail, GitHub data or collectors, and searches handle and display name only',
    async () => {
      await withMcp(async (harness) => {
        await insertUser(harness.deps, { login: 'dave', role: 'member', disabled: true });
        await insertUser(harness.deps, { login: 'collector-dev', role: 'collector' });
        await harness.deps.db
          .update(users)
          .set({ email: 'bob@private.example', displayName: 'Bob Builder', githubId: 987654 })
          .where(eq(users.id, harness.memberId));

        const everyone = await harness.tool(harness.memberToken, 'list_people', {});
        const byName = await harness.tool(harness.adminToken, 'list_people', { text: 'BUILDER' });
        const byMail = await harness.tool(harness.memberToken, 'list_people', { text: 'private.example' });
        const first = await harness.tool(harness.memberToken, 'list_people', { limit: 1 });
        const outOfRange = await harness.tool(harness.memberToken, 'list_people', { limit: 0 });

        expect(everyone.data).toEqual({
          people: [
            { id: harness.adminId, handle: 'alice', displayName: null, role: 'admin' },
            { id: harness.memberId, handle: 'bob', displayName: 'Bob Builder', role: 'member' },
            { id: harness.outsiderId, handle: 'carol', displayName: null, role: 'member' },
          ],
          total: 3,
          limit: 50,
        });
        expect(
          ['private.example', '987654', 'collector-dev', 'dave'].filter((word) => everyone.text.includes(word)),
        ).toEqual([]);
        expect(byName.data).toMatchObject({ people: [{ id: harness.memberId }], total: 1 });
        expect(byMail.data).toMatchObject({ people: [], total: 0 });
        expect(first.data).toMatchObject({ people: [{ handle: 'alice' }], total: 3, limit: 1 });
        expect(outOfRange.isError).toBe(true);
      });
    },
  );

  test.concurrent(
    'my_queue lists my open tickets assigned to me and the ones I filed that I am not an assignee of, newest update first, without recentlyMoved',
    async () => {
      await withMcp(async (harness) => {
        const file = async (token: string, title: string, assigneeUserId: string | null): Promise<string> => {
          const filed = await harness.tool(token, 'create_ticket', {
            type: 'task',
            title,
            summary: 'Do the work',
            acceptanceCriteria: '- It is done',
            ...(assigneeUserId === null ? {} : { assigneeUserId }),
          });
          return z.object({ ticket: z.object({ key: z.string() }) }).parse(filed.data).ticket.key;
        };
        const keysOf = (list: unknown): string[] =>
          z
            .object({ tickets: z.array(z.object({ key: z.string() })) })
            .parse(list)
            .tickets.map((ticket) => ticket.key);
        const forAlice = await file(harness.memberToken, 'First chore', harness.adminId);
        const forBob = await file(harness.adminToken, 'Second chore', harness.memberId);
        const unassigned = await file(harness.memberToken, 'Third chore', null);
        const forSelf = await file(harness.memberToken, 'Fourth chore', harness.memberId);

        const bobs = await harness.tool(harness.memberToken, 'my_queue', {});
        const alices = await harness.tool(harness.adminToken, 'my_queue', {});
        const limited = await harness.tool(harness.memberToken, 'my_queue', { limit: 1 });
        await harness.tool(harness.adminToken, 'update_ticket_status', { key: forSelf, status: 'closed' });
        const afterClose = await harness.tool(harness.memberToken, 'my_queue', {});
        const withMoved = await harness.tool(harness.memberToken, 'my_queue', { recentlyMoved: true });
        const noLimit = await harness.tool(harness.memberToken, 'my_queue', { limit: 0 });

        expect(Object.keys(bobs.data).sort()).toEqual(['assigned', 'filedByMe', 'limit', 'questions']);
        expect([keysOf(bobs.data.assigned), keysOf(bobs.data.filedByMe)]).toEqual([
          [forSelf, forBob],
          [unassigned, forAlice],
        ]);
        expect([keysOf(alices.data.assigned), keysOf(alices.data.filedByMe)]).toEqual([[forAlice], [forBob]]);
        expect(limited.data).toMatchObject({
          limit: 1,
          assigned: { total: 2, tickets: [{ key: forSelf }] },
          filedByMe: { total: 2, tickets: [{ key: unassigned }] },
        });
        expect(keysOf(afterClose.data.assigned)).toEqual([forBob]);
        expect([withMoved.isError, noLimit.isError]).toEqual([true, true]);
        expect(withMoved.text).toContain('Input validation error');
      });
    },
  );

  test.concurrent(
    'my_queue lists a ticket with several assignees for each of them and never as filedByMe for one of them, as search_tickets assignee me does',
    async () => {
      await withMcp(async (harness) => {
        const file = async (token: string, title: string, assignees: string[]): Promise<string> => {
          const filed = await harness.tool(token, 'create_ticket', {
            type: 'task',
            title,
            summary: 'Do the work',
            acceptanceCriteria: '- It is done',
            assignees,
          });
          if (filed.isError) throw new Error(filed.text);
          return z.object({ ticket: z.object({ key: z.string() }) }).parse(filed.data).ticket.key;
        };
        const keysOf = (list: unknown): string[] =>
          z
            .object({ tickets: z.array(z.object({ key: z.string() })) })
            .parse(list)
            .tickets.map((ticket) => ticket.key);
        const withBoth = await file(harness.adminToken, 'Chore for two', [
          `id:${harness.memberId}`,
          `id:${harness.adminId}`,
        ]);
        const forBobOnly = await file(harness.adminToken, 'Chore for one person', [`id:${harness.memberId}`]);

        const alices = await harness.tool(harness.adminToken, 'my_queue', {});
        const bobs = await harness.tool(harness.memberToken, 'my_queue', {});
        const searched = await harness.tool(harness.adminToken, 'search_tickets', { assignee: 'me', state: 'open' });

        expect([keysOf(alices.data.assigned), keysOf(alices.data.filedByMe)]).toEqual([[withBoth], [forBobOnly]]);
        expect([keysOf(bobs.data.assigned), keysOf(bobs.data.filedByMe)]).toEqual([[forBobOnly, withBoth], []]);
        expect(keysOf(searched.data)).toEqual(keysOf(alices.data.assigned));
        expect(alices.data.assigned).toMatchObject({
          tickets: [
            {
              key: withBoth,
              assignee: { id: harness.memberId },
              assignees: [{ id: harness.memberId }, { id: harness.adminId }],
            },
          ],
        });
      });
    },
  );

  test.concurrent(
    'link_ticket links an issue, a commit and a trace once each, answers a stored URL as created false, and refuses a pull request kind',
    async () => {
      await withMcp(async (harness) => {
        const key = await seedTicket(harness, 'Link more');
        const issue = 'https://github.com/acme/shop/issues/12';
        const commit = 'https://github.com/acme/shop/commit/abc123';
        const trace = 'https://traces.example.test/trace/9';

        const first = await harness.tool(harness.memberToken, 'link_ticket', { key, kind: 'issue', url: issue });
        const again = await harness.tool(harness.memberToken, 'link_ticket', {
          key: key.toLowerCase(),
          kind: 'issue',
          url: issue,
        });
        const otherKind = await harness.tool(harness.memberToken, 'link_ticket', { key, kind: 'trace', url: issue });
        await harness.tool(harness.memberToken, 'link_ticket', { key, kind: 'commit', url: commit });
        await harness.tool(harness.adminToken, 'link_ticket', { key, kind: 'trace', url: trace });
        const pull = await harness.tool(harness.memberToken, 'link_ticket', {
          key,
          kind: 'pr',
          url: 'https://github.com/acme/shop/pull/5',
        });
        const insecure = await harness.tool(harness.memberToken, 'link_ticket', {
          key,
          kind: 'issue',
          url: 'javascript:alert(1)',
        });
        const unknown = await harness.tool(harness.memberToken, 'link_ticket', {
          key: 'DESK-99999',
          kind: 'issue',
          url: issue,
        });

        expect(first.data).toMatchObject({
          created: true,
          link: { kind: 'issue', url: issue, number: null, state: null },
        });
        const firstId = z.object({ link: z.object({ id: z.string().nonempty() }) }).parse(first.data).link.id;
        expect(again.data).toMatchObject({ created: false, link: { id: firstId } });
        expect(otherKind.data).toMatchObject({ created: false, link: { kind: 'issue', url: issue } });
        expect([pull.isError, insecure.isError]).toEqual([true, true]);
        expect(pull.text).toContain('Input validation error');
        expect([unknown.isError, unknown.data]).toEqual([true, { error: 'ticket_not_found' }]);
        const history = (await getTicketHistory(harness.ticketDeps, key, { limit: 50, offset: 0 })) ?? [];
        expect(history.filter((row) => row.field === 'link').map((row) => [row.to, row.via])).toEqual([
          [{ kind: 'issue', url: issue }, 'mcp'],
          [{ kind: 'commit', url: commit }, 'mcp'],
          [{ kind: 'trace', url: trace }, 'mcp'],
        ]);
      });
    },
  );

  test.concurrent('the collaboration readers are read-only and link_ticket writes', async () => {
    await withMcp(async (harness) => {
      const outcome = await harness.rpc(harness.memberToken, 'tools/list', {});
      const listed = z
        .object({
          tools: z.array(
            z.object({ name: z.string(), annotations: z.object({ readOnlyHint: z.boolean().nullish() }).nullish() }),
          ),
        })
        .parse(outcome.envelope.result).tools;
      const names = ['get_implementation_brief', 'list_people', 'my_queue', 'link_ticket'];

      expect(
        listed
          .filter((entry) => names.includes(entry.name))
          .map((entry) => [entry.name, entry.annotations?.readOnlyHint ?? false])
          .sort(),
      ).toEqual([
        ['get_implementation_brief', true],
        ['link_ticket', false],
        ['list_people', true],
        ['my_queue', true],
      ]);
    });
  });

  test.concurrent(
    'the brief, the queue and link_ticket give an account outside the team no GitHub numbers or links',
    async () => {
      await withMcp(async (harness) => {
        const repo = 'acme/shop';
        const trace = 'https://traces.example.test/trace/9';
        const linkedIssue = `https://github.com/${repo}/issues/12`;
        const issue = `https://github.com/${repo}/issues/86421`;
        const created = await createTicket(harness.ticketDeps, {
          source: 'github',
          fields: { title: 'GitHub issue #86421' },
          actor: GITHUB_MIRROR_ACTOR,
          github: {
            repo,
            issueNumber: 86421,
            issueUrl: issue,
            labels: ['bug'],
            updatedAt: harness.ticketDeps.clock.nowDate(),
          },
        });
        if (created.status !== 'created') throw new Error(created.status);
        const { key } = created.ticket;
        await harness.tool(harness.memberToken, 'link_pr', { key, url: `https://github.com/${repo}/pull/74321` });
        const traceTo = async (url: string) =>
          addLink(harness.ticketDeps, { key, kind: 'trace', url, number: null, state: null, actor: SYSTEM_JOB_ACTOR });
        await traceTo(issue);
        await traceTo(trace);
        await addComment(harness.ticketDeps, {
          key,
          body: `Pull request ${repo}#74321 is open for review.`,
          kind: 'comment',
          actor: SYSTEM_JOB_ACTOR,
        });
        const assignTo = async (assigneeUserId: string) =>
          updateFields(harness.ticketDeps, { key, patch: { assigneeUserId }, actor: SYSTEM_JOB_ACTOR });
        const numbers = /(?<![0-9a-f-])(?:86421|74321)(?![0-9a-f-])|github\.com\/acme\/shop\/(?:issues|pull)/;
        await assignTo(harness.outsiderId);

        const outsideBrief = await harness.tool(harness.outsiderToken, 'get_implementation_brief', { key });
        const outsideQueue = await harness.tool(harness.outsiderToken, 'my_queue', {});
        const linked = await harness.tool(harness.outsiderToken, 'link_ticket', {
          key,
          kind: 'issue',
          url: linkedIssue,
        });
        const linkedAgain = await harness.tool(harness.outsiderToken, 'link_ticket', {
          key,
          kind: 'issue',
          url: linkedIssue,
        });

        expect(JSON.stringify([outsideBrief.data, outsideQueue.data, linked.data, linkedAgain.data])).not.toMatch(
          numbers,
        );
        expect(outsideBrief.data).toMatchObject({
          ticket: { key, title: 'GitHub issue' },
          links: { pr: [], issue: [], commit: [], trace: [{ url: trace }] },
          hiddenLinks: { count: 2 },
          workContext: { issue: null, pullRequests: [], fixes: [], hiddenLinks: { count: 2 } },
          comments: [{ body: 'Pull request (hidden) is open for review.' }],
        });
        expect(outsideQueue.data).toMatchObject({
          assigned: { total: 1, tickets: [{ key, title: 'GitHub issue', githubIssueUrl: null }] },
          filedByMe: { total: 0, tickets: [] },
        });
        expect([linked.isError, linked.data]).toEqual([false, { created: true }]);
        expect([linkedAgain.isError, linkedAgain.data]).toEqual([false, { created: false }]);

        await assignTo(harness.memberId);
        const teamBrief = await harness.tool(harness.memberToken, 'get_implementation_brief', { key });
        const teamQueue = await harness.tool(harness.memberToken, 'my_queue', {});
        const teamLink = await harness.tool(harness.memberToken, 'link_ticket', {
          key,
          kind: 'issue',
          url: linkedIssue,
        });

        expect(numbers.test(JSON.stringify(teamBrief.data))).toBe(true);
        expect(teamBrief.data).toMatchObject({
          ticket: { title: 'GitHub issue #86421' },
          links: { pr: [{ url: `https://github.com/${repo}/pull/74321` }], issue: [{ url: linkedIssue }] },
          comments: [{ body: `Pull request ${repo}#74321 is open for review.` }],
        });
        expect(teamQueue.data).toMatchObject({
          assigned: { tickets: [{ key, title: 'GitHub issue #86421', githubIssueUrl: issue }] },
        });
        expect(teamLink.data).toMatchObject({ created: false, link: { kind: 'issue', url: linkedIssue } });
      });
    },
  );
  test.concurrent(
    'set_fix_required excludes a recorded fix with a reason, re-includes it and keeps one required',
    async () => {
      await withMcp(async (harness) => {
        const key = await seedTicket(harness, 'Two part fix');
        const [row] = await harness.ticketDeps.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.key, key));
        if (row === undefined) throw new Error('seeded ticket not found');
        const repo = 'acme/shop';
        const fix = (prNumber: number, source: 'close_commit' | 'pr_link') => ({
          prNumber,
          mergeSha: String(prNumber).padStart(40, 'a'),
          mergedAt: null,
          source,
          backportOfPr: null,
        });
        await recordFixes(harness.ticketDeps, {
          ticketId: row.id,
          repo,
          fixes: [fix(80, 'close_commit'), fix(81, 'pr_link')],
          actor: SYSTEM_JOB_ACTOR,
        });
        const url = (number: number) => `https://github.com/${repo}/pull/${number}`;

        const noReason = await harness.tool(harness.memberToken, 'set_fix_required', {
          key,
          url: url(81),
          required: false,
        });
        const excluded = await harness.tool(harness.memberToken, 'set_fix_required', {
          key,
          url: url(81),
          required: false,
          reason: 'only mentions the issue',
        });
        const again = await harness.tool(harness.memberToken, 'set_fix_required', {
          key,
          url: url(81),
          required: false,
          reason: 'only mentions the issue',
        });
        const last = await harness.tool(harness.memberToken, 'set_fix_required', {
          key,
          url: url(80),
          required: false,
          reason: 'wrong one',
        });
        const included = await harness.tool(harness.memberToken, 'set_fix_required', {
          key,
          url: url(81),
          required: true,
        });
        const unknown = await harness.tool(harness.memberToken, 'set_fix_required', {
          key,
          url: url(999),
          required: false,
          reason: 'x',
        });
        const missing = await harness.tool(harness.memberToken, 'set_fix_required', {
          key: 'DESK-999999',
          url: url(80),
          required: true,
        });
        const insecure = await harness.tool(harness.memberToken, 'set_fix_required', {
          key,
          url: 'javascript:alert(1)',
          required: true,
        });

        expect(noReason.data).toMatchObject({ error: 'reason_required' });
        expect(excluded.data).toEqual({
          changed: true,
          fix: { repo, prNumber: 81, required: false, excludedReason: 'only mentions the issue' },
          requiredFixes: 1,
        });
        expect(again.data).toMatchObject({ changed: false, requiredFixes: 1 });
        expect(last.data).toMatchObject({ error: 'last_required_fix' });
        expect(included.data).toEqual({
          changed: true,
          fix: { repo, prNumber: 81, required: true, excludedReason: null },
          requiredFixes: 2,
        });
        expect(unknown.data).toMatchObject({ error: 'fix_not_found' });
        expect(missing.data).toMatchObject({ error: 'ticket_not_found' });
        expect(insecure.isError).toBe(true);
        const history = (await getTicketHistory(harness.ticketDeps, key, { limit: 50, offset: 0 })) ?? [];
        expect(history.filter((entry) => entry.field === 'fix_required').map((entry) => entry.via)).toEqual([
          'mcp',
          'mcp',
        ]);
      });
    },
  );

  test.concurrent(
    'link_pr takes only a GitHub pull request URL, checks its number and stores a case variant once',
    async () => {
      await withMcp(async (harness) => {
        const key = await seedTicket(harness, 'Link variants');
        const link = (args: Record<string, unknown>) => harness.tool(harness.memberToken, 'link_pr', { key, ...args });

        const issueUrl = await link({ url: 'https://github.com/acme/shop/issues/12' });
        const otherHost = await link({ url: 'https://example.com/acme/shop/pull/12' });
        const plainHttp = await link({ url: 'http://github.com/acme/shop/pull/12' });
        const contradiction = await link({ url: 'https://github.com/acme/shop/pull/9002', number: 7777 });
        const first = await link({ url: 'https://GitHub.com/Acme/Shop/pull/9001/files?w=1#diff' });
        const variant = await link({ url: 'https://github.com/acme/shop/pull/9001', number: 9001 });
        const tooBig = await link({ url: 'https://github.com/acme/shop/pull/5', number: 2_147_483_648 });
        const zero = await link({ url: 'https://github.com/acme/shop/pull/5', number: 0 });

        expect([issueUrl.data, otherHost.data, plainHttp.data]).toEqual([
          { error: 'invalid_pull_url' },
          { error: 'invalid_pull_url' },
          { error: 'invalid_pull_url' },
        ]);
        expect(contradiction.data).toEqual({ error: 'pull_number_mismatch', urlNumber: 9002 });
        expect(first.data).toMatchObject({
          created: true,
          link: { kind: 'pr', url: 'https://github.com/Acme/Shop/pull/9001', number: 9001 },
        });
        expect(variant.data).toMatchObject({ created: false, link: { number: 9001 } });
        expect([tooBig.isError, zero.isError]).toEqual([true, true]);
        const detail = await harness.tool(harness.memberToken, 'get_ticket', { key });
        expect(detail.data).toMatchObject({ ticket: { links: [{ number: 9001 }] } });
      });
    },
  );

  test.concurrent('link_pr stores an empty or blank state as no state and trims the others', async () => {
    await withMcp(async (harness) => {
      const key = await seedTicket(harness, 'Link states');
      const link = (number: number, state: string) =>
        harness.tool(harness.memberToken, 'link_pr', {
          key,
          url: `https://github.com/acme/shop/pull/${number}`,
          state,
        });

      const empty = await link(61, '');
      const blank = await link(62, '   ');
      const padded = await link(63, ' merged ');
      const tooLong = await link(64, 'x'.repeat(33));

      expect([empty, blank, padded].map((outcome) => outcome.data)).toMatchObject([
        { created: true, link: { number: 61, state: null } },
        { created: true, link: { number: 62, state: null } },
        { created: true, link: { number: 63, state: 'merged' } },
      ]);
      expect(tooLong.isError).toBe(true);
    });
  });

  test.concurrent(
    'update_ticket_fields advertises null only for the fields it clears, and refuses null for the others',
    async () => {
      await withMcp(async (harness) => {
        const key = await seedTicket(harness, 'Clear me');
        const tool = await toolSchema(harness, 'update_ticket_fields');
        const patch = z
          .object({ properties: z.record(z.string(), z.unknown()) })
          .parse(tool.inputSchema.properties.patch);

        const cleared = await harness.tool(harness.memberToken, 'update_ticket_fields', {
          key,
          patch: { summary: null, labels: [], environments: [] },
        });
        const nulls = await Promise.all(
          ['title', 'labels', 'environments'].map((field) =>
            harness.tool(harness.memberToken, 'update_ticket_fields', { key, patch: { [field]: null } }),
          ),
        );

        expect(['title', 'labels', 'environments'].map((field) => acceptsNull(patch.properties[field]))).toEqual([
          false,
          false,
          false,
        ]);
        expect(
          ['summary', 'severity', 'assigneeUserId', 'component'].map((field) => acceptsNull(patch.properties[field])),
        ).toEqual([true, true, true, true]);
        expect(cleared.data).toMatchObject({ changed: ['summary', 'environments'], ticket: { summary: null } });
        expect(nulls.map((outcome) => outcome.isError)).toEqual([true, true, true]);
      });
    },
  );

  test.concurrent('update_ticket_status to the current status stores the comment and says so', async () => {
    await withMcp(async (harness) => {
      const key = await seedTicket(harness, 'Stay and say why');

      const same = await harness.tool(harness.memberToken, 'update_ticket_status', {
        key,
        status: 'backlog',
        comment: 'Waiting for the design review',
      });
      const plain = await harness.tool(harness.memberToken, 'update_ticket_status', { key, status: 'backlog' });

      expect(same.isError).toBe(false);
      expect(same.data).toMatchObject({
        unchanged: true,
        forced: false,
        comment: { body: 'Waiting for the design review', kind: 'comment', author: { userId: harness.memberId } },
      });
      expect(plain.data).toMatchObject({ unchanged: true, comment: null });
      const detail = await harness.tool(harness.memberToken, 'get_ticket', { key });
      expect(detail.data).toMatchObject({ ticket: { comments: [{ body: 'Waiting for the design review' }] } });
      const history = (await getTicketHistory(harness.ticketDeps, key, { limit: 50, offset: 0 })) ?? [];
      expect(history.filter((row) => row.field === 'comment').map((row) => row.via)).toEqual(['mcp']);
      expect(harness.events).toEqual([]);
    });
  });

  test.concurrent('set_fix_required repeated with another reason updates the reason and says it changed', async () => {
    await withMcp(async (harness) => {
      const key = await seedTicket(harness, 'Reason correction');
      await seedFixes(harness, key, [80, 81]);
      const exclude = (reason: string) =>
        harness.tool(harness.memberToken, 'set_fix_required', {
          key,
          url: 'https://github.com/acme/shop/pull/81',
          required: false,
          reason,
        });

      const first = await exclude('only mentions the issue');
      const same = await exclude('only mentions the issue');
      const corrected = await exclude('refers to the issue, changes nothing');
      const blank = await exclude('   ');

      expect(first.data).toMatchObject({ changed: true, fix: { excludedReason: 'only mentions the issue' } });
      expect(same.data).toMatchObject({ changed: false });
      expect(corrected.data).toEqual({
        changed: true,
        fix: {
          repo: 'acme/shop',
          prNumber: 81,
          required: false,
          excludedReason: 'refers to the issue, changes nothing',
        },
        requiredFixes: 1,
      });
      expect(blank.data).toEqual({ error: 'reason_required' });
      const history = (await getTicketHistory(harness.ticketDeps, key, { limit: 50, offset: 0 })) ?? [];
      expect(history.filter((row) => row.field === 'fix_required').map((row) => [row.via, row.to])).toEqual([
        ['mcp', expect.objectContaining({ required: false, reason: 'only mentions the issue' })],
        ['mcp', expect.objectContaining({ required: false, reason: 'refers to the issue, changes nothing' })],
      ]);
    });
  });

  test.concurrent('get_ticket_history pages the whole history oldest first, past the tail of get_ticket', async () => {
    await withMcp(async (harness) => {
      const key = await seedTicket(harness, 'Long history');
      for (let revision = 1; revision <= 24; revision += 1) {
        await updateFields(harness.ticketDeps, {
          key,
          patch: { title: `Long history ${revision}` },
          actor: SYSTEM_JOB_ACTOR,
        });
      }
      const Page = z.object({
        key: z.string(),
        history: z.array(z.object({ id: z.string().nonempty(), field: z.string(), to: z.unknown() })),
        total: z.number(),
        limit: z.number(),
        offset: z.number(),
      });
      const page = async (args: Record<string, unknown>) =>
        Page.parse((await harness.tool(harness.memberToken, 'get_ticket_history', { key, ...args })).data);

      const detail = await harness.tool(harness.memberToken, 'get_ticket', { key });
      const everything = await page({});
      const firstTen = await page({ limit: 10 });
      const lastFive = await page({ limit: 10, offset: 20 });
      const lowerCase = await harness.tool(harness.memberToken, 'get_ticket_history', {
        key: key.toLowerCase(),
        limit: 1,
      });
      const refused = await Promise.all(
        [{ limit: 0 }, { limit: 501 }, { offset: -1 }, { key: 'DESK-0' }].map((args) =>
          harness.tool(harness.memberToken, 'get_ticket_history', { key, ...args }),
        ),
      );
      const missing = await harness.tool(harness.memberToken, 'get_ticket_history', { key: 'DESK-999999' });

      expect(
        z.object({ ticket: z.object({ history: z.array(z.unknown()) }) }).parse(detail.data).ticket.history,
      ).toHaveLength(20);
      expect(everything).toMatchObject({ key, total: 25, limit: 50, offset: 0 });
      expect(everything.history).toHaveLength(25);
      expect(everything.history[0]?.field).toBe('created');
      expect(everything.history.at(-1)?.to).toBe('Long history 24');
      expect(firstTen.history.map((row) => row.id)).toEqual(everything.history.slice(0, 10).map((row) => row.id));
      expect(lastFive).toMatchObject({ total: 25, limit: 10, offset: 20 });
      expect(lastFive.history.map((row) => row.id)).toEqual(everything.history.slice(20).map((row) => row.id));
      expect(lowerCase.data).toMatchObject({ key, total: 25, limit: 1 });
      expect(refused.map((outcome) => outcome.isError)).toEqual([true, true, true, true]);
      expect(missing.data).toEqual({ error: 'ticket_not_found' });
    });
  });

  test.concurrent(
    'a status that does not exist is refused with the ones that do, by every tool that takes one',
    async () => {
      await withMcp(async (harness) => {
        const key = await seedTicket(harness, 'Move me');
        const listed = z
          .object({
            revision: z.string(),
            statuses: z.array(
              z.object({
                key: z.string(),
                name: z.string(),
                category: z.string(),
                color: z.string(),
                isInitial: z.boolean(),
                isTerminal: z.boolean(),
                lifecycleRole: z.string().nullable(),
                boardVisibility: z.string(),
              }),
            ),
          })
          .parse((await harness.tool(harness.adminToken, 'list_statuses')).data);
        const statuses = listed.statuses.map((status) => status.key);
        const { revision } = listed;
        const refused = async (name: string, args: Record<string, unknown>) => {
          const outcome = await harness.tool(harness.adminToken, name, args);
          return [outcome.isError, outcome.data];
        };

        expect(await refused('update_ticket_status', { key, status: 'nowhere' })).toEqual([
          true,
          { error: 'unknown_status', status: 'nowhere', statuses },
        ]);
        expect(await refused('search_tickets', { status: ['nope', 'backlog'] })).toEqual([
          true,
          { error: 'unknown_status', unknown: ['nope'], statuses },
        ]);
        expect(await refused('delete_workflow_status', { key: 'nowhere', revision })).toEqual([
          true,
          { error: 'status_not_found', statuses },
        ]);
        expect(await refused('delete_workflow_status', { key: 'ready', moveTo: 'nowhere', revision })).toEqual([
          true,
          { error: 'move_target_invalid', statuses },
        ]);
        expect(
          await refused('set_workflow', {
            revision,
            statuses: listed.statuses,
            transitions: [{ from: 'backlog', to: 'nowhere', name: 'Off the board' }],
          }),
        ).toEqual([true, { error: 'unknown_status', keys: ['nowhere'], statuses }]);
      });
    },
  );

  test.concurrent(
    'search_tickets filters open or closed, matches GitHub labels, ignores case and names an unknown status',
    async () => {
      await withMcp(async (harness) => {
        const open = await seedTicket(harness, 'Open one', { environments: ['Staging'] });
        const closed = await seedTicket(harness, 'Closed one');
        const merged = await seedTicket(harness, 'Merged one');
        const mirrored = await createTicket(harness.ticketDeps, {
          source: 'github',
          fields: { title: 'Mirrored issue' },
          actor: GITHUB_MIRROR_ACTOR,
          github: {
            repo: 'acme/shop',
            issueNumber: 31,
            issueUrl: 'https://github.com/acme/shop/issues/31',
            labels: ['Hotfix'],
            updatedAt: harness.ticketDeps.clock.nowDate(),
          },
        });
        if (mirrored.status !== 'created') throw new Error(mirrored.status);
        await harness.tool(harness.adminToken, 'update_ticket_status', { key: closed, status: 'closed', force: true });
        await harness.tool(harness.adminToken, 'update_ticket_status', {
          key: merged,
          status: 'fix-merged',
          force: true,
        });
        await harness.tool(harness.memberToken, 'update_ticket_fields', {
          key: open,
          patch: { labels: ['Auth-Flow'], assigneeUserId: harness.memberId },
        });
        const Search = z.object({ tickets: z.array(z.object({ key: z.string() })), total: z.number() });
        const keys = async (args: Record<string, unknown>) =>
          Search.parse((await harness.tool(harness.memberToken, 'search_tickets', args)).data)
            .tickets.map((row) => row.key)
            .sort();

        const statuses = await harness.tool(harness.memberToken, 'list_statuses');
        const unknown = await harness.tool(harness.memberToken, 'search_tickets', {
          status: ['nope', 'backlog', 'Closed'],
        });
        const state = await harness.tool(harness.memberToken, 'search_tickets', { state: 'maybe' });

        expect(await keys({ state: 'open' })).toEqual([open, mirrored.ticket.key].sort());
        expect(await keys({ state: 'closed' })).toEqual([closed, merged].sort());
        expect(await keys({ state: 'all' })).toEqual([open, closed, merged, mirrored.ticket.key].sort());
        expect(await keys({})).toEqual([open, closed, merged, mirrored.ticket.key].sort());
        expect(await keys({ label: 'HOTFIX' })).toEqual([mirrored.ticket.key]);
        expect(await keys({ label: 'auth-flow' })).toEqual([open]);
        expect(await keys({ environment: 'staging' })).toEqual([open]);
        expect(await keys({ assignee: 'ME' })).toEqual([open]);
        expect(await keys({ assignee: 'None', state: 'open' })).toEqual([mirrored.ticket.key]);
        expect(await keys({ assignee: harness.memberId })).toEqual([open]);
        expect(unknown.isError).toBe(true);
        expect(unknown.data).toEqual({
          error: 'unknown_status',
          unknown: ['nope', 'Closed'],
          statuses: z
            .object({ statuses: z.array(z.object({ key: z.string() })) })
            .parse(statuses.data)
            .statuses.map((entry) => entry.key),
        });
        expect(state.isError).toBe(true);
      });
    },
  );

  test.concurrent('every ticket tool takes a ticket key in any letter case', async () => {
    await withMcp(async (harness) => {
      const key = await seedTicket(harness, 'Typed by hand');
      const digits = key.slice('DESK-'.length);
      const spellings = [`desk-${digits}`, `Desk-${digits}`, `dESK-${digits}`, `deSk-${digits}`];
      const reference = await harness.tool(harness.memberToken, 'get_ticket', { key });

      for (const spelling of spellings) {
        const detail = await harness.tool(harness.memberToken, 'get_ticket', { key: spelling });
        expect(detail.data, spelling).toEqual(reference.data);
      }
      const comment = await harness.tool(harness.memberToken, 'add_comment', { key: spellings[0], body: 'by hand' });
      const moved = await harness.tool(harness.memberToken, 'update_ticket_status', {
        key: spellings[2],
        status: 'ready',
      });
      const fields = await harness.tool(harness.memberToken, 'update_ticket_fields', {
        key: spellings[1],
        patch: { priority: 'P2' },
      });
      const linked = await harness.tool(harness.memberToken, 'link_pr', {
        key: spellings[0],
        url: 'https://github.com/acme/shop/pull/321',
      });
      const history = await harness.tool(harness.memberToken, 'get_ticket_history', { key: spellings[2] });
      const context = await harness.tool(harness.memberToken, 'get_work_context', { key: spellings[0] });
      const fixes = await harness.tool(harness.memberToken, 'set_fix_required', {
        key: spellings[0],
        url: 'https://github.com/acme/shop/pull/321',
        required: true,
      });
      const foreign = await harness.tool(harness.memberToken, 'get_ticket', { key: `mex-${digits}` });

      expect(comment.data).toMatchObject({ comment: { body: 'by hand' } });
      expect(moved.data).toMatchObject({ ticket: { key, status: { key: 'ready' } } });
      expect(fields.data).toMatchObject({ ticket: { key, priority: 'P2' }, changed: ['priority'] });
      expect(linked.data).toMatchObject({ created: true });
      expect(history.data).toMatchObject({ key });
      expect(context.data).toMatchObject({ key });
      expect(fixes.data).toEqual({ error: 'fix_not_found' });
      expect(foreign.isError).toBe(true);
    });
  });

  test.concurrent('get_ticket with compact leaves out the rendered markdown and nothing else', async () => {
    await withMcp(async (harness) => {
      const key = await seedTicket(harness, 'Short answer');

      const full = await harness.tool(harness.memberToken, 'get_ticket', { key });
      const explicit = await harness.tool(harness.memberToken, 'get_ticket', { key, compact: false });
      const compact = await harness.tool(harness.memberToken, 'get_ticket', { key, compact: true });

      expect(Object.keys(full.data).sort()).toEqual(['attachmentCount', 'lifecycle', 'markdown', 'ticket']);
      expect(explicit.data).toEqual(full.data);
      expect(Object.keys(compact.data).sort()).toEqual(['attachmentCount', 'lifecycle', 'ticket']);
      expect(compact.data.ticket).toEqual(full.data.ticket);
      expect(compact.text.length).toBeLessThan(full.text.length);
    });
  });

  test.concurrent(
    'get_ticket returns the newest 20 comments and counts the rest, takes commentLimit, and leaves out internal and legacy fields',
    async () => {
      await withMcp(async (harness) => {
        const key = await seedTicket(harness, 'Long thread');
        for (let note = 1; note <= 22; note += 1) {
          await addComment(harness.ticketDeps, {
            key,
            body: `Note number ${note}`,
            kind: 'comment',
            actor: SYSTEM_JOB_ACTOR,
          });
        }
        const Thread = z.object({
          ticket: z.object({
            comments: z.array(z.object({ body: z.string() })),
            omittedComments: z.number(),
          }),
        });
        const bodies = async (args: Record<string, unknown>) => {
          const read = await harness.tool(harness.memberToken, 'get_ticket', { key, ...args });
          const { ticket } = Thread.parse(read.data);
          return {
            first: ticket.comments.at(0)?.body,
            last: ticket.comments.at(-1)?.body,
            count: ticket.comments.length,
            omitted: ticket.omittedComments,
            fields: Object.keys(z.record(z.string(), z.unknown()).parse(read.data.ticket)),
          };
        };

        const byDefault = await bodies({});
        expect(byDefault).toMatchObject({ first: 'Note number 3', last: 'Note number 22', count: 20, omitted: 2 });
        expect(
          byDefault.fields.filter((field) => ['id', 'fingerprintId', 'canonicalTicketId'].includes(field)),
        ).toEqual([]);
        expect(byDefault.fields).toEqual(
          expect.arrayContaining(['key', 'component', 'fingerprintRef', 'canonicalKey']),
        );
        expect(await bodies({ commentLimit: 1 })).toMatchObject({ first: 'Note number 22', count: 1, omitted: 21 });
        expect(await bodies({ commentLimit: 0 })).toMatchObject({ count: 0, omitted: 22 });
        expect(await bodies({ commentLimit: 500 })).toMatchObject({ first: 'Note number 1', count: 22, omitted: 0 });
      });
    },
  );

  test.concurrent('mute_fingerprint mutes and unmutes the ticket fingerprint, attributed via mcp', async () => {
    await withMcp(async (harness) => {
      const scope = createScope();
      await insertErrorSource(harness.deps, 'dev');
      const ingest = await ingestEvents(
        {
          ...harness.ticketDeps,
          sourceKinds: SOURCE_KINDS,
          redact: await scope.resolve(redactUtility),
          fingerprint: await scope.resolve(fingerprintUtility),
        },
        { errorSourceKey: 'dev', events: [backendLogEvent()] },
      );
      const key = ingest.status === 'ok' ? ingest.needsTriage[0]?.ticketKey : undefined;
      if (key === undefined) throw new Error('ingest opened no ticket');

      const muted = await harness.tool(harness.memberToken, 'mute_fingerprint', { key });
      const again = await harness.tool(harness.memberToken, 'mute_fingerprint', { key, muted: true });
      const unmuted = await harness.tool(harness.memberToken, 'mute_fingerprint', { key, muted: false });
      const manual = await harness.tool(harness.memberToken, 'mute_fingerprint', {
        key: await seedTicket(harness, 'No fingerprint'),
      });
      const missing = await harness.tool(harness.memberToken, 'mute_fingerprint', { key: 'DESK-9999' });
      const extra = await harness.tool(harness.memberToken, 'mute_fingerprint', { key, reason: 'noise' });

      expect(muted).toMatchObject({ isError: false, data: { ticketKey: key, muted: true, changed: true } });
      expect(again.data).toMatchObject({ muted: true, changed: false });
      expect(unmuted.data).toMatchObject({ muted: false, changed: true });
      expect(manual).toMatchObject({ isError: true, data: { error: 'ticket_has_no_fingerprint' } });
      expect(missing).toMatchObject({ isError: true, data: { error: 'ticket_not_found' } });
      expect(extra.isError).toBe(true);
      const history = (await getTicketHistory(harness.ticketDeps, key, { limit: 50, offset: 0 })) ?? [];
      const rows = history.filter((row) => row.field === 'fingerprint_muted');
      expect(rows.map((row) => [row.to, row.via, row.actor.userId])).toEqual(
        expect.arrayContaining([
          [true, 'mcp', harness.memberId],
          [false, 'mcp', harness.memberId],
        ]),
      );
      expect(rows).toHaveLength(2);
    });
  });

  test.concurrent('retriage refuses a ticket that is no error and an unknown key', async () => {
    const jobs: TriageJob[] = [];
    const queue: TriageQueue = {
      enabled: true,
      enqueue: (incoming) => {
        jobs.push(...incoming);
        return incoming.length;
      },
      holds: () => false,
      drain: async () => undefined,
    };
    await withMcp(
      async (harness) => {
        const key = await seedTicket(harness, 'Triage me');

        const refused = await harness.tool(harness.memberToken, 'retriage', { key });
        const missing = await harness.tool(harness.memberToken, 'retriage', { key: 'DESK-9999' });

        expect(refused).toMatchObject({ isError: true, data: { error: 'not_an_error_ticket' } });
        expect(missing).toMatchObject({ isError: true, data: { error: 'ticket_not_found' } });
        expect(jobs).toEqual([]);
      },
      { triage: queue },
    );
  });

  test.concurrent(
    'internal_error through the guard names the tool in the log and leaks nothing of the exception',
    async () => {
      const queue: TriageQueue = {
        enabled: true,
        enqueue: () => {
          throw new Error('queue exploded for ticket 4711');
        },
        holds: () => false,
        drain: async () => undefined,
      };
      await withMcp(
        async (harness) => {
          await insertErrorSource(harness.deps, 'dev');
          const scope = createScope();
          const ingest = await ingestEvents(
            {
              ...harness.ticketDeps,
              sourceKinds: SOURCE_KINDS,
              redact: await scope.resolve(redactUtility),
              fingerprint: await scope.resolve(fingerprintUtility),
            },
            { errorSourceKey: 'dev', events: [backendLogEvent()] },
          );
          const key = ingest.status === 'ok' ? ingest.needsTriage[0]?.ticketKey : undefined;
          if (key === undefined) throw new Error('ingest opened no ticket');

          const outcome = await harness.tool(harness.memberToken, 'retriage', { key });

          expect(outcome).toMatchObject({ isError: true, data: { error: 'internal_error' } });
          expect(outcome.text).not.toContain('4711');
          expect(harness.logs.filter((line) => line.msg !== CALL_EVENT)).toEqual([
            {
              level: 'error',
              msg: 'desk mcp tool failed',
              attributes: { 'error.source': 'mcp.tool', tool: 'retriage', 'exception.type': 'Error' },
            },
          ]);
        },
        { triage: queue },
      );
    },
  );

  test.concurrent('create_ticket answers no_initial_status while the workflow has no initial status', async () => {
    await withMcp(async (harness) => {
      const args = {
        type: 'bug',
        title: 'The export button does nothing',
        summary: 'Pressing export on the list changes nothing.',
        reproduction: '1. Open the list. 2. Press export.',
        expectedResult: 'A file is downloaded.',
        environments: ['dev'],
      };
      await harness.ticketDeps.db
        .update(workflowStatuses)
        .set({ isInitial: false })
        .where(eq(workflowStatuses.isInitial, true));

      const outcome = await harness.tool(harness.memberToken, 'create_ticket', args);

      expect(outcome).toMatchObject({ isError: true, data: { error: 'no_initial_status' } });
      expect(await harness.ticketDeps.db.select().from(tickets)).toEqual([]);
    });
  });

  test.concurrent('set_fix_required refuses a URL that is no GitHub pull request as invalid_pull_url', async () => {
    await withMcp(async (harness) => {
      const key = await seedTicket(harness, 'Fix by URL');
      const call = (url: string) => harness.tool(harness.memberToken, 'set_fix_required', { key, url, required: true });

      const issue = await call('https://github.com/acme/shop/issues/80');
      const bare = await call('https://github.com/acme/shop');
      const unknownFix = await call('https://github.com/acme/shop/pull/80');

      expect([issue, bare].map((outcome) => outcome.data)).toEqual([
        { error: 'invalid_pull_url' },
        { error: 'invalid_pull_url' },
      ]);
      expect(unknownFix.data).toEqual({ error: 'fix_not_found' });
    });
  });

  test.concurrent('set_fix_required refuses a pull request URL on any other host or scheme', async () => {
    await withMcp(async (harness) => {
      const key = await seedTicket(harness, 'Fix by foreign URL');
      const call = (url: string) => harness.tool(harness.memberToken, 'set_fix_required', { key, url, required: true });

      const foreign = await call('https://example.com/acme/shop/pull/80');
      const plain = await call('http://github.com/acme/shop/pull/80');
      const port = await call('https://github.com:8443/acme/shop/pull/80');

      expect([foreign, plain, port].map((outcome) => outcome.data)).toEqual([
        { error: 'invalid_pull_url' },
        { error: 'invalid_pull_url' },
        { error: 'invalid_pull_url' },
      ]);
    });
  });

  test.concurrent('retriage answers agent_disabled when the server has no API key', async () => {
    await withMcp(async (harness) => {
      const key = await seedTicket(harness, 'No agent');

      const outcome = await harness.tool(harness.memberToken, 'retriage', { key });

      expect(outcome).toMatchObject({ isError: true, data: { error: 'agent_disabled' } });
    });
  });
});

describe('MCP bearer gate, host validation and rate limit', () => {
  const listBody = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });

  test.concurrent(
    'a request without a bearer token is 401 with a Bearer challenge, before the body is parsed',
    async () => {
      await withMcp(async (harness) => {
        const missing = await harness.raw({ body: listBody });
        expect(missing.status).toBe(401);
        expect(missing.headers.get('www-authenticate')).toMatch(/^Bearer /);
        expect(await missing.json()).toMatchObject({ error: 'invalid_token' });

        const garbageBody = await harness.raw({ body: '{not json' });
        expect(garbageBody.status).toBe(401);

        const cookieOnly = await harness.raw({ body: listBody, headers: { cookie: 'desk_session=abc' } });
        expect(cookieOnly.status).toBe(401);
      });
    },
  );

  test.concurrent('unknown, revoked and expired tokens are 401', async () => {
    await withMcp(async (harness) => {
      const unknown = await harness.raw({ bearer: `dsk_${'A'.repeat(43)}`, body: listBody });
      expect(unknown.status).toBe(401);
      expect(unknown.headers.get('www-authenticate')).toContain('invalid_token');

      const doomed = await mintTokenFor(harness.deps, harness.memberId);
      const principal = await verifyToken(harness.deps, doomed);
      if (principal === null) throw new Error('fresh token did not verify');
      await revokeToken({ ...harness.deps, access: SYSTEM_ACCESS }, { tokenId: principal.tokenId, principal });
      const revoked = await harness.raw({ bearer: doomed, body: listBody });
      expect(revoked.status).toBe(401);
    });
  });

  test.concurrent('a token past its expiry is 401', async () => {
    const database = await createTestDatabase('seeded', 'healthcare-de');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const deps = await resolveAuthDeps(scope);
      const redact = await scope.resolve(redactUtility);
      const userId = await insertUser(deps, { login: 'erin', role: 'member' });
      const token = await mintTokenFor(deps, userId, { ttlDays: 1 });
      const later = clockAt(deps.clock, deps.clock.now().add({ hours: 48 }));
      const app = createApp({
        login: UNUSED_LOGIN,
        ...deps,
        clock: later,
        version: 'test',
        publicUrl: PUBLIC_URL,
        bootstrapToken: null,
        resolveSession: noSession,
        mcp: (ticketDeps) =>
          createDeskMcpEndpoint({
            auth: { ...deps, clock: later },
            tickets: ticketDeps,
            version: 'test',
            sourceKinds: SOURCE_KINDS,
            redact,
            log: silentLog,
            projectAccess: everyProject,
          }),
        projectAccess: everyProject,
      });
      const response = await app.request(`${PUBLIC_URL}/mcp`, {
        method: 'POST',
        headers: {
          host: PUBLIC_HOST,
          accept: ACCEPT,
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: listBody,
      });
      expect(response.status).toBe(401);
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });

  test.concurrent('collector tokens are refused with 403 insufficient_scope', async () => {
    await withMcp(async (harness) => {
      const errorSourceId = await insertErrorSource(harness.deps, 'staging');
      const collectorId = await insertUser(harness.deps, { login: 'collector-staging', role: 'collector' });
      const collector = await mintTokenFor(harness.deps, collectorId, { scope: 'collector', errorSourceId });
      const response = await harness.raw({ bearer: collector, body: listBody });
      expect(response.status).toBe(403);
      expect(response.headers.get('www-authenticate')).toContain('insufficient_scope');
    });
  });

  test.concurrent('collector tokens cannot call group_ticket or ungroup_ticket', async () => {
    await withMcp(async (harness) => {
      const errorSourceId = await insertErrorSource(harness.deps, 'staging');
      const collectorId = await insertUser(harness.deps, { login: 'collector-staging', role: 'collector' });
      const collector = await mintTokenFor(harness.deps, collectorId, { scope: 'collector', errorSourceId });
      for (const [name, args] of [
        ['group_ticket', { key: 'DESK-1', under: 'DESK-2' }],
        ['ungroup_ticket', { key: 'DESK-1' }],
      ] as const) {
        const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
        const response = await harness.raw({ bearer: collector, body });
        expect(response.status).toBe(403);
      }
    });
  });

  test.concurrent('a foreign Host or Origin is refused (DNS rebinding protection)', async () => {
    await withMcp(async (harness) => {
      const foreignHost = await harness.raw({
        bearer: harness.memberToken,
        body: listBody,
        headers: { host: 'evil.example' },
      });
      expect(foreignHost.status).toBe(403);
      const foreignOrigin = await harness.raw({
        bearer: harness.memberToken,
        body: listBody,
        headers: { origin: 'https://evil.example' },
      });
      expect(foreignOrigin.status).toBe(403);
      const localhost = await harness.raw({
        bearer: harness.memberToken,
        body: listBody,
        headers: { host: 'localhost:3600' },
      });
      expect(localhost.status).toBe(200);
    });
  });

  test.concurrent('rejected requests are logged without their content', async () => {
    await withMcp(async (harness) => {
      const secret = 'patient-Erika-Mustermann-4711';
      const body = {
        jsonrpc: '2.0',
        id: 7,
        method: 'resources/read',
        params: { uri: `desk://${secret}`, _meta: metaFor('modern') },
      };
      const response = await harness.raw({
        bearer: harness.memberToken,
        headers: { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'resources/read' },
        body: JSON.stringify(body),
      });
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(harness.logs.length).toBeGreaterThan(0);
      expect(JSON.stringify(harness.logs)).not.toContain(secret);
      expect(harness.logs).toContainEqual({
        level: 'warn',
        msg: 'desk mcp request rejected',
        attributes: { 'exception.type': 'Error' },
      });
    });
  });

  test.concurrent('subscriptions/listen streams are refused (the server pushes no notifications)', async () => {
    await withMcp(async (harness) => {
      const outcome = await harness.rpc(harness.memberToken, 'subscriptions/listen', {});
      expect(outcome.envelope.error?.code).toBe(-32603);
    });
  });

  test.concurrent('GET /mcp is not served by the stateless endpoint', async () => {
    await withMcp(async (harness) => {
      const response = await harness.raw({ method: 'GET', bearer: harness.memberToken });
      expect(response.status).toBe(405);
    });
  });

  test.concurrent('requests over the per-token budget get 429 with Retry-After', async () => {
    await withMcp(
      async (harness) => {
        const first = await harness.raw({ bearer: harness.memberToken, body: listBody });
        const second = await harness.raw({ bearer: harness.memberToken, body: listBody });
        const third = await harness.raw({ bearer: harness.memberToken, body: listBody });
        expect([first.status, second.status]).toEqual([200, 200]);
        expect(third.status).toBe(429);
        expect(Number(third.headers.get('retry-after'))).toBeGreaterThan(0);
        const otherToken = await harness.raw({ bearer: harness.adminToken, body: listBody });
        expect(otherToken.status).toBe(200);
      },
      { rateLimit: { perClient: { limit: 100, windowSeconds: 60 }, perToken: { limit: 2, windowSeconds: 60 } } },
    );
  });

  test.concurrent('a non-canonical Authorization header is 401, so the per-token budget cannot be dodged', async () => {
    await withMcp(
      async (harness) => {
        const first = await harness.raw({ bearer: harness.memberToken, body: listBody });
        const second = await harness.raw({ bearer: harness.memberToken, body: listBody });
        const limited = await harness.raw({ bearer: harness.memberToken, body: listBody });
        expect([first.status, second.status, limited.status]).toEqual([200, 200, 429]);
        const statuses: number[] = [];
        for (const variant of [
          `Bearer ${harness.memberToken},one`,
          `Bearer ${harness.memberToken} two`,
          `Bearer  ${harness.memberToken}`,
          `Basic ${harness.memberToken}`,
        ]) {
          const response = await harness.raw({ body: listBody, headers: { authorization: variant } });
          expect([401, 429], variant).toContain(response.status);
          statuses.push(response.status);
        }
        expect(statuses[0]).toBe(401);
      },
      { rateLimit: { perClient: { limit: 100, windowSeconds: 60 }, perToken: { limit: 2, windowSeconds: 60 } } },
    );
  });

  test.concurrent(
    'a request that does not accept both JSON and event streams is 406, after the bearer check',
    async () => {
      await withMcp(async (harness) => {
        const bearer = harness.memberToken;
        const none = await harness.raw({ bearer, body: listBody, withoutAccept: true });
        const jsonOnly = await harness.raw({ bearer, body: listBody, headers: { accept: 'application/json' } });
        const streamOnly = await harness.raw({ bearer, body: listBody, headers: { accept: 'text/event-stream' } });
        const unauthenticated = await harness.raw({ body: listBody, withoutAccept: true });

        expect([none.status, jsonOnly.status, streamOnly.status, unauthenticated.status]).toEqual([406, 406, 406, 401]);
        expect((await readEnvelope(none)).error).toMatchObject({
          code: -32000,
          message: expect.stringContaining('Not Acceptable'),
        });
      });
    },
  );

  test.concurrent('the Bearer scheme is matched in any letter case and the token is not', async () => {
    await withMcp(async (harness) => {
      const token = harness.memberToken;
      const statuses: number[] = [];
      for (const authorization of [`bearer ${token}`, `BEARER ${token}`, `Bearer ${token.toUpperCase()}`]) {
        statuses.push((await harness.raw({ body: listBody, headers: { authorization } })).status);
      }

      expect(statuses).toEqual([200, 200, 401]);
    });
  });

  test.concurrent(
    'the token of a disabled owner is 401 on /mcp and works again once the owner is enabled',
    async () => {
      await withMcp(async (harness) => {
        const disable = (disabled: boolean) =>
          updateUser(
            { ...harness.deps, access: SYSTEM_ACCESS },
            { userId: harness.memberId, patch: { disabled }, actor: harness.adminId },
          );
        const status = async () => (await harness.raw({ bearer: harness.memberToken, body: listBody })).status;

        const before = await status();
        expect((await disable(true)).status).toBe('updated');
        const whileDisabled = await harness.raw({ bearer: harness.memberToken, body: listBody });
        expect((await disable(false)).status).toBe('updated');
        const after = await status();

        expect([before, whileDisabled.status, after]).toEqual([200, 401, 200]);
        expect(whileDisabled.headers.get('www-authenticate')).toContain('invalid_token');
      });
    },
  );

  test.concurrent('the shipped budget is 240 requests a minute for one token', async () => {
    await withMcp(async (harness) => {
      const statuses: number[] = [];
      for (let request = 0; request < 241; request += 1) {
        statuses.push((await harness.raw({ bearer: harness.memberToken, body: listBody })).status);
      }
      const otherToken = await harness.raw({ bearer: harness.adminToken, body: listBody });

      expect(statuses.slice(0, 240).every((status) => status === 200)).toBe(true);
      expect(statuses[240]).toBe(429);
      expect(otherToken.status).toBe(200);
    });
  });

  test.concurrent(
    'the shipped budget is 600 requests a minute for one client, whatever tokens it presents',
    async () => {
      await withMcp(async (harness) => {
        const statuses: number[] = [];
        for (let attempt = 0; attempt < 601; attempt += 1) {
          const bearer = `dsk_${String(attempt).padStart(43, '0')}`;
          statuses.push((await harness.raw({ bearer, body: listBody })).status);
        }

        expect(statuses.slice(0, 600).every((status) => status === 401)).toBe(true);
        expect(statuses[600]).toBe(429);
      });
    },
  );

  test.concurrent('requests over the per-client budget get 429 even with rotating tokens', async () => {
    await withMcp(
      async (harness) => {
        const statuses: number[] = [];
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const response = await harness.raw({ bearer: `dsk_${String(attempt).repeat(43)}`, body: listBody });
          statuses.push(response.status);
        }
        expect(statuses).toEqual([401, 401, 401, 429]);
      },
      { rateLimit: { perClient: { limit: 3, windowSeconds: 60 }, perToken: { limit: 100, windowSeconds: 60 } } },
    );
  });
});

describe('MCP call telemetry over /mcp', () => {
  const PRIVATE_ARGUMENT = 'private-argument-4711';

  const CallEvent = z
    .object({
      tool: z.string(),
      outcome: z.string(),
      httpStatus: z.number(),
      durationMs: z.number(),
      responseBytes: z.number(),
    })
    .strict();

  const callEvents = (harness: Harness) =>
    harness.logs.filter((line) => line.msg === CALL_EVENT).map((line) => CallEvent.parse(line.attributes));

  async function callBytes(harness: Harness, name: string, args: Record<string, unknown>, era: Era): Promise<number> {
    const headers =
      era === 'modern' ? { 'mcp-protocol-version': MODERN_VERSION, 'mcp-method': 'tools/call', 'mcp-name': name } : {};
    const body = {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args, _meta: metaFor(era) },
    };
    const response = await harness.raw({ bearer: harness.memberToken, headers, body: JSON.stringify(body) });
    return new TextEncoder().encode(await response.text()).byteLength;
  }

  test.concurrent(
    'each tools/call logs one event naming the tool and its outcome, in both eras, and never an argument',
    async () => {
      const queue: TriageQueue = {
        enabled: true,
        enqueue: () => {
          throw new Error(`queue exploded ${PRIVATE_ARGUMENT}`);
        },
        holds: () => false,
        drain: async () => undefined,
      };
      await withMcp(
        async (harness) => {
          await insertErrorSource(harness.deps, 'dev');
          const scope = createScope();
          const ingest = await ingestEvents(
            {
              ...harness.ticketDeps,
              sourceKinds: SOURCE_KINDS,
              redact: await scope.resolve(redactUtility),
              fingerprint: await scope.resolve(fingerprintUtility),
            },
            { errorSourceKey: 'dev', events: [backendLogEvent()] },
          );
          const key = ingest.status === 'ok' ? ingest.needsTriage[0]?.ticketKey : undefined;
          if (key === undefined) throw new Error('ingest opened no ticket');
          const cases: [string, Record<string, unknown>, string, string][] = [
            ['whoami', {}, 'whoami', 'ok'],
            ['get_ticket', { key: 'DESK-9999' }, 'get_ticket', 'ticket_not_found'],
            ['retriage', { key }, 'retriage', 'internal_error'],
            ['whoami', { [PRIVATE_ARGUMENT]: PRIVATE_ARGUMENT }, 'whoami', 'invalid_input'],
            [`no_such_tool_${PRIVATE_ARGUMENT}`, {}, 'unknown', 'invalid_params'],
            [
              'set_workflow',
              { revision: PRIVATE_ARGUMENT, statuses: [], transitions: [] },
              'set_workflow',
              'invalid_params',
            ],
          ];

          for (const era of ['legacy', 'modern'] as const) {
            for (const [name, args, tool, outcome] of cases) {
              const before = callEvents(harness).length;
              const answered = await harness.rpc(harness.memberToken, 'tools/call', { name, arguments: args }, era);
              const events = callEvents(harness);

              expect(answered.status, `${era} ${name}`).toBe(200);
              expect(events, `${era} ${name}`).toHaveLength(before + 1);
              expect(events.at(-1), `${era} ${name}`).toMatchObject({ tool, outcome, httpStatus: 200 });
            }
          }

          expect(JSON.stringify(harness.logs)).not.toContain(PRIVATE_ARGUMENT);
        },
        { triage: queue },
      );
    },
  );

  test.concurrent('the event counts the response bytes as sent and a duration, in both eras', async () => {
    await withMcp(async (harness) => {
      for (const era of ['legacy', 'modern'] as const) {
        const sent = await callBytes(harness, 'whoami', {}, era);
        const event = callEvents(harness).at(-1);

        expect(event?.responseBytes, era).toBe(sent);
        expect(sent, era).toBeGreaterThan(0);
        expect(event?.durationMs, era).toBeGreaterThanOrEqual(0);
      }
    });
  });

  test.concurrent(
    'a legacy batch logs one event per tool call in request order, each with the bytes of its own reply',
    async () => {
      await withMcp(async (harness) => {
        const call = (id: number, name: string, args: Record<string, unknown>) => ({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name, arguments: args },
        });
        const batch = [
          call(11, 'whoami', {}),
          call(12, 'get_ticket', { key: 'DESK-9999' }),
          { jsonrpc: '2.0', id: 13, method: 'tools/list', params: {} },
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          call(14, 'whoami', { [PRIVATE_ARGUMENT]: PRIVATE_ARGUMENT }),
        ];

        const response = await harness.raw({ bearer: harness.memberToken, body: JSON.stringify(batch) });
        const sent = await response.text();
        const bytesOfReply = new Map<number, number>();
        for (const frame of sent.split('\n\n').filter((part) => part.length > 0)) {
          const data = frame.split('\n').find((line) => line.startsWith('data:'));
          const id = z.object({ id: z.number() }).parse(JSON.parse(data?.slice('data:'.length) ?? 'null')).id;
          bytesOfReply.set(id, new TextEncoder().encode(`${frame}\n\n`).byteLength);
        }

        expect(response.status).toBe(200);
        expect(bytesOfReply.size).toBe(4);
        expect(callEvents(harness)).toMatchObject([
          { tool: 'whoami', outcome: 'ok', httpStatus: 200, responseBytes: bytesOfReply.get(11) },
          { tool: 'get_ticket', outcome: 'ticket_not_found', httpStatus: 200, responseBytes: bytesOfReply.get(12) },
          { tool: 'whoami', outcome: 'invalid_input', httpStatus: 200, responseBytes: bytesOfReply.get(14) },
        ]);
        expect(JSON.stringify(harness.logs)).not.toContain(PRIVATE_ARGUMENT);
      });
    },
  );

  test.concurrent('every tool the server lists is logged under its own name, never as unknown', async () => {
    await withMcp(async (harness) => {
      const listed = await harness.rpc(harness.adminToken, 'tools/list', {}, 'modern');
      const names = ToolList.parse(listed.envelope.result).tools.map((entry) => entry.name);
      const logged: { tool: string; outcome: string }[] = [];

      for (const name of names) {
        await harness.rpc(
          harness.adminToken,
          'tools/call',
          { name, arguments: { [PRIVATE_ARGUMENT]: PRIVATE_ARGUMENT } },
          'modern',
        );
        const event = callEvents(harness).at(-1);
        logged.push({ tool: event?.tool ?? '', outcome: event?.outcome ?? '' });
      }

      expect(names.length).toBeGreaterThan(40);
      expect(logged).toEqual(names.map((tool) => ({ tool, outcome: 'invalid_input' })));
      expect(callEvents(harness)).toHaveLength(names.length);
    });
  });

  test.concurrent('initialize, tools/list, a refused bearer and a GET log no call event', async () => {
    await withMcp(async (harness) => {
      await harness.rpc(
        harness.memberToken,
        'initialize',
        { protocolVersion: LEGACY_VERSION, capabilities: {}, clientInfo: { name: 'spec', version: '1' } },
        'legacy',
      );
      await harness.rpc(harness.memberToken, 'tools/list', {}, 'legacy');
      await harness.rpc(harness.memberToken, 'tools/list', {}, 'modern');
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'whoami', arguments: {} },
      });
      const refused = await harness.raw({ bearer: `dsk_${'0'.repeat(43)}`, body });
      const get = await harness.raw({ method: 'GET', bearer: harness.memberToken });

      expect([refused.status, get.status]).toEqual([401, 405]);
      expect(callEvents(harness)).toEqual([]);
    });
  });
});

describe('search_tickets and the words of a mirrored GitHub issue', () => {
  const REPO = 'acme/shop';
  const BodySearched = z.object({
    tickets: z.array(z.object({ key: z.string() })),
    total: z.number(),
    githubBodySearch: z.enum(['complete', 'partial', 'rate_limited', 'unavailable', 'skipped']).nullish(),
  });

  function scripted(coverage: 'complete' | 'partial', numbers: number[]) {
    const requests: { text: string; repos: readonly string[] }[] = [];
    const bodySearch: IssueBodySearch = {
      search: async (request) => {
        requests.push({ text: request.text, repos: [...request.repos] });
        return { coverage, hits: numbers.map((number) => ({ repo: REPO, number, nodeId: `I_${number}` })) };
      },
    };
    return { bodySearch, requests };
  }

  async function mirror(harness: Harness, number: number, title: string): Promise<string> {
    const created = await createTicket(harness.ticketDeps, {
      source: 'github',
      fields: { title },
      actor: GITHUB_MIRROR_ACTOR,
      github: {
        repo: REPO,
        issueNumber: number,
        issueUrl: `https://github.com/${REPO}/issues/${number}`,
        labels: [],
        updatedAt: harness.ticketDeps.clock.nowDate(),
      },
    });
    if (created.status !== 'created') throw new Error(created.status);
    const now = harness.ticketDeps.clock.nowDate();
    await harness.ticketDeps.db.insert(issuePublications).values({
      id: harness.ticketDeps.ids.generate(),
      ticketId: created.ticket.id,
      issueNumber: number,
      issueNodeId: `I_${number}`,
      repo: REPO,
      createdAt: now,
      createdBy: 'github',
    });
    return created.ticket.key;
  }

  test.concurrent(
    'a team member finds a mirrored issue by a word of its body and is told how far GitHub was read',
    async () => {
      const { bodySearch, requests } = scripted('complete', [11]);
      await withMcp(
        async (harness) => {
          const slow = await mirror(harness, 11, 'Export is slow');
          await mirror(harness, 12, 'Login redirect');

          const found = await harness.tool(harness.memberToken, 'search_tickets', { text: 'nightly export' });

          expect(found.isError).toBe(false);
          const parsed = BodySearched.parse(found.data);
          expect(parsed.tickets.map((ticket) => ticket.key)).toEqual([slow]);
          expect(parsed).toMatchObject({ total: 1, githubBodySearch: 'complete' });
          expect(requests).toEqual([{ text: 'nightly export', repos: [REPO] }]);
        },
        { bodySearch },
      );
    },
  );

  test.concurrent(
    'the answer says partial when GitHub was only read in part, and still lists what matched',
    async () => {
      const { bodySearch } = scripted('partial', [11]);
      await withMcp(
        async (harness) => {
          const slow = await mirror(harness, 11, 'Export is slow');

          const found = BodySearched.parse(
            (await harness.tool(harness.memberToken, 'search_tickets', { text: 'nightly export', repo: REPO })).data,
          );

          expect(found.tickets.map((ticket) => ticket.key)).toEqual([slow]);
          expect(found.githubBodySearch).toBe('partial');
        },
        { bodySearch },
      );
    },
  );

  test.concurrent('a reader outside the team neither reaches GitHub nor sees a coverage word', async () => {
    const { bodySearch, requests } = scripted('complete', [11]);
    await withMcp(
      async (harness) => {
        await mirror(harness, 11, 'Export is slow');

        const found = await harness.tool(harness.outsiderToken, 'search_tickets', { text: 'nightly export' });

        expect(found.isError).toBe(false);
        expect(found.data).not.toHaveProperty('githubBodySearch');
        expect(BodySearched.parse(found.data)).toMatchObject({ tickets: [], total: 0 });
        expect(requests).toEqual([]);
      },
      { bodySearch },
    );
  });

  test.concurrent(
    'without a text, or without a body search configured, the answer carries no coverage word',
    async () => {
      const { bodySearch, requests } = scripted('complete', [11]);
      await withMcp(
        async (harness) => {
          await mirror(harness, 11, 'Export is slow');

          const noText = await harness.tool(harness.memberToken, 'search_tickets', {});

          expect(noText.data).not.toHaveProperty('githubBodySearch');
          expect(requests).toEqual([]);
        },
        { bodySearch },
      );
      await withMcp(async (harness) => {
        await mirror(harness, 11, 'Export is slow');

        const found = await harness.tool(harness.memberToken, 'search_tickets', { text: 'export' });

        expect(found.data).not.toHaveProperty('githubBodySearch');
        expect(BodySearched.parse(found.data).total).toBe(1);
      });
    },
  );
});

describe('changing labels and people one by one over /mcp', () => {
  const Changed = z.object({
    ticket: z.object({
      labels: z.array(z.string()),
      assignees: z.array(z.object({ handle: z.string() })),
      assignee: z.object({ handle: z.string() }).nullable(),
    }),
  });
  const labelsOf = (data: unknown) => Changed.parse(data).ticket.labels;
  const handlesOf = (data: unknown) => Changed.parse(data).ticket.assignees.map((person) => person.handle);

  function on(harness: Harness, key: string) {
    return {
      patch: (patch: Record<string, unknown>, token = harness.memberToken) =>
        harness.tool(token, 'update_ticket_fields', { key, patch }),
      people: (args: Record<string, unknown>, token = harness.memberToken) =>
        harness.tool(token, 'set_ticket_assignees', { key, ...args }),
      read: async (token = harness.adminToken) => (await harness.tool(token, 'get_ticket', { key })).data,
      rows: async (field: string) =>
        ((await getTicketHistory(harness.ticketDeps, key, { limit: 50, offset: 0 })) ?? []).filter(
          (row) => row.field === field,
        ),
    };
  }

  const member = (harness: Harness, login: string) => insertUser(harness.deps, { login, role: 'member' });

  const lockOut = (harness: Harness, userId: string) =>
    harness.ticketDeps.db.update(users).set({ disabled: true }).where(eq(users.id, userId));

  const loginOf = (harness: Harness, userId: string, githubLogin: string) =>
    harness.ticketDeps.db.update(users).set({ githubLogin }).where(eq(users.id, userId));

  const refusedAsArguments = (outcome: ToolOutcome) => [
    outcome.isError,
    outcome.text.includes('Input validation error'),
  ];

  test.concurrent('two clients that read the same ticket and each add a label both keep it', async () => {
    await withMcp(async (harness) => {
      const ticket = on(harness, await seedTicket(harness, 'Shared labels'));
      await ticket.patch({ labels: ['checkout'] });
      const read = [await ticket.read(), await ticket.read(harness.memberToken)];
      expect(read.map(labelsOf)).toEqual([['checkout'], ['checkout']]);

      const written = await Promise.all([
        ticket.patch({ addLabels: ['flaky'] }, harness.adminToken),
        ticket.patch({ addLabels: ['urgent'] }),
      ]);

      expect(written.map((outcome) => outcome.isError)).toEqual([false, false]);
      expect(labelsOf(await ticket.read())).toEqual(['checkout', 'flaky', 'urgent']);
    });
  });

  test.concurrent('labels and the other fields change together, with one labels row in the history', async () => {
    await withMcp(async (harness) => {
      const ticket = on(harness, await seedTicket(harness, 'Together'));
      await ticket.patch({ labels: ['cart', 'voucher'] });

      const both = await ticket.patch({
        priority: 'P1',
        addLabels: ['flaky', 'cart'],
        removeLabels: ['voucher', 'never-there'],
      });

      expect(both.data).toMatchObject({ ticket: { priority: 'P1', labels: ['cart', 'flaky'] } });
      expect(both.data.changed).toEqual(expect.arrayContaining(['priority', 'labels']));
      expect((await ticket.rows('labels')).map((row) => [row.from, row.to])).toEqual([
        [[], ['cart', 'voucher']],
        [
          ['cart', 'voucher'],
          ['cart', 'flaky'],
        ],
      ]);
      const nothing = await ticket.patch({ removeLabels: ['never-there'] });
      expect(nothing.data).toMatchObject({ changed: [], ticket: { labels: ['cart', 'flaky'] } });
      expect(await ticket.rows('labels')).toHaveLength(2);
    });
  });

  test.concurrent('upper and lower case are two labels, as in the web', async () => {
    await withMcp(async (harness) => {
      await harness.ticketDeps.db.update(projects).set({ privacy: 'standard' });
      const ticket = on(harness, await seedTicket(harness, 'Case'));
      await ticket.patch({ labels: ['Auth'] });

      expect(labelsOf((await ticket.patch({ addLabels: ['auth'] })).data)).toEqual(['Auth', 'auth']);
      expect((await ticket.patch({ removeLabels: ['AUTH'] })).data).toMatchObject({
        changed: [],
        ticket: { labels: ['Auth', 'auth'] },
      });
      expect(labelsOf((await ticket.patch({ removeLabels: ['Auth'] })).data)).toEqual(['auth']);
    });
  });

  test.concurrent('the whole list beside one label, a 51st label and a secret change nothing at all', async () => {
    await withMcp(async (harness) => {
      await insertProjects(harness.deps, [{ key: 'KIOSK', name: 'Kiosk', isDefault: false, repos: ['acme/kiosk'] }]);
      const ticket = on(harness, await seedTicket(harness, 'Refusals'));
      for (const beside of [{ addLabels: ['a'] }, { removeLabels: ['a'] }]) {
        const mixed = await ticket.patch({ labels: ['b'], priority: 'P1', ...beside });
        expect(refusedAsArguments(mixed)).toEqual([true, true]);
      }
      const many = Array.from({ length: 50 }, (_, index) => `label-${index}`);
      await ticket.patch({ labels: many });

      const over = await ticket.patch({ priority: 'P1', project: 'KIOSK', addLabels: ['one-more'] });
      expect([over.isError, over.data]).toEqual([true, { error: 'too_many_labels' }]);
      const secret = await ticket.patch({
        priority: 'P2',
        addLabels: ['password=Tr0ub4dor'],
        removeLabels: ['label-1'],
      });
      expect([secret.isError, secret.data]).toMatchObject([
        true,
        { error: 'text_refused', fields: [{ field: 'labels', rule: 'secret' }] },
      ]);
      const patient = await ticket.patch({ addLabels: ['patient Mustermann'] });
      expect(patient.data).toMatchObject({ error: 'text_refused', fields: [{ field: 'labels', rule: 'proper_noun' }] });
      expect(await ticket.read()).toMatchObject({
        ticket: { priority: null, project: { key: 'DESK' }, labels: [...many].sort() },
      });

      const swapped = await ticket.patch({ addLabels: ['one-more'], removeLabels: ['label-1'] });
      expect(swapped.isError).toBe(false);
      expect(labelsOf(swapped.data)).toContain('one-more');
    });
  });

  test.concurrent('two clients that each add a person both keep them, and the first stays first', async () => {
    await withMcp(async (harness) => {
      await member(harness, 'dora');
      const ticket = on(harness, await seedTicket(harness, 'Two add'));
      await ticket.people({ assignees: ['alice'] });

      const written = await Promise.all([
        ticket.people({ add: ['carol'] }, harness.adminToken),
        ticket.people({ add: ['dora'] }),
      ]);

      expect(written.map((outcome) => outcome.isError)).toEqual([false, false]);
      const [first, ...others] = handlesOf(await ticket.read());
      expect([first, others.sort()]).toEqual(['alice', ['carol', 'dora']]);
      expect((await ticket.people({ add: ['carol'] })).data).toMatchObject({ changed: false });
    });
  });

  test.concurrent('somebody is added beside a locked-out person, who stays until taken off by name', async () => {
    await withMcp(async (harness) => {
      const gone = await member(harness, 'gone');
      await loginOf(harness, gone, 'Gone-GH');
      const ticket = on(harness, await seedTicket(harness, 'Locked out'));
      await ticket.people({ assignees: ['gone', 'bob'] });
      await lockOut(harness, gone);

      const whole = await ticket.people({ assignees: ['gone', 'bob', 'carol'] });
      const added = await ticket.people({ add: ['carol'] });

      expect(whole.data).toMatchObject({ error: 'assignee_invalid' });
      expect([added.data.changed, handlesOf(added.data)]).toEqual([true, ['gone', 'bob', 'carol']]);
      const taken = await ticket.people({ remove: ['gone-gh'] });
      expect([handlesOf(taken.data), Changed.parse(taken.data).ticket.assignee]).toEqual([
        ['bob', 'carol'],
        { handle: 'bob' },
      ]);
    });
  });

  test.concurrent('taking off names an id, a handle or a login, keeps the order and leaves others be', async () => {
    await withMcp(async (harness) => {
      const locked = await member(harness, 'locked');
      await lockOut(harness, locked);
      const ticket = on(harness, await seedTicket(harness, 'Order'));
      await ticket.people({ assignees: ['alice', 'bob', 'carol'] });
      const peopleAfter = async (args: Record<string, unknown>) => handlesOf((await ticket.people(args)).data);

      expect(await peopleAfter({ remove: [harness.memberId] })).toEqual(['alice', 'carol']);
      expect(await peopleAfter({ add: ['bob'] })).toEqual(['alice', 'carol', 'bob']);
      expect(await peopleAfter({ remove: [`id:${harness.outsiderId}`], add: [] })).toEqual(['alice', 'bob']);
      expect(await peopleAfter({ remove: ['ALICE'], add: ['carol'] })).toEqual(['bob', 'carol']);
      for (const elsewhere of ['alice', 'locked']) {
        expect((await ticket.people({ remove: [elsewhere] })).data).toMatchObject({ changed: false });
      }
      expect(await peopleAfter({ add: ['alice'], remove: ['alice'] })).toEqual(['bob', 'carol']);
      expect(await ticket.rows('assignees')).toHaveLength(5);
    });
  });

  test.concurrent('a name that fits nobody is refused with its list and place, and nothing changes', async () => {
    await withMcp(async (harness) => {
      const locked = await member(harness, 'locked');
      await lockOut(harness, locked);
      const shared = await member(harness, 'shared');
      await loginOf(harness, shared, 'shared-account');
      await loginOf(harness, harness.memberId, 'shared');
      const ticket = on(harness, await seedTicket(harness, 'Nobody'));
      await ticket.people({ assignees: [harness.memberId, shared] });

      const problems = async (args: Record<string, unknown>) => (await ticket.people(args)).data;

      expect(await problems({ remove: ['bob', 'nobody'] })).toEqual({
        error: 'assignee_invalid',
        problems: [{ reason: 'unknown', index: 1, list: 'remove' }],
      });
      expect(await problems({ add: ['carol', 'locked'], remove: ['shared'] })).toEqual({
        error: 'assignee_invalid',
        problems: [
          { reason: 'unknown', index: 1, list: 'add' },
          { reason: 'ambiguous', index: 0, list: 'remove' },
        ],
      });
      expect(handlesOf(await ticket.read())).toEqual(['bob', 'shared']);
    });
  });

  test.concurrent('both forms at once, or none of them, are refused as arguments', async () => {
    await withMcp(async (harness) => {
      const ticket = on(harness, await seedTicket(harness, 'Forms'));
      await ticket.people({ assignees: ['bob'] });

      for (const args of [
        { assignees: ['carol'], add: ['alice'] },
        { assignees: [], remove: ['bob'] },
        { assignees: ['carol'], add: [] },
        {},
      ]) {
        expect(refusedAsArguments(await ticket.people(args)), JSON.stringify(args)).toEqual([true, true]);
      }
      expect(handlesOf(await ticket.read())).toEqual(['bob']);
    });
  });

  test.concurrent('search_errors names what its words are looked for in, and no tool says triage agent', async () => {
    await withMcp(async (harness) => {
      const search = await toolSchema(harness, 'search_errors');
      const { description } = z.object({ description: z.string() }).parse(search.inputSchema.properties.text);
      const listed = await harness.rpc(harness.adminToken, 'tools/list', {});

      for (const read of ['key', 'ref', 'service', 'labels', 'people']) expect(description).toContain(read);
      expect(JSON.stringify(listed.envelope.result)).not.toMatch(/triage agent/i);
    });
  });
});
