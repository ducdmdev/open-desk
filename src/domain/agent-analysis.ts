import type { DeskDb } from '@desk/database/schema.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { triageRuns } from '@desk/database/schemas/triage-runs.ts';
import { loadAgentSettings, resolveAgentModel } from '@desk/domain/agent-settings.ts';
import { SPEND_LIMITS, type SpendLimit, spentToday } from '@desk/domain/agent-spend.ts';
import type { ProjectAccess } from '@desk/domain/project-access.ts';
import { isAgentEnabled } from '@desk/domain/projects.ts';
import {
  BUDGET_EXHAUSTED,
  findTriageTicket,
  type TriageBlock,
  type TriageTicketRef,
} from '@desk/domain/triage-runs.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { and, desc, eq, isNull } from 'drizzle-orm';

type CurrentRefusal = 'agent_off' | 'settings_unreadable' | 'unknown_price';

export type AgentRefusal = TriageBlock | CurrentRefusal;

export type AnalysisGapReason =
  | AgentRefusal
  | 'no_api_key'
  | 'not_run'
  | 'running'
  | SpendLimit
  | 'was_off'
  | 'had_no_price'
  | 'had_unreadable_settings'
  | 'failed'
  | 'timed_out';

export type AnalysisGap = { reason: AnalysisGapReason; message: string };

const MESSAGES: Record<Exclude<AnalysisGapReason, 'failed'>, string> = {
  not_an_error_ticket: 'the AI agent reads error tickets only.',
  ticket_grouped: 'this ticket is grouped under another.',
  ticket_closed: 'the ticket is closed.',
  no_occurrences: 'this ticket has no error left.',
  agent_off: 'the AI agent is off for this project.',
  unknown_price: 'the model of the AI agent has no price.',
  settings_unreadable: 'the settings of the AI agent cannot be read.',
  no_api_key: 'this desk has no key for the AI agent.',
  not_run: 'the AI agent has not run yet.',
  running: 'the AI agent reads it now.',
  daily_cap: 'the desk’s daily limit stopped the run.',
  project_cap: 'the project’s daily limit stopped the run.',
  daily_cap_too_low: 'the desk’s limit was too low for a run.',
  project_cap_too_low: 'the project’s limit was too low for a run.',
  was_off: 'the AI agent was off; ask again.',
  had_no_price: 'the model had no price; ask again.',
  had_unreadable_settings: 'the agent’s settings could not be read; ask again.',
  timed_out: 'the AI agent took too long.',
};

function gap(reason: Exclude<AnalysisGapReason, 'failed'>): AnalysisGap {
  return { reason, message: MESSAGES[reason] };
}

function failed(error: string | null): AnalysisGap {
  return {
    reason: 'failed',
    message:
      error === BUDGET_EXHAUSTED
        ? 'a daily limit stopped the last run.'
        : `the last run failed (${error ?? 'unknown'}).`,
  };
}

async function currentRefusal(
  db: DeskDb,
  access: ProjectAccess,
  ticket: TriageTicketRef,
): Promise<CurrentRefusal | null> {
  if (!(await isAgentEnabled(db, access, ticket.projectId))) return 'agent_off';
  const settings = await loadAgentSettings(db);
  if (settings === null) return 'settings_unreadable';
  return resolveAgentModel(settings) === null ? 'unknown_price' : null;
}

export async function agentRefusal(
  db: DeskDb,
  access: ProjectAccess,
  ticket: TriageTicketRef,
): Promise<AgentRefusal | null> {
  return ticket.block ?? (await currentRefusal(db, access, ticket));
}

async function lastRunOf(db: DeskDb, ticketId: string) {
  const [run] = await db
    .select({
      status: triageRuns.status,
      error: triageRuns.error,
      startedAt: triageRuns.startedAt,
      finishedAt: triageRuns.finishedAt,
    })
    .from(triageRuns)
    .where(and(eq(triageRuns.ticketId, ticketId), isNull(triageRuns.deletedAt)))
    .orderBy(desc(triageRuns.startedAt), desc(triageRuns.id))
    .limit(1);
  return run;
}

function gapOfSkipped(error: string | null): AnalysisGap {
  if (error === 'agent_off') return gap('was_off');
  return gap(error === 'settings_unreadable' ? 'had_unreadable_settings' : 'had_no_price');
}

function gapOfRun(
  run: NonNullable<Awaited<ReturnType<typeof lastRunOf>>>,
  refusal: CurrentRefusal | null,
): AnalysisGap | null {
  if (run.status === 'running') return gap('running');
  if (run.status === 'failed') return failed(run.error);
  if (run.status === 'timed_out') return gap('timed_out');
  if (run.status === 'skipped_budget') {
    return gap(SPEND_LIMITS.find((limit) => limit === run.error) ?? 'daily_cap');
  }
  if (run.status !== 'skipped') return null;
  return refusal === null ? gapOfSkipped(run.error) : gap(refusal);
}

