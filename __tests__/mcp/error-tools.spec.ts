import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { sanitizeErrorEvent } from '@desk/domain/ingest.ts';
import { everyProject } from '@desk/domain/project-access.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { TICKET_TITLE } from '@desk/domain/ticket-templates.ts';
import type { TriageJob, TriageQueue } from '@desk/domain/triage-queue.ts';
import type { IssueWatcher } from '@desk/github/issue-watcher.ts';
import { ATTACHMENT_MCP_TOOL_NAMES } from '@desk/mcp/attachment-tools.ts';
import { createDeskMcpEndpoint, DESK_MCP_SERVER_NAME } from '@desk/mcp/server.ts';
import { DESK_MCP_TOOL_NAMES } from '@desk/mcp/tools.ts';
import { WORK_MCP_TOOL_NAMES } from '@desk/mcp/work-tools.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { logCaptures, spanCaptures, traceIds } from '@tests/fixtures/correlated-events.ts';
import { erroredSpanEvent, frontendOtlpEvent } from '@tests/fixtures/error-events.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { corpusHits, phiMessageEvent } from '@tests/fixtures/phi-corpus.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { emitStructured } from '@tests/fixtures/structured.ts';
import { changeSourceSettings, insertUser, mintTokenFor } from '@tests/foundation.ts';
import { githubWrites, type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { REMOVED_MCP_TOOLS } from '@tests/mcp/removed-tools.ts';
import { and, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const ERROR_TOOLS = [
  'get_error',
  'get_evidence',
  'get_error_source_status',
  'group_ticket',
  'lessons_stats',
  'list_error_sources',
  'list_occurrences',
  'mute_fingerprint',
  'retriage',
  'search_errors',
  'triage_feedback',
  'ungroup_ticket',
  'whoami',
];
const ADMIN_TOOLS = [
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
const PROTOCOL = '2026-07-28';
const PUBLIC_URL = 'https://errors.example.test';
const EVIDENCE_EXCERPT = 'KV read failed for Erika Mustermann (KVNR A123456789) at Hauptstraße 12';
const EVIDENCE_TRACE = '9af92f3577b34da6a3ce929d0e0e4799';
const OLDER_ISSUE_URL = 'https://github.com/acme/shop/issues/7';

const RpcEnvelope = z.object({
  result: z.record(z.string(), z.unknown()).nullish(),
  error: z.object({ code: z.number(), message: z.string() }).nullish(),
});
const ToolResult = z.object({
  content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
  structuredContent: z.record(z.string(), z.unknown()).nullish(),
  isError: z.boolean().nullish(),
});
const ToolList = z.object({ tools: z.array(z.object({ name: z.string() })) });
const ErrorRow = z.object({
  key: z.string(),
  fingerprintRef: z.string().regex(/^ed-[0-9a-f]{16}$/),
  facts: z.object({ service: z.string().nullish(), operation: z.string().nullish(), errorCode: z.string().nullish() }),
  environments: z.array(z.string()),
  count: z.number(),
  state: z.enum(['open', 'closed']),
});

type ToolOutcome = { isError: boolean; data: Record<string, unknown>; text: string };

type Desk = {
  h: WatcherHarness;
  memberId: string;
  adminId: string;
  outsiderId: string;
  member: string;
  outsider: string;
  admin: string;
  jobs: TriageJob[];
  watcher: IssueWatcher;
  tool(token: string, name: string, args?: Record<string, unknown>): Promise<ToolOutcome>;
  toolNames(token: string): Promise<string[]>;
  publicationRows(): Promise<{ id: string }[]>;
};

function fakeQueue(jobs: TriageJob[]): TriageQueue {
  return {
    enabled: true,
    enqueue: (requested) => {
      jobs.push(...requested);
      return requested.length;
    },
    holds: () => false,
    drain: async () => undefined,
  };
}

async function rpc(
  endpoint: { fetch(request: Request): Promise<Response> },
  token: string,
  method: string,
  params: Record<string, unknown>,
): Promise<z.infer<typeof RpcEnvelope>> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    'mcp-protocol-version': PROTOCOL,
    'mcp-method': method,
  };
  if (method === 'tools/call' && typeof params.name === 'string') headers['mcp-name'] = params.name;
  const meta = {
    'io.modelcontextprotocol/protocolVersion': PROTOCOL,
    'io.modelcontextprotocol/clientInfo': { name: 'error-tools-spec', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const response = await endpoint.fetch(
    new Request(`${PUBLIC_URL}/mcp?toolsets=all`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: meta } }),
    }),
  );
  expect(response.status).toBe(200);
  return RpcEnvelope.parse(await response.json());
}

async function withDesk(run: (desk: Desk) => Promise<void>): Promise<void> {
  await withWatcher(async (h) => {
    const jobs: TriageJob[] = [];
    const endpoint = createDeskMcpEndpoint({
      auth: h.auth,
      tickets: {
        db: h.db,
        clock: h.clock,
        ids: h.ids,
        events: createTicketEvents({ onListenerError: () => undefined }),
      },
      version: 'test',
      sourceKinds: SOURCE_KINDS,
      redact: h.redact,
      triage: fakeQueue(jobs),
      log: silentLog,
      projectAccess: everyProject,
    });
    const memberId = await insertUser(h.auth, { login: 'bob', role: 'member', internalTeam: true, verified: true });
    const adminId = await insertUser(h.auth, { login: 'alice', role: 'admin', verified: true });
    const member = await mintTokenFor(h.auth, memberId);
    const outsiderId = await insertUser(h.auth, { login: 'carol', role: 'member' });
    const outsider = await mintTokenFor(h.auth, outsiderId);
    const admin = await mintTokenFor(h.auth, adminId);
    try {
      await run({
        h,
        memberId,
        adminId,
        outsiderId,
        member,
        outsider,
        admin,
        jobs,
        watcher: h.watcher(),
        tool: async (token, name, args = {}) => {
          const envelope = await rpc(endpoint, token, 'tools/call', { name, arguments: args });
          if (envelope.error != null) {
            return { isError: true, data: { rpcError: envelope.error.code }, text: envelope.error.message };
          }
          const result = ToolResult.parse(envelope.result);
          return {
            isError: result.isError ?? false,
            data: result.structuredContent ?? {},
            text: result.content.map((item) => item.text).join('\n'),
          };
        },
        toolNames: async (token) => {
          const envelope = await rpc(endpoint, token, 'tools/list', {});
          return ToolList.parse(envelope.result)
            .tools.map((entry) => entry.name)
            .sort();
        },
        publicationRows: () => h.db.select({ id: issuePublications.id }).from(issuePublications),
      });
    } finally {
      await endpoint.close();
    }
  });
}

async function pointAtOlderIssue(desk: Desk, key: string): Promise<void> {
  await desk.h.db
    .update(tickets)
    .set({ githubIssueNumber: 7, githubIssueUrl: OLDER_ISSUE_URL, githubRepo: 'acme/shop' })
    .where(eq(tickets.key, key));
}

describe('error-centric MCP tool registry', () => {
  test.concurrent(
    'the server lists the error tools next to the ticket tools, the admin tools to an admin only',
    async () => {
      await withDesk(async (desk) => {
        const forAdmin = [...DESK_MCP_TOOL_NAMES, ...WORK_MCP_TOOL_NAMES, ...ATTACHMENT_MCP_TOOL_NAMES].sort();

        expect(DESK_MCP_SERVER_NAME).toBe('desk');
        expect(await desk.toolNames(desk.admin)).toEqual(forAdmin);
        expect(await desk.toolNames(desk.member)).toEqual(forAdmin.filter((name) => !ADMIN_TOOLS.includes(name)));
        expect(forAdmin).toEqual(expect.arrayContaining(ERROR_TOOLS));
      });
    },
  );

  test.concurrent('no tool writes to a GitHub issue: the removed tools are not listed and not callable', async () => {
    await withDesk(async (desk) => {
      const listed = await desk.toolNames(desk.admin);
      const calls = await Promise.all(
        REMOVED_MCP_TOOLS.map((name) => desk.tool(desk.admin, name, { key: 'DESK-1', body: 'a comment' })),
      );

      for (const name of REMOVED_MCP_TOOLS) expect(listed).not.toContain(name);
      expect(calls.map((outcome) => outcome.isError)).toEqual(REMOVED_MCP_TOOLS.map(() => true));
      expect(githubWrites(desk.h)).toEqual([]);
    });
  });
});

