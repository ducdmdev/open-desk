import type { ProjectView, RepoIssues, RepoSetting } from '@web/api.ts';
import { failed, useBar } from '@web/bar.ts';
import { changeAtOnce, type Step } from '@web/change-at-once.ts';
import { AddRepository } from '@web/components/add-repository.tsx';
import { IssueLabels } from '@web/components/issue-labels.tsx';
import { BelongsHere } from '@web/components/move-matching.tsx';
import { type LoadedProject, ProjectPage } from '@web/components/project-page.tsx';
import { RepositoryRow } from '@web/components/repository-row.tsx';
import { SettingsPage } from '@web/components/settings-page.tsx';
import { focusAfterRemoval } from '@web/focus-after-removal.ts';
import { nowIso } from '@web/format.ts';
import {
  changedSentence,
  either,
  removalQuestion,
  repositoriesSaid,
  runningSentence,
  sharedSentence,
  statusOfRepo,
  stopReadingQuestion,
  stopsReading,
  stopsTaking,
  stopTakingQuestion,
  takenBy,
} from '@web/repositories-model.ts';
import { useSession } from '@web/session.tsx';
import { projectSettingsPath } from '@web/settings-pages-model.ts';
import { savedFirst } from '@web/settings-save-model.ts';
import { useShell } from '@web/shell.ts';
import { Button } from '@web/ui/button.tsx';
import { Rows } from '@web/ui/row.tsx';
import { SAID } from '@web/ui/word.tsx';
import { useAutoRefresh } from '@web/use-auto-refresh.ts';
import { useMoveList } from '@web/use-move-list.ts';
import { type Only, useProjectChange } from '@web/use-project-change.ts';
import { useQuestionAbout } from '@web/use-question-about.ts';
import { useResource } from '@web/use-resource.ts';
import { Plus } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';

const HEADING = '[data-testid="settings-repositories"] h2';

const ADD_INPUT = '[data-testid="repository-input"]';

const STAY = { name: 'Keep it', main: true, escape: true, run: () => undefined };

function useRestoredFocus(adding: boolean, naming: boolean) {
  const add = useRef<HTMLButtonElement>(null);
  const labels = useRef<HTMLButtonElement>(null);
  const before = useRef({ adding, naming });
  useEffect(() => {
    const was = before.current;
    before.current = { adding, naming };
    if (document.activeElement?.closest('form') != null) return;
    if (was.adding && !adding) add.current?.focus();
    else if (was.naming && !naming) {
      (labels.current ?? add.current ?? document.querySelector<HTMLElement>(ADD_INPUT))?.focus();
    }
  }, [adding, naming]);
  return { add, labels };
}

