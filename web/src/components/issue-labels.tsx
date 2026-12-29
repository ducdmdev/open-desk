import type { ProjectView } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { Blanks } from '@web/components/blanks.tsx';
import type { LoadedProject } from '@web/components/project-page.tsx';
import { currentProject } from '@web/projects-model.ts';
import { issueLabelsOf, labelsRefusal, repositoryRefusal } from '@web/repositories-model.ts';
import { useSession } from '@web/session.tsx';
import { changedByOf, passing } from '@web/settings-save-model.ts';
import { useShell } from '@web/shell.ts';
import { Button } from '@web/ui/button.tsx';
import { Field } from '@web/ui/field.tsx';
import { Input } from '@web/ui/input.tsx';
import { type Saved, useSettingsForm } from '@web/use-settings-form.ts';
import { type FormEvent, useEffect, useRef } from 'react';

type Labels = { labels: string };

const savedOf = (project: Pick<ProjectView, 'issueLabels' | 'revision'>): Saved<Labels> => ({
  values: { labels: project.issueLabels.join(', ') },
  revision: project.revision,
});

const sameLabels = (left: string, right: string) => issueLabelsOf(left).join() === issueLabelsOf(right).join();

export function IssueLabels({
  project,
  reload,
  adopt,
  projects,
  main,
  close,
}: Pick<LoadedProject, 'project' | 'reload' | 'adopt'> & {
  projects: readonly ProjectView[];
  main: boolean;
  close: () => void;
}) {
  const { api } = useSession();
  const shell = useShell();
  const open = useRef(true);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const form = useSettingsForm<Labels>({
    page: 'Repositories',
    sharesRevision: true,
    current: savedOf(project),
    names: { labels: 'Issue labels' },
    changed: (base, draft) => (sameLabels(base.labels, draft.labels) ? [] : ['labels']),
    check: ({ labels }) => {
      const why = labelsRefusal(projects, project.key, labels);
      return why === null ? null : { errors: { labels: why }, problem: null };
    },
    save: async (values, _changed, revision) => {
      const result = await api.updateProject(project.key, { revision, issueLabels: issueLabelsOf(values.labels) });
      if (result.ok) {
        adopt(result.data);
        shell.reloadProjects();
        if (open.current) close();
        return { status: 'saved', saved: savedOf(result.data) };
      }
      const { error } = result;
      if (error.kind === 'unauthorized') return { status: 'held' };
      if (passing(error)) return { status: 'failed', message: describeApiError(error) };
      const theirs = currentProject(error);
      void reload();
      shell.reloadProjects();
      if (theirs !== null) return { status: 'stale', by: changedByOf(error), theirs: savedOf(theirs) };
      const refusal = repositoryRefusal(error, projects, []);
      if (refusal.field !== 'labels') return { status: 'refused', errors: {}, problem: refusal.message };
      return { status: 'refused', errors: { labels: refusal.message }, problem: null };
    },
  });
  const submit = (event: FormEvent) => {
    if (form.dirty) return form.submit(event);
    event.preventDefault();
    close();
  };
  const said = form.theirs.labels;
  return (
    <Blanks ref={form.ref} onSubmit={submit} aria-label="Labels that bring issues here" data-testid="issue-labels-form">
      <Field
        label="Issues with"
        error={form.errors.labels}
        hint={
          said === undefined ? (
            'Labels on GitHub, separated by commas. Each belongs to 1 project.'
          ) : (
            <span className="text-warning-ink">{said}</span>
          )
        }
      >
        {(control) => (
          <Input
            {...control}
            value={form.values.labels}
            placeholder="kiosk, mobile"
            autoComplete="off"
            autoFocus
            readOnly={form.saving}
            data-testid="issue-labels-input"
            onChange={(event) => form.set({ labels: event.target.value })}
          />
        )}
      </Field>
      <p className="text-lg font-semibold">{project.repoStates === null ? 'are chosen.' : 'come here.'}</p>
      <div className="mt-1.5 flex flex-wrap items-center gap-x-4.5 gap-y-2">
        <Button
          type="submit"
          variant={main ? 'default' : 'outline'}
          loading={form.saving}
          data-testid="issue-labels-save"
        >
          Save labels
        </Button>
        <Button type="button" variant="text" onClick={close}>
          Cancel
        </Button>
      </div>
    </Blanks>
  );
}
