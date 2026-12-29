import Anthropic from '@anthropic-ai/sdk';
import type { BetaMessageStream } from '@anthropic-ai/sdk/lib/BetaMessageStream';
import type { BetaMessage, BetaToolUseBlock } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import {
  finishRun,
  type RunIdentity,
  recordProgress,
  reserveTurn,
  type StartBlock,
  skipRun,
  startRun,
} from '@desk/agent/budget.ts';
import { applyDuplicateVerdict, type DuplicateOutcome, type DuplicateRecord } from '@desk/agent/duplicate-verdict.ts';
import { type TriageOutput, TriageOutputSchema } from '@desk/agent/output-schema.ts';
import { type KeptComment, respectPeople } from '@desk/agent/person-values.ts';
import {
  addUsage,
  costUsd,
  promptTokensOf,
  roundUsd,
  type TokenUsage,
  worstCaseTurnUsd,
  ZERO_USAGE,
} from '@desk/agent/pricing.ts';
import { openTriageRunner, type PreparedTriage, prepareTriage, type TriageAgentLimits } from '@desk/agent/request.ts';
import { MAX_TOOL_OUTPUT_BYTES, SUBMIT_TOOL_NAME } from '@desk/agent/tools.ts';
import type { DeskDb } from '@desk/database/schema.ts';
import type { JsonValue } from '@desk/database/schemas/ticket-history.ts';
import type { AgentModel } from '@desk/domain/agent-models.ts';
import { loadAgentSettings, resolveAgentModel } from '@desk/domain/agent-settings.ts';
import { lockWithCanonicals, ticketIdByKey } from '@desk/domain/canonical-tickets.ts';
import { privacyOfTicket } from '@desk/domain/privacy.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { isAgentEnabled } from '@desk/domain/projects.ts';
import { inRetriedTransaction } from '@desk/domain/retried-transaction.ts';
import {
  type BufferedTicketEvents,
  bufferTicketEvents,
  type DeskTx,
  type TicketActor,
  type TicketDeps,
  type TicketEvents,
} from '@desk/domain/ticket-context.ts';
import { canonicalTicketKey } from '@desk/domain/ticket-key.ts';
import { addComment, type TicketFieldsPatch, updateFields } from '@desk/domain/tickets.ts';
import type { TriageJob } from '@desk/domain/triage-queue.ts';
import {
  BUDGET_EXHAUSTED,
  findTriageTicket,
  type TriageBlock,
  type TriageTicketRef,
} from '@desk/domain/triage-runs.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import type { ProfileRules, RedactUtility } from '@desk/utilities/redact.ts';

export type TriageAgentDeps = {
  db: DeskDb;
  clock: DateUtility;
  ids: IdUtility;
  events: TicketEvents;
  redact: RedactUtility;
  transport: Anthropic;
  limits: TriageAgentLimits;
  log: LogUtility;
};

export type TriageRunOutcome =
  | { status: 'ticket_not_found' }
  | { status: 'not_eligible'; reason: TriageBlock }
  | {
      status: 'succeeded' | 'failed' | 'timed_out' | 'skipped_budget' | 'skipped';
      runId: string;
      error: string | null;
    };

export const AGENT_ACTOR: TicketActor = { kind: 'agent', userId: null, via: 'job', canForce: false };

export const PROMPT_OVERHEAD_TOKENS = 2_000;
export const TOOL_RESULT_OVERHEAD_TOKENS = 512;
const TITLE_MAX = 90;
const UNKNOWN_MODEL = 'unknown';

const START_BLOCK_WARNINGS: Record<StartBlock, string> = {
  daily_cap: 'AI agent run skipped: daily cap reached',
  project_cap: 'AI agent run skipped: daily cap of the project reached',
  daily_cap_too_low: 'AI agent run skipped: daily cap too low for one analysis',
  project_cap_too_low: 'AI agent run skipped: daily cap of the project too low for one analysis',
  settings_unreadable: 'AI agent run skipped: stored agent settings cannot be read',
};

