import type { ProjectDetail } from '@web/api.ts';
import { type ChangeAnswer, changeAtOnce } from '@web/change-at-once.ts';
import { RepositoryField, VersionExample } from '@web/components/environment-fields.tsx';
import { SettingsPage } from '@web/components/settings-page.tsx';
import { useUnsaved } from '@web/components/unsaved-guard.tsx';
import {
  type Goals,
  NO_APP,
  type StartValues,
  startPlaces,
  startSaid,
  USUAL,
  wrongs,
} from '@web/environments-model.ts';
import { projectSettingsPath } from '@web/settings-pages-model.ts';
import { leftUnsaved, notSaved, savedFirst } from '@web/settings-save-model.ts';
import { Button } from '@web/ui/button.tsx';
import { Field } from '@web/ui/field.tsx';
import { Fold } from '@web/ui/fold.tsx';
import { Hint } from '@web/ui/hint.tsx';
import { Input } from '@web/ui/input.tsx';
import { SAID } from '@web/ui/word.tsx';
import type { EnvironmentStore, Stored } from '@web/use-environments.ts';
import { useQuestionAbout } from '@web/use-question-about.ts';
import { useRefusedFocus } from '@web/use-refused-focus.ts';
import { useStillShown } from '@web/use-still-here.ts';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';

type Errors = Partial<Record<keyof StartValues, string>>;

