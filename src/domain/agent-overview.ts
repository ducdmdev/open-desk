import type { DeskDb } from '@desk/database/schema.ts';
import { triageRuns } from '@desk/database/schemas/triage-runs.ts';
import { type AgentModel, listedModels } from '@desk/domain/agent-models.ts';
import {
  type AgentSettings,
  DEFAULT_AGENT_SETTINGS,
  loadAgentSettings,
  resolveAgentModel,
} from '@desk/domain/agent-settings.ts';
import { countsToday, SPEND_LIMITS } from '@desk/domain/agent-spend.ts';
import { type ProjectAccess, visibleRecords } from '@desk/domain/project-access.ts';
import { loadProjectRecords } from '@desk/domain/projects.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { and, count, sql } from 'drizzle-orm';

export const SKIP_REASONS = ['agent_off', ...SPEND_LIMITS, 'unknown_price', 'settings_unreadable'] as const;

export type SkipReason = (typeof SKIP_REASONS)[number];

export type AgentProjectToday = {
  key: string;
  name: string;
  agentEnabled: boolean;
  dailyUsdCap: number | null;
  spentUsd: number;
  skipped: Record<SkipReason, number>;
};

export type AgentOverview = {
  hasApiKey: boolean;
  settings: AgentSettings;
  settingsReadable: boolean;
  priceKnown: boolean;
  models: readonly AgentModel[];
  spentUsd: number;
  projects: AgentProjectToday[];
};

export async function agentOverview(deps: {
  db: DeskDb;
  clock: DateUtility;
  access: ProjectAccess;
  hasApiKey: boolean;
}): Promise<AgentOverview> {
  const { db, access } = deps;
  const stored = await loadAgentSettings(db);
  const settings = stored ?? DEFAULT_AGENT_SETTINGS;
  const projects = await loadProjectRecords(db, access);
  const rows = await db
    .select({
      projectId: triageRuns.projectId,
      status: triageRuns.status,
      error: triageRuns.error,
      spent: sql<string>`coalesce(sum(${triageRuns.costUsd}), 0)`,
      runs: count(),
    })
    .from(triageRuns)
    .where(and(countsToday(deps.clock), visibleRecords(access, triageRuns)))
    .groupBy(triageRuns.projectId, triageRuns.status, triageRuns.error);
  const total = (matching: typeof rows): number =>
    Math.round(matching.reduce((sum, row) => sum + Number(row.spent), 0) * 1_000_000) / 1_000_000;
  const skippedOf = (matching: typeof rows, reason: SkipReason): number =>
    matching
      .filter((row) => (row.status === 'skipped' || row.status === 'skipped_budget') && row.error === reason)
      .reduce((sum, row) => sum + row.runs, 0);
  return {
    hasApiKey: deps.hasApiKey,
    settings,
    settingsReadable: stored !== null,
    priceKnown: resolveAgentModel(settings) !== null,
    models: listedModels(),
    spentUsd: total(rows),
    projects: projects.map((project) => {
      const own = rows.filter((row) => row.projectId === project.id);
      return {
        key: project.key,
        name: project.name,
        agentEnabled: project.agentEnabled,
        dailyUsdCap: project.agentDailyUsdCap,
        spentUsd: total(own),
        skipped: {
          agent_off: skippedOf(own, 'agent_off'),
          daily_cap: skippedOf(own, 'daily_cap'),
          project_cap: skippedOf(own, 'project_cap'),
          daily_cap_too_low: skippedOf(own, 'daily_cap_too_low'),
          project_cap_too_low: skippedOf(own, 'project_cap_too_low'),
          unknown_price: skippedOf(own, 'unknown_price'),
          settings_unreadable: skippedOf(own, 'settings_unreadable'),
        },
      };
    }),
  };
}