type LoopResult = {
  output: TriageOutput | null;
  failure: string | null;
  timedOut: boolean;
  usage: TokenUsage;
  costUsd: number;
  toolCalls: number;
  retainedUsd: number;
};

export function usageOf(message: BetaMessage): TokenUsage {
  return {
    inputTokens: message.usage.input_tokens,
    outputTokens: message.usage.output_tokens,
    cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: message.usage.cache_creation_input_tokens ?? 0,
  };
}

export function toolUses(message: BetaMessage): BetaToolUseBlock[] {
  return message.content.filter((block): block is BetaToolUseBlock => block.type === 'tool_use');
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.name : 'non-error';
}

export function describeFailure(error: unknown): string {
  if (error instanceof Anthropic.APIError) return `api_error_${error.status ?? 'network'}`;
  return 'internal_error';
}

function formatDuration(ms: number): string {
  return `${(ms / 1_000).toFixed(1)} s`;
}

const NOT_GROUPED: Record<Exclude<DuplicateOutcome, 'attached'>, string> = {
  low_confidence: 'The confidence was low.',
  not_returned: 'The AI agent did not read it.',
  self: 'It is this ticket.',
  canonical_not_found: 'It is gone.',
  not_an_error_ticket: 'This is not an error ticket.',
  canonical_not_an_error_ticket: 'It is not an error ticket.',
  canonical_closed: 'It is closed.',
  cycle: 'It is grouped under this ticket.',
  different_project: 'It is in another project.',
  already_attached: 'This ticket is grouped already.',
  ungrouped_by_person: 'Somebody ungrouped them.',
  ticket_not_found: 'This ticket is gone.',
};

function duplicateLine(duplicate: DuplicateRecord): string {
  const { claimed, outcome, attachedTo } = duplicate;
  if (outcome !== 'attached') return `Not grouped with ${claimed}. ${NOT_GROUPED[outcome]}`;
  if (attachedTo === null) return `Not grouped with ${claimed}.`;
  return canonicalTicketKey(attachedTo) === claimed
    ? `Grouped with ${attachedTo} as the same failure.`
    : `Grouped with ${attachedTo} as the same failure. ${claimed} is under it already.`;
}

function agentComment(input: {
  model: string;
  output: TriageOutput;
  usage: TokenUsage;
  costUsd: number;
  toolCalls: number;
  durationMs: number;
  duplicate: DuplicateRecord | null;
  redact: ProfileRules;
  kept: KeptComment;
}): string {
  const { output, usage, redact, kept } = input;
  const lines = [
    `AI agent run (model ${input.model}).`,
    '',
    kept.severity ?? `Severity ${output.severity}: ${redact.redactText(output.severityReason)}`,
    kept.confidence ?? `Confidence ${output.confidence}: ${redact.redactText(output.confidenceReason)}`,
  ];
  if (input.duplicate !== null) lines.push(duplicateLine(input.duplicate));
  if (kept.others.length > 0) lines.push('', ...kept.others);
  lines.push(
    '',
    `Usage: ${usage.inputTokens} input, ${usage.outputTokens} output, ${usage.cacheReadTokens} cache-read, ${usage.cacheWriteTokens} cache-write tokens; ${input.toolCalls} tool calls; cost $${input.costUsd.toFixed(6)}; ${formatDuration(input.durationMs)}.`,
  );
  return lines.join('\n');
}

export async function runTriage(deps: TriageAgentDeps, job: TriageJob): Promise<TriageRunOutcome> {
  const ticket = await findTriageTicket(deps.db, SYSTEM_ACCESS, job.ticketKey);
  if (ticket === null) return { status: 'ticket_not_found' };
  if (ticket.block !== null) return { status: 'not_eligible', reason: ticket.block };
  return runTriageOnce(deps, job, ticket);
}

