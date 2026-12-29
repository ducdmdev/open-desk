import { type AgentSettings, saveAgentSettings } from '@desk/domain/agent-settings.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';

export const AGENT_TEST_MODEL = 'claude-opus-5-5';

export async function setAgentSettings(
  deps: Pick<TicketDeps, 'db' | 'clock'>,
  settings: Partial<AgentSettings> = {},
): Promise<void> {
  const saved = await saveAgentSettings(deps, { model: AGENT_TEST_MODEL, dailyUsdCap: 5, ...settings }, 'test');
  if (saved.status !== 'saved') throw new Error(`agent settings not saved: ${saved.status}`);
}
