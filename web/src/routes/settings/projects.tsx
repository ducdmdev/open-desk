import type { ApiClient, ApiError, OverviewProject, ProjectOverview, ProjectView } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { type ChangeAnswer, changeAtOnce } from '@web/change-at-once.ts';
import { SettingsFailed, SettingsPage, SettingsWait } from '@web/components/settings-page.tsx';
import { nowIso } from '@web/format.ts';
import { closingLine, everySourceWorks, faultsOf, projectsSaid, workingSummary } from '@web/project-list-model.ts';
import { scopedPath, sortedProjects } from '@web/project-scope-model.ts';
import { currentProject, describeProjectError, PROJECT_LIMITS } from '@web/projects-model.ts';
import { count } from '@web/say.ts';
import { useSession } from '@web/session.tsx';
import { NEW_PROJECT_PATH, projectSettingsPath } from '@web/settings-pages-model.ts';
import { changedByOf, notSaved, passing, savedFirst } from '@web/settings-save-model.ts';
import { useShell } from '@web/shell.ts';
import { linkButtonStyle } from '@web/ui/button.tsx';
import { DropdownMenuItem } from '@web/ui/dropdown-menu.tsx';
import { Row, RowLink, Rows } from '@web/ui/row.tsx';
import { SAID, Word } from '@web/ui/word.tsx';
import { useAutoRefresh } from '@web/use-auto-refresh.ts';
import { useQuestionAbout } from '@web/use-question-about.ts';
import { useSettingsData } from '@web/use-settings-data.ts';
import { Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';

const META_LINK =
  'hit-target font-semibold text-accent-ink underline decoration-accent-line underline-offset-3 hover:decoration-current';

function ProjectRow({ project, githubApp, now }: { project: OverviewProject; githubApp: boolean; now: string }) {
  const faults = faultsOf(project, now);
  const summary = faults.length > 0 && everySourceWorks(project) ? null : workingSummary(project.sources);
  const closing = closingLine(project, githubApp);
  return (
    <Row
      className="wrap-anywhere"
      data-testid="project-row"
      data-key={project.key}
      title={project.name}
      to={projectSettingsPath(project.key)}
      meta={
        <>
          <span className="font-mono">{project.key}</span>
          <Link to={scopedPath('/board', project.key)} className={META_LINK}>
            {count(project.openTickets, 'open ticket')}
            <span className="sr-only"> of {project.name}</span>
          </Link>
          {closing === null ? null : <span>{closing}</span>}
          {project.agentEnabled ? null : <span>AI agent off</span>}
          {project.isDefault ? <span>Takes tickets without a project</span> : null}
        </>
      }
      actions={
        <RowLink to={projectSettingsPath(project.key, 'sources')}>
          Error sources
          <span className="sr-only"> of {project.name}</span>
        </RowLink>
      }
    >
      {faults.map((fault) => (
        <p key={fault.id} data-testid="project-fault">
          <Link to={projectSettingsPath(project.key, fault.page)} className={SAID}>
            {fault.name}
          </Link>{' '}
          <span className="text-warning-ink">{fault.why}</span>
          {fault.link === undefined ? null : (
            <>
              {' '}
              <a href={fault.link} target="_blank" rel="noreferrer" className={META_LINK}>
                Open GitHub
              </a>
            </>
          )}
        </p>
      ))}
      {project.sources.length === 0 ? <p className="text-warning-ink">No error source is connected.</p> : null}
      {summary === null ? null : <p>{summary}</p>}
    </Row>
  );
}

function refused(error: ApiError): ChangeAnswer {
  if (error.kind === 'unauthorized') return { status: 'held' };
  const why = passing(error) ? describeApiError(error) : describeProjectError(error, 'save').message;
  return { status: 'failed', message: notSaved(why), again: passing(error) };
}

type Move = {
  api: ApiClient;
  refresh: () => void;
  overtaken: (by: string | null, mine: () => Promise<ChangeAnswer>) => Promise<ChangeAnswer>;
};

const defaultOf = (projects: readonly { key: string; isDefault: boolean }[]) =>
  projects.find((project) => project.isDefault)?.key ?? '';

async function sendTo(
  move: Move,
  target: ProjectView,
  said: string,
  undo: (() => Promise<ChangeAnswer>) | undefined,
): Promise<ChangeAnswer> {
  const result = await move.api.updateProject(target.key, { revision: target.revision, isDefault: true });
  move.refresh();
  if (result.ok) return { status: 'done', said, undo };
  const current = currentProject(result.error);
  if (current === null) return refused(result.error);
  return move.overtaken(changedByOf(result.error), () => sendTo(move, current, said, undo));
}

async function sendBack(move: Move, previous: ProjectView, chosen: string): Promise<ChangeAnswer> {
  const listed = await move.api.projects();
  if (!listed.ok) return refused(listed.error);
  const target = listed.data.projects.find((project) => project.key === previous.key);
  if (target === undefined) return { status: 'failed', message: notSaved(`${previous.name} is gone.`), again: false };
  const restore = () => sendTo(move, target, `Tickets without a project go to ${target.name} again.`, undefined);
  if (defaultOf(listed.data.projects) === chosen) return restore();
  return move.overtaken(null, restore);
}

function choiceOf(move: Move, since: string, chosen: string, send: () => Promise<ChangeAnswer>) {
  let tried = false;
  return async (): Promise<ChangeAnswer> => {
    if (!tried) {
      tried = true;
      return send();
    }
    const listed = await move.api.projects();
    if (!listed.ok) return refused(listed.error);
    const held = defaultOf(listed.data.projects);
    return held === since || held === chosen ? send() : move.overtaken(null, send);
  };
}

function useOvertaken(shown: string, refresh: () => void): Move['overtaken'] {
  const { api } = useSession();
  const seen = useRef(shown);
  useEffect(() => {
    seen.current = shown;
  }, [shown]);
  const question = useQuestionAbout(() => seen.current);

  const overtaken: Move['overtaken'] = async (by, mine) => {
    const listed = await api.projects();
    if (listed.ok) seen.current = defaultOf(listed.data.projects);
    const since = seen.current;
    const still = async (): Promise<ChangeAnswer> => {
      const now = await api.projects();
      if (!now.ok) return refused(now.error);
      return defaultOf(now.data.projects) === since ? mine() : overtaken(null, mine);
    };
    const save = () => changeAtOnce(still);
    question.put({
      text: savedFirst(by),
      conflict: true,
      since,
      yes: { name: 'Save mine', run: save },
      no: { name: 'Take theirs', main: true, run: refresh },
      again: save,
    });
    return { status: 'held' };
  };
  return overtaken;
}

function DefaultChoice({ overview, reload }: { overview: ProjectOverview; reload: () => Promise<void> }) {
  const { api } = useSession();
  const { projects, reloadProjects } = useShell();
  const [saving, setSaving] = useState(false);
  const current = overview.projects.find((project) => project.isDefault);
  const refresh = () => {
    reloadProjects();
    void reload();
  };
  const overtaken = useOvertaken(defaultOf(overview.projects), refresh);
  const move: Move = { api, refresh, overtaken };
  const choose = (key: string) => {
    const target = projects?.find((project) => project.key === key);
    const previous = projects?.find((project) => project.isDefault);
    if (target === undefined || target.isDefault) return;
    const back = previous === undefined ? undefined : () => sendBack(move, previous, target.key);
    setSaving(true);
    const said = `Tickets without a project go to ${target.name} now.`;
    const step = choiceOf(move, previous?.key ?? '', target.key, () => sendTo(move, target, said, back));
    changeAtOnce(() => step().finally(() => setSaving(false)));
  };
  return (
    <>
      Tickets without a project go to{' '}
      <span className="inline-block max-w-full">
        <Word
          className="text-left wrap-anywhere"
          what="where they go"
          items={overview.projects.map((project) => (
            <DropdownMenuItem
              key={project.key}
              checked={project.isDefault}
              disabled={saving}
              onSelect={() => choose(project.key)}
            >
              <span className="min-w-0 wrap-anywhere">{project.name}</span>
            </DropdownMenuItem>
          ))}
        >
          {current?.name ?? 'no project'}
        </Word>
        .
      </span>
    </>
  );
}

function Projects({
  overview,
  stale,
  reload,
}: {
  overview: ProjectOverview;
  stale: string | null;
  reload: () => Promise<void>;
}) {
  const now = nowIso();
  const listed = { ...overview, projects: sortedProjects(overview.projects) };
  const { say, warnings } = projectsSaid(listed, now);
  return (
    <SettingsPage
      name="Projects"
      say={say}
      sub={listed.projects.length < 2 ? null : <DefaultChoice overview={listed} reload={reload} />}
      warnings={[stale, ...warnings]}
      actions={
        overview.projects.length >= PROJECT_LIMITS.projects ? (
          <p className="text-ink-quiet">A desk has at most {PROJECT_LIMITS.projects} projects.</p>
        ) : (
          <Link to={NEW_PROJECT_PATH} className={linkButtonStyle('default')} data-testid="projects-add">
            <Plus className="size-4" aria-hidden />
            New project
          </Link>
        )
      }
      wide
      testId="settings-projects"
    >
      <Rows aria-label="Projects" data-testid="projects-list">
        {listed.projects.map((project) => (
          <ProjectRow key={project.key} project={project} githubApp={listed.githubApp} now={now} />
        ))}
      </Rows>
    </SettingsPage>
  );
}

export function ProjectsPage() {
  const { api } = useSession();
  const { resource, reload, stale } = useSettingsData(() => api.projectOverview(), 'project-overview');
  useAutoRefresh({ reload, paused: resource.state === 'error' });
  if (resource.state === 'loading') return <SettingsWait testId="projects-loading" />;
  if (resource.state === 'error') {
    return (
      <SettingsFailed name="Projects" error={resource.error} onRetry={() => void reload()} testId="projects-error" />
    );
  }
  return <Projects overview={resource.data} stale={stale} reload={reload} />;
}