async function runTriageOnce(
  deps: TriageAgentDeps,
  job: TriageJob,
  ticket: TriageTicketRef,
): Promise<TriageRunOutcome> {
  const { limits, log } = deps;
  const runId = deps.ids.generate();
  const settings = await loadAgentSettings(deps.db);
  const identity: RunIdentity = {
    runId,
    ticketId: ticket.id,
    projectId: ticket.projectId,
    fingerprintId: job.fingerprintId ?? ticket.fingerprintId,
    trigger: job.trigger,
    model: settings?.model ?? UNKNOWN_MODEL,
  };
  const skip = async (error: 'agent_off' | 'unknown_price' | 'settings_unreadable'): Promise<TriageRunOutcome> => {
    await skipRun(deps, identity, 'skipped', error);
    return { status: 'skipped', runId, error };
  };
  if (!(await isAgentEnabled(deps.db, SYSTEM_ACCESS, ticket.projectId))) return skip('agent_off');
  if (settings === null) return skip('settings_unreadable');
  const model = resolveAgentModel(settings);
  if (model === null) return skip('unknown_price');

  const startedAt = deps.clock.nowDate();
  const failRun = async (
    error: string,
    status: 'failed' | 'timed_out',
    loop?: LoopResult,
  ): Promise<TriageRunOutcome> => {
    await finishRun(deps, runId, {
      status,
      error,
      output: null,
      usage: loop?.usage ?? ZERO_USAGE,
      costUsd: Math.max(loop?.costUsd ?? 0, loop?.retainedUsd ?? 0),
      toolCalls: loop?.toolCalls ?? 0,
      startedAt,
    });
    return { status, runId, error };
  };

  const prepared = await prepareTriage(deps, ticket, job.trigger);
  if (prepared === null) return { status: 'ticket_not_found' };
  const { system, tools, userText } = prepared;
  const firstPrompt = JSON.stringify({ system, tools, userText });
  const firstReserve = worstCaseTurnUsd(model.price, {
    promptTokens: Buffer.byteLength(firstPrompt) + PROMPT_OVERHEAD_TOKENS,
    maxOutputTokens: limits.maxTokens,
  });
  const started = await startRun(deps, { ...identity, reserveUsd: firstReserve });
  if (started !== 'started') {
    log.warn(START_BLOCK_WARNINGS[started], { runId, ticketKey: ticket.key, code: started });
    return { status: started === 'settings_unreadable' ? 'skipped' : 'skipped_budget', runId, error: started };
  }

  const loop = await converse(deps, { identity, model, prepared, firstReserve, ticketKey: ticket.key });
  if (loop.output === null) {
    return failRun(loop.failure ?? 'no_submission', loop.timedOut ? 'timed_out' : 'failed', loop);
  }
  try {
    return await applyOutput(deps, {
      runId,
      ticketId: ticket.id,
      model: model.model,
      areaCandidates: prepared.project.areaLabels,
      returnedKeys: prepared.returnedKeys,
      ticketKey: ticket.key,
      loop,
      output: loop.output,
      startedAt,
    });
  } catch (error) {
    log.error('AI agent run failed to apply its output', {
      'error.source': 'agent.apply-output',
      runId,
      ticketKey: ticket.key,
      'exception.type': describeError(error),
    });
    return failRun('internal_error', 'failed', loop);
  }
}