describe('error tools and a fingerprint ref that tickets of two projects share', () => {
  async function sharedRef(desk: Desk): Promise<string> {
    await insertProjects(desk.h.auth, [{ key: 'KIOSK', name: 'kiosk', isDefault: false, repos: [] }]);
    await desk.h.addErrorSource('kiosk', { project: 'KIOSK', environmentTag: 'dev' });
    await desk.h.ingest([erroredSpanEvent()]);
    await desk.h.ingestInto('kiosk', [erroredSpanEvent()]);
    const listed = await desk.tool(desk.admin, 'search_errors', {});
    const rows = z.array(ErrorRow).parse(listed.data.errors);
    expect(rows.map((row) => row.key).sort()).toEqual(['DESK-1', 'KIOSK-1']);
    const refs = [...new Set(rows.map((row) => row.fingerprintRef))];
    expect(refs).toHaveLength(1);
    return refs[0] ?? '';
  }

  test.concurrent('every tool that takes the ref refuses it and names both tickets', async () => {
    await withDesk(async (desk) => {
      const ref = await sharedRef(desk);
      const calls: [string, Record<string, unknown>][] = [
        ['get_error', { key: ref }],
        ['get_evidence', { key: ref }],
        ['list_occurrences', { key: ref }],
        ['list_triage_runs', { key: ref }],
        ['mute_fingerprint', { key: ref }],
        ['retriage', { key: ref }],
        ['triage_feedback', { key: ref, verdict: 'correct' }],
        ['group_ticket', { key: ref, under: 'DESK-1' }],
        ['group_ticket', { key: 'DESK-1', under: ref }],
        ['ungroup_ticket', { key: ref }],
      ];

      for (const [name, args] of calls) {
        const outcome = await desk.tool(desk.admin, name, args);
        const refused = z.object({ error: z.string(), keys: z.array(z.string()) }).parse(outcome.data);
        expect([name, outcome.isError, refused.error, refused.keys.sort()]).toEqual([
          name,
          true,
          'ambiguous_ref',
          ['DESK-1', 'KIOSK-1'],
        ]);
      }
      expect(desk.jobs).toEqual([]);
      const byKey = await desk.tool(desk.admin, 'get_error', { key: 'KIOSK-1' });
      expect(byKey.data).toMatchObject({ error: { key: 'KIOSK-1', count: 1 } });
    });
  });

  test.concurrent('group_ticket refuses two tickets of different projects', async () => {
    await withDesk(async (desk) => {
      await sharedRef(desk);

      const grouped = await desk.tool(desk.admin, 'group_ticket', { key: 'KIOSK-1', under: 'DESK-1' });

      expect(grouped.isError).toBe(true);
      expect(grouped.data).toMatchObject({ error: 'different_project' });
    });
  });
});

describe('error read tools', () => {
  test.concurrent('search_errors filters by service, environment, state, text and since', async () => {
    await withDesk(async (desk) => {
      await desk.h.ingest([erroredSpanEvent()]);
      await desk.h.addErrorSource('staging');
      await desk.h.ingestInto('staging', [frontendOtlpEvent()]);
      const all = await desk.tool(desk.member, 'search_errors', {});
      const rows = z.array(ErrorRow).parse(all.data.errors);
      expect(rows.map((row) => row.key).sort()).toEqual(['DESK-1', 'DESK-2']);
      const backend = await desk.tool(desk.member, 'search_errors', { service: 'shop-backend' });
      expect(
        z
          .array(ErrorRow)
          .parse(backend.data.errors)
          .map((row) => row.key),
      ).toEqual(['DESK-1']);
      const staging = await desk.tool(desk.member, 'search_errors', { environment: 'staging' });
      expect(
        z
          .array(ErrorRow)
          .parse(staging.data.errors)
          .map((row) => row.key),
      ).toEqual(['DESK-2']);
      const byCode = await desk.tool(desk.member, 'search_errors', { text: 'realtime-get_read' });
      expect(
        z
          .array(ErrorRow)
          .parse(byCode.data.errors)
          .map((row) => row.key),
      ).toEqual(['DESK-1']);
      for (const text of ['DESK-1', 'desk-1']) {
        const byKeyText = await desk.tool(desk.member, 'search_errors', { text });
        expect(
          z
            .array(ErrorRow)
            .parse(byKeyText.data.errors)
            .map((row) => row.key),
        ).toEqual(['DESK-1']);
      }
      const closed = await desk.tool(desk.member, 'search_errors', { state: 'closed' });
      expect(closed.data.errors).toEqual([]);
      const future = await desk.tool(desk.member, 'search_errors', { since: '2030-01-01T00:00:00Z', state: 'all' });
      expect(future.data.errors).toEqual([]);
      expect(corpusHits(all.text)).toEqual([]);
      expect(all.text).not.toContain('6bf92f3577b34da6a3ce929d0e0e4738');
    });
  });

  test.concurrent(
    'get_error answers by ticket key and by fingerprint ref with the facts and no GitHub issue',
    async () => {
      await withDesk(async (desk) => {
        await desk.h.ingest([erroredSpanEvent()]);
        await desk.watcher.tick();
        const byKey = await desk.tool(desk.member, 'get_error', { key: 'DESK-1' });
        expect(byKey.isError).toBe(false);
        const detail = z.object({ error: ErrorRow }).parse(byKey.data);
        expect(byKey.data.error).not.toHaveProperty('issue');
        expect(detail.error.facts).toMatchObject({
          service: 'shop-backend',
          operation: 'flow.realtime-get',
          errorCode: 'REALTIME-GET_READ_FAILED',
        });
        const byRef = await desk.tool(desk.member, 'get_error', { key: detail.error.fingerprintRef });
        expect(byRef.data).toEqual(byKey.data);
        expect(corpusHits(byKey.text)).toEqual([]);
        expect(byKey.text).not.toContain('6bf92f3577b34da6a3ce929d0e0e4738');
        const missing = await desk.tool(desk.member, 'get_error', { key: 'ed-0000000000000000' });
        expect(missing.data).toEqual({ error: 'error_not_found' });
        expect(desk.h.issueCreates()).toEqual([]);
      });
    },
  );

  test.concurrent('get_error returns the stored analysis of the ticket and nothing about code positions', async () => {
    await withDesk(async (desk) => {
      await desk.h.ingest([erroredSpanEvent()]);
      const Triage = z.object({ error: z.object({ triage: z.looseObject({}) }) });
      const read = async () => Triage.parse((await desk.tool(desk.member, 'get_error', { key: 'DESK-1' })).data);
      await desk.h.db
        .update(tickets)
        .set({ suspectedRootCause: 'Probably the bucket is missing.', component: 'c3-201 backend flows' });

      const { triage } = (await read()).error;
      expect(triage).toMatchObject({
        suspectedRootCause: 'Probably the bucket is missing.',
        component: 'c3-201 backend flows',
      });
      expect(Object.keys(triage).sort()).toEqual([
        'component',
        'confidence',
        'expectedResult',
        'model',
        'reproduction',
        'severity',
        'suggestedFix',
        'summary',
        'suspectedRootCause',
      ]);
    });
  });

  test.concurrent('list_occurrences returns redacted occurrences with trace ids and trace links', async () => {
    await withDesk(async (desk) => {
      await changeSourceSettings(desk.h.db, 'dev', { tracesUiUrl: 'https://jaeger.example.test/' });
      await desk.h.ingest([
        erroredSpanEvent(),
        erroredSpanEvent({ naturalKey: 'second', rawDigest: 'e'.repeat(64), occurredAt: '2026-11-13T08:05:00.000Z' }),
      ]);
      const listed = await desk.tool(desk.member, 'list_occurrences', { key: 'DESK-1', limit: 1 });
      const occurrences = z
        .array(
          z.object({
            message: z.string(),
            traceId: z.string().nonempty(),
            traceUrl: z.string(),
            occurredAt: z.string(),
          }),
        )
        .parse(listed.data.occurrences);
      expect(occurrences).toHaveLength(1);
      expect(occurrences[0]?.occurredAt).toBe('2026-11-13T08:05:00Z');
      expect(occurrences[0]?.traceId).toBe('6bf92f3577b34da6a3ce929d0e0e4738');
      expect(occurrences[0]?.traceUrl).toBe('https://jaeger.example.test/trace/6bf92f3577b34da6a3ce929d0e0e4738');
      expect(occurrences[0]?.message).not.toContain('+49 176 12345678');
    });
  });

  test.concurrent('get_evidence returns the stored excerpt, trace ids and deep links', async () => {
    await withDesk(async (desk) => {
      await changeSourceSettings(desk.h.db, 'dev', { tracesUiUrl: 'https://jaeger.example.test' });
      await desk.h.ingest([erroredSpanEvent()]);
      await desk.h.db
        .update(tickets)
        .set({
          evidence: { excerpt: 'KV read failed', errorCode: null, exceptionType: null, traceIds: [EVIDENCE_TRACE] },
        })
        .where(eq(tickets.key, 'DESK-1'));
      const result = await desk.tool(desk.member, 'get_evidence', { key: 'DESK-1' });
      const evidence = z
        .object({
          evidence: z.object({
            excerpt: z.string(),
            messageTemplate: z.string(),
            traces: z.array(z.object({ traceId: z.string().nonempty(), url: z.string() })),
          }),
        })
        .parse(result.data).evidence;
      expect(evidence.excerpt).toBe('KV read failed');
      expect(evidence.traces.map((trace) => trace.traceId)).toEqual([
        EVIDENCE_TRACE,
        '6bf92f3577b34da6a3ce929d0e0e4738',
      ]);
      expect(evidence.traces[1]?.url).toBe('https://jaeger.example.test/trace/6bf92f3577b34da6a3ce929d0e0e4738');
      const unknown = await desk.tool(desk.member, 'get_evidence', { key: 'DESK-99' });
      expect(unknown.data).toEqual({ error: 'error_not_found' });
    });
  });

  test.concurrent(
    'a trace keeps its own error source link and stays unlinked when that error source has no traces UI',
    async () => {
      await withDesk(async (desk) => {
        await desk.h.addErrorSource('staging');
        await changeSourceSettings(desk.h.db, 'staging', { tracesUiUrl: 'https://jaeger.staging.test' });
        await desk.h.ingest([erroredSpanEvent()]);
        await desk.h.ingestInto('staging', [
          erroredSpanEvent({
            naturalKey: 'staging-1',
            rawDigest: 'f'.repeat(64),
            occurredAt: '2026-11-13T08:09:00.000Z',
            traceId: '8af92f3577b34da6a3ce929d0e0e4788',
          }),
        ]);
        const result = await desk.tool(desk.member, 'get_evidence', { key: 'DESK-1' });
        const traces = z
          .object({
            evidence: z.object({
              traces: z.array(z.object({ traceId: z.string().nonempty(), url: z.string().nullable() })),
            }),
          })
          .parse(result.data).evidence.traces;
        expect(Object.fromEntries(traces.map((trace) => [trace.traceId, trace.url]))).toEqual({
          '6bf92f3577b34da6a3ce929d0e0e4738': null,
          '8af92f3577b34da6a3ce929d0e0e4788': 'https://jaeger.staging.test/trace/8af92f3577b34da6a3ce929d0e0e4788',
        });
      });
    },
  );

  test.concurrent('mute_fingerprint and retriage accept a fingerprint ref', async () => {
    await withDesk(async (desk) => {
      await desk.h.ingest([erroredSpanEvent()]);
      const found = await desk.tool(desk.member, 'get_error', { key: 'DESK-1' });
      const ref = z.object({ error: ErrorRow }).parse(found.data).error.fingerprintRef;
      const muted = await desk.tool(desk.member, 'mute_fingerprint', { key: ref });
      expect(muted.data).toMatchObject({ ticketKey: 'DESK-1', muted: true, changed: true });
      const again = await desk.tool(desk.member, 'mute_fingerprint', { key: 'DESK-1' });
      expect(again.data).toMatchObject({ ticketKey: 'DESK-1', muted: true, changed: false });
      const queued = await desk.tool(desk.member, 'retriage', { key: ref });
      expect(queued.data).toEqual({ ticketKey: 'DESK-1', queued: true });
      expect(desk.jobs.map((job) => [job.ticketKey, job.trigger])).toEqual([['DESK-1', 'manual']]);
    });
  });
});

