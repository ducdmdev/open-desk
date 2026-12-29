import type { BetaRunnableTool } from '@anthropic-ai/sdk/lib/tools/BetaRunnableTool';
import { buildTriageTools, MAX_TOOL_OUTPUT_BYTES, SUBMIT_TOOL_NAME, type ToolCallCounter } from '@desk/agent/tools.ts';
import { describe, expect, test } from 'vitest';

const SUBMISSION = {
  title: 'flow.realtime-get: realtime read fails',
  summary: 'Opening the realtime view fails for every user.',
  suspectedRootCause: 'The realtime read probably fails when its bucket is missing.',
  severity: 'S2',
  severityReason: 'The feature is broken for all users.',
  reproduction: 'not derivable from evidence',
  expectedResult: 'The realtime view opens without an error.',
  confidence: 'medium',
  confidenceReason: 'Only one trace was available.',
};

type Harness = {
  call(name: string, input: unknown): Promise<string>;
  counter: ToolCallCounter;
  byName: Map<string, BetaRunnableTool>;
};

function withTools(
  run: (harness: Harness) => Promise<void>,
  options: {
    limit?: number;
    relatedTickets?: (query: string) => Promise<string>;
    toolTimeoutMs?: number;
  } = {},
): Promise<void> {
  const counter: ToolCallCounter = { count: 0, limit: options.limit ?? 5 };
  const tools = buildTriageTools({
    relatedTickets: options.relatedTickets ?? (async (query) => `no tickets match ${query}`),
    counter,
    ...(options.toolTimeoutMs === undefined ? {} : { toolTimeoutMs: options.toolTimeoutMs }),
  });
  const byName = new Map<string, BetaRunnableTool>(tools.map((tool) => [tool.name, tool]));
  const call = async (name: string, input: unknown): Promise<string> => {
    const tool = byName.get(name);
    if (tool === undefined) throw new Error(`no tool ${name}`);
    const output = await tool.run(tool.parse(input));
    if (typeof output !== 'string') throw new Error('tool returned blocks');
    return output;
  };
  return run({ call, counter, byName });
}

describe('triage agent tools', () => {
  test.concurrent('offers related_tickets and submit_triage, sorted by name, and nothing else', async () => {
    await withTools(async ({ byName }) => {
      expect([...byName.keys()]).toEqual(['related_tickets', SUBMIT_TOOL_NAME]);
    });
  });

  test.concurrent('related_tickets returns what the lookup returns and counts one call', async () => {
    await withTools(async ({ call, counter }) => {
      expect(await call('related_tickets', { query: 'REALTIME-GET_READ_FAILED' })).toBe(
        'no tickets match REALTIME-GET_READ_FAILED',
      );
      expect(counter.count).toBe(1);
    });
  });

  test.concurrent('submit_triage answers without using the call budget', async () => {
    await withTools(
      async ({ call, counter }) => {
        expect(await call(SUBMIT_TOOL_NAME, SUBMISSION)).toBe('Triage received.');
        expect(counter.count).toBe(0);
      },
      { limit: 0 },
    );
  });

  test.concurrent('submit_triage no longer takes citations or a component', async () => {
    await withTools(async ({ call }) => {
      await expect(call(SUBMIT_TOOL_NAME, { ...SUBMISSION, citations: [] })).rejects.toThrow(/invalid input/);
      await expect(call(SUBMIT_TOOL_NAME, { ...SUBMISSION, component: 'unknown' })).rejects.toThrow(/invalid input/);
    });
  });

  test.concurrent('caps every tool output at 10 KB and says so', async () => {
    await withTools(
      async ({ call }) => {
        const big = await call('related_tickets', { query: 'line' });

        expect(Buffer.byteLength(big)).toBeLessThanOrEqual(MAX_TOOL_OUTPUT_BYTES);
        expect(big).toContain('[truncated');
      },
      { relatedTickets: async () => Array.from({ length: 2_000 }, (_, index) => `line ${index + 1}`).join('\n') },
    );
  });

  test.concurrent('an invalid tool input fails with a short, capped message', async () => {
    await withTools(async ({ byName }) => {
      const tool = byName.get('related_tickets');
      if (tool === undefined) throw new Error('no related_tickets');
      const huge = { query: 'x', ['k'.repeat(60_000)]: 1 };

      let message = '';
      try {
        tool.parse(huge);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }

      expect(message).toContain('invalid input');
      expect(Buffer.byteLength(message)).toBeLessThanOrEqual(1_024);
    });
  });

  test.concurrent('a tool that outlives its time limit is cut off and says so', async () => {
    await withTools(
      async ({ call }) => {
        await expect(call('related_tickets', { query: 'REALTIME' })).rejects.toThrow(/time limit/);
      },
      { relatedTickets: () => new Promise<string>(() => undefined), toolTimeoutMs: 50 },
    );
  });

  test.concurrent('a lookup that throws reports a generic failure, never its own message', async () => {
    await withTools(
      async ({ call }) => {
        await expect(call('related_tickets', { query: 'REALTIME' })).rejects.toThrow('The tool failed unexpectedly.');
      },
      {
        relatedTickets: async () => {
          throw new Error('connection to 10.0.0.5 refused for erika@web.de');
        },
      },
    );
  });

  test.concurrent('after the tool-call cap the lookup refuses and tells the model to submit', async () => {
    await withTools(
      async ({ call, counter }) => {
        await call('related_tickets', { query: 'one' });
        await call('related_tickets', { query: 'two' });

        await expect(call('related_tickets', { query: 'three' })).rejects.toThrow(/limit reached.*submit_triage/);
        expect(counter.count).toBe(3);
      },
      { limit: 2 },
    );
  });
});
