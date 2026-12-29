import type { ProjectDetail, ProjectView } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { type ChangeAnswer, changeAtOnce } from '@web/change-at-once.ts';
import { type LoadedProject, ProjectPage } from '@web/components/project-page.tsx';
import { SettingsPage } from '@web/components/settings-page.tsx';
import {
  checkGeneral,
  GENERAL_NAMES,
  type GeneralValues,
  generalChanged,
  generalPatch,
  generalRefusal,
  generalValues,
  named,
  removalSentence,
  ticketsSentence,
} from '@web/general-model.ts';
import { currentProject, describeProjectError } from '@web/projects-model.ts';
import { useSession } from '@web/session.tsx';
import { PROJECTS_PATH } from '@web/settings-pages-model.ts';
import { changedByOf, notSaved, passing } from '@web/settings-save-model.ts';
import { useShell } from '@web/shell.ts';
import { Button } from '@web/ui/button.tsx';
import { Field } from '@web/ui/field.tsx';
import { Fold, foldToggle } from '@web/ui/fold.tsx';
import { Hint } from '@web/ui/hint.tsx';
import { Input } from '@web/ui/input.tsx';
import { SaveBar } from '@web/ui/save-bar.tsx';
import { Textarea } from '@web/ui/textarea.tsx';
import { Wait } from '@web/ui/wait.tsx';
import { SAID } from '@web/ui/word.tsx';
import { focusingNear } from '@web/use-page-focus.ts';
import { useQuestionAbout } from '@web/use-question-about.ts';
import { useResource } from '@web/use-resource.ts';
import { type SaveAnswer, type Saved, type SettingsForm, useSettingsForm } from '@web/use-settings-form.ts';
import { useStillHere } from '@web/use-still-here.ts';
import { Trash2 } from 'lucide-react';
import { Link, useNavigate } from 'react-router';

const savedOf = (project: ProjectView): Saved<GeneralValues> => ({
  values: generalValues(project),
  revision: project.revision,
});

function useGeneralForm({ project, reload, adopt }: LoadedProject) {
  const { api } = useSession();
  const shell = useShell();
  const save = async (
    values: GeneralValues,
    changed: readonly (keyof GeneralValues)[],
    revision: number,
  ): Promise<SaveAnswer<GeneralValues>> => {
    const result = await api.updateProject(project.key, generalPatch(values, changed, revision));
    if (result.ok) {
      shell.reloadProjects();
      adopt(result.data);
      return { status: 'saved', saved: savedOf(result.data) };
    }
    const { error } = result;
    if (error.kind === 'unauthorized') return { status: 'held' };
    if (passing(error)) return { status: 'failed', message: describeApiError(error) };
    const current = currentProject(error);
    if (current !== null) {
      void reload();
      shell.reloadProjects();
      return { status: 'stale', by: changedByOf(error), theirs: savedOf(current) };
    }
    void reload();
    shell.reloadProjects();
    return { status: 'refused', ...generalRefusal(error) };
  };
  return useSettingsForm({
    page: 'General',
    current: savedOf(project),
    names: GENERAL_NAMES,
    check: checkGeneral,
    save,
    changed: generalChanged,
  });
}

function rulesHint(typed: string, general: number): string {
  return typed.trim() === '' ? `They get the ${general} general rules.` : `They replace the ${general} general rules.`;
}

function GeneralForm({ projectKey, form }: { projectKey: string; form: SettingsForm<GeneralValues> }) {
  const { api } = useSession();
  const { resource: rules } = useResource(() => api.workRules(), 'work-rules');
  const general = rules.state === 'ready' ? rules.data.rules : null;
  const theirs = (field: keyof GeneralValues) => {
    const said = form.theirs[field];
    return said === undefined ? undefined : <span className="text-warning-ink">{said}</span>;
  };
  return (
    <form
      ref={form.ref}
      className="mt-4.5 flex flex-col gap-5.5"
      noValidate
      onSubmit={form.submit}
      data-testid="project-form"
      aria-label={`General settings of ${projectKey}`}
    >
      <Field label="Name" error={form.errors.name} hint={theirs('name')}>
        {(control) => (
          <Input
            {...control}
            value={form.values.name}
            autoComplete="off"
            readOnly={form.saving}
            data-testid="project-name-input"
            onChange={(event) => form.set({ name: event.target.value })}
          />
        )}
      </Field>
      <Field
        label="What it is"
        error={form.errors.description}
        hint={theirs('description') ?? 'AI clients and the AI agent read this first.'}
      >
        {(control) => (
          <Textarea
            {...control}
            value={form.values.description}
            readOnly={form.saving}
            data-testid="project-description"
            onChange={(event) => form.set({ description: event.target.value })}
          />
        )}
      </Field>
      <div>
        <Field
          label="Rules for AI clients"
          error={form.errors.workRules}
          hint={
            theirs('workRules') ?? (general === null ? undefined : rulesHint(form.values.workRules, general.length))
          }
        >
          {(control) => (
            <Textarea
              {...control}
              value={form.values.workRules}
              placeholder="For example: run the tests before a pull request."
              readOnly={form.saving}
              data-testid="project-work-rules"
              onChange={(event) => form.set({ workRules: event.target.value })}
            />
          )}
        </Field>
        {general === null ? null : (
          <Fold title="The general rules">
            <ul className="list-disc pl-5" data-testid="general-rules">
              {general.map((rule) => (
                <li key={rule}>{rule}</li>
              ))}
            </ul>
          </Fold>
        )}
      </div>
      <Field
        label="Labels the AI agent may set"
        error={form.errors.areaLabels}
        hint={theirs('areaLabels') ?? 'Lower case, without spaces. Commas between them.'}
      >
        {(control) => (
          <Input
            {...control}
            value={form.values.areaLabels}
            autoComplete="off"
            readOnly={form.saving}
            data-testid="project-area-labels"
            onChange={(event) => form.set({ areaLabels: event.target.value })}
          />
        )}
      </Field>
      <button type="submit" hidden />
      <SaveBar changed={form.dirty} saving={form.saving} onSave={form.save} onDiscard={form.discard} />
    </form>
  );
}