describe('error read tools on a structured ticket', () => {
  test.concurrent(
    'the message and the template are null, the excerpt holds the frames only and nothing reads as undefined',
    async () => {
      await withDesk(async (desk) => {
        await desk.h.addErrorSource('prod', { environmentTag: 'dev', payload: 'structured' });
        const frames = [{ file: 'apps/backend/flows/realtime-get.ts', line: 12, function: 'readKv' }];
        const send = async (raw: Record<string, unknown>) => {
          const sanitised = sanitizeErrorEvent(desk.h.ingestDeps.redact.forProfile('healthcare-de'), raw);
          if (sanitised.status !== 'ok') throw new Error('fixture did not sanitize');
          await desk.h.ingestInto(
            'prod',
            [emitStructured(desk.h.ingestDeps, sanitised.event, { environmentTag: 'dev' })],
            'structured',
          );
        };
        await send(erroredSpanEvent({ frames }));
        await send(erroredSpanEvent({ naturalKey: 'bare|1', errorCode: 'BARE_FAILED', frames: [] }));
        await send(
          erroredSpanEvent({
            naturalKey: 'narrowed|1',
            operation: 'GET /patients/A123456789?name=Erika Mustermann&dob=12.04.1980',
            errorCode: 'E11.9',
            exceptionType: 'Mustermann',
            frames: [],
          }),
        );

        const withFrames = await desk.tool(desk.member, 'get_evidence', { key: 'DESK-1' });
        const withoutFrames = await desk.tool(desk.member, 'get_evidence', { key: 'DESK-2' });
        const occurrences = await desk.tool(desk.member, 'list_occurrences', { key: 'DESK-1' });
        const narrowedAway = await desk.tool(desk.member, 'get_evidence', { key: 'DESK-3' });
        const narrowedOccurrences = await desk.tool(desk.member, 'list_occurrences', { key: 'DESK-3' });

        expect(withFrames.data.evidence).toMatchObject({
          messageTemplate: null,
          excerpt: '  at readKv (apps/backend/flows/realtime-get.ts:12)',
          errorCode: 'REALTIME-GET_READ_FAILED',
          frames: [{ file: 'apps/backend/flows/realtime-get.ts', line: 12, function: 'readKv' }],
        });
        expect(withoutFrames.data.evidence).toMatchObject({ messageTemplate: null, excerpt: null, frames: [] });
        expect(occurrences.data.occurrences).toMatchObject([{ message: null, errorCode: 'REALTIME-GET_READ_FAILED' }]);
        expect(narrowedAway.data.evidence).toMatchObject({
          messageTemplate: null,
          excerpt: null,
          errorCode: null,
          exceptionType: null,
          frames: [],
        });
        expect(narrowedOccurrences.data.occurrences).toMatchObject([
          { message: null, operation: null, errorCode: null, exceptionType: null },
        ]);
        expect(
          [withFrames, withoutFrames, occurrences, narrowedAway, narrowedOccurrences]
            .flatMap((outcome) => [outcome.text, JSON.stringify(outcome.data)])
            .join('\n'),
        ).not.toMatch(/undefined|KV read failed|""|Mustermann|A123456789/);
      });
    },
  );
});

describe('the desk writes nothing to GitHub', () => {
  test.concurrent(
    'an ingested error, every watcher pass and every error tool send GitHub no write and nothing of the evidence',
    async () => {
      await withDesk(async (desk) => {
        await changeSourceSettings(desk.h.db, 'dev', { tracesUiUrl: 'https://jaeger.example.test' });
        await desk.h.ingest([phiMessageEvent(1)]);
        await desk.h.db
          .update(tickets)
          .set({
            evidence: { excerpt: EVIDENCE_EXCERPT, errorCode: null, exceptionType: null, traceIds: [EVIDENCE_TRACE] },
          })
          .where(eq(tickets.key, 'DESK-1'));
        const passes = desk.h.watcher({
          mirror: desk.h.mirror(),
          evidence: desk.h.evidence(),
          options: { syncIntervalMs: 60_000, mirrorIntervalMs: 60_000, evidenceIntervalMs: 60_000 },
        });
        for (let tick = 0; tick < 3; tick += 1) {
          desk.h.clock.advance(61_000);
          await passes.tick();
        }

        const evidence = await desk.tool(desk.member, 'get_evidence', { key: 'DESK-1' });
        const occurrences = await desk.tool(desk.member, 'list_occurrences', { key: 'DESK-1' });
        const muted = await desk.tool(desk.member, 'mute_fingerprint', { key: 'DESK-1' });
        const queued = await desk.tool(desk.member, 'retriage', { key: 'DESK-1' });
        desk.h.clock.advance(61_000);
        await passes.tick();

        expect(evidence.text).toContain(EVIDENCE_TRACE);
        expect(occurrences.text).toContain('7bf92f3577b34da6a3ce929d0e0e4739');
        expect([muted.isError, queued.isError]).toEqual([false, false]);
        expect(desk.h.fake.calls.length).toBeGreaterThan(0);
        expect(desk.h.issueCreates()).toEqual([]);
        expect(githubWrites(desk.h)).toEqual([]);
        expect(await desk.publicationRows()).toEqual([]);
        for (const call of desk.h.fake.calls) {
          const sent = `${call.path}?${call.search}\n${call.body}`;
          expect(corpusHits(sent), call.path).toEqual([]);
          expect(sent).not.toContain(EVIDENCE_TRACE);
          expect(sent).not.toContain('7bf92f3577b34da6a3ce929d0e0e4739');
          expect(sent).not.toContain('jaeger.example.test');
          expect(sent.toLowerCase()).not.toContain('kv read failed');
        }
      });
    },
  );
});

