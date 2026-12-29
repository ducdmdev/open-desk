import { deskPanel } from '@web/agent-model.ts';
import {
  AGENT_NAMES,
  type AgentDraft,
  agentChanged,
  agentDraft,
  agentRefusal,
  agentRequest,
  agentRevision,
  checkAgent,
  savedDraft,
} from '@web/agent-settings-model.ts';
import type { AgentOverview } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { AgentModelFields } from '@web/components/agent-model-fields.tsx';
import { AgentToday } from '@web/components/agent-today.tsx';
import { agentWarnings } from '@web/components/agent-warnings.tsx';
import { SettingsFailed, SettingsPage, SettingsWait } from '@web/components/settings-page.tsx';
import { useSession } from '@web/session.tsx';
import { passing } from '@web/settings-save-model.ts';
import { Hint } from '@web/ui/hint.tsx';
import { SaveBar } from '@web/ui/save-bar.tsx';
import { useAutoRefresh } from '@web/use-auto-refresh.ts';
import { useSettingsData } from '@web/use-settings-data.ts';
import { type SaveAnswer, type Saved, useSettingsForm } from '@web/use-settings-form.ts';

const NAME = 'Model and limit';

const savedOf = (overview: AgentOverview): Saved<AgentDraft, string> => ({
  values: agentDraft(overview),
  revision: agentRevision(overview),
});

function useAgentForm(overview: AgentOverview, adopt: (next: AgentOverview) => void) {
  const { api } = useSession();
  const save = async (
    values: AgentDraft,
    _changed: readonly (keyof AgentDraft)[],
    revision: string,
  ): Promise<SaveAnswer<AgentDraft, string>> => {
    const request = agentRequest(values, overview.models);
    if (request === null) return { status: 'refused', errors: {}, problem: 'The old settings cannot be restored.' };
    const latest = await api.getAgent();
    if (latest.ok && agentRevision(latest.data) !== revision) {
      adopt(latest.data);
      return { status: 'stale', by: null, theirs: savedOf(latest.data) };
    }
    const result = latest.ok ? await api.saveAgent(request) : latest;
    if (result.ok) {
      adopt(result.data);
      const saved = savedOf(result.data);
      return { status: 'saved', saved: { ...saved, values: savedDraft(values, saved.values) } };
    }
    const { error } = result;
    if (error.kind === 'unauthorized') return { status: 'held' };
    if (passing(error)) return { status: 'failed', message: describeApiError(error) };
    return { status: 'refused', ...agentRefusal(error, values) };
  };
  return useSettingsForm<AgentDraft, string>({
    page: NAME,
    current: savedOf(overview),
    names: AGENT_NAMES,
    check: (values) => checkAgent(values, overview.models),
    save,
    changed: agentChanged,
    restorable: (before) => agentRequest(before, overview.models) !== null,
  });
}

const ran = (overview: AgentOverview) =>
  overview.hasApiKey ||
  overview.spentUsd > 0 ||
  overview.projects.some((project) => Object.values(project.skipped).some((runs) => runs > 0));

function DeskAgent({
  overview,
  stale,
  adopt,
}: {
  overview: AgentOverview;
  stale: string | null;
  adopt: (next: AgentOverview) => void;
}) {
  const form = useAgentForm(overview, adopt);
  const panel = deskPanel(overview);
  return (
    <SettingsPage
      name={NAME}
      heading="Model and limit of the AI agent"
      say={panel.say}
      sub={panel.sub}
      warn={agentWarnings(panel.warnings)}
      warnings={[stale]}
      wide
      testId="settings-desk-agent"
    >
      {overview.hasApiKey ? null : (
        <Hint className="mt-2">
          Set <code className="font-mono">ANTHROPIC_API_KEY</code> and restart the desk.
        </Hint>
      )}
      <form
        ref={form.ref}
        className="mt-4 flex max-w-160 flex-col gap-5.5"
        noValidate
        onSubmit={form.submit}
        data-testid="agent-form"
        aria-label="Model and limit of the AI agent"
      >
        <AgentModelFields form={form} models={overview.models} />
        <button type="submit" hidden />
        <SaveBar changed={form.dirty} saving={form.saving} onSave={form.save} onDiscard={form.discard} />
      </form>
      {ran(overview) ? <AgentToday overview={overview} /> : null}
    </SettingsPage>
  );
}

export function DeskAgentPage() {
  const { api } = useSession();
  const agent = useSettingsData(() => api.getAgent(), 'agent');
  useAutoRefresh({ reload: agent.reload, paused: agent.resource.state === 'error' });
  if (agent.resource.state === 'loading') return <SettingsWait testId="agent-loading" />;
  if (agent.resource.state === 'error') {
    return (
      <SettingsFailed
        name={NAME}
        error={agent.resource.error}
        onRetry={() => void agent.reload()}
        testId="agent-error"
      />
    );
  }
  return <DeskAgent overview={agent.resource.data} stale={agent.stale} adopt={(next) => agent.update(() => next)} />;
}
