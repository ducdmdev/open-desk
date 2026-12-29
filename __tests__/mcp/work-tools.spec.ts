import { collectorStates } from '@desk/database/schemas/collector-states.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { triageRuns } from '@desk/database/schemas/triage-runs.ts';
import { ensureCollectorUser } from '@desk/domain/auth.ts';
import { HeartbeatSchema, recordHeartbeat } from '@desk/domain/collector.ts';
import { createDeskTicket, type DeskTicketInput } from '@desk/domain/desk-tickets.ts';
import type { ScanControl, ScanLoopState } from '@desk/domain/error-sources.ts';
import { fingerprintRef } from '@desk/domain/errors.ts';
import type { SyncNowResult } from '@desk/domain/issues.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { createDeskMcpEndpoint, type DeskMcpEndpoint } from '@desk/mcp/server.ts';
import { type McpErrorSourcesPort, type McpIssueControl, WORK_MCP_TOOL_NAMES } from '@desk/mcp/work-tools.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { dbCursorStore } from '@desk/scan/cursor.ts';
import { logCaptures, traceIds } from '@tests/fixtures/correlated-events.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { defaultProjectId, insertProjects } from '@tests/fixtures/projects.ts';
import { insertUser, mintTokenFor, testSourceColumns } from '@tests/foundation.ts';
import { githubWrites, type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { REMOVED_MCP_TOOLS } from '@tests/mcp/removed-tools.ts';
import { and, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PROTOCOL = '2026-07-28';
const PUBLIC_URL = 'https://errors.example.test';
const MINUTE_MS = 60_000;

const RpcEnvelope = z.object({
  result: z.record(z.string(), z.unknown()).nullish(),
  error: z.object({ code: z.number(), message: z.string() }).nullish(),
});
const ToolResult = z.object({
  content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
  structuredContent: z.record(z.string(), z.unknown()).nullish(),
  isError: z.boolean().nullish(),
});
const ToolList = z.object({
  tools: z.array(
    z.object({ name: z.string(), annotations: z.object({ readOnlyHint: z.boolean().nullish() }).nullish() }),
  ),
});
const ErrorSourceStatus = z.object({
  errorSource: z.object({ key: z.string() }),
  cursors: z.array(z.unknown()),
  loop: z.unknown(),
  collector: z.unknown(),
  health: z.unknown(),
});
const ErrorSourceStatusList = z.object({ errorSources: z.array(ErrorSourceStatus) });
const RestErrorSourceStatus = z
  .object({
    cursors: z.array(z.unknown()),
    loop: z.unknown().nullish(),
    collector: z.unknown().nullish(),
    health: z.unknown().nullish(),
  })
  .transform((status) => ({
    cursors: status.cursors,
    loop: status.loop ?? null,
    collector: status.collector ?? null,
    health: status.health ?? null,
  }));

type ToolOutcome = { isError: boolean; data: Record<string, unknown>; text: string };

type OpenOptions = { control?: McpIssueControl | null; errorSources?: McpErrorSourcesPort | null };

type Desk = {
  h: WatcherHarness;
  member: string;
  admin: string;
  open(options?: OpenOptions): Opened;
  tool(token: string, name: string, args?: Record<string, unknown>): Promise<ToolOutcome>;
};

type Opened = {
  tool(token: string, name: string, args?: Record<string, unknown>): Promise<ToolOutcome>;
  names(token: string): Promise<z.infer<typeof ToolList>['tools']>;
};

async function rpc(
  endpoint: DeskMcpEndpoint,
  token: string,
  method: string,
  params: Record<string, unknown>,
): Promise<z.infer<typeof RpcEnvelope>> {
  const meta = {
    'io.modelcontextprotocol/protocolVersion': PROTOCOL,
    'io.modelcontextprotocol/clientInfo': { name: 'work-tools-spec', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
    accept: 'application/json, text/event-stream',
    'content-type': 'application/json',
    'mcp-protocol-version': PROTOCOL,
    'mcp-method': method,
  };
  if (method === 'tools/call' && typeof params.name === 'string') headers['mcp-name'] = params.name;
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

function opened(endpoint: DeskMcpEndpoint): Opened {
  return {
    tool: async (token, name, args = {}) => {
      const envelope = await rpc(endpoint, token, 'tools/call', { name, arguments: args });
      const result = ToolResult.parse(envelope.result);
      return {
        isError: result.isError ?? false,
        data: result.structuredContent ?? {},
        text: result.content.map((item) => item.text).join('\n'),
      };
    },
    names: async (token) => ToolList.parse((await rpc(endpoint, token, 'tools/list', {})).result).tools,
  };
}

async function withDesk(run: (desk: Desk) => Promise<void>, options: OpenOptions = {}): Promise<void> {
  await withWatcher(async (h) => {
    const watcher = h.watcher();
    const control: McpIssueControl = { syncNow: (access, key) => watcher.syncNow(access, key) };
    const endpoints: DeskMcpEndpoint[] = [];
    const open = (overrides: OpenOptions = {}): Opened => {
      const merged = { control, errorSources: null, ...options, ...overrides };
      const endpoint = createDeskMcpEndpoint({
        auth: h.auth,
        tickets: { db: h.db, clock: h.clock, ids: h.ids, events: h.ingestDeps.events },
        version: 'test',
        sourceKinds: SOURCE_KINDS,
        redact: h.redact,
        issueControl: merged.control,
        errorSources: merged.errorSources,
        log: silentLog,
        projectAccess: everyProject,
      });
      endpoints.push(endpoint);
      return opened(endpoint);
    };
    try {
      const main = open();
      const member = await mintTokenFor(
        h.auth,
        await insertUser(h.auth, { login: 'bob', role: 'member', internalTeam: true }),
      );
      const admin = await mintTokenFor(h.auth, await insertUser(h.auth, { login: 'alice', role: 'admin' }));
      await run({ h, member, admin, open, tool: main.tool });
    } finally {
      await Promise.all(endpoints.map((endpoint) => endpoint.close()));
    }
  });
}

async function ingestedError(h: WatcherHarness): Promise<string> {
  const [key] = await h.ingest(logCaptures(traceIds('a', 1)));
  if (key === undefined) throw new Error('ingest created no ticket');
  return key;
}

async function heartbeatOf(h: WatcherHarness, key: string, sources: Record<string, unknown>[]): Promise<void> {
  const result = await recordHeartbeat(
    { db: h.db, clock: h.clock, ids: h.ids, access: SYSTEM_ACCESS, sourceKinds: h.auth.sourceKinds },
    {
      errorSourceKey: key,
      actor: 'test',
      heartbeat: HeartbeatSchema.parse({
        errorSourceKey: key,
        collectorVersion: '1.117.0',
        environmentTag: key,
        payload: 'redacted',
        intervalMs: MINUTE_MS,
        sources,
      }),
    },
  );
  expect(result).toEqual({ status: 'ok', privacy: 'healthcare-de' });
}

async function refOf(h: WatcherHarness, key: string): Promise<string> {
  const [row] = await h.db
    .select({ hash: fingerprints.hash })
    .from(tickets)
    .innerJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId))
    .where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no fingerprint for ${key}`);
  return fingerprintRef(row.hash);
}

async function ticketRow(h: WatcherHarness, key: string) {
  const [row] = await h.db.select().from(tickets).where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row;
}

const FEATURE: DeskTicketInput = {
  type: 'feature',
  title: 'Export the list',
  summary: 'Shop staff need the list in a spreadsheet.',
  expectedResult: 'The list can be exported.',
  acceptanceCriteria: '- The export has every row',
};

async function fileDesk(h: WatcherHarness, input: DeskTicketInput = FEATURE): Promise<string> {
  const result = await createDeskTicket(
    {
      db: h.db,
      clock: h.clock,
      ids: h.ids,
      events: h.ingestDeps.events,
      redact: h.redact,
      access: SYSTEM_ACCESS,
    },
    input,
    SYSTEM_JOB_ACTOR,
  );
  if (result.status !== 'created') throw new Error(result.status);
  return result.ticket.key;
}

async function mirroredIssue(h: WatcherHarness): Promise<{ key: string; number: number }> {
  const issue = h.fake.seedIssue({
    title: 'Billing export fails',
    body: 'The export stops halfway.',
    author: 'carol',
  });
  const outcome = await h.mirror().pass();
  expect(outcome.status).toBe('ok');
  const [row] = await h.db
    .select({ key: tickets.key })
    .from(tickets)
    .where(and(eq(tickets.source, 'github'), eq(tickets.githubIssueNumber, issue.number)));
  if (row === undefined) throw new Error('the mirror created no ticket');
  return { key: row.key, number: issue.number };
}

describe('issue sync and triage runs over MCP', () => {
  test.concurrent(
    'sync_issue_now reads the closed GitHub issue of a mirrored ticket now for an admin and is not offered to a member',
    async () => {
      await withDesk(async ({ h, member, admin, open, tool }) => {
        const { key, number } = await mirroredIssue(h);
        h.fake.closeWithoutPull(number, 'completed');

        const memberTools = (await open().names(member)).map((entry) => entry.name);
        const adminTools = (await open().names(admin)).map((entry) => entry.name);
        expect((await ticketRow(h, key)).closedAt).toBeNull();
        const synced = await tool(admin, 'sync_issue_now', { key: key.toLowerCase() });
        const unchanged = await tool(admin, 'sync_issue_now', { key });
        const missing = await tool(admin, 'sync_issue_now', { key: 'DESK-404' });

        expect(memberTools).not.toContain('sync_issue_now');
        expect(adminTools).toContain('sync_issue_now');
        expect(synced.data).toEqual({ key, status: 'synced', issueState: 'closed' });
        expect((await ticketRow(h, key)).closedAt).not.toBeNull();
        expect(unchanged.data).toEqual({ key, status: 'not_modified' });
        expect(missing.data).toMatchObject({ error: 'ticket_not_found' });
        expect(githubWrites(h)).toEqual([]);
      });
    },
  );

  test.concurrent('sync_issue_now maps every answer of the issue control to the code of the REST route', async () => {
    await withDesk(async ({ admin, open }) => {
      const asked: string[] = [];
      const control = (answer: SyncNowResult): McpIssueControl => ({
        syncNow: async (_access, key) => {
          asked.push(key);
          return answer;
        },
      });
      const sync = (answer: SyncNowResult, token: string) =>
        open({ control: control(answer) }).tool(token, 'sync_issue_now', { key: 'desk-1' });

      const limited = await sync({ status: 'rate_limited', retryAfterMs: 2_000 }, admin);
      const failed = await sync({ status: 'http_error', code: 404 }, admin);
      const notFound = await sync({ status: 'not_found' }, admin);
      const noGithub = await open({ control: null }).tool(admin, 'sync_issue_now', { key: 'DESK-1' });

      expect(limited.data).toEqual({ error: 'rate_limited', retryAfterMs: 2_000 });
      expect(failed.data).toEqual({ error: 'github_error', code: 404 });
      expect(notFound.data).toMatchObject({ error: 'ticket_not_found' });
      expect(noGithub.data).toEqual({ error: 'github_disabled' });
      expect(asked).toEqual(['DESK-1', 'DESK-1', 'DESK-1']);
    });
  });

  test.concurrent(
    'list_triage_runs lists the runs newest first without the agent output, by key in any case or by ref',
    async () => {
      await withDesk(async ({ h, member, tool }) => {
        const key = await ingestedError(h);
        const { id: ticketId, projectId } = await ticketRow(h, key);
        const now = h.clock.nowDate();
        const run = (id: string, offsetMs: number, status: 'failed' | 'succeeded') => ({
          id,
          ticketId,
          projectId,
          trigger: 'new' as const,
          model: 'claude-test',
          status,
          error: status === 'failed' ? 'budget_exhausted' : null,
          output: { marker: 'raw-agent-output-marker-5521' },
          costUsd: 0.25,
          startedAt: new Date(now.getTime() + offsetMs),
          createdAt: now,
          createdBy: 'test',
        });
        await h.db.insert(triageRuns).values([run('run-old', -60_000, 'failed'), run('run-new', 0, 'succeeded')]);
        const desk = await fileDesk(h);

        const byKey = await tool(member, 'list_triage_runs', { key: key.toLowerCase() });
        const byRef = await tool(member, 'list_triage_runs', { key: await refOf(h, key) });
        const handFiled = await tool(member, 'list_triage_runs', { key: desk });
        const missing = await tool(member, 'list_triage_runs', { key: 'DESK-999' });

        const runs = z.array(z.object({ id: z.string().nonempty(), status: z.string() })).parse(byKey.data.runs);
        expect(runs.map((entry) => [entry.id, entry.status])).toEqual([
          ['run-new', 'succeeded'],
          ['run-old', 'failed'],
        ]);
        expect(byKey.data).toMatchObject({
          key,
          runs: [{ costUsd: 0.25, trigger: 'new', model: 'claude-test' }, { error: 'budget_exhausted' }],
        });
        expect(byKey.text).not.toContain('raw-agent-output-marker-5521');
        expect(byRef.data).toEqual(byKey.data);
        expect(handFiled.data).toEqual({ key: desk, runs: [] });
        expect(missing.data).toEqual({ error: 'ticket_not_found' });
      });
    },
  );
});

describe('error source status over MCP', () => {
  const scanControl = (states: Record<string, ScanLoopState>): ScanControl => ({
    scanNow: async () => ({ status: 'not_found' }),
    state: (errorSourceKey) => states[errorSourceKey] ?? null,
  });

  const restOf = (h: WatcherHarness, token: string, port: McpErrorSourcesPort | null, intervalMs?: number) => {
    const app = createApp({
      login: UNUSED_LOGIN,
      ...h.auth,
      clock: h.clock,
      version: 'test',
      publicUrl: 'http://localhost:3600',
      bootstrapToken: null,
      resolveSession: noSession,
      ...(port?.scan == null ? {} : { scan: port.scan }),
      ...(intervalMs === undefined ? {} : { scanIntervalMs: intervalMs }),
      projectAccess: everyProject,
    });
    return async (key: string) => {
      const response = await app.request(`/api/projects/DESK/error-sources/${key}/status`, {
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.status).toBe(200);
      return RestErrorSourceStatus.parse(await response.json());
    };
  };

  test.concurrent('list_error_sources names the project of each source and filters by one', async () => {
    await withDesk(async ({ h, member, tool }) => {
      await insertProjects(h.auth, [{ key: 'KIOSK', name: 'kiosk', isDefault: false, repos: [] }]);
      await h.addErrorSource('kiosk-dev', { project: 'KIOSK', environment: 'dev' });
      await h.ingestInto('kiosk-dev', [erroredSpanEvent()]);
      const Listed = z.object({
        errorSources: z.array(
          z.object({ key: z.string(), project: z.string(), lastErrorAt: z.string().nullable(), revision: z.number() }),
        ),
      });
      const listed = async (args: Record<string, unknown>) =>
        Listed.parse((await tool(member, 'list_error_sources', args)).data).errorSources;

      const all = await listed({});
      const kiosk = await listed({ project: 'KIOSK' });
      const unknown = await tool(member, 'list_error_sources', { project: 'NOPE' });

      expect(all.map((source) => [source.project, source.key]).sort()).toEqual([
        ['DESK', 'dev'],
        ['KIOSK', 'kiosk-dev'],
      ]);
      expect(kiosk).toEqual([{ key: 'kiosk-dev', project: 'KIOSK', lastErrorAt: expect.any(String), revision: 1 }]);
      expect([unknown.isError, unknown.data]).toMatchObject([
        true,
        { error: 'unknown_project', keys: ['DESK', 'KIOSK'] },
      ]);
    });
  });

  test.concurrent('list_error_sources shows what a kind says about its settings, never an address', async () => {
    await withDesk(async ({ h, member, tool }) => {
      await h.addErrorSource('local', { kind: 'victoria' });
      await h.addErrorSource('unfit', { kind: 'victoria', settings: { retired: 'http://retired.test' } });

      const listed = await tool(member, 'list_error_sources', {});

      expect(listed.data).toMatchObject({
        errorSources: [
          { key: 'dev', kind: 'collector', settings: { environmentTag: 'dev', payload: 'redacted' } },
          { key: 'local', kind: 'victoria', settings: { environmentTag: 'local' } },
          { key: 'unfit', kind: 'victoria', settings: {}, issues: [{ path: ['settings', 'retired'] }] },
        ],
      });
      expect(listed.text).not.toContain('.test');
    });
  });

  test.concurrent(
    'get_error_source_status of collector error sources answers what GET /api/projects/DESK/error-sources/:key/status answers, for one error source in any case and for all',
    async () => {
      await withDesk(async ({ h, member, admin, open }) => {
        await h.addErrorSource('staging', { payload: 'redacted' });
        await h.addErrorSource('quiet', { payload: 'redacted' });
        await h.db
          .update(errorSources)
          .set({ createdAt: new Date(h.clock.nowMs() - 16 * MINUTE_MS) })
          .where(eq(errorSources.key, 'quiet'));
        await heartbeatOf(h, 'staging', [
          { source: 'logs', watermarkAt: '2026-11-13T09:59:00Z', failures: 0, lastError: null },
          { source: 'traces', watermarkAt: null, failures: 1, lastError: 'victoria_network_error' },
        ]);
        const status = open({ errorSources: null }).tool;
        const rest = restOf(h, admin, null);

        const staging = await status(member, 'get_error_source_status', { key: 'STAGING' });
        const quiet = await status(member, 'get_error_source_status', { key: 'quiet' });
        const all = await status(member, 'get_error_source_status');
        const unknown = await status(member, 'get_error_source_status', { key: 'nowhere' });

        const stagingRest = await rest('staging');
        const quietRest = await rest('quiet');
        expect(ErrorSourceStatus.parse(staging.data)).toMatchObject({
          errorSource: { key: 'staging' },
          ...stagingRest,
        });
        expect(ErrorSourceStatus.parse(quiet.data)).toMatchObject({ errorSource: { key: 'quiet' }, ...quietRest });
        expect(staging.data).toMatchObject({
          collector: { lastSeenAt: '2026-11-13T10:00:00Z', collectorVersion: '1.117.0', intervalMs: MINUTE_MS },
          health: {
            healthy: true,
            silent: false,
            sources: [
              { source: 'logs', failures: 0, stale: false, healthy: true },
              { source: 'traces', failures: 1, stale: false, healthy: true },
            ],
          },
        });
        expect(quiet.data).toMatchObject({
          collector: null,
          health: { healthy: false, silent: true, silentAfterMs: 15 * MINUTE_MS },
        });
        expect(ErrorSourceStatusList.parse(all.data).errorSources.map((entry) => entry.errorSource.key)).toEqual([
          'dev',
          'quiet',
          'staging',
        ]);
        expect(unknown.data).toEqual({ error: 'error_source_not_found' });
        expect(unknown.isError).toBe(true);
        const [collectorRow] = await h.db.select().from(collectorStates);
        expect(collectorRow?.collectorVersion).toBe('1.117.0');
      });
    },
  );

  test.concurrent(
    'get_error_source_status judges an error source the desk reads from the scan loop and the watermark as the REST route does, and has no health without a scan loop',
    async () => {
      await withDesk(async ({ h, member, admin, open }) => {
        await h.db.insert(errorSources).values({
          id: h.ids.generate(),
          projectId: await defaultProjectId(h.db),
          key: 'local',
          displayName: 'local',
          ...testSourceColumns('local', {
            kind: 'victoria',
            environmentTag: 'development',
            settings: { logsUrl: 'http://victoria-logs:9428', tracesUrl: 'http://victoria-traces:10428' },
          }),
          createdAt: h.clock.nowDate(),
          createdBy: 'test',
        });
        const cursors = dbCursorStore({ db: h.db, clock: h.clock, ids: h.ids });
        const at = h.clock.now();
        await cursors.advance('local', 'logs', { watermarkAt: at, seenKeys: [], at });
        await cursors.advance('local', 'traces', {
          watermarkAt: at.subtract({ milliseconds: 16 * MINUTE_MS }),
          seenKeys: [],
          at,
        });
        const loop: ScanLoopState = {
          running: false,
          lastStartedAt: null,
          lastFinishedAt: null,
          sources: [
            { source: 'logs', failures: 3, nextAttemptAt: null, lastError: 'victoria_http_error_500' },
            { source: 'traces', failures: 0, nextAttemptAt: null, lastError: null },
          ],
        };
        const port: McpErrorSourcesPort = {
          scan: scanControl({ local: loop }),
          observedSinceMs: null,
          staleAfterMs: 15 * MINUTE_MS,
          maxSourceFailures: 3,
        };

        const judged = await open({ errorSources: port }).tool(member, 'get_error_source_status', { key: 'local' });
        const detached = await open({ errorSources: null }).tool(member, 'get_error_source_status', { key: 'local' });

        const rest = await restOf(h, admin, port, 10_000)('local');
        expect(ErrorSourceStatus.parse(judged.data)).toMatchObject({ errorSource: { key: 'local' }, ...rest });
        expect(judged.data).toMatchObject({
          collector: null,
          loop: {
            sources: [
              { source: 'logs', failures: 3 },
              { source: 'traces', failures: 0 },
            ],
          },
          health: {
            healthy: false,
            staleAfterMs: 15 * MINUTE_MS,
            sources: [
              { source: 'logs', failures: 3, stale: false, healthy: false },
              { source: 'traces', failures: 0, stale: true, healthy: false },
            ],
          },
        });
        expect(detached.data).toMatchObject({ loop: null, health: null, collector: null });
        expect(await restOf(h, admin, null)('local')).toMatchObject({ loop: null, health: null });
      });
    },
  );
  test.concurrent(
    'get_error_source_status says why a source was not read, as the pages say it, and nothing where nothing is wrong',
    async () => {
      await withDesk(async ({ h, member, open }) => {
        const projectId = await defaultProjectId(h.db);
        for (const key of ['local', 'spare']) {
          await h.db.insert(errorSources).values({
            id: h.ids.generate(),
            projectId,
            key,
            displayName: key,
            ...testSourceColumns(key, { kind: 'victoria', environmentTag: 'development' }),
            enabled: key !== 'spare',
            createdAt: new Date(h.clock.nowMs() - 24 * 60 * MINUTE_MS),
            createdBy: 'test',
          });
        }
        const cursors = dbCursorStore({ db: h.db, clock: h.clock, ids: h.ids });
        const at = h.clock.now();
        const lastRead = at.subtract({ milliseconds: 120 * MINUTE_MS });
        await cursors.advance('local', 'logs', { watermarkAt: lastRead, seenKeys: [], at: lastRead });
        await cursors.recordError('local', 'logs', { error: 'victoria_connection_refused', at });
        await cursors.advance('local', 'traces', { watermarkAt: at, seenKeys: [], at });
        await cursors.recordError('spare', 'logs', { error: 'victoria_connection_refused', at });
        const status = open({ errorSources: null }).tool;

        const local = await status(member, 'get_error_source_status', { key: 'local' });
        const all = await status(member, 'get_error_source_status');

        const problem = {
          code: 'victoria_connection_refused',
          stream: 'logs',
          since: lastRead.toString(),
        };
        expect(local.data.problem).toEqual(problem);
        expect(
          z
            .array(z.object({ errorSource: z.object({ key: z.string() }), problem: z.unknown() }))
            .parse(all.data.errorSources)
            .map((entry) => [entry.errorSource.key, entry.problem]),
        ).toEqual([
          ['dev', null],
          ['local', problem],
          ['spare', null],
        ]);
      });
    },
  );
});

describe('get_error_source_status of an error source that was never read', () => {
  const DAY_MS = 24 * 60 * MINUTE_MS;
  const refused = 'victoria_connection_refused';

  test.concurrent('says never read, however old the source is, and counts from the first try of a stream', async () => {
    await withDesk(async ({ h, member, open }) => {
      const projectId = await defaultProjectId(h.db);
      const createdAt = new Date(h.clock.nowMs() - 3 * DAY_MS);
      for (const key of ['never', 'half', 'partly']) {
        await h.db.insert(errorSources).values({
          id: h.ids.generate(),
          projectId,
          key,
          displayName: key,
          ...testSourceColumns(key, { kind: 'victoria', environmentTag: 'development' }),
          createdAt,
          createdBy: 'test',
        });
      }
      const cursors = dbCursorStore({ db: h.db, clock: h.clock, ids: h.ids });
      const at = h.clock.now();
      const backfilled = at.subtract({ milliseconds: DAY_MS });
      for (const key of ['never', 'half', 'partly']) {
        await cursors.advance(key, 'logs', { watermarkAt: backfilled, seenKeys: [], at });
        await cursors.recordError(key, 'logs', { error: refused, at });
      }
      await cursors.advance('half', 'traces', { watermarkAt: at, seenKeys: [], at });
      const page = backfilled.add({ milliseconds: MINUTE_MS });
      await cursors.advance('partly', 'logs', { watermarkAt: page, seenKeys: ['1:a'], at });
      await cursors.recordError('partly', 'logs', { error: refused, at });
      const status = open({ errorSources: null }).tool;
      const problemOf = async (key: string) => (await status(member, 'get_error_source_status', { key })).data.problem;

      expect(await problemOf('never')).toEqual({
        code: refused,
        stream: 'logs',
        since: h.clock.fromDate(createdAt).toString(),
        neverRead: true,
      });
      expect(await problemOf('half')).toEqual({ code: refused, stream: 'logs', since: at.toString() });
      expect(await problemOf('partly')).toEqual({ code: refused, stream: 'logs', since: at.toString() });
    });
  });

  test.concurrent('says never read of a source that a collector never read, and since when one it did', async () => {
    await withDesk(async ({ h, member, open }) => {
      for (const key of ['never', 'once']) {
        await h.addErrorSource(key);
        const collector = await ensureCollectorUser(
          { ...h.auth, access: SYSTEM_ACCESS },
          { errorSourceKey: key, actor: 'test' },
        );
        if (collector.status !== 'ok') throw new Error(`no collector user for ${key}`);
        await mintTokenFor(h.auth, collector.userId, { errorSourceId: collector.errorSourceId });
      }
      const createdAt = new Date(h.clock.nowMs() - 3 * DAY_MS);
      await h.db.update(errorSources).set({ createdAt });
      const started = h.clock.now();
      const backfilled = started.subtract({ milliseconds: DAY_MS }).toString();
      const reading = (key: string, watermarkAt: string | null, failures: number) =>
        heartbeatOf(h, key, [{ source: 'logs', watermarkAt, failures, lastError: failures === 0 ? null : refused }]);
      await reading('never', null, 0);
      await reading('once', null, 0);
      await reading('never', backfilled, 3);
      await reading('once', started.toString(), 0);
      h.clock.advance(30 * MINUTE_MS);
      await reading('never', backfilled, 6);
      await reading('once', started.toString(), 3);
      const status = open({ errorSources: null }).tool;
      const problemOf = async (key: string) => (await status(member, 'get_error_source_status', { key })).data.problem;

      expect(await problemOf('never')).toEqual({
        code: refused,
        stream: 'logs',
        since: h.clock.fromDate(createdAt).toString(),
        neverRead: true,
      });
      expect(await problemOf('once')).toEqual({ code: refused, stream: 'logs', since: started.toString() });
    });
  });
});

describe('registration of the work tools', () => {
  test.concurrent(
    'sync_issue_now follows the admin role, only the readers are read-only, and the publication tools are gone',
    async () => {
      await withDesk(async ({ member, admin, open }) => {
        const forAdmin = await open().names(admin);
        const forMember = await open().names(member);

        const listed = (tools: typeof forAdmin) =>
          tools.filter((entry) => WORK_MCP_TOOL_NAMES.some((name) => name === entry.name));
        expect(
          listed(forAdmin)
            .map((entry) => [entry.name, entry.annotations?.readOnlyHint ?? false])
            .sort(),
        ).toEqual([
          ['get_error_source_status', true],
          ['list_error_sources', true],
          ['list_triage_runs', true],
          ['sync_issue_now', false],
        ]);
        expect(
          listed(forMember)
            .map((entry) => entry.name)
            .sort(),
        ).toEqual(['get_error_source_status', 'list_error_sources', 'list_triage_runs']);
        const names = [...forAdmin, ...forMember].map((entry) => entry.name);
        expect(REMOVED_MCP_TOOLS.filter((name) => names.includes(name))).toEqual([]);
        expect([...WORK_MCP_TOOL_NAMES]).toEqual([
          'sync_issue_now',
          'list_error_sources',
          'get_error_source_status',
          'list_triage_runs',
        ]);
      });
    },
  );
});