const Grouped = z.object({
  grouped: z.literal(true),
  key: z.string(),
  under: z.string(),
  movedKeys: z.array(z.string()),
  unchanged: z.boolean(),
});

async function twoErrors(desk: Desk): Promise<void> {
  const first = traceIds('a', 1);
  await desk.h.ingest([...logCaptures(first), ...spanCaptures(first)]);
  await desk.watcher.tick();
  const rows = await desk.h.db
    .select({ key: tickets.key, canonical: tickets.canonicalTicketId })
    .from(tickets)
    .orderBy(tickets.number);
  expect(rows).toEqual([
    { key: 'DESK-1', canonical: null },
    { key: 'DESK-2', canonical: null },
  ]);
  expect(desk.h.issueCreates()).toEqual([]);
}

async function canonicalOf(desk: Desk, key: string): Promise<string | null> {
  const [row] = await desk.h.db
    .select({ canonical: tickets.canonicalTicketId })
    .from(tickets)
    .where(eq(tickets.key, key));
  if (row === undefined || row.canonical === null) return null;
  const [target] = await desk.h.db.select({ key: tickets.key }).from(tickets).where(eq(tickets.id, row.canonical));
  return target?.key ?? null;
}

async function mirrorHumanIssue(desk: Desk, title: string): Promise<string> {
  desk.h.fake.seedIssue({ title, body: 'written by a person', labels: ['bug'] });
  await desk.h.mirror().pass();
  const [row] = await desk.h.db
    .select({ key: tickets.key })
    .from(tickets)
    .where(and(eq(tickets.source, 'github'), eq(tickets.title, title)));
  if (row === undefined) throw new Error('the mirror created no ticket');
  return row.key;
}

describe('the error tools are error-only', () => {
  test.concurrent(
    'a mirrored ticket is no search_errors row, and its key is error_not_found for every error read tool',
    async () => {
      await withDesk(async (desk) => {
        await desk.h.ingest(logCaptures(traceIds('a', 1)));
        const mirrored = await mirrorHumanIssue(desk, 'Calendar export drops a row');

        const search = await desk.tool(desk.member, 'search_errors', { state: 'all' });
        const bodies = await Promise.all([
          desk.tool(desk.member, 'get_error', { key: mirrored }),
          desk.tool(desk.member, 'get_evidence', { key: mirrored }),
          desk.tool(desk.member, 'list_occurrences', { key: mirrored }),
        ]);

        expect(
          z
            .array(ErrorRow)
            .parse(search.data.errors)
            .map((row) => row.key),
        ).toEqual(['DESK-1']);
        expect(bodies.map((body) => [body.isError, body.data])).toEqual(
          Array.from({ length: 3 }, () => [true, { error: 'error_not_found' }]),
        );
      });
    },
  );
});

describe('retriage is error-only', () => {
  test.concurrent('a mirrored ticket is refused with not_an_error_ticket and queues no run', async () => {
    await withDesk(async (desk) => {
      await desk.h.ingest(logCaptures(traceIds('a', 1)));
      const mirrored = await mirrorHumanIssue(desk, 'Calendar export drops a row');

      const refused = await desk.tool(desk.member, 'retriage', { key: mirrored });
      const accepted = await desk.tool(desk.member, 'retriage', { key: 'DESK-1' });

      expect([refused.isError, refused.data]).toEqual([true, { error: 'not_an_error_ticket' }]);
      expect(accepted.data).toEqual({ ticketKey: 'DESK-1', queued: true });
      expect(desk.jobs.map((job) => job.ticketKey)).toEqual(['DESK-1']);
    });
  });
});

describe('desk tickets over MCP', () => {
  const BUG_ARGS = {
    type: 'bug',
    title: 'The export button does nothing',
    summary: 'Pressing export on the list changes nothing.',
    reproduction: '1. Open the list. 2. Press export.',
    expectedResult: 'A file is downloaded.',
    environments: ['dev'],
  };

  test.concurrent(
    'list_ticket_templates answers the templates, a title help with no word about GitHub and no repositories',
    async () => {
      await withDesk(async (desk) => {
        const listed = await desk.tool(desk.member, 'list_ticket_templates');

        expect(listed.isError).toBe(false);
        expect(listed.data).toMatchObject({
          templates: [{ type: 'bug' }, { type: 'feature' }, { type: 'task' }],
          title: { help: TICKET_TITLE.help },
          repositories: null,
        });
        const title = z.object({ title: z.object({ help: z.string() }) }).parse(listed.data).title.help;
        expect(title).not.toMatch(/github|issue/i);
      });
    },
  );

  test.concurrent(
    'create_ticket files a ticket as the caller over mcp, answers the ticket and no publication, writes nothing to GitHub, and queues no triage run',
    async () => {
      await withDesk(async (desk) => {
        const created = await desk.tool(desk.member, 'create_ticket', BUG_ARGS);

        expect(created.isError).toBe(false);
        expect(created.data).toMatchObject({
          ticket: { key: 'DESK-1', type: 'bug', source: 'desk', environments: ['dev'] },
        });
        expect(Object.keys(created.data)).toEqual(['ticket']);
        const history = await desk.h.db.select().from(ticketHistory);
        expect(history.map((entry) => [entry.field, entry.via, entry.actorUserId])).toEqual([
          ['created', 'mcp', desk.memberId],
        ]);

        await desk.watcher.tick();

        expect(desk.h.issueCreates()).toEqual([]);
        expect(desk.h.fake.calls).toEqual([]);
        expect(await desk.publicationRows()).toEqual([]);
        const found = await desk.tool(desk.member, 'search_tickets', { source: 'desk' });
        expect(found.data).toMatchObject({ tickets: [{ key: 'DESK-1', type: 'bug' }], total: 1 });
        const read = await desk.tool(desk.member, 'get_ticket', { key: 'DESK-1' });
        expect(String(read.data.markdown)).toContain('## Current situation');
        const retriage = await desk.tool(desk.member, 'retriage', { key: 'DESK-1' });
        expect([retriage.isError, retriage.data]).toEqual([true, { error: 'not_an_error_ticket' }]);
        expect(desk.jobs).toEqual([]);
      });
    },
  );

  test.concurrent(
    'create_ticket files acceptance criteria with a bullet after a line ending in punctuation and get_ticket reads them back',
    async () => {
      await withDesk(async (desk) => {
        const acceptanceCriteria =
          'The form shows:\n- Required fields are marked.\n- Errors are shown next to the field';

        const created = await desk.tool(desk.member, 'create_ticket', {
          type: 'feature',
          title: 'Mark required fields',
          summary: 'Shop staff miss required fields in the form.',
          expectedResult: 'Required fields are easy to see.',
          acceptanceCriteria,
        });

        expect(created.isError).toBe(false);
        const read = await desk.tool(desk.member, 'get_ticket', { key: 'DESK-1' });
        expect(read.data).toMatchObject({ ticket: { acceptanceCriteria } });
        expect(String(read.data.markdown)).toContain(acceptanceCriteria);
      });
    },
  );

  test.concurrent(
    'create_ticket names what is wrong, refuses a repo field in the schema and creates nothing',
    async () => {
      await withDesk(async (desk) => {
        const missing = await desk.tool(desk.member, 'create_ticket', {
          type: 'bug',
          title: 'Incomplete',
          summary: 'Fails',
        });
        const unknown = await desk.tool(desk.member, 'create_ticket', {
          type: 'task',
          title: 'Too much',
          summary: 'Do it',
          acceptanceCriteria: 'Done',
          severity: 'S2',
        });
        const phi = await desk.tool(desk.member, 'create_ticket', {
          ...BUG_ARGS,
          title: 'Mail anna.test@example.org',
          reproduction: 'Record 12.04.1980 fails.',
        });
        const repo = await desk.tool(desk.member, 'create_ticket', { ...BUG_ARGS, repo: 'someone/else' });

        expect(missing.data).toEqual({
          error: 'template_section_missing',
          sections: ['reproduction', 'expectedResult'],
        });
        expect(unknown.data).toEqual({ error: 'template_section_unknown', fields: ['severity'] });
        expect(phi.data).toEqual({
          error: 'text_refused',
          fields: [
            { field: 'title', rule: 'email', hint: 'Leave out e-mail addresses.' },
            {
              field: 'reproduction',
              rule: 'date',
              hint: 'Leave out dates. Say which release, or how long ago.',
            },
          ],
        });
        expect(repo.text).toContain('Input validation error');
        expect(repo.data).not.toHaveProperty('error', 'repo_not_allowed');
        expect([missing, unknown, phi, repo].map((outcome) => outcome.isError)).toEqual([true, true, true, true]);
        expect(await desk.h.db.select().from(tickets)).toEqual([]);
      });
    },
  );

  test.concurrent('update_ticket_fields patches acceptance criteria of a ticket filed from a template', async () => {
    await withDesk(async (desk) => {
      await desk.tool(desk.member, 'create_ticket', {
        type: 'feature',
        title: 'Export the list',
        summary: 'Shop staff need the list in a spreadsheet.',
        expectedResult: 'The list can be exported.',
        acceptanceCriteria: '- The export has every row',
      });

      const patched = await desk.tool(desk.member, 'update_ticket_fields', {
        key: 'DESK-1',
        patch: { acceptanceCriteria: '- The export has every row\n- The export is a spreadsheet' },
      });

      expect(patched.isError).toBe(false);
      expect(patched.data).toMatchObject({ changed: ['acceptanceCriteria'] });
      const read = await desk.tool(desk.member, 'get_ticket', { key: 'DESK-1' });
      expect(read.data).toMatchObject({
        ticket: { acceptanceCriteria: '- The export has every row\n- The export is a spreadsheet' },
      });
      expect(desk.h.fake.calls).toEqual([]);
    });
  });
});

