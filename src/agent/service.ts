import type Anthropic from '@anthropic-ai/sdk';
import { DEFAULT_AGENT_LIMITS, type TriageAgentLimits } from '@desk/agent/request.ts';
import { runTriage, type TriageAgentDeps, type TriageRunOutcome } from '@desk/agent/run.ts';
import { createTriageQueue, DISABLED_TRIAGE_QUEUE, type TriageQueue } from '@desk/domain/triage-queue.ts';
import { BUDGET_EXHAUSTED } from '@desk/domain/triage-runs.ts';
import type { LogUtility } from '@desk/utilities/log.ts';

export type TriageAgentServiceDeps = Omit<TriageAgentDeps, 'transport' | 'limits'>;

export type TriageAgentSetupInput = {
  transport: Anthropic | null;
  deps: TriageAgentServiceDeps;
  limits?: Partial<TriageAgentLimits>;
};

export type TriageAgentSetup = { status: 'enabled' | 'no_api_key'; queue: TriageQueue };

export function logRunOutcome(log: LogUtility, ticketKey: string, outcome: TriageRunOutcome): void {
  if (outcome.status === 'ticket_not_found') {
    log.info('AI agent run finished', { ticketKey, status: outcome.status });
    return;
  }
  if (outcome.status === 'not_eligible') {
    log.info('AI agent run not started', { ticketKey, status: outcome.status, code: outcome.reason });
    return;
  }
  const attributes = {
    ticketKey,
    status: outcome.status,
    ...(outcome.error === null ? {} : { code: outcome.error }),
  };
  if (outcome.status === 'failed' && outcome.error === BUDGET_EXHAUSTED) {
    log.warn('AI agent run stopped: daily cap reached', attributes);
    return;
  }
  if (outcome.status === 'failed' || outcome.status === 'timed_out') {
    log.error('AI agent run failed', {
      ...attributes,
      'error.source': 'agent.run',
      code: outcome.error ?? outcome.status,
    });
    return;
  }
  if (outcome.status === 'skipped_budget' || (outcome.status === 'skipped' && outcome.error !== 'agent_off')) {
    log.warn('AI agent run skipped', attributes);
    return;
  }
  log.info('AI agent run finished', attributes);
}

export function setupTriageAgent(input: TriageAgentSetupInput): TriageAgentSetup {
  const { deps, transport } = input;
  if (transport === null) {
    deps.log.info('AI agent disabled', { reason: 'no_api_key', detail: 'ANTHROPIC_API_KEY is not set' });
    return { status: 'no_api_key', queue: DISABLED_TRIAGE_QUEUE };
  }
  const runDeps: TriageAgentDeps = { ...deps, transport, limits: { ...DEFAULT_AGENT_LIMITS, ...input.limits } };
  const queue = createTriageQueue({
    run: async (job) => {
      logRunOutcome(deps.log, job.ticketKey, await runTriage(runDeps, job));
    },
    onDropped: (jobs) => {
      deps.log.warn('AI agent queue full: jobs dropped; retriage them once the queue drains', {
        dropped: jobs.length,
        ticketKeys: jobs.map((job) => job.ticketKey),
      });
    },
    onError: (error, job) => {
      deps.log.error('AI agent run crashed', {
        'error.source': 'agent.run',
        ticketKey: job.ticketKey,
        'exception.type': error instanceof Error ? error.name : 'non-error',
      });
    },
  });
  deps.log.info('AI agent enabled', {});
  return { status: 'enabled', queue };
}