function Removal({
  project,
  reload,
  release,
}: {
  project: ProjectDetail;
  reload: () => Promise<void>;
  release: () => void;
}) {
  const { api } = useSession();
  const shell = useShell();
  const navigate = useNavigate();
  const stillHere = useStillHere();
  const question = useQuestionAbout(() => String(project.revision));
  const tickets = useResource(() => api.countProjectTickets(project.key), `removal-tickets:${project.key}`);
  const sources = useResource(() => api.errorSources(project.key), `removal-sources:${project.key}`);

  if (project.isDefault) {
    return (
      <Hint tone="warning">
        Tickets without a project come here.{' '}
        <Link to={PROJECTS_PATH} className={SAID}>
          Choose another project
        </Link>{' '}
        for them first.
      </Hint>
    );
  }
  if (tickets.resource.state === 'error' || sources.resource.state === 'error') {
    return (
      <Hint tone="warning">
        The desk could not count what is in it.{' '}
        <Button
          type="button"
          variant="text"
          onClick={focusingNear(foldToggle, () => {
            void tickets.reload();
            void sources.reload();
          })}
        >
          Try again
        </Button>
      </Hint>
    );
  }
  if (tickets.resource.state === 'loading' || sources.resource.state === 'loading') return <Wait rows={2} />;
  const held = removalSentence(tickets.resource.data, sources.resource.data.errorSources.length);
  if (held !== null) return <Hint tone="warning">{held}</Hint>;

  const remove = async (revision: number): Promise<ChangeAnswer> => {
    const here = stillHere();
    const result = await api.removeProject(project.key, revision);
    if (result.ok) {
      const stayed = here();
      if (stayed) release();
      shell.reloadProjects();
      if (stayed) void navigate(PROJECTS_PATH);
      return { status: 'done', said: `${project.name} is removed.` };
    }
    const { error } = result;
    if (error.kind === 'unauthorized') return { status: 'held' };
    if (passing(error)) return { status: 'failed', message: notSaved(describeApiError(error)), again: true };
    const current = currentProject(error);
    if (current !== null) {
      void reload();
      shell.reloadProjects();
      return {
        status: 'stale',
        by: changedByOf(error),
        mine: () => remove(current.revision),
        theirs: () => void reload(),
      };
    }
    void tickets.reload();
    void sources.reload();
    void reload();
    shell.reloadProjects();
    return { status: 'failed', message: describeProjectError(error, 'remove').message, again: false };
  };

  return (
    <div className="flex flex-col items-start gap-3">
      <p>The key {project.key} is never free again.</p>
      <Button
        type="button"
        variant="destructive"
        data-testid="project-remove"
        onClick={() =>
          question.put({
            text: `Remove ${project.name} for good?`,
            yes: { name: 'Remove it', run: () => changeAtOnce(() => remove(project.revision)) },
            no: { name: 'Keep it', main: true, escape: true, run: () => undefined },
          })
        }
      >
        <Trash2 aria-hidden />
        Remove project
      </Button>
    </div>
  );
}

function General(loaded: LoadedProject) {
  const { api } = useSession();
  const { project, stale } = loaded;
  const { resource: tickets } = useResource(() => api.countProjectTickets(project.key), `tickets:${project.key}`);
  const form = useGeneralForm(loaded);
  return (
    <SettingsPage
      name="General"
      of={project.name}
      say={named(project.name)}
      sub={tickets.state === 'ready' ? ticketsSentence(project.key, tickets.data) : null}
      warnings={[stale]}
      testId="settings-general"
    >
      <GeneralForm projectKey={project.key} form={form} />
      <Fold title="Remove this project">
        <Removal project={project} reload={loaded.reload} release={form.release} />
      </Fold>
    </SettingsPage>
  );
}

export function ProjectGeneralPage() {
  return <ProjectPage panelShowsStale>{(loaded) => <General {...loaded} />}</ProjectPage>;
}
