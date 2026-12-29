import Anthropic from '@anthropic-ai/sdk';
import { DEFAULT_AGENT_LIMITS, openTriageRunner, type PrepareDeps, prepareTriage } from '@desk/agent/request.ts';
import type { TriageTrigger } from '@desk/database/schemas/triage-runs.ts';
import { type AgentRefusal, agentRefusal } from '@desk/domain/agent-analysis.ts';
import { loadAgentSettings, resolveAgentModel } from '@desk/domain/agent-settings.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { findTriageTicket } from '@desk/domain/triage-runs.ts';

export type TriagePreview =
  | { status: 'ticket_not_found' }
  | { status: 'unknown_price' }
  | { status: 'settings_unreadable' }
  | {
      status: 'ok';
      request: { headers: { 'anthropic-beta': string | null }; body: unknown };
      refusal: AgentRefusal | null;
    };

async function captureRequest(
  send: (client: Anthropic) => ReturnType<typeof openTriageRunner>,
): Promise<{ headers: { 'anthropic-beta': string | null }; body: unknown }> {
  let captured: { headers: { 'anthropic-beta': string | null }; body: unknown } | null = null;
  const client = new Anthropic({
    apiKey: 'preview-only',
    authToken: null,
    maxRetries: 0,
    fetch: async (_url, init) => {
      captured = {
        headers: { 'anthropic-beta': new Headers(init?.headers).get('anthropic-beta') },
        body: JSON.parse(String(init?.body)),
      };
      return new Response('{}', { status: 400, headers: { 'content-type': 'application/json' } });
    },
  });
  try {
    await send(client).runUntilDone();
  } catch (error) {
    if (captured === null) throw error;
  }
  if (captured === null) throw new Error('no request was built');
  return captured;
}

export async function previewTriage(
  deps: Omit<PrepareDeps, 'limits'>,
  key: string,
  trigger: TriageTrigger,
): Promise<TriagePreview> {
  const ticket = await findTriageTicket(deps.db, SYSTEM_ACCESS, key);
  if (ticket === null) return { status: 'ticket_not_found' };
  const settings = await loadAgentSettings(deps.db);
  if (settings === null) return { status: 'settings_unreadable' };
  const model = resolveAgentModel(settings);
  if (model === null) return { status: 'unknown_price' };
  const limits = DEFAULT_AGENT_LIMITS;
  const prepared = await prepareTriage({ ...deps, limits }, ticket, trigger);
  if (prepared === null) return { status: 'ticket_not_found' };
  const request = await captureRequest((client) =>
    openTriageRunner(client, { model, limits, prepared, signal: AbortSignal.timeout(limits.timeoutMs) }),
  );
  return { status: 'ok', request, refusal: await agentRefusal(deps.db, SYSTEM_ACCESS, ticket) };
}