describe('the author of a ticket over MCP', () => {
  const BUG_ARGS = {
    type: 'bug',
    title: 'The export button does nothing',
    summary: 'Pressing export on the list changes nothing.',
    reproduction: '1. Open the list. 2. Press export.',
    expectedResult: 'A file is downloaded.',
  };
  const Author = z.object({
    kind: z.enum(['user', 'github', 'system', 'agent']),
    userId: z.string().nullable(),
    handle: z.string().nullable(),
    githubLogin: z.string().nullable(),
  });
  const Rows = z.object({ tickets: z.array(z.object({ title: z.string(), key: z.string(), author: Author })) });

  test.concurrent(
    'get_ticket, search_tickets and the answers of create, update, status and assignees carry the author of a person-filed, an ingested and a mirrored ticket',
    async () => {
      await withDesk(async (desk) => {
        const created = await desk.tool(desk.member, 'create_ticket', BUG_ARGS);
        await desk.h.ingest([erroredSpanEvent()]);
        desk.h.fake.seedIssue({ title: 'Opened by a desk person', body: 'No footer.', author: 'alice' });
        desk.h.fake.seedIssue({ title: 'Opened by a stranger', body: 'No footer.', author: 'dave' });
        await desk.h.mirror().pass();
        const person = { kind: 'user', userId: desk.memberId, handle: 'bob', githubLogin: 'bob' };
        const system = { kind: 'system', userId: null, handle: null, githubLogin: null };
        const known = { kind: 'github', userId: desk.adminId, handle: 'alice', githubLogin: 'alice' };
        const stranger = { kind: 'github', userId: null, handle: null, githubLogin: 'dave' };

        for (const token of [desk.member, desk.outsider]) {
          const rows = Rows.parse((await desk.tool(token, 'search_tickets', { state: 'all' })).data);
          const byTitle = Object.fromEntries(rows.tickets.map((row) => [row.title, row.author]));
          expect(byTitle['The export button does nothing']).toEqual(person);
          expect(byTitle['Opened by a desk person']).toEqual(known);
          expect(byTitle['Opened by a stranger']).toEqual(stranger);
          expect(rows.tickets.filter((row) => row.author.kind === 'system').map((row) => row.author)).toEqual([system]);
          const read = async (key: string) => (await desk.tool(token, 'get_ticket', { key })).data.ticket;
          expect(await read('DESK-1')).toMatchObject({ author: person });
          expect(await read('DESK-2')).toMatchObject({ author: system });
          expect(await read('DESK-3')).toMatchObject({ author: known });
          expect(await read('DESK-4')).toMatchObject({ author: stranger });
        }
        const status = await desk.tool(desk.member, 'update_ticket_status', {
          key: 'DESK-1',
          status: 'ready',
        });
        const patched = await desk.tool(desk.member, 'update_ticket_fields', {
          key: 'DESK-1',
          patch: { priority: 'P2' },
        });
        const assigned = await desk.tool(desk.member, 'set_ticket_assignees', {
          key: 'DESK-1',
          assignees: ['alice'],
        });
        expect(created.data).toMatchObject({ ticket: { author: person } });
        for (const answer of [status, patched, assigned]) {
          expect(answer.isError, answer.text).toBe(false);
          expect(answer.data).toMatchObject({ ticket: { key: 'DESK-1', author: person } });
        }
        expect(JSON.stringify([created.data, status.data, patched.data, assigned.data])).not.toContain(
          '"githubAssigneeReport"',
        );
      });
    },
  );

  test.concurrent(
    'an unverified login shows as the desk handle of the person author, with no GitHub login',
    async () => {
      await withDesk(async (desk) => {
        const typed = await insertUser(desk.h.auth, { login: 'patient-12345678', role: 'member' });
        const token = await mintTokenFor(desk.h.auth, typed);

        const created = await desk.tool(token, 'create_ticket', BUG_ARGS);

        const author = { kind: 'user', userId: typed, handle: 'patient-12345678', githubLogin: null };
        expect(created.data).toMatchObject({ ticket: { author } });
        const listed = await desk.tool(desk.member, 'search_tickets', {});
        expect(listed.data).toMatchObject({ tickets: [{ key: 'DESK-1', author }] });
      });
    },
  );
});

