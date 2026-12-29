import { betaZodTool } from '@anthropic-ai/sdk/helpers/beta/zod';
import type { BetaRunnableTool, BetaToolRunContext } from '@anthropic-ai/sdk/lib/tools/BetaRunnableTool';
import { TriageOutputSchema } from '@desk/agent/output-schema.ts';
import { z } from 'zod';

export const SUBMIT_TOOL_NAME = 'submit_triage';

export const MAX_TOOL_OUTPUT_BYTES = 10_240;

export type ToolCallCounter = { count: number; readonly limit: number };

export type TriageToolDeps = {
  relatedTickets(query: string): Promise<string>;
  counter: ToolCallCounter;
  toolTimeoutMs?: number;
};

const RelatedTicketsInput = z
  .object({ query: z.string().nonempty().max(200).describe('Error code, operation or words from the title') })
  .strict();

export const TOOL_TIMEOUT_MS = 10_000;

const MAX_ERROR_CHARS = 500;
const MAX_ISSUES_SHOWN = 5;
const TIME_LIMIT_TEXT = 'The tool call stopped at its time limit; narrow the request.';
const TRUNCATED_NOTE = '\n[truncated at 10 KB; narrow the request]';

class ToolFailure extends Error {
  constructor(message: string) {
    super(message.length > MAX_ERROR_CHARS ? `${message.slice(0, MAX_ERROR_CHARS)}…` : message);
    this.name = 'ToolFailure';
  }
}

function capOutput(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.byteLength <= MAX_TOOL_OUTPUT_BYTES) return text;
  const room = MAX_TOOL_OUTPUT_BYTES - Buffer.byteLength(TRUNCATED_NOTE);
  const head = bytes.subarray(0, room).toString('utf8').replace(/�+$/, '');
  const lastBreak = head.lastIndexOf('\n');
  return `${lastBreak > 0 ? head.slice(0, lastBreak) : head}${TRUNCATED_NOTE}`;
}

function describeInvalidInput(error: unknown): string {
  if (!(error instanceof z.ZodError)) return 'invalid input';
  const issues = error.issues.slice(0, MAX_ISSUES_SHOWN).map((issue) => {
    const path = issue.path.map(String).join('.').slice(0, 60);
    return `${path === '' ? '(input)' : path}: ${issue.code}`;
  });
  return `invalid input: ${issues.join('; ')}`;
}

function guardInput(tool: BetaRunnableTool): BetaRunnableTool {
  return {
    ...tool,
    parse: (content: unknown) => {
      try {
        return tool.parse(content);
      } catch (error) {
        throw new ToolFailure(describeInvalidInput(error));
      }
    },
  };
}

function withinTimeLimit<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new ToolFailure(TIME_LIMIT_TEXT));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new ToolFailure(TIME_LIMIT_TEXT));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function failureOf(error: unknown): ToolFailure {
  if (error instanceof ToolFailure) return error;
  return new ToolFailure('The tool failed unexpectedly.');
}

type ToolRun<A> = (args: A) => Promise<string>;

function counted<A>(
  deps: Pick<TriageToolDeps, 'counter' | 'toolTimeoutMs'>,
  run: ToolRun<A>,
): (args: A, context?: BetaToolRunContext) => Promise<string> {
  const { counter } = deps;
  return async (args, context) => {
    counter.count += 1;
    if (counter.count > counter.limit) {
      throw new ToolFailure(
        `Tool call limit reached (${counter.limit}). Do not call more lookup tools; call submit_triage now with your best assessment.`,
      );
    }
    const timeout = AbortSignal.timeout(deps.toolTimeoutMs ?? TOOL_TIMEOUT_MS);
    const signal = context?.signal == null ? timeout : AbortSignal.any([context.signal, timeout]);
    try {
      return capOutput(await withinTimeLimit(run(args), signal));
    } catch (error) {
      throw failureOf(error);
    }
  };
}

export function buildTriageTools(deps: TriageToolDeps): BetaRunnableTool[] {
  const tools: BetaRunnableTool[] = [
    betaZodTool({
      eager_input_streaming: true,
      name: 'related_tickets',
      description:
        'Search existing triage tickets by text, to spot duplicates or earlier occurrences of the same failure. Returns key, status and title.',
      inputSchema: RelatedTicketsInput,
      run: counted(deps, async (args: z.infer<typeof RelatedTicketsInput>) => deps.relatedTickets(args.query)),
    }),
    betaZodTool({
      eager_input_streaming: true,
      name: SUBMIT_TOOL_NAME,
      description:
        'Submit the finished triage. Call it exactly once, as your last action. Every field is required except areaLabel and duplicateOf.',
      inputSchema: TriageOutputSchema,
      run: async () => 'Triage received.',
    }),
  ];
  return tools.map(guardInput).sort((left, right) => (left.name < right.name ? -1 : 1));
}
