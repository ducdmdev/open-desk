import { settings } from '@desk/database/schemas/settings.ts';
import { type AgentModel, DEFAULT_AGENT_MODEL, listedModel, MODEL_ID_PATTERN } from '@desk/domain/agent-models.ts';
import type { DbExecutor, TicketDeps } from '@desk/domain/ticket-context.ts';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';

const SETTING_KEY = 'agent';

export const DEFAULT_DAILY_USD = 5;
export const MAX_DAILY_USD = 100_000;
export const MAX_USD_PER_MTOK = 10_000;

export const DailyUsdInput = z.number().min(0).max(MAX_DAILY_USD);

const Rate = z.number().positive().max(MAX_USD_PER_MTOK);

const CustomModelInput = z
  .object({
    price: z.object({ input: Rate, output: Rate, cacheRead: Rate, cacheWrite: Rate }).strict(),
    effort: z.boolean(),
    taskBudget: z.boolean(),
  })
  .strict();

export const AgentSettingsInput = z
  .object({
    model: z.string().trim().regex(MODEL_ID_PATTERN),
    dailyUsdCap: DailyUsdInput,
    custom: CustomModelInput.nullish(),
  })
  .strict();

export type AgentSettings = {
  model: string;
  dailyUsdCap: number;
  custom: z.infer<typeof CustomModelInput> | null;
};

export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  model: DEFAULT_AGENT_MODEL,
  dailyUsdCap: DEFAULT_DAILY_USD,
  custom: null,
};

export type AgentSettingsProblem = 'price_required' | 'price_is_fixed';

export type SaveAgentSettingsResult = { status: 'saved'; settings: AgentSettings } | { status: AgentSettingsProblem };

export function resolveAgentModel(agent: AgentSettings): AgentModel | null {
  const listed = listedModel(agent.model);
  if (listed !== null) return listed;
  return agent.custom === null ? null : { model: agent.model, ...agent.custom };
}

function problemOf(agent: AgentSettings): AgentSettingsProblem | null {
  if (listedModel(agent.model) !== null) return agent.custom === null ? null : 'price_is_fixed';
  return agent.custom === null ? 'price_required' : null;
}

export async function loadAgentSettings(db: DbExecutor): Promise<AgentSettings | null> {
  const [row] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(and(eq(settings.key, SETTING_KEY), isNull(settings.deletedAt)))
    .limit(1);
  if (row === undefined) return DEFAULT_AGENT_SETTINGS;
  const stored = AgentSettingsInput.safeParse(row.value);
  if (!stored.success) return null;
  return { ...stored.data, custom: stored.data.custom ?? null };
}

export async function saveAgentSettings(
  deps: Pick<TicketDeps, 'db' | 'clock'>,
  input: z.infer<typeof AgentSettingsInput>,
  actor: string,
): Promise<SaveAgentSettingsResult> {
  const agent: AgentSettings = { ...input, custom: input.custom ?? null };
  const problem = problemOf(agent);
  if (problem !== null) return { status: problem };
  const now = deps.clock.nowDate();
  await deps.db
    .insert(settings)
    .values({ key: SETTING_KEY, value: agent, createdAt: now, createdBy: actor })
    .onConflictDoUpdate({
      target: settings.key,
      set: { value: agent, updatedAt: now, updatedBy: actor, deletedAt: null, deletedBy: null },
    });
  return { status: 'saved', settings: agent };
}