export function StartEnvironments({
  project,
  goals,
  app,
  stale,
  store,
  emptied,
  onTyped,
}: {
  emptied: boolean;
  project: ProjectDetail;
  goals: Goals;
  app: boolean;
  stale: readonly (string | null)[];
  store: EnvironmentStore;
  onTyped: (typed: boolean) => void;
}) {
  const repos = project.repos.map((setting) => setting.repo);
  const [start] = useState<StartValues>(() => ({
    production: '',
    staging: '',
    dev: '',
    repo: repos[0] ?? '',
    field: 'appVersion',
  }));
  const [values, setValues] = useState(start);
  const [errors, setErrors] = useState<Errors>({});
  const [refusals, setRefusals] = useState(0);
  const [sending, setSending] = useState(false);
  const dirty = USUAL.some((entry) => values[entry.key].trim() !== '') || values.field.trim() !== start.field;
  const release = useUnsaved(dirty);
  const ref = useRefusedFocus<HTMLFormElement>(refusals === 0 ? null : refusals);
  const [openedAt] = useState(() => store.latest.current.revision);
  const [first, setFirst] = useState<string | null>(null);
  const theirs = store.latest.current.places.length > 0;
  const bar = useQuestionAbout(() => '');
  const stillShown = useStillShown();

  useEffect(() => {
    onTyped(dirty);
  }, [dirty, onTyped]);

  const set = (patch: Partial<StartValues>) => {
    setValues((current) => ({ ...current, ...patch }));
    setErrors((current) => Object.fromEntries(Object.entries(current).filter(([field]) => !(field in patch))));
  };

  const refuse = (next: Errors) => {
    setErrors(next);
    setRefusals((count) => count + 1);
  };

  const create = async (from: Stored): Promise<ChangeAnswer> => {
    const next = startPlaces(values, goals);
    const shown = stillShown();
    setSending(true);
    const sent = await store.send(next, from.places.length === 0 ? from.revision : openedAt, false);
    setSending(false);
    switch (sent.status) {
      case 'saved':
        release();
        setValues(start);
        return { status: 'done', said: startSaid(next, app) };
      case 'stale':
        setFirst(sent.by);
        if (sent.theirs.places.length > 0) return { status: 'failed', message: savedFirst(sent.by), again: false };
        return { status: 'stale', by: sent.by, mine: () => latest.current(sent.theirs), theirs: () => undefined };
      case 'refused': {
        const { field, message } = sent.refusal;
        if (field !== 'url' && field !== 'repo' && field !== 'field') {
          return { status: 'failed', message: notSaved(message), again: false };
        }
        if (!shown()) return { status: 'failed', message: leftUnsaved('Environments', [], message), again: false };
        refuse(field === 'url' ? { production: message } : { [field]: message });
        return { status: 'held' };
      }
      case 'failed':
        return { status: 'failed', message: notSaved(sent.message), again: true };
      case 'closes':
      case 'inUse':
      case 'held':
        return { status: 'held' };
      default:
        return sent satisfies never;
    }
  };

  const latest = useRef(create);
  latest.current = create;

  const takeTheirs = () => {
    bar.drop();
    release();
    setValues(start);
    setErrors({});
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (sending) return;
    const places = startPlaces(values, goals);
    const found: Errors = {};
    let other: string | null = null;
    for (const wrong of wrongs(places, repos, goals)) {
      const address = USUAL.find((entry) => entry.key === wrong.key)?.key;
      if (wrong.field === 'url' && address !== undefined) found[address] ??= wrong.text;
      else if (wrong.field === 'repo' || wrong.field === 'field') found[wrong.field] ??= wrong.text;
      else other ??= wrong.text;
    }
    if (Object.keys(found).length > 0 || other !== null) {
      refuse(found);
      return;
    }
    setSending(true);
    changeAtOnce(() => latest.current(store.latest.current), bar.offer);
  };

  return (
    <SettingsPage
      name="Environments"
      heading="Follow a fix to production"
      of={project.name}
      say={app ? 'A merged fix closes tickets here.' : NO_APP.say}
      sub={app ? undefined : NO_APP.sub}
      warnings={[...stale, theirs && dirty && !sending ? savedFirst(first) : null]}
      note={app ? 'The desk asks each address which version runs there.' : undefined}
      testId="settings-environments"
    >
      {repos.length === 0 ? (
        <Hint>
          Add{' '}
          <Link to={projectSettingsPath(project.key, 'repositories')} className={SAID}>
            a repository
          </Link>{' '}
          first.{app ? ' The desk compares its release tags.' : null}
        </Hint>
      ) : (
        <form
          ref={ref}
          className="mt-4.5 flex flex-col gap-5.5"
          noValidate
          onSubmit={submit}
          data-testid="environments-start"
          aria-label="Follow a fix to production"
        >
          {USUAL.map((entry) => (
            <Field
              key={entry.key}
              label={entry.label}
              hint={app ? (entry.hint ?? undefined) : undefined}
              error={errors[entry.key]}
            >
              {(control) => (
                <Input
                  {...control}
                  value={values[entry.key]}
                  autoFocus={emptied && entry.key === 'production'}
                  placeholder={`https://${entry.host}/version`}
                  autoComplete="off"
                  data-testid={`start-${entry.key}`}
                  onChange={(event) => set({ [entry.key]: event.target.value })}
                />
              )}
            </Field>
          ))}
          {repos.length === 1 && errors.repo === undefined ? null : (
            <RepositoryField
              value={values.repo}
              repos={repos}
              projectKey={project.key}
              error={errors.repo}
              label="Repository they run"
              onChange={(repo) => set({ repo })}
            />
          )}
          <Fold
            reveal={errors.field === undefined ? 0 : refusals}
            title="Field with the version"
            note={<VersionExample field={values.field} />}
          >
            <Field label="Field with the version" error={errors.field}>
              {(control) => (
                <Input
                  {...control}
                  value={values.field}
                  autoComplete="off"
                  className="font-mono"
                  data-testid="start-field"
                  onChange={(event) => set({ field: event.target.value })}
                />
              )}
            </Field>
          </Fold>
          <div className="flex flex-wrap items-center gap-x-4.5 gap-y-2">
            <Button type="submit" loading={sending} data-testid="environments-follow">
              Follow fixes
            </Button>
            {theirs ? (
              <Button type="button" variant="text" disabled={sending} onClick={takeTheirs}>
                Take theirs
              </Button>
            ) : null}
          </div>
        </form>
      )}
    </SettingsPage>
  );
}
