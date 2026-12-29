import { type ProjectFacts, projectCapHint, projectPanel } from '@web/agent-model.ts';
import type { AgentOverview, ProjectDetail, ProjectView } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { AgentLessons } from '@web/components/agent-lessons.tsx';
import { agentWarnings } from '@web/components/agent-warnings.tsx';
import { type LoadedProject, ProjectPage } from '@web/components/project-page.tsx';
import { SettingsPage, SettingsWait } from '@web/components/settings-page.tsx';
import {
  checkProjectAgent,
  PROJECT_AGENT_NAMES,
  type ProjectAgentValues,
  projectAgentChanged,
  projectAgentPatch,
  projectAgentRefusal,
  projectAgentValues,
} from '@web/project-agent-model.ts';
import { currentProject } from '@web/projects-model.ts';
import { useSession } from '@web/session.tsx';
import { DESK_AGENT_PATH } from '@web/settings-pages-model.ts';
import { changedByOf, passing } from '@web/settings-save-model.ts';
import { useShell } from '@web/shell.ts';
import { Button } from '@web/ui/button.tsx';
import { Field } from '@web/ui/field.tsx';
import { Hint } from '@web/ui/hint.tsx';
import { Input } from '@web/ui/input.tsx';
import { SaveBar } from '@web/ui/save-bar.tsx';
import { Tick } from '@web/ui/tick.tsx';
import { useAutoRefresh } from '@web/use-auto-refresh.ts';
import { focusingHeading } from '@web/use-page-focus.ts';
import { useSettingsData } from '@web/use-settings-data.ts';
import { type SaveAnswer, type Saved, type SettingsForm, useSettingsForm } from '@web/use-settings-form.ts';
import { Link } from 'react-router';

const savedOf = (project: ProjectView): Saved<ProjectAgentValues> => ({
  values: projectAgentValues(project),
  revision: project.revision,
});

function useAgentForm({ project, reload, adopt }: LoadedProject, onSaved: () => void) {
  const { api } = useSession();
  const shell = useShell();
  const save = async (
    values: ProjectAgentValues,
    changed: readonly (keyof ProjectAgentValues)[],
    revision: number,
  ): Promise<SaveAnswer<ProjectAgentValues>> => {
    const result = await api.updateProject(project.key, { revision, ...projectAgentPatch(values, changed) });
    if (result.ok) {
      shell.reloadProjects();
      adopt(result.data);
      onSaved();
      return { status: 'saved', saved: savedOf(result.data) };
    }
    const { error } = result;
    if (error.kind === 'unauthorized') return { status: 'held' };
    if (passing(error)) return { status: 'failed', message: describeApiError(error) };
    const current = currentProject(error);
    if (current !== null) {
      adopt(current);
      shell.reloadProjects();
      return { status: 'stale', by: changedByOf(error), theirs: savedOf(current) };
    }
    void reload();
    shell.reloadProjects();
    return { status: 'refused', ...projectAgentRefusal(error, values) };
  };
  return useSettingsForm<ProjectAgentValues>({
    page: 'AI agent',
    current: savedOf(project),
    names: PROJECT_AGENT_NAMES,
    check: checkProjectAgent,
    save,
    changed: projectAgentChanged,
  });
}

const NO_SKIPS: ProjectFacts['skipped'] = {
  agent_off: 0,
  daily_cap: 0,
  project_cap: 0,
  daily_cap_too_low: 0,
  project_cap_too_low: 0,
  unknown_price: 0,
  settings_unreadable: 0,
};

function panelOf(project: ProjectDetail, overview: AgentOverview | null) {
  if (overview === null) {
    const say = project.agentEnabled ? 'The AI agent is on here.' : 'The AI agent is off here.';
    return { say, sub: null, warnings: [{ kind: 'text' as const, text: 'The desk cannot say whether it runs.' }] };
  }
  const today = overview.projects.find((entry) => entry.key === project.key);
  return projectPanel(overview, {
    agentEnabled: project.agentEnabled,
    dailyUsdCap: project.agentDailyUsdCap,
    spentUsd: today?.spentUsd ?? 0,
    skipped: today?.skipped ?? NO_SKIPS,
  });
}

function AgentFields({
  projectKey,
  form,
  overview,
}: {
  projectKey: string;
  form: SettingsForm<ProjectAgentValues>;
  overview: AgentOverview | null;
}) {
  const hint = overview === null ? null : projectCapHint(form.values.cap, overview);
  const theirs = (said: string | undefined) =>
    said === undefined ? undefined : <span className="text-warning-ink">{said}</span>;
  return (
    <form
      ref={form.ref}
      className="mt-4 flex flex-col gap-5.5"
      noValidate
      onSubmit={form.submit}
      data-testid="project-agent-form"
      aria-label={`AI agent of ${projectKey}`}
    >
      <div>
        <Tick
          checked={form.values.on}
          disabled={form.saving}
          hint="It guesses a title, a cause and a severity."
          onChange={(on) => form.set({ on })}
        >
          Describe new errors
        </Tick>
        {theirs(form.theirs.on)}
      </div>
      {form.values.on ? (
        <Field
          label="Limit a day, in US dollars"
          className="max-w-75"
          error={form.errors.cap}
          hint={
            theirs(form.theirs.cap) ??
            (hint === null ? undefined : <span className={hint.warn ? 'text-warning-ink' : ''}>{hint.text}</span>)
          }
        >
          {(control) => (
            <Input
              {...control}
              value={form.values.cap}
              inputMode="decimal"
              autoComplete="off"
              readOnly={form.saving}
              data-testid="project-agent-cap"
              onChange={(event) => form.set({ cap: event.target.value })}
            />
          )}
        </Field>
      ) : null}
      <button type="submit" hidden />
      <SaveBar changed={form.dirty} saving={form.saving} onSave={form.save} onDiscard={form.discard} />
    </form>
  );
}

function ProjectAgent(loaded: LoadedProject) {
  const { api } = useSession();
  const { project, stale } = loaded;
  const agent = useSettingsData(() => api.getAgent(), `project-agent:${project.key}`);
  useAutoRefresh({ reload: agent.reload, paused: agent.resource.state === 'error' });
  const form = useAgentForm(loaded, () => void agent.reload());
  if (agent.resource.state === 'loading') return <SettingsWait testId="agent-loading" />;
  const overview = agent.resource.state === 'ready' ? agent.resource.data : null;
  const panel = panelOf(project, overview);
  return (
    <SettingsPage
      name="AI agent"
      of={project.name}
      say={panel.say}
      sub={panel.sub}
      warn={agentWarnings(panel.warnings)}
      warnings={[stale ?? agent.stale]}
      testId="settings-project-agent"
    >
      {agent.resource.state === 'error' ? (
        <div className="mt-4" data-testid="agent-error">
          <Hint tone="warning">
            Today’s figures could not be loaded.{' '}
            <Button type="button" variant="text" onClick={focusingHeading(() => void agent.reload())}>
              Try again
            </Button>
          </Hint>
        </div>
      ) : null}
      <AgentFields projectKey={project.key} form={form} overview={overview} />
      <p className="mt-6">
        <Link to={DESK_AGENT_PATH} className="font-semibold text-accent-ink underline underline-offset-4">
          Model and limit of the desk
        </Link>
      </p>
      <AgentLessons projectKey={project.key} />
    </SettingsPage>
  );
}

export function ProjectAgentPage() {
  return <ProjectPage panelShowsStale>{(loaded) => <ProjectAgent {...loaded} />}</ProjectPage>;
}
