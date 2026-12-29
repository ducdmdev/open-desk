import type { PrivacyProfile, ProjectView } from '@web/api.ts';
import { busy } from '@web/bar.ts';
import { describeApiError } from '@web/board-model.ts';
import { type LoadedProject, ProjectPage } from '@web/components/project-page.tsx';
import { SettingsPage } from '@web/components/settings-page.tsx';
import { keptSentence, PRIVACY_PROFILES, privacyExample, privacyProfile } from '@web/privacy-example.ts';
import { currentProject, describeProjectError } from '@web/projects-model.ts';
import { firstName } from '@web/say.ts';
import { useSession } from '@web/session.tsx';
import { changedByOf, passing } from '@web/settings-save-model.ts';
import { useShell } from '@web/shell.ts';
import { cn } from '@web/ui/cn.ts';
import { Options } from '@web/ui/options.tsx';
import { SaveBar } from '@web/ui/save-bar.tsx';
import { useQuestionAbout } from '@web/use-question-about.ts';
import { type SaveAnswer, type Saved, type SettingsForm, useSettingsForm } from '@web/use-settings-form.ts';
import { useId, useRef } from 'react';

type Values = { privacy: PrivacyProfile };

const savedOf = (project: ProjectView): Saved<Values> => ({
  values: { privacy: project.privacy },
  revision: project.revision,
});

function useConfirmation(values: () => string) {
  const question = useQuestionAbout(values);
  return (text: string, again: () => void) =>
    new Promise<boolean>((resolve) => {
      question.put({
        text,
        yes: { name: 'Hide less', run: () => resolve(true) },
        no: { name: 'Keep hiding', main: true, escape: true, run: () => resolve(false) },
        again,
      });
    });
}

function usePrivacyForm({ project, reload, adopt }: LoadedProject) {
  const { api } = useSession();
  const shell = useShell();
  const latest = useRef<SettingsForm<Values> | null>(null);
  const confirmed = useConfirmation(() => JSON.stringify([latest.current?.values.privacy, project.revision]));
  const known = useRef({ privacy: project.privacy, revision: project.revision });
  if (project.revision > known.current.revision) {
    known.current = { privacy: project.privacy, revision: project.revision };
  }
  const theirsBy = useRef<string | null>(null);

  const save = async (
    values: Values,
    _changed: readonly (keyof Values)[],
    revision: number,
  ): Promise<SaveAnswer<Values>> => {
    const question = keptSentence(known.current.privacy, values.privacy);
    if (question !== null) {
      const again = () => window.setTimeout(() => latest.current?.save(), 0);
      if (!(await confirmed(question, again))) return { status: 'held' };
      busy('Saving');
    }
    const weaken = question === null ? {} : { weakenPrivacy: true };
    const result = await api.updateProject(project.key, { revision, privacy: values.privacy, ...weaken });
    if (result.ok) {
      known.current = result.data;
      shell.reloadProjects();
      adopt(result.data);
      return { status: 'saved', saved: savedOf(result.data) };
    }
    const { error } = result;
    if (error.kind === 'unauthorized') return { status: 'held' };
    if (passing(error)) return { status: 'failed', message: describeApiError(error) };
    const current = currentProject(error);
    if (current !== null) {
      theirsBy.current = changedByOf(error);
      known.current = current;
      adopt(current);
      shell.reloadProjects();
      return { status: 'stale', by: theirsBy.current, theirs: savedOf(current) };
    }
    void reload();
    shell.reloadProjects();
    return { status: 'refused', errors: {}, problem: describeProjectError(error, 'save').message };
  };

  const form = useSettingsForm<Values>({
    page: 'Privacy',
    current: savedOf(project),
    names: { privacy: 'Privacy' },
    check: () => null,
    save,
  });
  latest.current = form;
  return { form, theirsBy };
}