async function converse(
  deps: TriageAgentDeps,
  input: {
    identity: RunIdentity;
    model: AgentModel;
    prepared: PreparedTriage;
    firstReserve: number;
    ticketKey: string;
  },
): Promise<LoopResult> {
  const { limits, log } = deps;
  const { model, identity } = input;
  const { runId, projectId } = identity;
  const loop: LoopResult = {
    output: null,
    failure: null,
    timedOut: false,
    usage: ZERO_USAGE,
    costUsd: 0,
    toolCalls: 0,
    retainedUsd: 0,
  };
  let inFlight: { stream: BetaMessageStream | null; reserveUsd: number } = {
    stream: null,
    reserveUsd: input.firstReserve,
  };
  const timeout = AbortSignal.timeout(limits.timeoutMs);
  let invalidSubmissions = 0;
  try {
    const runner = openTriageRunner(deps.transport, {
      model,
      limits,
      prepared: input.prepared,
      signal: timeout,
    });
    for await (const stream of runner) {
      inFlight = { ...inFlight, stream };
      const message = await stream.finalMessage();
      inFlight = { ...inFlight, stream: null };
      const turn = usageOf(message);
      const uses = toolUses(message);
      loop.usage = addUsage(loop.usage, turn);
      loop.costUsd = roundUsd(loop.costUsd + costUsd(model.price, turn));
      loop.toolCalls += uses.filter((use) => use.name !== SUBMIT_TOOL_NAME).length;
      await recordProgress(deps, runId, { usage: loop.usage, costUsd: loop.costUsd, toolCalls: loop.toolCalls });
      if (message.stop_reason === 'refusal' || message.stop_reason === 'max_tokens') {
        loop.failure = message.stop_reason;
        break;
      }
      const submission = uses.find((use) => use.name === SUBMIT_TOOL_NAME);
      if (submission !== undefined) {
        const parsed = TriageOutputSchema.safeParse(submission.input);
        if (parsed.success) {
          loop.output = parsed.data;
          break;
        }
        invalidSubmissions += 1;
        if (invalidSubmissions >= limits.maxInvalidSubmissions) {
          loop.failure = 'invalid_output';
          break;
        }
      }
      if (uses.length === 0 && message.stop_reason !== 'pause_turn') continue;
      if (loop.toolCalls > limits.maxToolCalls + limits.toolCallGrace) {
        loop.failure = 'tool_call_cap';
        break;
      }
      const nextPrompt =
        promptTokensOf(turn) + turn.outputTokens + uses.length * (MAX_TOOL_OUTPUT_BYTES + TOOL_RESULT_OVERHEAD_TOKENS);
      const reserve = worstCaseTurnUsd(model.price, { promptTokens: nextPrompt, maxOutputTokens: limits.maxTokens });
      const reserved = await reserveTurn(deps, { runId, projectId, actualUsd: loop.costUsd, reserveUsd: reserve });
      if (!reserved) {
        loop.failure = BUDGET_EXHAUSTED;
        break;
      }
      inFlight = { stream: null, reserveUsd: reserve };
    }
    if (loop.output === null && loop.failure === null) loop.failure = 'no_submission';
  } catch (error) {
    const partial = inFlight.stream?.currentMessage;
    if (partial !== undefined) {
      const usage = usageOf(partial);
      loop.usage = addUsage(loop.usage, usage);
      loop.costUsd = roundUsd(loop.costUsd + costUsd(model.price, usage));
      loop.retainedUsd = loop.costUsd + inFlight.reserveUsd;
    }
    if (timeout.aborted) {
      loop.timedOut = true;
      loop.failure = 'timeout';
    } else {
      loop.failure = describeFailure(error);
      if (loop.failure === 'internal_error') {
        log.error('AI agent run failed', {
          'error.source': 'agent.run',
          runId,
          ticketKey: input.ticketKey,
          'exception.type': describeError(error),
        });
      }
    }
  }
  return loop;
}