describe('grouping duplicate errors', () => {
  test.concurrent(
    'group_ticket refuses a mirrored GitHub issue on either side, with a code for each, and groups nothing',
    async () => {
      await withDesk(async (desk) => {
        await desk.h.ingest(logCaptures(traceIds('a', 1)));
        const mirrored = await mirrorHumanIssue(desk, 'Calendar export drops a row');

        const asDuplicate = await desk.tool(desk.member, 'group_ticket', { key: mirrored, under: 'DESK-1' });
        const asCanonical = await desk.tool(desk.member, 'group_ticket', { key: 'DESK-1', under: mirrored });

        expect([asDuplicate.isError, asCanonical.isError]).toEqual([true, true]);
        expect(asDuplicate.data).toMatchObject({ error: 'not_an_error_ticket' });
        expect(asCanonical.data).toMatchObject({ error: 'under_not_an_error_ticket' });
        expect(await canonicalOf(desk, 'DESK-1')).toBeNull();
        expect(await canonicalOf(desk, mirrored)).toBeNull();
      });
    },
  );

  test.concurrent('group_ticket attaches the error on the desk and writes nothing to GitHub', async () => {
    await withDesk(async (desk) => {
      await twoErrors(desk);

      const result = await desk.tool(desk.member, 'group_ticket', { key: 'DESK-1', under: 'DESK-2' });

      expect(result.isError).toBe(false);
      expect(Grouped.parse(result.data)).toEqual({
        grouped: true,
        key: 'DESK-1',
        under: 'DESK-2',
        movedKeys: [],
        unchanged: false,
      });
      expect(await canonicalOf(desk, 'DESK-1')).toBe('DESK-2');
      await desk.watcher.tick();
      expect(desk.h.fake.issues.size).toBe(0);
      expect(desk.h.fake.calls).toEqual([]);
      const [history] = await desk.h.db
        .select({ user: ticketHistory.actorUserId, via: ticketHistory.via, to: ticketHistory.toValue })
        .from(ticketHistory)
        .innerJoin(tickets, eq(tickets.id, ticketHistory.ticketId))
        .where(and(eq(tickets.key, 'DESK-1'), eq(ticketHistory.field, 'canonical_ticket')));
      expect(history).toMatchObject({ user: desk.memberId, via: 'mcp' });
      expect(JSON.stringify(history?.to)).toContain('manual');
    });
  });

  test.concurrent('group_ticket accepts fingerprint refs and repeating it is unchanged', async () => {
    await withDesk(async (desk) => {
      await twoErrors(desk);
      const ref = (key: string) =>
        desk
          .tool(desk.member, 'get_error', { key })
          .then((r) => z.object({ error: ErrorRow }).parse(r.data).error.fingerprintRef);

      const first = await desk.tool(desk.member, 'group_ticket', {
        key: await ref('DESK-1'),
        under: await ref('DESK-2'),
      });
      const again = await desk.tool(desk.admin, 'group_ticket', { key: 'DESK-1', under: 'DESK-2' });

      expect(Grouped.parse(first.data)).toMatchObject({ key: 'DESK-1', under: 'DESK-2', unchanged: false });
      expect(Grouped.parse(again.data)).toMatchObject({ key: 'DESK-1', under: 'DESK-2', unchanged: true });
    });
  });

  test.concurrent('group_ticket refuses self, unknown keys, cycles and re-grouping with a code each', async () => {
    await withDesk(async (desk) => {
      await twoErrors(desk);
      const refusal = async (args: Record<string, unknown>) => {
        const result = await desk.tool(desk.member, 'group_ticket', args);
        expect(result.isError).toBe(true);
        return result.data;
      };

      expect(await refusal({ key: 'DESK-1', under: 'DESK-1' })).toMatchObject({ error: 'cannot_group_with_self' });
      expect(await refusal({ key: 'DESK-99', under: 'DESK-1' })).toMatchObject({ error: 'ticket_not_found' });
      expect(await refusal({ key: 'DESK-1', under: 'DESK-99' })).toMatchObject({ error: 'under_not_found' });
      expect((await desk.tool(desk.member, 'group_ticket', { key: 'DESK-1', under: 'nonsense' })).isError).toBe(true);

      await desk.tool(desk.member, 'group_ticket', { key: 'DESK-1', under: 'DESK-2' });
      expect(await refusal({ key: 'DESK-2', under: 'DESK-1' })).toMatchObject({ error: 'would_create_cycle' });
      expect(await refusal({ key: 'DESK-1', under: 'DESK-3' })).toMatchObject({ error: 'under_not_found' });
    });
  });

  test.concurrent('group_ticket refuses a ticket that is already grouped and a target that is grouped', async () => {
    await withDesk(async (desk) => {
      await desk.h.ingest([
        ...logCaptures(traceIds('a', 1)),
        ...spanCaptures(traceIds('a', 1)),
        ...logCaptures(traceIds('b', 1), { service: 'shop-worker' }),
      ]);
      await desk.watcher.tick();
      await desk.tool(desk.member, 'group_ticket', { key: 'DESK-1', under: 'DESK-2' });

      const regroup = await desk.tool(desk.member, 'group_ticket', { key: 'DESK-1', under: 'DESK-3' });
      const underGrouped = await desk.tool(desk.member, 'group_ticket', { key: 'DESK-3', under: 'DESK-1' });

      expect(regroup.data).toMatchObject({ error: 'already_grouped', under: 'DESK-2' });
      expect(underGrouped.data).toMatchObject({ error: 'under_is_grouped', root: 'DESK-2' });
    });
  });

  test.concurrent('ungroup_ticket detaches the error on the desk and writes nothing to GitHub', async () => {
    await withDesk(async (desk) => {
      await twoErrors(desk);
      await desk.tool(desk.member, 'group_ticket', { key: 'DESK-1', under: 'DESK-2' });
      await desk.watcher.tick();
      expect(await canonicalOf(desk, 'DESK-1')).toBe('DESK-2');

      const result = await desk.tool(desk.member, 'ungroup_ticket', { key: 'DESK-1' });
      const again = await desk.tool(desk.member, 'ungroup_ticket', { key: 'DESK-1' });
      const missing = await desk.tool(desk.member, 'ungroup_ticket', { key: 'DESK-99' });

      expect(result.data).toEqual({ ungrouped: true, key: 'DESK-1' });
      expect(await canonicalOf(desk, 'DESK-1')).toBeNull();
      await desk.watcher.tick();
      expect(desk.h.fake.calls).toEqual([]);
      expect(again.data).toMatchObject({ error: 'not_grouped' });
      expect(missing.data).toMatchObject({ error: 'ticket_not_found' });
    });
  });
});

const EnvironmentSeen = z.array(z.object({ name: z.string(), lastSeenAt: z.string().nullable() }));

async function errorKeys(desk: Desk, args: Record<string, unknown>): Promise<string[]> {
  const found = await desk.tool(desk.member, 'search_errors', args);
  expect(found.isError, JSON.stringify(args)).toBe(false);
  return z
    .array(ErrorRow)
    .parse(found.data.errors)
    .map((row) => row.key)
    .sort();
}

describe('search_errors environment and since', () => {
  test.concurrent(
    'an error matches environment and since only when it was seen in that environment at or after since',
    async () => {
      await withDesk(async (desk) => {
        await desk.h.addErrorSource('staging');
        await desk.h.ingest([erroredSpanEvent()]);
        await desk.h.ingestInto('staging', [
          erroredSpanEvent({
            naturalKey: 'staging-later',
            rawDigest: 'd'.repeat(64),
            occurredAt: '2026-11-13T10:00:00.000Z',
          }),
        ]);
        const since = '2026-11-13T09:00:00Z';

        expect(await errorKeys(desk, { since })).toEqual(['DESK-1']);
        expect(await errorKeys(desk, { environment: 'staging', since })).toEqual(['DESK-1']);
        expect(await errorKeys(desk, { environment: 'dev', since })).toEqual([]);
        expect(await errorKeys(desk, { environment: 'dev' })).toEqual(['DESK-1']);
        expect(await errorKeys(desk, { environment: 'dev', since: '2026-11-13T08:02:00Z' })).toEqual(['DESK-1']);
        expect(await errorKeys(desk, { environment: 'dev', since: '2026-11-13T08:02:01Z' })).toEqual([]);
        expect(await errorKeys(desk, { environment: 'staging', since: '2026-11-13T10:00:01Z' })).toEqual([]);
      });
    },
  );

  test.concurrent('every row and get_error answer name the environments with their own last seen', async () => {
    await withDesk(async (desk) => {
      await desk.h.addErrorSource('staging');
      await desk.h.ingest([erroredSpanEvent()]);
      await desk.h.ingestInto('staging', [
        erroredSpanEvent({
          naturalKey: 'staging-later',
          rawDigest: 'd'.repeat(64),
          occurredAt: '2026-11-13T10:00:00.000Z',
        }),
      ]);
      const expected = [
        { name: 'dev', lastSeenAt: '2026-11-13T08:02:00Z' },
        { name: 'staging', lastSeenAt: '2026-11-13T10:00:00Z' },
      ];

      const searched = await desk.tool(desk.member, 'search_errors', {});
      const detail = await desk.tool(desk.member, 'get_error', { key: 'DESK-1' });

      const [row] = z.array(ErrorRow.extend({ environmentLastSeen: EnvironmentSeen })).parse(searched.data.errors);
      expect(row?.environments).toEqual(['dev', 'staging']);
      expect(row?.environmentLastSeen).toEqual(expected);
      expect(
        z.object({ error: z.object({ environmentLastSeen: EnvironmentSeen }) }).parse(detail.data).error
          .environmentLastSeen,
      ).toEqual(expected);
    });
  });

  test.concurrent(
    'the environment filter accepts the error source environment name, its tag and the raw event value, in any case',
    async () => {
      await withDesk(async (desk) => {
        await desk.h.addErrorSource('stg', { environmentTag: 'staging-tag', environment: 'staging' });
        await desk.h.ingest([erroredSpanEvent()]);
        await desk.h.ingestInto('stg', [frontendOtlpEvent({ environment: 'staging-tag' })]);

        for (const environment of ['dev', 'development', 'DEV', 'Development']) {
          expect(await errorKeys(desk, { environment }), environment).toEqual(['DESK-1']);
        }
        for (const environment of ['staging', 'staging-tag', 'STAGING']) {
          expect(await errorKeys(desk, { environment }), environment).toEqual(['DESK-2']);
        }
        expect(await errorKeys(desk, { environment: 'nope' })).toEqual([]);
        expect(await errorKeys(desk, { environment: 'development', since: '2026-11-13T08:03:00Z' })).toEqual([]);
        expect(await errorKeys(desk, { environment: 'development', since: '2026-11-13T08:02:00Z' })).toEqual([
          'DESK-1',
        ]);
      });
    },
  );
});