const MARKS = {
  hidden: 'bg-accent-tint font-semibold text-accent-ink',
  readable: 'bg-warning-tint text-warning-ink',
};

const MARK = 'rounded-mark box-decoration-clone px-1.25 py-0.5';

function Example({ profile }: { profile: PrivacyProfile }) {
  const id = useId();
  const pieces = privacyExample(profile);
  const readable = pieces.some((piece) => piece.mark === 'readable');
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2.5">
      <h3 id={id} className="text-lg font-bold text-ink-strong">
        An error as the desk stores it
      </h3>
      <p
        className="rounded-control bg-surface-sunken px-4.5 py-3.25 font-mono text-sm leading-8 wrap-anywhere"
        data-testid="privacy-example"
      >
        {pieces.map((piece) =>
          piece.mark === null ? (
            piece.text
          ) : (
            <mark key={piece.text} data-mark={piece.mark} className={cn(MARK, MARKS[piece.mark])}>
              {piece.text}
              <span className="sr-only">{piece.mark === 'hidden' ? ' (hidden)' : ' (still readable)'}</span>
            </mark>
          ),
        )}
      </p>
      <p aria-hidden className="flex gap-2 text-sm" data-testid="privacy-legend">
        <span className={cn(MARK, MARKS.hidden)}>hidden</span>
        {readable ? <span className={cn(MARK, MARKS.readable)}>still readable</span> : null}
      </p>
    </section>
  );
}

function Consequences({ profile }: { profile: PrivacyProfile }) {
  const { typed, files, agent } = privacyProfile(profile);
  const rows = [
    ['What people write', typed],
    ...(files === null ? [] : [['Files', files]]),
    ['AI agent', agent],
    ['AI clients', 'Read the error as stored.'],
    ['Older errors', 'What is stored already stays as it is.'],
  ];
  return (
    <dl
      className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-1.75 max-sm:grid-cols-1 max-sm:gap-y-0"
      data-testid="privacy-consequences"
    >
      {rows.map(([term, said]) => (
        <div key={term} className="contents">
          <dt className="text-ink-quiet max-sm:mt-2">{term}</dt>
          <dd>{said}</dd>
        </div>
      ))}
    </dl>
  );
}

function Privacy(loaded: LoadedProject) {
  const { project, stale } = loaded;
  const { form, theirsBy } = usePrivacyForm(loaded);
  const saved = privacyProfile(project.privacy);
  const by = theirsBy.current === null ? 'Somebody else' : firstName(theirsBy.current);
  return (
    <SettingsPage
      name="Privacy"
      of={project.name}
      say={`The desk hides ${saved.hidden}.`}
      sub={saved.stays}
      warnings={[stale]}
      testId="settings-privacy"
    >
      <form
        ref={form.ref}
        className="mt-4 flex flex-col gap-6"
        noValidate
        onSubmit={form.submit}
        data-testid="privacy-form"
        aria-label={`Privacy of ${project.key}`}
      >
        <div>
          <Options
            label="What the desk hides"
            value={form.values.privacy}
            disabled={form.saving}
            options={PRIVACY_PROFILES.map((profile) => ({
              value: profile.value,
              name: profile.label,
              hint: profile.line,
            }))}
            onChange={(privacy) => form.set({ privacy })}
          />
          {form.theirs.privacy === undefined ? null : (
            <p className="mt-1.5 text-sm text-warning-ink" data-testid="privacy-theirs">
              {`${by} chose ${saved.label}.`}
            </p>
          )}
        </div>
        <Example profile={form.values.privacy} />
        <Consequences profile={form.values.privacy} />
        <button type="submit" hidden />
        <SaveBar changed={form.dirty} saving={form.saving} onSave={form.save} onDiscard={form.discard} />
      </form>
    </SettingsPage>
  );
}

export function ProjectPrivacyPage() {
  return <ProjectPage panelShowsStale>{(loaded) => <Privacy {...loaded} />}</ProjectPage>;
}