function Repositories(loaded: LoadedProject) {
  const { project, stale, reload, adopt } = loaded;
  const { api } = useSession();
  const shell = useShell();
  const navigate = useNavigate();
  const [adding, setAdding] = useState(false);
  const [naming, setNaming] = useState(false);
  const [opened, setOpened] = useState<'add' | 'labels'>('add');
  const focus = useRestoredFocus(adding, naming);
  const saving = useBar()?.tone === 'busy';
  const environments = useResource(() => api.projectEnvironments(project.key), `repository-runs:${project.key}`);
  const running = environments.resource.state === 'ready' ? environments.resource.data.environments : [];
  const list = useMoveList(project.key, project.revision);
  const change = useProjectChange(loaded, running);
  const question = useQuestionAbout((repo) => {
    const setting = project.repos.find((found) => found.repo === repo);
    return JSON.stringify(setting?.issues ?? null);
  });
  const latest = useRef<{ choose: typeof choose; remove: typeof remove } | null>(null);
  const [typedFirst, setTypedFirst] = useState(false);
  useAutoRefresh({ reload, paused: saving });

  const projects = shell.projects ?? [];
  const now = nowIso();
  const { say, sub, warn } = repositoriesSaid(project.repos, project.repoStates, now);
  const first = project.repos.length === 0;
  const app = project.repoStates !== null;
  const unnamed = project.issueLabels.length === 0;
  const labelled = project.repos.some((setting) => setting.issues === 'labelled');
  const moving = list.shown !== null && list.shown.count > 0;

  const without = (repo: string) => project.repos.filter((setting) => setting.repo !== repo);
  const withIssues = (repos: readonly RepoSetting[], repo: string, issues: RepoIssues) =>
    repos.map((setting) => (setting.repo === repo ? { repo, issues } : setting));
  const gone = (repo: string) => `${repo} is gone.`;

  const holds = (repo: string, issues: RepoIssues) => (view: { repos: readonly RepoSetting[] }) =>
    view.repos.some((setting) => setting.repo === repo && setting.issues === issues);

  const choose = (repo: string, from: RepoIssues, issues: RepoIssues) => {
    const to = (next: RepoIssues, said: string, undo?: (saved: ProjectView) => Step, only?: Only) =>
      change({
        patch: (current) =>
          current.repos.some((setting) => setting.repo === repo)
            ? { repos: withIssues(current.repos, repo, next) }
            : null,
        gone: gone(repo),
        done: (saved) => ({ said, undo: undo?.(saved) }),
        only,
      });
    const back = (saved: ProjectView) =>
      to(from, 'Undone.', undefined, { revision: saved.revision, holds: holds(repo, issues) });
    const save = () => changeAtOnce(to(issues, changedSentence(from, issues, app), back));
    const next = withIssues(project.repos, repo, issues);
    const unread = issues === 'off' && stopsReading(projects, project, next, repo);
    if (!unread && !(issues === 'off' && stopsTaking(projects, project, next, repo))) return save();
    question.put({
      text: unread ? stopReadingQuestion() : stopTakingQuestion(),
      subject: repo,
      yes: { name: unread ? 'Stop reading them' : 'Stop taking them', run: save },
      no: { name: unread ? 'Read on' : 'Keep taking them', main: true, escape: true, run: () => undefined },
      again: () => latest.current?.choose(repo, from, issues),
    });
  };

  const remove = (repo: string, from: HTMLElement | null) => {
    const places = running.filter((environment) => environment.repo.toLowerCase() === repo);
    const [place] = places;
    if (place !== undefined) {
      const one = places.length === 1;
      const path = projectSettingsPath(project.key, 'environments');
      failed(
        runningSentence(
          repo,
          places.map((entry) => entry.name),
        ),
        {
          name: one ? `Open ${place.name}` : 'Open environments',
          main: true,
          run: () => void navigate(one ? `${path}?environment=${encodeURIComponent(place.key)}` : path),
        },
      );
      return;
    }
    const last = stopsReading(projects, project, without(repo), repo);
    const refocus = focusAfterRemoval(from, HEADING);
    const step = change({
      patch: (current) => ({ repos: current.repos.filter((setting) => setting.repo !== repo) }),
      gone: gone(repo),
      done: () => {
        refocus();
        return { said: `${repo} is removed.` };
      },
    });
    question.put({
      text: removalQuestion(repo, last),
      subject: repo,
      yes: { name: 'Remove it', run: () => changeAtOnce(step) },
      no: STAY,
      again: () => latest.current?.remove(repo, from),
    });
  };

  latest.current = {
    choose: (repo, _, issues) => {
      const setting = project.repos.find((found) => found.repo === repo);
      if (setting !== undefined && setting.issues !== issues) choose(repo, setting.issues, issues);
    },
    remove: (repo, from) => {
      if (project.repos.some((setting) => setting.repo === repo)) remove(repo, from);
    },
  };

  const add = (repo: string, issues: RepoIssues, refused: (why: string) => void) => {
    setAdding(true);
    const takeBack = (saved: ProjectView) =>
      change({
        patch: (current) => ({ repos: current.repos.filter((setting) => setting.repo !== repo) }),
        gone: gone(repo),
        done: () => ({ said: 'Undone.' }),
        only: { revision: saved.revision, holds: holds(repo, issues) },
      });
    changeAtOnce(
      change({
        patch: (current) =>
          current.repos.some((setting) => setting.repo === repo)
            ? null
            : { repos: [...current.repos, { repo, issues }] },
        gone: `${repo} is already here.`,
        done: (saved) => {
          setAdding(false);
          return { said: `${repo} is added.`, undo: takeBack(saved) };
        },
        refused: (refusal) => refused(refusal.message),
        dropped: () => setAdding(false),
      }),
    );
  };

  const overtaken = typedFirst && !first && adding && !saving;
  const nameLabels = () => {
    setOpened('labels');
    setNaming(true);
  };

  return (
    <SettingsPage
      name="Repositories"
      of={project.name}
      say={say}
      sub={sub}
      warnings={[stale, warn, overtaken ? savedFirst(null) : null]}
      actions={
        first || adding ? undefined : (
          <Button
            ref={focus.add}
            type="button"
            variant={naming || moving ? 'outline' : 'default'}
            onClick={() => {
              setTypedFirst(false);
              setOpened('add');
              setAdding(true);
            }}
            data-testid="repository-open"
          >
            <Plus aria-hidden />
            Add repository
          </Button>
        )
      }
      wide
      testId="settings-repositories"
    >
      {first || adding ? (
        <AddRepository
          projectKey={project.key}
          repos={project.repos}
          projects={projects}
          first={first}
          opened={adding}
          main={!naming || opened === 'add'}
          saving={saving}
          read={app}
          onAdd={add}
          onCancel={() => setAdding(false)}
          onTyped={
            first
              ? () => {
                  setTypedFirst(true);
                  setAdding(true);
                }
              : undefined
          }
        />
      ) : null}
      <Rows aria-label="Repositories">
        {project.repos.map((setting) => (
          <RepositoryRow
            key={setting.repo}
            setting={setting}
            status={statusOfRepo(project.repoStates, setting.repo)}
            now={now}
            shared={sharedSentence(projects, project, setting.repo, app)}
            takenBy={takenBy(projects, project.key, setting.repo)}
            unnamed={unnamed}
            unlisted={!unnamed && !labelled}
            read={app}
            onChoose={(issues) => choose(setting.repo, setting.issues, issues)}
            onName={nameLabels}
            onRemove={(from) => remove(setting.repo, from)}
          />
        ))}
      </Rows>
      {naming ? (
        <IssueLabels
          project={project}
          reload={reload}
          adopt={adopt}
          projects={projects}
          main={!(first || adding) || opened === 'labels'}
          close={() => setNaming(false)}
        />
      ) : null}
      {!naming && !unnamed && labelled ? (
        <p className="mt-3.5 text-ink-quiet" data-testid="issue-labels">
          {app ? 'Issues with' : 'Its issue labels are'}{' '}
          <button
            ref={focus.labels}
            type="button"
            title="Change the labels"
            aria-label={`${either(project.issueLabels)}, change the labels`}
            className={`hit-target ${SAID}`}
            onClick={nameLabels}
          >
            {either(project.issueLabels)}
          </button>
          {app ? ' come here.' : '.'}
        </p>
      ) : null}
      <BelongsHere list={list} projects={projects} moved={() => focus.add.current?.focus()} />
      {app && !first && environments.resource.state === 'ready' && running.length === 0 ? (
        <p className="mt-3.5 text-ink-quiet">
          Next: say{' '}
          <Link to={projectSettingsPath(project.key, 'environments')} className={SAID}>
            where its fixes run
          </Link>
          .
        </p>
      ) : null}
    </SettingsPage>
  );
}

export function ProjectRepositoriesPage() {
  return <ProjectPage panelShowsStale>{(loaded) => <Repositories {...loaded} />}</ProjectPage>;
}
