import type { SourceFetch, SourceKind } from '@desk/domain/source-kinds.ts';
import {
  type LogsResult,
  readLogs,
  readTrace,
  searchTraces,
  TELEMETRY_LIMITS,
  type TelemetryRefusal,
  type TelemetryTool,
  type TraceResult,
  type TraceSearchResult,
  telemetryErrorCodeInput,
  telemetryOperationInput,
  telemetryTraceIdInput,
} from '@desk/domain/telemetry.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { type Connection, chosenProject } from '@desk/mcp/connection.ts';
import { instantInput, projectField, toolInput } from '@desk/mcp/inputs.ts';
import { fail, ok, unknownProject } from '@desk/mcp/tools.ts';
import type { ToolRegistrar } from '@desk/mcp/toolsets.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import { LOGS_LEVELS } from '@desk/utilities/logsql.ts';
import type { RedactUtility } from '@desk/utilities/redact.ts';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

export const TELEMETRY_MCP_TOOL_NAMES = [
  'query_logs',
  'search_traces',
  'get_trace',
] as const satisfies readonly TelemetryTool[];
export type TelemetryMcpToolName = (typeof TELEMETRY_MCP_TOOL_NAMES)[number];

export type TelemetryToolsContext = {
  tickets: TicketDeps;
  redact: RedactUtility;
  sourceKinds: readonly SourceKind[];
  fetch: SourceFetch;
  log: LogUtility;
  connection: Connection;
  onToolError(tool: TelemetryMcpToolName, error: unknown): void;
};

const ERROR_SOURCE_KEY_ANY_CASE = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;
const MAX_SERVICE_LENGTH = 120;
const MAX_WINDOW_HOURS = TELEMETRY_LIMITS.maxWindowMs / 3_600_000;
const MAX_FUTURE_MINUTES = TELEMETRY_LIMITS.maxFutureMs / 60_000;
const LOOKBACK = TELEMETRY_LIMITS.lookbackMinutes;

const errorSourceInput = z
  .string()
  .regex(ERROR_SOURCE_KEY_ANY_CASE)
  .transform((value) => value.toLowerCase())
  .describe('Error source key, any case; one without logs and traces (collector) is error_source_not_queryable');

const serviceInput = z.string().nonempty().max(MAX_SERVICE_LENGTH);

const windowFields = {
  from: instantInput
    .nullish()
    .describe(
      `Start of the window, an ISO 8601 instant. Pass from together with to, or lookbackMinutes, not both (invalid_window). A window is at most ${MAX_WINDOW_HOURS} hours (window_too_long)`,
    ),
  to: instantInput
    .nullish()
    .describe(
      `End of the window, an ISO 8601 instant after from and at most ${MAX_FUTURE_MINUTES} minute ahead of now`,
    ),
  lookbackMinutes: z
    .number()
    .int()
    .min(LOOKBACK.min)
    .max(LOOKBACK.max)
    .nullish()
    .describe(
      `The last N minutes up to now, ${LOOKBACK.min}..${LOOKBACK.max}. Without from, to and lookbackMinutes the window is the last ${LOOKBACK.default} minutes`,
    ),
};

const projectInput = z.string().nullish();

