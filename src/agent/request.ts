import type Anthropic from '@anthropic-ai/sdk';
import type { BetaRunnableTool } from '@anthropic-ai/sdk/lib/tools/BetaRunnableTool';
import type { BetaTextBlockParam } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { loadTriageFacts, loadTriageProject } from '@desk/agent/facts.ts';
import { buildRunMessage, buildSystemBlocks, escapeMarkup, type TriageProject } from '@desk/agent/prompt.ts';
import { buildTriageTools } from '@desk/agent/tools.ts';
import type { DeskDb } from '@desk/database/schema.ts';
import { type FingerprintKeyParts, fingerprints } from '@desk/database/schemas/fingerprints.ts';
import type { TriageTrigger } from '@desk/database/schemas/triage-runs.ts';
import type { AgentModel } from '@desk/domain/agent-models.ts';
import { knownServices } from '@desk/domain/error-sources.ts';
import { privacyOfProject } from '@desk/domain/privacy.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { listTickets } from '@desk/domain/tickets.ts';
import type { TriageTicketRef } from '@desk/domain/triage-runs.ts';
import { allowErrorCode, allowValue, factTitle } from '@desk/utilities/allowlist-formats.ts';
import type { RedactUtility } from '@desk/utilities/redact.ts';
import { maskModelSecrets } from '@desk/utilities/secret-mask.ts';
import { inArray } from 'drizzle-orm';

export const TASK_BUDGET_BETA = 'task-budgets-2026-03-13';

export type TriageEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type TriageAgentLimits = {
  maxToolCalls: number;
  toolCallGrace: number;
  maxTurns: number;
  timeoutMs: number;
  maxTokens: number;
  taskBudgetTokens: number;
  effort: TriageEffort;
  maxInvalidSubmissions: number;
};

export const DEFAULT_AGENT_LIMITS: TriageAgentLimits = {
  maxToolCalls: 5,
  toolCallGrace: 3,
  maxTurns: 40,
  timeoutMs: 300_000,
  maxTokens: 32_000,
  taskBudgetTokens: 60_000,
  effort: 'high',
  maxInvalidSubmissions: 2,
};

const RELATED_TICKETS_SHOWN = 5;

export type PrepareDeps = Pick<TicketDeps, 'clock' | 'ids' | 'events'> & {
  db: DeskDb;
  redact: RedactUtility;
  limits: TriageAgentLimits;
};

export type PreparedTriage = {
  project: TriageProject;
  system: BetaTextBlockParam[];
  userText: string;
  tools: BetaRunnableTool[];
  returnedKeys: ReadonlySet<string>;
};

function relatedTicketsLookup(deps: PrepareDeps, own: { key: string; project: string }, returnedKeys: Set<string>) {
  const ticketDeps: TicketDeps = {
    db: deps.db,
    clock: deps.clock,
    ids: deps.ids,
    events: deps.events,
    access: SYSTEM_ACCESS,
  };
  return async (query: string): Promise<string> => {
    const result = await listTickets(ticketDeps, {
      text: query,
      source: 'error',
      project: own.project,
      sort: 'updated',
      direction: 'desc',
      limit: RELATED_TICKETS_SHOWN + 1,
      offset: 0,
    });
    const candidates = result.tickets.filter((ticket) => ticket.key !== own.key);
    const ids = candidates.map((ticket) => ticket.fingerprintId).filter((id): id is string => id !== null);
    const parts =
      ids.length === 0
        ? new Map<string, FingerprintKeyParts>()
        : new Map(
            (
              await deps.db
                .select({ id: fingerprints.id, keyParts: fingerprints.keyParts })
                .from(fingerprints)
                .where(inArray(fingerprints.id, ids))
            ).map((row) => [row.id, row.keyParts]),
          );
    const others = candidates.slice(0, RELATED_TICKETS_SHOWN);
    if (others.length === 0) return 'No other tickets match.';
    for (const ticket of others) returnedKeys.add(ticket.key);
    const rules = deps.redact.forProfile(await privacyOfProject(deps.db, SYSTEM_ACCESS, own.project));
    if (rules.namesAsStored) {
      return others
        .map(
          (ticket) =>
            `${ticket.key} [${ticket.status.key}] ${escapeMarkup(maskModelSecrets(rules.redactText(ticket.title)))}`,
        )
        .join('\n');
    }
    const services = await knownServices(deps.db, SYSTEM_ACCESS);
    const lines: string[] = [];
    for (const ticket of others) {
      const key = ticket.fingerprintId === null ? undefined : parts.get(ticket.fingerprintId);
      const service = allowValue('service', key?.service ?? null);
      const title =
        key === undefined || service === null || !services.has(service)
          ? 'ticket without a known error fingerprint'
          : factTitle({
              service,
              errorCode: allowErrorCode(service, key.codeOrType),
              exceptionType: allowValue('exceptionType', key.codeOrType),
              operation: allowValue('operation', key.operation),
            });
      lines.push(`${ticket.key} [${ticket.status.key}] ${title}`);
    }
    return lines.join('\n');
  };
}

export async function prepareTriage(
  deps: PrepareDeps,
  ticket: TriageTicketRef,
  trigger: TriageTrigger,
): Promise<PreparedTriage | null> {
  const facts = await loadTriageFacts(deps, { ticketId: ticket.id, trigger });
  if (facts === null) return null;
  const project = await loadTriageProject(deps, ticket);
  const returnedKeys = new Set<string>();
  const tools = buildTriageTools({
    relatedTickets: relatedTicketsLookup(deps, ticket, returnedKeys),
    counter: { count: 0, limit: deps.limits.maxToolCalls },
  });
  return { project, system: buildSystemBlocks(project), userText: buildRunMessage(facts), tools, returnedKeys };
}

export function openTriageRunner(
  transport: Anthropic,
  input: {
    model: AgentModel;
    limits: TriageAgentLimits;
    prepared: Pick<PreparedTriage, 'system' | 'userText' | 'tools'>;
    signal: AbortSignal;
  },
) {
  const { model, limits, prepared } = input;
  const outputConfig = {
    ...(model.effort ? { effort: limits.effort } : {}),
    ...(model.taskBudget ? { task_budget: { type: 'tokens' as const, total: limits.taskBudgetTokens } } : {}),
  };
  return transport.beta.messages.toolRunner(
    {
      model: model.model,
      max_tokens: limits.maxTokens,
      system: prepared.system,
      messages: [{ role: 'user', content: prepared.userText }],
      tools: prepared.tools,
      cache_control: { type: 'ephemeral' },
      ...(model.effort || model.taskBudget ? { output_config: outputConfig } : {}),
      ...(model.taskBudget ? { betas: [TASK_BUDGET_BETA] } : {}),
      stream: true,
      thread: false,
      max_iterations: limits.maxTurns,
    },
    { signal: input.signal },
  );
}