describe('error tools and keys typed by hand', () => {
  test.concurrent('every error tool takes a key in any letter case and answers the canonical key', async () => {
    await withDesk(async (desk) => {
      await twoErrors(desk);
      const typed = ['desk-1', 'Desk-1', 'dESK-1', 'deSk-1'];
      const detail = await desk.tool(desk.member, 'get_error', { key: 'DESK-1' });
      const evidence = await desk.tool(desk.member, 'get_evidence', { key: 'DESK-1' });
      const occurrences = await desk.tool(desk.member, 'list_occurrences', { key: 'DESK-1' });

      for (const key of typed) {
        expect((await desk.tool(desk.member, 'get_error', { key })).data, key).toEqual(detail.data);
        expect((await desk.tool(desk.member, 'get_evidence', { key })).data, key).toEqual(evidence.data);
        expect((await desk.tool(desk.member, 'list_occurrences', { key })).data, key).toEqual(occurrences.data);
      }
      const muted = await desk.tool(desk.member, 'mute_fingerprint', { key: 'desk-1' });
      expect(muted.data).toMatchObject({ ticketKey: 'DESK-1', muted: true, changed: true });
      const grouped = await desk.tool(desk.member, 'group_ticket', { key: 'desk-1', under: 'deSk-2' });
      expect(Grouped.parse(grouped.data)).toMatchObject({ key: 'DESK-1', under: 'DESK-2', unchanged: false });
      const ungrouped = await desk.tool(desk.member, 'ungroup_ticket', { key: 'Desk-1' });
      expect(ungrouped.data).toEqual({ ungrouped: true, key: 'DESK-1' });
      const unknown = await desk.tool(desk.member, 'get_error', { key: 'ed-ABCDEFABCDEFABCD' });
      expect(unknown.isError).toBe(true);
    });
  });
});