const LogsInput = z
  .object({
    errorSource: errorSourceInput,
    project: projectInput,
    ...windowFields,
    traceId: telemetryTraceIdInput.nullish().describe('Only lines of this trace: 32 hex digits, any case'),
    service: serviceInput
      .nullish()
      .describe(
        "Only lines of this service; it must be one of the error source's services (service_not_in_error_source lists them)",
      ),
    levels: z
      .array(z.enum(LOGS_LEVELS))
      .max(LOGS_LEVELS.length)
      .nullish()
      .describe(`Any of ${LOGS_LEVELS.join(', ')}; default [error]. error also matches fatal`),
    errorCode: telemetryErrorCodeInput
      .nullish()
      .describe('Only lines with this error code, as it appears in get_evidence, e.g. PAYMENT-CAPTURE_FAILED'),
    operation: telemetryOperationInput
      .nullish()
      .describe(
        'Only lines of this operation (a message topic or an error.source value), as it appears in get_evidence',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(TELEMETRY_LIMITS.logs.max)
      .nullish()
      .describe(`1..${TELEMETRY_LIMITS.logs.max}, default ${TELEMETRY_LIMITS.logs.default}`),
    order: z.enum(['newest', 'oldest']).nullish().describe('Default newest'),
  })
  .strict();

const SearchInput = z
  .object({
    errorSource: errorSourceInput,
    project: projectInput,
    ...windowFields,
    service: serviceInput.describe("The service whose traces to find; one of the error source's services"),
    operation: telemetryOperationInput.nullish().describe('Only traces with a span of this operation name'),
    errorsOnly: z.boolean().nullish().describe('Default true: only traces with an error span. false lists every trace'),
    minDurationMs: z
      .number()
      .int()
      .min(TELEMETRY_LIMITS.minDurationMs.min)
      .max(TELEMETRY_LIMITS.minDurationMs.max)
      .nullish()
      .describe(
        `Only traces of at least this many milliseconds (${TELEMETRY_LIMITS.minDurationMs.min}..${TELEMETRY_LIMITS.minDurationMs.max})`,
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(TELEMETRY_LIMITS.traces.max)
      .nullish()
      .describe(`1..${TELEMETRY_LIMITS.traces.max}, default ${TELEMETRY_LIMITS.traces.default}`),
  })
  .strict();

const TraceInput = z
  .object({
    errorSource: errorSourceInput,
    project: projectInput,
    traceId: telemetryTraceIdInput.describe('The trace id: 32 hex digits, any case'),
  })
  .strict();

const HANDLING =
  'Telemetry of an error source, redacted: never paste it into GitHub, a pull request or a chat outside the team.';

const QUERY_LOGS_DESCRIPTION = [
  `Log lines of an error source around an error, newest first, up to ${MAX_WINDOW_HOURS} hours (default ${LOOKBACK.default} minutes back). Typed filters only.`,
  HANDLING,
].join(' ');

const SEARCH_TRACES_DESCRIPTION = [
  `Traces of one service of an error source, newest first, up to ${MAX_WINDOW_HOURS} hours (default ${LOOKBACK.default} minutes back); get_trace reads one.`,
  HANDLING,
].join(' ');

const GET_TRACE_DESCRIPTION = [
  'One trace of an error source by its trace id (of a log line, of get_evidence or of a search_traces row).',
  HANDLING,
].join(' ');

type Presentable = LogsResult | TraceSearchResult | TraceResult;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;

function refusal(result: TelemetryRefusal): CallToolResult {
  switch (result.code) {
    case 'error_source_not_found':
    case 'trace_not_found':
      return fail(result.code);
    case 'invalid_window':
      return fail(result.code, {
        hint: 'Pass from and to (from before to, to at most a minute ahead of now) or lookbackMinutes, not both.',
      });
    case 'window_too_long':
      return fail(result.code, { hint: `Narrow the window to at most ${MAX_WINDOW_HOURS} hours.` });
    case 'error_source_not_queryable':
      return fail(result.code, { reason: result.reason, kind: result.kind });
    case 'invalid_filter':
      return fail(result.code, { field: result.field });
    case 'service_not_in_error_source':
      return fail(result.code, { allowed: result.allowed });
    case 'victoria_error':
      return fail(result.code, { victoriaCode: result.victoriaCode, httpStatus: result.httpStatus });
    default:
      return result satisfies never;
  }
}

function present(result: Presentable): CallToolResult {
  if (result.status === 'error') return refusal(result);
  return ok(Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'status')));
}

export function registerTelemetryTools(server: ToolRegistrar, context: TelemetryToolsContext): void {
  const deps = {
    db: context.tickets.db,
    clock: context.tickets.clock,
    access: context.tickets.access,
    redact: context.redact,
    sourceKinds: context.sourceKinds,
    fetch: context.fetch,
    log: context.log,
  };

  const guarded =
    <A>(tool: TelemetryMcpToolName, run: (args: A) => Promise<CallToolResult>) =>
    async (args: A): Promise<CallToolResult> => {
      try {
        return await run(args);
      } catch (error) {
        context.onToolError(tool, error);
        return fail('internal_error');
      }
    };

  const project = projectField(context.connection);
  const inProject = async (
    typed: string | null | undefined,
    run: (key: string | undefined) => Promise<Presentable>,
  ): Promise<CallToolResult> => {
    const chosen = chosenProject(context.connection, typed);
    return chosen.status === 'unknown_project' ? unknownProject(chosen.keys) : present(await run(chosen.key));
  };

  server.registerTool(
    'query_logs',
    {
      description: QUERY_LOGS_DESCRIPTION,
      inputSchema: toolInput(LogsInput.extend({ project })),
      annotations: READ_ONLY,
    },
    guarded('query_logs', async (args: z.infer<typeof LogsInput>) =>
      inProject(args.project, (key) => readLogs(deps, { ...args, project: key })),
    ),
  );

  server.registerTool(
    'search_traces',
    {
      description: SEARCH_TRACES_DESCRIPTION,
      inputSchema: toolInput(SearchInput.extend({ project })),
      annotations: READ_ONLY,
    },
    guarded('search_traces', async (args: z.infer<typeof SearchInput>) =>
      inProject(args.project, (key) => searchTraces(deps, { ...args, project: key })),
    ),
  );

  server.registerTool(
    'get_trace',
    {
      description: GET_TRACE_DESCRIPTION,
      inputSchema: toolInput(TraceInput.extend({ project })),
      annotations: READ_ONLY,
    },
    guarded('get_trace', async (args: z.infer<typeof TraceInput>) =>
      inProject(args.project, (key) => readTrace(deps, { ...args, project: key })),
    ),
  );
}
