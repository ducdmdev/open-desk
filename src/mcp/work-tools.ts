import { getCollectorStatus, type ObservationDeps } from '@desk/domain/collector.ts';
import {
  type ErrorSourceView,
  findScanTarget,
  getErrorSource,
  getErrorSourceCursors,
  ignoredReports,
  judgeErrorSourceScans,
  lastErrorTimes,
  listErrorSources,
  type ScanControl,
} from '@desk/domain/error-sources.ts';
import { ticketKeyForRef } from '@desk/domain/errors.ts';
import type { IgnoreTally } from '@desk/domain/ignore-tally.ts';
import type { SyncNowResult } from '@desk/domain/issues.ts';
import type { ProjectAccess } from '@desk/domain/project-access.ts';
import { openSource, type SourceKind } from '@desk/domain/source-kinds.ts';
import { readSourceProblem, readSourceState } from '@desk/domain/source-state.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { canonicalTicketKey } from '@desk/domain/ticket-key.ts';
import { listTriageRuns } from '@desk/domain/triage-runs.ts';
import { type Connection, chosenProject } from '@desk/mcp/connection.ts';
import { errorRefField, projectField, ticketKeyField, toolInput } from '@desk/mcp/inputs.ts';
import { fail, ok, refMissed, unknownProject } from '@desk/mcp/tools.ts';
import type { ToolRegistrar } from '@desk/mcp/toolsets.ts';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

export const WORK_MCP_TOOL_NAMES = [
  'sync_issue_now',
  'list_error_sources',
  'get_error_source_status',
  'list_triage_runs',
] as const;
export type WorkMcpToolName = (typeof WORK_MCP_TOOL_NAMES)[number];

export type McpIssueControl = { syncNow(access: ProjectAccess, key: string): Promise<SyncNowResult> };

export type McpErrorSourcesPort = {
  scan: ScanControl | null;
  observedSinceMs: number | null;
  staleAfterMs: number | null;
  maxSourceFailures: number;
  newTicketsPerHour?: number;
};

export type WorkToolsContext = {
  tickets: TicketDeps;
  issues: McpIssueControl | null;
  errorSources: McpErrorSourcesPort | null;
  sourceKinds: readonly SourceKind[];
  adminTools: boolean;
  connection: Connection;
  ignoreTally?: IgnoreTally | undefined;
  onToolError(tool: WorkMcpToolName, error: unknown): void;
};

const ERROR_SOURCE_KEY_ANY_CASE = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;

const SyncInput = z.object({ key: z.string() }).strict();

const ErrorSourceStatusInput = z
  .object({
    key: z
      .string()
      .regex(ERROR_SOURCE_KEY_ANY_CASE)
      .transform((value) => value.toLowerCase())
      .nullish()
      .describe('Error source key, any case (list_error_sources); omit for every error source'),
    project: z.string().nullish(),
  })
  .strict();

const ErrorSourcesInput = z.object({ project: z.string().nullish() }).strict();

const TriageRunsInput = z.object({ key: z.string() }).strict();

const NO_SYNC_TARGET_HINT =
  'Only a ticket with source github that is not grouped under another, and whose issue can still be read, can be synced; find one with search_tickets (source github).';

const ticketNotFound = (): CallToolResult => fail('ticket_not_found');

function errorSourceSummary(kinds: readonly SourceKind[], errorSource: ErrorSourceView) {
  const opened = openSource(kinds, errorSource);
  return {
    key: errorSource.key,
    project: errorSource.project,
    displayName: errorSource.displayName,
    kind: errorSource.kind,
    environment: errorSource.environment,
    services: errorSource.services,
    enabled: errorSource.enabled,
    settings: opened.status === 'ok' ? opened.source.summary : {},
    ...(errorSource.issues === null ? {} : { issues: errorSource.issues }),
    revision: errorSource.revision,
    createdAt: errorSource.createdAt,
    updatedAt: errorSource.updatedAt,
  };
}

async function errorSourceStatus(context: WorkToolsContext, errorSource: ErrorSourceView) {
  const { tickets, sourceKinds } = context;
  const cursors = await getErrorSourceCursors(tickets, errorSource.id);
  const scan = context.errorSources?.scan ?? null;
  const loop = scan?.state(errorSource.key) ?? null;
  const summary = errorSourceSummary(sourceKinds, errorSource);
  const observedSinceMs = context.errorSources?.observedSinceMs ?? null;
  const observation: ObservationDeps = {
    db: tickets.db,
    clock: tickets.clock,
    access: tickets.access,
    ...(observedSinceMs === null ? {} : { observedSinceMs }),
  };
  const newTicketsPerHour = context.errorSources?.newTicketsPerHour;
  const limit = newTicketsPerHour === undefined ? {} : { newTicketsPerHour };
  const stateDeps = { ...observation, sourceKinds, ...limit };
  if (sourceKinds.find((candidate) => candidate.kind === errorSource.kind)?.heartbeat === true) {
    const { collector, health } = await getCollectorStatus(observation, errorSource);
    const state = await readSourceState(stateDeps, errorSource, async () => null);
    const judged = errorSource.issues === null ? health : null;
    const problem = await readSourceProblem(stateDeps, errorSource, state);
    return { errorSource: summary, cursors, loop, collector, health: judged, state, problem };
  }
  const port = context.errorSources;
  const found =
    scan === null || port === null
      ? null
      : await findScanTarget(tickets.db, errorSource.key, tickets.access, sourceKinds);
  const health =
    found?.status === 'ok' && port !== null
      ? judgeErrorSourceScans({
          clock: tickets.clock,
          staleAfterMs: port.staleAfterMs,
          maxSourceFailures: port.maxSourceFailures,
          target: found.target,
          loop,
          cursors,
        })
      : null;
  const state = await readSourceState(stateDeps, errorSource, async () => health?.healthy ?? null);
  const problem = await readSourceProblem(stateDeps, errorSource, state);
  return { errorSource: summary, cursors, loop, collector: null, health, state, problem };
}

