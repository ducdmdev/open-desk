import { lessonFeedbackEnum } from '@desk/database/schemas/lessons.ts';
import type { TokenPrincipal } from '@desk/domain/auth.ts';
import { lessonStats, recordFeedback } from '@desk/domain/lessons.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { TICKET_KEY_ANY_CASE_BODY, upperCaseTicketKey } from '@desk/domain/ticket-key.ts';
import { type Connection, chosenProject } from '@desk/mcp/connection.ts';
import { projectField, toolInput } from '@desk/mcp/inputs.ts';
import { unknownProject } from '@desk/mcp/tools.ts';
import type { ToolRegistrar } from '@desk/mcp/toolsets.ts';
import { FREE_TEXT_HINTS } from '@desk/utilities/free-text-gate.ts';
import type { RedactUtility } from '@desk/utilities/redact.ts';
import type { CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';

export const LESSON_MCP_TOOL_NAMES = ['triage_feedback', 'lessons_stats'] as const;
export type LessonMcpToolName = (typeof LESSON_MCP_TOOL_NAMES)[number];

export type LessonToolsContext = {
  tickets: TicketDeps;
  principal: TokenPrincipal;
  installationName: string;
  redact: Pick<RedactUtility, 'strictest' | 'strictestOf'> | null;
  connection: Connection;
  onToolError(tool: LessonMcpToolName, error: unknown): void;
};

const FEEDBACK_KEY_PATTERN = new RegExp(`^(?:${TICKET_KEY_ANY_CASE_BODY}|ed-[0-9a-f]{16})$`);

function feedbackInput(exampleKey: string) {
  return z
    .object({
      key: z
        .string()
        .regex(FEEDBACK_KEY_PATTERN)
        .describe(
          `Ticket key (e.g. ${exampleKey}) or fingerprint ref (ed-<16 hex>) of a closed error ticket; a grouped ticket counts as the one it is grouped under`,
        ),
      verdict: z
        .enum(lessonFeedbackEnum.enumValues)
        .describe('Was the AI guess right? correct, partly or wrong. Overrides the computed verdict.'),
      note: z
        .string()
        .max(1_000)
        .nullish()
        .describe(
          'Optional short note about the code, never about data. Refused as text_refused when the privacy profile of the project does not allow it',
        ),
    })
    .strict();
}

const StatsInput = z
  .object({
    project: z.string().nullish(),
    months: z.number().int().min(1).max(36).nullish().describe('How many recent months (default 12)'),
  })
  .strict();

type Payload = Record<string, unknown>;

function ok(payload: Payload): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
}

function fail(error: string, details: Payload = {}): CallToolResult {
  const payload = { error, ...details };
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload, isError: true };
}

export function registerLessonTools(server: ToolRegistrar, context: LessonToolsContext): void {
  const guarded =
    <A>(tool: LessonMcpToolName, run: (args: A) => Promise<CallToolResult>) =>
    async (args: A): Promise<CallToolResult> => {
      try {
        return await run(args);
      } catch (error) {
        context.onToolError(tool, error);
        return fail('internal_error');
      }
    };

  server.registerTool(
    'triage_feedback',
    {
      description: `Tell ${context.installationName} whether the AI guess of a closed error ticket was right (correct, partly, wrong). It overrides the computed verdict and feeds later AI agent runs. A note the privacy profile refuses is text_refused.`,
      inputSchema: toolInput(feedbackInput(context.connection.exampleKey)),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    guarded('triage_feedback', async (args: z.infer<ReturnType<typeof feedbackInput>>) => {
      if (context.redact === null) return fail('lessons_unavailable');
      const result = await recordFeedback(
        {
          db: context.tickets.db,
          clock: context.tickets.clock,
          ids: context.tickets.ids,
          access: context.tickets.access,
          redact: context.redact,
        },
        {
          key: upperCaseTicketKey(args.key),
          verdict: args.verdict,
          note: args.note ?? null,
          actorUserId: context.principal.userId,
        },
      );
      switch (result.status) {
        case 'recorded':
          return ok({
            ticketKey: result.ticketKey,
            verdict: result.verdict,
            computedVerdict: result.computedVerdict,
          });
        case 'not_found':
          return fail('lesson_not_found', {
            hint: 'Only a closed error ticket has a lesson: close it first (update_ticket_status), then try again.',
          });
        case 'ambiguous':
          return fail('ambiguous_ref', { keys: result.keys, hint: 'Call again with the ticket key.' });
        case 'text_refused':
          return fail('text_refused', {
            fields: [{ field: 'note', rule: result.rule, hint: FREE_TEXT_HINTS[result.rule] }],
          });
        default:
          return result satisfies never;
      }
    }),
  );

  server.registerTool(
    'lessons_stats',
    {
      description: `Monthly accuracy of the AI guess per project from closed error tickets of ${context.installationName}: confirmed, partial, missed, no-fix-PR and no-prediction counts; accuracy = confirmed / tickets a fix PR closed with a file to compare. Without grouped duplicates.`,
      inputSchema: toolInput(StatsInput.extend({ project: projectField(context.connection) })),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    guarded('lessons_stats', async (args: z.infer<typeof StatsInput>) => {
      const chosen = chosenProject(context.connection, args.project);
      if (chosen.status === 'unknown_project') return unknownProject(chosen.keys);
      const stats = await lessonStats(context.tickets.db, context.tickets.access, {
        months: args.months ?? 12,
        project: chosen.key,
      });
      return ok(stats);
    }),
  );
}