describe('assignees over MCP', () => {
  const AssigneesHistory = z.object({
    history: z.array(z.object({ field: z.string(), from: z.unknown(), to: z.unknown() })),
  });
  const BUG_ARGS = {
    type: 'bug',
    title: 'The export button does nothing',
    summary: 'Pressing export on the list changes nothing.',
    reproduction: '1. Open the list. 2. Press export.',
    expectedResult: 'A file is downloaded.',
    environments: ['dev'],
  };

  test.concurrent(
    'create_ticket takes assignees as handles or GitHub logins and keeps them on the desk: no report, no copy, no request to GitHub',
    async () => {
      await withDesk(async (desk) => {
        const created = await desk.tool(desk.member, 'create_ticket', { ...BUG_ARGS, assignees: ['alice', 'Bob'] });

        expect(created.isError).toBe(false);
        expect(created.data).toMatchObject({
          ticket: {
            assignee: { id: desk.adminId, handle: 'alice' },
            assignees: [
              { id: desk.adminId, handle: 'alice' },
              { id: desk.memberId, handle: 'bob' },
            ],
          },
        });

        await desk.watcher.tick();

        const read = await desk.tool(desk.member, 'get_ticket', { key: 'DESK-1' });
        const history = AssigneesHistory.parse(
          (await desk.tool(desk.member, 'get_ticket_history', { key: 'DESK-1' })).data,
        );
        expect(JSON.stringify([created.data, read.data])).not.toContain('githubAssigneeReport');
        expect(history.history.map((row) => row.field)).toEqual(['created']);
        expect(desk.h.fake.calls).toEqual([]);
      });
    },
  );

  test.concurrent(
    'create_ticket refuses an assignee it cannot resolve by position, never repeats what was typed, and creates nothing',
    async () => {
      await withDesk(async (desk) => {
        const unknown = await desk.tool(desk.member, 'create_ticket', {
          ...BUG_ARGS,
          assignees: ['alice', 'nobody-by-that-name'],
        });
        const both = await desk.tool(desk.member, 'create_ticket', {
          ...BUG_ARGS,
          assigneeUserId: desk.adminId,
          assignees: ['alice'],
        });
        const bothNull = await desk.tool(desk.member, 'create_ticket', {
          ...BUG_ARGS,
          assigneeUserId: null,
          assignees: null,
        });

        expect([bothNull.isError, bothNull.data]).toEqual([
          true,
          { error: 'assignee_invalid', problems: [{ reason: 'both_fields', index: null }] },
        ]);
        expect([unknown.isError, unknown.data]).toEqual([
          true,
          { error: 'assignee_invalid', problems: [{ reason: 'unknown', index: 1 }] },
        ]);
        expect(unknown.text).not.toContain('nobody-by-that-name');
        expect([both.isError, both.data]).toEqual([
          true,
          { error: 'assignee_invalid', problems: [{ reason: 'both_fields', index: null }] },
        ]);
        expect(await desk.h.db.select().from(tickets)).toEqual([]);
      });
    },
  );

  test.concurrent(
    'set_ticket_assignees replaces the list on the desk, answers the ticket and whether it changed, and sends nothing to GitHub',
    async () => {
      await withDesk(async (desk) => {
        await desk.tool(desk.member, 'create_ticket', BUG_ARGS);
        await pointAtOlderIssue(desk, 'DESK-1');

        const set = await desk.tool(desk.member, 'set_ticket_assignees', {
          key: 'desk-1',
          assignees: ['bob', 'alice'],
        });

        expect(set.isError).toBe(false);
        expect(Object.keys(set.data).sort()).toEqual(['changed', 'ticket']);
        expect(set.data).toMatchObject({
          changed: true,
          ticket: {
            key: 'DESK-1',
            assignee: { id: desk.memberId },
            assignees: [{ id: desk.memberId }, { id: desk.adminId }],
          },
        });
        await desk.watcher.tick();
        expect(desk.h.fake.calls).toEqual([]);

        const again = await desk.tool(desk.member, 'set_ticket_assignees', {
          key: 'DESK-1',
          assignees: ['bob', 'alice'],
        });
        expect(again.data).toMatchObject({ changed: false });

        const cleared = await desk.tool(desk.member, 'set_ticket_assignees', { key: 'DESK-1', assignees: [] });
        expect(cleared.data).toMatchObject({ changed: true, ticket: { assignee: null, assignees: [] } });
        await desk.watcher.tick();
        expect(desk.h.fake.calls).toEqual([]);

        const missing = await desk.tool(desk.member, 'set_ticket_assignees', { key: 'DESK-99', assignees: [] });
        const invalid = await desk.tool(desk.member, 'set_ticket_assignees', {
          key: 'DESK-1',
          assignees: ['bob', 'zed'],
        });
        expect([missing.isError, missing.data]).toEqual([true, { error: 'ticket_not_found' }]);
        expect([invalid.isError, invalid.data]).toEqual([
          true,
          { error: 'assignee_invalid', problems: [{ reason: 'unknown', index: 1 }] },
        ]);
      });
    },
  );

  test.concurrent(
    'create_ticket and set_ticket_assignees take the first entry as the primary, and the same people in another order is a change that moves it',
    async () => {
      await withDesk(async (desk) => {
        const created = await desk.tool(desk.member, 'create_ticket', { ...BUG_ARGS, assignees: ['bob', 'alice'] });
        const reordered = await desk.tool(desk.member, 'set_ticket_assignees', {
          key: 'DESK-1',
          assignees: ['alice', 'bob'],
        });
        const repeated = await desk.tool(desk.member, 'set_ticket_assignees', {
          key: 'DESK-1',
          assignees: ['alice', 'bob'],
        });
        const assignedToMe = await desk.tool(desk.member, 'search_tickets', { assignee: 'me' });
        const queue = await desk.tool(desk.member, 'my_queue', {});
        const samePrimary = await desk.tool(desk.member, 'update_ticket_fields', {
          key: 'DESK-1',
          patch: { assigneeUserId: desk.adminId },
        });
        const formerPrimary = await desk.tool(desk.member, 'update_ticket_fields', {
          key: 'DESK-1',
          patch: { assigneeUserId: desk.memberId },
        });
        const back = await desk.tool(desk.member, 'set_ticket_assignees', {
          key: 'DESK-1',
          assignees: ['bob', 'alice'],
        });
        const history = await desk.tool(desk.member, 'get_ticket_history', { key: 'DESK-1' });

        expect(created.data).toMatchObject({
          ticket: { assignee: { id: desk.memberId }, assignees: [{ id: desk.memberId }, { id: desk.adminId }] },
        });
        expect(reordered.data).toMatchObject({
          changed: true,
          ticket: { assignee: { id: desk.adminId }, assignees: [{ id: desk.adminId }, { id: desk.memberId }] },
        });
        expect(repeated.data).toMatchObject({ changed: false, ticket: { assignee: { id: desk.adminId } } });
        expect(assignedToMe.data).toMatchObject({ total: 1, tickets: [{ key: 'DESK-1' }] });
        expect(queue.data).toMatchObject({ assigned: { total: 1, tickets: [{ key: 'DESK-1' }] } });
        expect([samePrimary.isError, samePrimary.data.changed]).toEqual([false, []]);
        expect([formerPrimary.isError, formerPrimary.data]).toMatchObject([true, { error: 'assignee_conflict' }]);
        expect(back.data).toMatchObject({
          changed: true,
          ticket: { assignee: { id: desk.memberId }, assignees: [{ id: desk.memberId }, { id: desk.adminId }] },
        });
        expect(
          AssigneesHistory.parse(history.data)
            .history.filter((row) => row.field === 'assignees')
            .map((row) => [row.from, row.to]),
        ).toEqual([
          [
            [desk.memberId, desk.adminId],
            [desk.adminId, desk.memberId],
          ],
          [
            [desk.adminId, desk.memberId],
            [desk.memberId, desk.adminId],
          ],
        ]);
      });
    },
  );

  test.concurrent(
    'a ticket with several assignees is found by any of them, and update_ticket_fields leaves the list to set_ticket_assignees',
    async () => {
      await withDesk(async (desk) => {
        await desk.tool(desk.member, 'create_ticket', { ...BUG_ARGS, assignees: ['bob', 'alice'] });

        const byOther = await desk.tool(desk.member, 'search_tickets', { assignee: desk.adminId });
        const byMe = await desk.tool(desk.member, 'search_tickets', { assignee: 'me' });
        const unassigned = await desk.tool(desk.member, 'search_tickets', { assignee: 'none' });
        const same = await desk.tool(desk.member, 'update_ticket_fields', {
          key: 'DESK-1',
          patch: { assigneeUserId: desk.memberId },
        });
        const other = await desk.tool(desk.member, 'update_ticket_fields', {
          key: 'DESK-1',
          patch: { assigneeUserId: desk.adminId },
        });

        expect(byOther.data).toMatchObject({ total: 1, tickets: [{ key: 'DESK-1', assignees: [{}, {}] }] });
        expect(byMe.data).toMatchObject({ total: 1 });
        expect(unassigned.data).toMatchObject({ total: 0 });
        expect([same.isError, same.data.changed]).toEqual([false, []]);
        expect([other.isError, other.data]).toMatchObject([
          true,
          { error: 'assignee_conflict', hint: expect.stringContaining('set_ticket_assignees') },
        ]);
      });
    },
  );

  test.concurrent(
    'list_assignable_users lists live people with their login state, and takes no repository',
    async () => {
      await withDesk(async (desk) => {
        await insertUser(desk.h.auth, { login: 'collector-bot', role: 'collector' });
        await insertUser(desk.h.auth, { login: 'dave', role: 'member', disabled: true });
        const erin = await insertUser(desk.h.auth, { login: 'erin', role: 'member' });
        await desk.h.db.update(users).set({ githubLogin: null }).where(eq(users.id, erin));

        const listed = await desk.tool(desk.member, 'list_assignable_users');
        const withRepo = await desk.tool(desk.member, 'list_assignable_users', { repo: 'acme/shop' });

        expect(listed.isError).toBe(false);
        expect(Object.keys(listed.data)).toEqual(['users']);
        expect(
          z
            .array(
              z.object({
                handle: z.string(),
                githubLogin: z.string().nullable(),
                githubLoginState: z.string(),
              }),
            )
            .parse(listed.data.users)
            .map((user) => [user.handle, user.githubLogin, user.githubLoginState]),
        ).toEqual([
          ['alice', 'alice', 'verified'],
          ['bob', 'bob', 'verified'],
          ['carol', null, 'unverified'],
          ['erin', null, 'none'],
        ]);
        expect(listed.text).not.toContain('githubAssignable');
        expect(withRepo.isError).toBe(true);
        expect(withRepo.text).toContain('Input validation error');
        expect(desk.h.fake.calls).toEqual([]);
      });
    },
  );

  test.concurrent(
    'a person outside the internal team sets assignees and reads a ticket with no assignee report and no issue address, while the team still sees the older issue number',
    async () => {
      await withDesk(async (desk) => {
        await desk.tool(desk.member, 'create_ticket', { ...BUG_ARGS, assignees: ['bob'] });
        await pointAtOlderIssue(desk, 'DESK-1');

        const set = await desk.tool(desk.outsider, 'set_ticket_assignees', {
          key: 'DESK-1',
          assignees: ['alice', 'bob'],
        });
        const read = await desk.tool(desk.outsider, 'get_ticket', { key: 'DESK-1' });
        const compact = await desk.tool(desk.outsider, 'get_ticket', { key: 'DESK-1', compact: true });
        const team = await desk.tool(desk.member, 'get_ticket', { key: 'DESK-1' });

        expect([set.isError, read.isError, compact.isError]).toEqual([false, false, false]);
        const seen = (answer: { data: Record<string, unknown> }) =>
          z
            .object({
              ticket: z.object({ githubIssueNumber: z.number().nullish(), githubIssueUrl: z.string().nullish() }),
            })
            .parse(answer.data).ticket;
        expect(
          [set, read, compact].map((answer) => [
            seen(answer).githubIssueNumber ?? null,
            seen(answer).githubIssueUrl ?? null,
          ]),
        ).toEqual([
          [null, null],
          [null, null],
          [null, null],
        ]);
        expect(JSON.stringify([set.data, read.data, compact.data])).not.toMatch(
          /github\.com|githubAssigneeReport|"githubIssueNumber":7\b/,
        );
        expect(seen(team)).toMatchObject({ githubIssueNumber: 7, githubIssueUrl: OLDER_ISSUE_URL });
      });
    },
  );

  test.concurrent(
    'an assignee whose login nobody confirmed on GitHub carries no GitHub login, and nothing is sent to GitHub for it',
    async () => {
      await withDesk(async (desk) => {
        const insurance = await insertUser(desk.h.auth, { login: 'B987654321', role: 'member' });

        const created = await desk.tool(desk.member, 'create_ticket', { ...BUG_ARGS, assignees: ['Bob', insurance] });
        await desk.watcher.tick();
        const set = await desk.tool(desk.member, 'set_ticket_assignees', { key: 'DESK-1', assignees: [insurance] });

        expect(created.isError).toBe(false);
        expect(JSON.stringify(desk.h.fake.calls)).not.toContain('B987654321');
        expect(desk.h.fake.calls).toEqual([]);
        expect(set.data).toMatchObject({
          changed: true,
          ticket: { assignees: [{ id: insurance, handle: 'B987654321', githubLogin: null }] },
        });
      });
    },
  );

  test.concurrent(
    'an invited person who has not signed in with GitHub is assigned by id and shows by the desk handle with no GitHub login',
    async () => {
      await withDesk(async (desk) => {
        const typed = await insertUser(desk.h.auth, { login: 'patient-12345678', role: 'member' });

        const created = await desk.tool(desk.member, 'create_ticket', { ...BUG_ARGS, assignees: [`id:${typed}`] });
        const directory = await desk.tool(desk.member, 'list_assignable_users');
        const read = await desk.tool(desk.member, 'get_ticket', { key: 'DESK-1' });

        expect(created.isError).toBe(false);
        expect(directory.data.users).toContainEqual({
          id: typed,
          handle: 'patient-12345678',
          githubLogin: null,
          githubLoginState: 'unverified',
        });
        expect(read.data.ticket).toMatchObject({
          assignee: { id: typed, handle: 'patient-12345678' },
          assignees: [{ id: typed, handle: 'patient-12345678', githubLogin: null }],
        });
      });
    },
  );
});