export function registerWorkTools(server: ToolRegistrar, context: WorkToolsContext): void {
  const { tickets, sourceKinds, connection } = context;
  const reads = { ...tickets, sourceKinds };
  const adminServer = context.adminTools ? server : null;
  const project = projectField(connection);

  const guarded =
    <A>(tool: WorkMcpToolName, run: (args: A) => Promise<CallToolResult>) =>
    async (args: A): Promise<CallToolResult> => {
      try {
        return await run(args);
      } catch (error) {
        context.onToolError(tool, error);
        return fail('internal_error');
      }
    };

  adminServer?.registerTool(
    'sync_issue_now',
    {
      description:
        'Admins only. Read the GitHub issue of a ticket now instead of at the next poll and mirror its state onto the ticket. Answers synced or not_modified. Refused as rate_limited, github_error, github_disabled or ticket_not_found.',
      inputSchema: toolInput(SyncInput.extend({ key: ticketKeyField(connection) })),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    guarded('sync_issue_now', async (args: z.infer<typeof SyncInput>) => {
      if (context.issues === null) return fail('github_disabled');
      const result = await context.issues.syncNow(tickets.access, args.key);
      const key = canonicalTicketKey(args.key);
      switch (result.status) {
        case 'synced':
          return ok({ key, status: 'synced', issueState: result.issueState });
        case 'not_modified':
          return ok({ key, status: 'not_modified' });
        case 'not_found':
          return fail('ticket_not_found', { hint: NO_SYNC_TARGET_HINT });
        case 'rate_limited':
          return fail('rate_limited', { retryAfterMs: result.retryAfterMs });
        case 'http_error':
          return fail('github_error', { code: result.code });
        default:
          return result satisfies never;
      }
    }),
  );

  server.registerTool(
    'list_error_sources',
    {
      description:
        'The error sources per project: kind, environment, services, on or off, the settings that are safe to show and when the last error arrived. get_error_source_status tells whether one is reporting.',
      inputSchema: toolInput(ErrorSourcesInput.extend({ project })),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('list_error_sources', async (args: z.infer<typeof ErrorSourcesInput>) => {
      const chosen = chosenProject(connection, args.project);
      if (chosen.status === 'unknown_project') return unknownProject(chosen.keys);
      const listed = await listErrorSources(reads, { project: chosen.key });
      const ids = listed.map((errorSource) => errorSource.id);
      const lastErrors = await lastErrorTimes(tickets, ids);
      const ignored = await ignoredReports({ ...tickets, ignoreTally: context.ignoreTally }, ids);
      return ok({
        errorSources: listed.map((errorSource) => ({
          ...errorSourceSummary(sourceKinds, errorSource),
          lastErrorAt: lastErrors.get(errorSource.id) ?? null,
          ignored: ignored.get(errorSource.id) ?? null,
        })),
      });
    }),
  );

  server.registerTool(
    'get_error_source_status',
    {
      description:
        'Whether an error source is reporting, to tell "no errors" from "it is down": cursors, scan loop, heartbeat, health, state (waiting: nothing arrived yet; no_token: nothing can send). key picks one. Read-only; unknown key: error_source_not_found.',
      inputSchema: toolInput(ErrorSourceStatusInput.extend({ project })),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('get_error_source_status', async (args: z.infer<typeof ErrorSourceStatusInput>) => {
      const chosen = chosenProject(connection, args.project);
      if (chosen.status === 'unknown_project') return unknownProject(chosen.keys);
      if (args.key == null) {
        const all = await listErrorSources(reads, { project: chosen.key });
        return ok({
          errorSources: await Promise.all(all.map((errorSource) => errorSourceStatus(context, errorSource))),
        });
      }
      const errorSource = await getErrorSource(reads, args.key);
      const elsewhere = chosen.key !== undefined && errorSource?.project !== chosen.key;
      if (errorSource === null || elsewhere) return fail('error_source_not_found');
      return ok(await errorSourceStatus(context, errorSource));
    }),
  );

  server.registerTool(
    'list_triage_runs',
    {
      description:
        'The AI agent runs of an error, newest first, at most 50: trigger, status, model, token counts, costUsd, toolCalls, durationMs, error code and times. get_error shows only the latest run.',
      inputSchema: toolInput(TriageRunsInput.extend({ key: errorRefField(connection) })),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('list_triage_runs', async (args: z.infer<typeof TriageRunsInput>) => {
      const found = await ticketKeyForRef(tickets, args.key);
      if (found.kind !== 'found') return refMissed(found, ticketNotFound);
      const runs = await listTriageRuns(tickets, found.value);
      return runs === null ? ticketNotFound() : ok({ key: found.value, runs });
    }),
  );
}