async function applyOutput(
  deps: TriageAgentDeps,
  input: {
    runId: string;
    ticketId: string;
    model: string;
    areaCandidates: readonly string[];
    returnedKeys: ReadonlySet<string>;
    ticketKey: string;
    loop: LoopResult;
    output: TriageOutput;
    startedAt: Date;
  },
): Promise<TriageRunOutcome> {
  const { output, loop } = input;
  const rules = deps.redact.forProfile(await privacyOfTicket(deps.db, SYSTEM_ACCESS, { id: input.ticketId }));
  const redact = (value: string): string => rules.redactText(value);
  const rootCause = redact(output.suspectedRootCause);
  const patch: TicketFieldsPatch = {
    title: redact(output.title).slice(0, TITLE_MAX),
    summary: redact(output.summary),
    suspectedRootCause: rootCause,
    suggestedFix: null,
    component: null,
    severity: output.severity,
    reproduction: redact(output.reproduction),
    expectedResult: redact(output.expectedResult),
    confidence: output.confidence,
    triageModel: input.model,
  };
  const area = pickAreaLabel(output.areaLabel, input.areaCandidates);
  const cost = loop.costUsd;
  const durationMs = Math.max(0, deps.clock.nowDate().getTime() - input.startedAt.getTime());
  const stored = (duplicate: DuplicateRecord | null): JsonValue => ({
    title: patch.title ?? null,
    summary: patch.summary ?? null,
    suspectedRootCause: rootCause,
    severity: output.severity,
    severityReason: redact(output.severityReason),
    reproduction: patch.reproduction ?? null,
    expectedResult: patch.expectedResult ?? null,
    confidence: output.confidence,
    confidenceReason: redact(output.confidenceReason),
    duplicate,
  });
  const write = async (tx: DeskTx, buffered: BufferedTicketEvents): Promise<TriageRunOutcome> => {
    const ticketDeps: TicketDeps = {
      db: tx,
      clock: deps.clock,
      ids: deps.ids,
      events: buffered,
      access: SYSTEM_ACCESS,
    };
    const claimed = canonicalTicketKey(output.duplicateOf ?? '');
    const other = claimed === null ? null : await ticketIdByKey(tx, claimed, SYSTEM_ACCESS);
    await lockWithCanonicals(tx, other === null ? [input.ticketId] : [input.ticketId, other]);
    const respected = await respectPeople(tx, {
      ticketId: input.ticketId,
      patch,
      area,
      areaCandidates: input.areaCandidates,
      output,
      rules,
    });
    const updated = await updateFields(ticketDeps, {
      key: input.ticketKey,
      patch: respected.patch,
      actor: AGENT_ACTOR,
    });
    const budgetDeps = { db: tx, clock: deps.clock };
    if (updated.status !== 'updated' && updated.status !== 'unchanged') {
      await finishRun(budgetDeps, input.runId, {
        status: 'failed',
        error: updated.status,
        output: stored(null),
        usage: loop.usage,
        costUsd: cost,
        toolCalls: loop.toolCalls,
        startedAt: input.startedAt,
      });
      return { status: 'failed', runId: input.runId, error: updated.status };
    }
    const duplicate = await applyDuplicateVerdict(
      { db: tx, clock: deps.clock, ids: deps.ids, access: SYSTEM_ACCESS },
      {
        ticketId: input.ticketId,
        ticketKey: input.ticketKey,
        claimed: output.duplicateOf,
        confidence: output.confidence,
        returnedKeys: input.returnedKeys,
        actor: AGENT_ACTOR,
      },
    );
    await addComment(ticketDeps, {
      key: input.ticketKey,
      body: agentComment({
        model: input.model,
        output,
        usage: loop.usage,
        costUsd: cost,
        toolCalls: loop.toolCalls,
        durationMs,
        duplicate,
        redact: rules,
        kept: respected.kept,
      }),
      kind: 'comment',
      actor: AGENT_ACTOR,
    });
    await finishRun(budgetDeps, input.runId, {
      status: 'succeeded',
      error: null,
      output: stored(duplicate),
      usage: loop.usage,
      costUsd: cost,
      toolCalls: loop.toolCalls,
      startedAt: input.startedAt,
    });
    return { status: 'succeeded', runId: input.runId, error: null };
  };
  const { outcome, buffered } = await inRetriedTransaction(
    deps.db,
    async (tx) => {
      const buffered = bufferTicketEvents();
      return { outcome: await write(tx, buffered), buffered };
    },
    deps.log,
  );
  await buffered.flushTo(deps.events);
  return outcome;
}

function pickAreaLabel(picked: string | null | undefined, candidates: readonly string[]): string | null {
  if (picked === null || picked === undefined) return null;
  return candidates.find((candidate) => candidate.toLowerCase() === picked.toLowerCase()) ?? null;
}