export async function analysisGap(
  deps: { db: DeskDb; access: ProjectAccess; hasApiKey: boolean },
  key: string,
): Promise<AnalysisGap | null> {
  const ticket = await findTriageTicket(deps.db, deps.access, key);
  if (ticket === null || ticket.triageModel !== null) return null;
  if (ticket.block === 'not_an_error_ticket') return gap(ticket.block);
  const refusal = await currentRefusal(deps.db, deps.access, ticket);
  const run = await lastRunOf(deps.db, ticket.id);
  const fromRun = run === undefined ? null : gapOfRun(run, refusal);
  if (fromRun !== null) return fromRun;
  if (ticket.block !== null) return gap(ticket.block);
  if (!deps.hasApiKey) return gap('no_api_key');
  return gap(refusal ?? 'not_run');
}

export type RunEnd =
  | 'daily_cap'
  | 'project_cap'
  | 'cap_too_low'
  | 'off'
  | 'no_price'
  | 'unreadable'
  | 'stopped'
  | 'failed'
  | 'too_long';

export type LastRun = { end: RunEnd; code: string; at: string };

export type AnalysisControl = {
  running: boolean;
  cannotStart: AnalysisGap | null;
  lastProblem: string | null;
  lastRun?: LastRun;
};

type Run = NonNullable<Awaited<ReturnType<typeof lastRunOf>>>;

function endOf({ status, error }: Run): RunEnd | null {
  if (status === 'failed') return error === BUDGET_EXHAUSTED ? 'stopped' : 'failed';
  if (status === 'timed_out') return 'too_long';
  if (status === 'skipped_budget') {
    if (error?.endsWith('_too_low') === true) return 'cap_too_low';
    return error === 'project_cap' ? 'project_cap' : 'daily_cap';
  }
  if (status !== 'skipped') return null;
  if (error === 'agent_off') return 'off';
  return error === 'settings_unreadable' ? 'unreadable' : 'no_price';
}

async function endedRun(
  deps: ControlDeps,
  ticket: TriageTicketRef,
  run: Run | undefined,
): Promise<{ lastRun?: LastRun }> {
  const end = run === undefined ? null : endOf(run);
  if (run === undefined || end === null || !deps.hasApiKey) return {};
  if (!(await isAgentEnabled(deps.db, deps.access, ticket.projectId))) return {};
  const at = deps.clock.fromDate(run.finishedAt ?? run.startedAt).toString();
  return { lastRun: { end, code: run.error ?? run.status, at } };
}

type ControlDeps = {
  db: DeskDb;
  clock: DateUtility;
  access: ProjectAccess;
  hasApiKey: boolean;
  holds(ticketKey: string): boolean;
};

const SPENT: Record<'daily_cap' | 'project_cap', string> = {
  daily_cap: 'the daily limit of the desk is used up. It counts from 00:00 UTC.',
  project_cap: 'the daily limit of this project is used up. It counts from 00:00 UTC.',
};

function reached(limit: 'daily_cap' | 'project_cap', cap: number): AnalysisGap {
  return cap > 0 ? { reason: limit, message: SPENT[limit] } : gap(`${limit}_too_low`);
}

async function spentLimit(deps: ControlDeps, projectId: string): Promise<AnalysisGap | null> {
  const settings = await loadAgentSettings(deps.db);
  if (settings === null) return null;
  if ((await spentToday(deps.db, deps.clock, {})) >= settings.dailyUsdCap) {
    return reached('daily_cap', settings.dailyUsdCap);
  }
  const [project] = await deps.db
    .select({ cap: projects.agentDailyUsdCap })
    .from(projects)
    .where(eq(projects.id, projectId));
  const cap = project?.cap ?? null;
  if (cap === null || (await spentToday(deps.db, deps.clock, { projectId })) < cap) return null;
  return reached('project_cap', cap);
}

async function startRefusal(deps: ControlDeps, ticket: TriageTicketRef): Promise<AnalysisGap | null> {
  if (!deps.hasApiKey) return gap('no_api_key');
  const refusal = await agentRefusal(deps.db, deps.access, ticket);
  return refusal === null ? spentLimit(deps, ticket.projectId) : gap(refusal);
}

export async function analysisControl(deps: ControlDeps, key: string): Promise<AnalysisControl | null> {
  const ticket = await findTriageTicket(deps.db, deps.access, key);
  if (ticket === null || ticket.block === 'not_an_error_ticket') return null;
  const run = await lastRunOf(deps.db, ticket.id);
  const running = deps.holds(ticket.key) || run?.status === 'running';
  const earlier = run === undefined ? null : gapOfRun(run, null);
  return {
    running,
    cannotStart: running ? null : await startRefusal(deps, ticket),
    lastProblem: running ? null : (earlier?.message ?? null),
    ...(running ? {} : await endedRun(deps, ticket, run)),
  };
}
