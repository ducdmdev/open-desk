import type { ProjectEnvironments, Workflow } from '@web/api.ts';
import { useBar } from '@web/bar.ts';
import { askedList } from '@web/components/closing-lines.tsx';
import { EditEnvironment } from '@web/components/environment-edit.tsx';
import { EnvironmentList, environmentAddress } from '@web/components/environment-list.tsx';
import { NewEnvironment } from '@web/components/environment-new.tsx';
import { StartEnvironments } from '@web/components/environment-start.tsx';
import { type LoadedProject, ProjectPage } from '@web/components/project-page.tsx';
import { SettingsFailed, SettingsPage, SettingsWait } from '@web/components/settings-page.tsx';
import { environmentsSaid, goalsOf, type Place } from '@web/environments-model.ts';
import { nowIso } from '@web/format.ts';
import { useSession } from '@web/session.tsx';
import { linkButtonStyle } from '@web/ui/button.tsx';
import { SAID } from '@web/ui/word.tsx';
import { useAutoRefresh } from '@web/use-auto-refresh.ts';
import { useClosingQuestion } from '@web/use-closing-question.ts';
import { useEnvironmentChanges } from '@web/use-environment-changes.ts';
import { useEnvironmentStore } from '@web/use-environments.ts';
import { useViewFocus } from '@web/use-page-focus.ts';
import { useResource } from '@web/use-resource.ts';
import { useSettingsData } from '@web/use-settings-data.ts';
import { Plus } from 'lucide-react';
import { useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';

type ViewsProps = LoadedProject & {
  data: ProjectEnvironments;
  workflow: Workflow;
  oldSince: string | null;
  reread: () => Promise<void>;
  adoptRead: (saved: ProjectEnvironments) => void;
};

function Views({ project, stale, reload, data, workflow, oldSince, reread, adoptRead }: ViewsProps) {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [search] = useSearchParams();
  const goals = goalsOf(workflow.statuses);
  const repos = project.repos.map((setting) => setting.repo);
  const app = project.repoStates !== null;
  const store = useEnvironmentStore({
    projectKey: project.key,
    data,
    goals,
    adopt: adoptRead,
    reload: () => void reload(),
  });
  const question = useClosingQuestion(() => String(store.latest.current.revision));
  const changes = useEnvironmentChanges({ store, repos, goals, app, question });
  const [starting, setStarting] = useState(false);
  useViewFocus(search.toString());

  const stored = store.latest.current;
  const { places } = stored;
  const now = nowIso();
  const notes = [stale, oldSince];
  const wanted = search.get('environment');
  const found = places.find((place) => place.key === wanted);
  const last = useRef<Place | undefined>(found);
  if (found !== undefined) last.current = found;
  const held = found ?? (last.current?.key === wanted ? last.current : undefined);
  const list = () => void navigate(pathname);
  const [emptied, setEmptied] = useState(false);
  const removed = () => {
    if (places.length === 1) setEmptied(true);
    else document.querySelector<HTMLElement>('[data-testid="environment-add"]')?.focus();
  };

  if (wanted !== null && held !== undefined) {
    return (
      <EditEnvironment
        key={held.key}
        project={project}
        stored={stored}
        place={held}
        gone={found === undefined}
        goals={goals}
        app={app}
        now={now}
        stale={notes}
        store={store}
        changes={changes}
        question={question}
        reread={reread}
        back={pathname}
      />
    );
  }
  if (places.length === 0 || starting) {
    return (
      <StartEnvironments
        project={project}
        goals={goals}
        app={app}
        stale={notes}
        store={store}
        emptied={emptied}
        onTyped={setStarting}
      />
    );
  }
  if (search.has('add')) {
    return (
      <NewEnvironment
        project={project}
        stored={stored}
        goals={goals}
        app={app}
        stale={notes}
        store={store}
        question={question}
        back={pathname}
        added={list}
      />
    );
  }

  const said = environmentsSaid(places, app, now);
  const warn =
    said.warn === null ? undefined : (
      <>
        <Link to={environmentAddress(said.warn.key)} className={SAID}>
          {said.warn.name}
        </Link>
        {said.warn.rest}
      </>
    );
  return (
    <SettingsPage
      name="Environments"
      of={project.name}
      say={said.say}
      sub={askedList(question.asked) ?? said.sub}
      warnings={notes}
      warn={warn}
      note={places.length > 1 ? 'A fix passes them in this order.' : undefined}
      actions={
        <Link to="?add=1" className={linkButtonStyle('default')} data-testid="environment-add">
          <Plus className="size-4" aria-hidden />
          Add environment
        </Link>
      }
      wide
      testId="settings-environments"
    >
      <EnvironmentList
        places={places}
        goals={goals}
        app={app}
        now={now}
        several={project.repos.length > 1}
        changes={changes}
        removed={removed}
      />
    </SettingsPage>
  );
}

function Environments(loaded: LoadedProject) {
  const { api } = useSession();
  const { project } = loaded;
  const saving = useBar()?.tone === 'busy';
  const environments = useSettingsData(
    () => api.projectEnvironments(project.key),
    `project-environments:${project.key}`,
  );
  const workflow = useResource(() => api.workflow(), 'workflow');
  useAutoRefresh({ reload: environments.reload, paused: saving });

  if (environments.resource.state === 'error') {
    return (
      <SettingsFailed
        name="Environments"
        error={environments.resource.error}
        onRetry={() => void environments.reload()}
        testId="environments-error"
      />
    );
  }
  if (environments.resource.state === 'loading') return <SettingsWait testId="environments-loading" />;
  if (workflow.resource.state === 'error') {
    return (
      <SettingsFailed
        name="Environments"
        error={workflow.resource.error}
        onRetry={() => void workflow.reload()}
        testId="environments-unavailable"
      />
    );
  }
  if (workflow.resource.state === 'loading') return <SettingsWait testId="environments-workflow-loading" />;
  return (
    <Views
      {...loaded}
      data={environments.resource.data}
      workflow={workflow.resource.data}
      oldSince={environments.stale}
      reread={environments.reload}
      adoptRead={(saved) => environments.update(() => saved)}
    />
  );
}

export function ProjectEnvironmentsPage() {
  return <ProjectPage panelShowsStale>{(loaded) => <Environments {...loaded} />}</ProjectPage>;
}
