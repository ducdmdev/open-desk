import type { ProjectDetail, ProjectPatchRequest, ProjectView, TrackedEnvironment } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import type { ChangeAnswer, Step } from '@web/change-at-once.ts';
import type { LoadedProject } from '@web/components/project-page.tsx';
import { currentProject } from '@web/projects-model.ts';
import { type RepositoryRefusal, repositoryRefusal } from '@web/repositories-model.ts';
import { useSession } from '@web/session.tsx';
import { changedByOf, notSaved, passing } from '@web/settings-save-model.ts';
import { useShell } from '@web/shell.ts';
import { useRef } from 'react';

export type Only = { revision: number; holds: (theirs: ProjectView) => boolean };

type ProjectChange = {
  patch: (current: ProjectDetail) => Omit<ProjectPatchRequest, 'revision'> | null;
  gone: string;
  done: (saved: ProjectView) => Omit<Extract<ChangeAnswer, { status: 'done' }>, 'status'>;
  refused?: ((refusal: RepositoryRefusal) => void) | undefined;
  dropped?: (() => void) | undefined;
  only?: Only | undefined;
};

export function useProjectChange(
  { project, reload, adopt }: LoadedProject,
  environments: readonly TrackedEnvironment[],
) {
  const { api } = useSession();
  const shell = useShell();
  const latest = useRef(project);
  const running = useRef(environments);
  latest.current = project;
  running.current = environments;

  const show = (saved: ProjectView) => {
    latest.current = { ...latest.current, ...saved };
    adopt(saved);
    shell.reloadProjects();
  };

  return (change: ProjectChange): Step => {
    const stepOf = (only: Only | undefined): Step => {
      let seen = only?.revision;
      return async () => {
        const current = latest.current;
        const patch = change.patch(current);
        if (patch === null) return { status: 'failed', message: notSaved(change.gone), again: false };
        seen ??= current.revision;
        const result = await api.updateProject(current.key, { ...patch, revision: seen });
        if (result.ok) {
          show(result.data);
          return { status: 'done', ...change.done(result.data) };
        }
        const { error } = result;
        if (error.kind === 'unauthorized') return { status: 'held' };
        if (passing(error)) return { status: 'failed', message: notSaved(describeApiError(error)), again: true };
        const theirs = currentProject(error);
        if (theirs !== null) {
          show(theirs);
          if (only?.holds(theirs) === true) return stepOf({ ...only, revision: theirs.revision })();
          const drop = () => {
            change.dropped?.();
            void reload();
          };
          const mine = stepOf({ revision: theirs.revision, holds: () => false });
          return { status: 'stale', by: changedByOf(error), mine, theirs: drop };
        }
        void reload();
        shell.reloadProjects();
        const refusal = repositoryRefusal(error, shell.projects ?? [], running.current);
        if (change.refused !== undefined && refusal.field !== null) {
          change.refused(refusal);
          return { status: 'held' };
        }
        return { status: 'failed', message: notSaved(refusal.message), again: false };
      };
    };
    return stepOf(change.only);
  };
}
