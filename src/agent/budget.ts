import { roundUsd, type TokenUsage } from '@desk/agent/pricing.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import type { JsonValue } from '@desk/database/schemas/ticket-history.ts';
import { type TriageRunStatus, type TriageTrigger, triageRuns } from '@desk/database/schemas/triage-runs.ts';
import { loadAgentSettings } from '@desk/domain/agent-settings.ts';
import { type SpendLimit, spentToday } from '@desk/domain/agent-spend.ts';
import type { DbExecutor, DeskTx } from '@desk/domain/ticket-context.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { eq, sql } from 'drizzle-orm';

const BUDGET_LOCK = 'triage_agent_daily_budget';
const AGENT_LABEL = 'agent';

export type BudgetDeps = { db: DbExecutor; clock: DateUtility };

export type RunIdentity = {
  runId: string;
  ticketId: string;
  projectId: string;
  fingerprintId: string | null;
  trigger: TriageTrigger;
  model: string;
};

export type StartRunInput = RunIdentity & { reserveUsd: number };

export type StartBlock = SpendLimit | 'settings_unreadable';

export type SkipError = StartBlock | 'agent_off' | 'unknown_price';

export type FinishRunInput = {
  status: Exclude<TriageRunStatus, 'running' | 'skipped_budget' | 'skipped'>;
  error: string | null;
  output: JsonValue | null;
  usage: TokenUsage;
  costUsd: number;
  toolCalls: number;
  startedAt: Date;
};

async function lockBudget(tx: DeskTx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${BUDGET_LOCK}))`);
}

async function limitReached(
  tx: DeskTx,
  clock: DateUtility,
  input: { projectId: string; runId: string; addUsd: number },
): Promise<StartBlock | null> {
  const settings = await loadAgentSettings(tx);
  if (settings === null) return 'settings_unreadable';
  const [project] = await tx
    .select({ cap: projects.agentDailyUsdCap })
    .from(projects)
    .where(eq(projects.id, input.projectId));
  const projectCap = project?.cap ?? null;
  if (input.addUsd > settings.dailyUsdCap) return 'daily_cap_too_low';
  if (projectCap !== null && input.addUsd > projectCap) return 'project_cap_too_low';
  const others = await spentToday(tx, clock, { excludeRunId: input.runId });
  if (others + input.addUsd > settings.dailyUsdCap) return 'daily_cap';
  if (projectCap === null) return null;
  const own = await spentToday(tx, clock, { projectId: input.projectId, excludeRunId: input.runId });
  return own + input.addUsd > projectCap ? 'project_cap' : null;
}

function rowOf(clock: DateUtility, run: RunIdentity) {
  const now = clock.nowDate();
  return {
    id: run.runId,
    ticketId: run.ticketId,
    projectId: run.projectId,
    fingerprintId: run.fingerprintId,
    trigger: run.trigger,
    model: run.model,
    startedAt: now,
    createdAt: now,
    createdBy: AGENT_LABEL,
  };
}

export async function skipRun(
  deps: BudgetDeps,
  run: RunIdentity,
  status: 'skipped' | 'skipped_budget',
  error: SkipError,
): Promise<void> {
  const row = rowOf(deps.clock, run);
  await deps.db
    .insert(triageRuns)
    .values({ ...row, status, error, costUsd: 0, finishedAt: row.startedAt, durationMs: 0 });
}

export async function startRun(deps: BudgetDeps, input: StartRunInput): Promise<'started' | StartBlock> {
  return deps.db.transaction(async (tx) => {
    await lockBudget(tx);
    const limit = await limitReached(tx, deps.clock, {
      projectId: input.projectId,
      runId: input.runId,
      addUsd: input.reserveUsd,
    });
    if (limit !== null) {
      const status = limit === 'settings_unreadable' ? 'skipped' : 'skipped_budget';
      await skipRun({ db: tx, clock: deps.clock }, input, status, limit);
      return limit;
    }
    await tx
      .insert(triageRuns)
      .values({ ...rowOf(deps.clock, input), status: 'running', costUsd: roundUsd(input.reserveUsd) });
    return 'started';
  });
}

export async function reserveTurn(
  deps: BudgetDeps,
  input: { runId: string; projectId: string; actualUsd: number; reserveUsd: number },
): Promise<boolean> {
  return deps.db.transaction(async (tx) => {
    await lockBudget(tx);
    const limit = await limitReached(tx, deps.clock, {
      projectId: input.projectId,
      runId: input.runId,
      addUsd: input.actualUsd + input.reserveUsd,
    });
    const fits = limit === null;
    await tx
      .update(triageRuns)
      .set({
        costUsd: roundUsd(fits ? input.actualUsd + input.reserveUsd : input.actualUsd),
        updatedAt: deps.clock.nowDate(),
        updatedBy: AGENT_LABEL,
      })
      .where(eq(triageRuns.id, input.runId));
    return fits;
  });
}

export async function recordProgress(
  deps: BudgetDeps,
  runId: string,
  input: { usage: TokenUsage; costUsd: number; toolCalls: number },
): Promise<void> {
  await deps.db
    .update(triageRuns)
    .set({
      inputTokens: input.usage.inputTokens,
      outputTokens: input.usage.outputTokens,
      cacheReadTokens: input.usage.cacheReadTokens,
      cacheWriteTokens: input.usage.cacheWriteTokens,
      costUsd: roundUsd(input.costUsd),
      toolCalls: input.toolCalls,
      updatedAt: deps.clock.nowDate(),
      updatedBy: AGENT_LABEL,
    })
    .where(eq(triageRuns.id, runId));
}

export async function finishRun(deps: BudgetDeps, runId: string, input: FinishRunInput): Promise<void> {
  const now = deps.clock.nowDate();
  await deps.db
    .update(triageRuns)
    .set({
      status: input.status,
      error: input.error,
      output: input.output,
      inputTokens: input.usage.inputTokens,
      outputTokens: input.usage.outputTokens,
      cacheReadTokens: input.usage.cacheReadTokens,
      cacheWriteTokens: input.usage.cacheWriteTokens,
      costUsd: roundUsd(input.costUsd),
      toolCalls: input.toolCalls,
      durationMs: Math.max(0, now.getTime() - input.startedAt.getTime()),
      finishedAt: now,
      updatedAt: now,
      updatedBy: AGENT_LABEL,
    })
    .where(eq(triageRuns.id, runId));
}
