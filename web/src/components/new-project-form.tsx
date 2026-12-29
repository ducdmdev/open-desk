import type { ProjectView } from '@web/api.ts';
import { busy, failed, settle } from '@web/bar.ts';
import { useUnsaved } from '@web/components/unsaved-guard.tsx';
import { createRefusal, NEW_PROJECT, type NewProject, newProjectRequest } from '@web/new-project-model.ts';
import { PRIVACY_PROFILES, privacyProfile } from '@web/privacy-example.ts';
import { checkProject, NEW_PROJECT_DRAFT, type ProjectFailure, reasonAt, unplacedReason } from '@web/projects-model.ts';
import { useSession } from '@web/session.tsx';
import { leftUnsaved } from '@web/settings-save-model.ts';
import { useShell } from '@web/shell.ts';
import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { DropdownMenuItem } from '@web/ui/dropdown-menu.tsx';
import { Field } from '@web/ui/field.tsx';
import { Fold } from '@web/ui/fold.tsx';
import { Hint } from '@web/ui/hint.tsx';
import { Input } from '@web/ui/input.tsx';
import { Options } from '@web/ui/options.tsx';
import { Word } from '@web/ui/word.tsx';
import { useRefusedFocus } from '@web/use-refused-focus.ts';
import { useStillHere, useStillShown } from '@web/use-still-here.ts';
import { type FormEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';

const SUGGEST_AFTER_MS = 200;

export function useNewProject({
  asDefault = false,
  replaceStart = false,
  page = 'New project',
  onCreated,
}: {
  asDefault?: boolean;
  replaceStart?: boolean;
  page?: string;
  onCreated: (project: ProjectView, stayed: boolean) => void;
}) {
  const { api } = useSession();
  const stillHere = useStillHere();
  const stillShown = useStillShown();
  const { projects, reloadProjects } = useShell();
  const [draft, setDraft] = useState(NEW_PROJECT);
  const [ownKey, setOwnKey] = useState(false);
  const [failure, setFailure] = useState<ProjectFailure | null>(null);
  const [creating, setCreating] = useState(false);
  const suggestedFor = useRef('');
  const ref = useRefusedFocus<HTMLFormElement>(failure);
  const dirty = draft.name !== '' || ownKey || draft.privacy !== NEW_PROJECT.privacy;
  const release = useUnsaved(dirty);
  const name = draft.name.trim();

  useEffect(() => {
    if (ownKey) return;
    if (name === '') {
      setDraft((now) => (now.key === '' ? now : { ...now, key: '' }));
      return;
    }
    let current = true;
    const timer = setTimeout(async () => {
      const found = await api.suggestProjectKey(name);
      if (!current || !found.ok) return;
      suggestedFor.current = name;
      setDraft((now) => ({ ...now, key: found.data ?? '' }));
    }, SUGGEST_AFTER_MS);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [api, name, ownKey]);

  const change = (patch: Partial<NewProject>) => {
    setDraft((now) => ({ ...now, ...patch }));
    setFailure(null);
  };

  const create = async (here: () => boolean, shown: () => boolean) => {
    const refuse = (refused: ProjectFailure) => {
      if (shown()) setFailure(refused);
      else failed(leftUnsaved(page, ['Project'], refused.message));
    };
    let asked = draft;
    if (!ownKey && name !== '' && (asked.key === '' || suggestedFor.current !== name)) {
      const found = await api.suggestProjectKey(name);
      if (found.ok) asked = { ...asked, key: found.data ?? '' };
      setDraft(asked);
    }
    const wrong = checkProject({ ...NEW_PROJECT_DRAFT, ...asked }, true);
    if (wrong !== null) {
      refuse(wrong);
      return;
    }
    busy('Saving');
    const result = await api.createProject(newProjectRequest(asked, asDefault, replaceStart));
    settle();
    if (!result.ok) {
      if (result.error.kind !== 'unauthorized') refuse(createRefusal(result.error, asked.key, projects ?? []));
      return;
    }
    const stayed = here();
    if (stayed) release();
    setDraft(NEW_PROJECT);
    setOwnKey(false);
    reloadProjects();
    onCreated(result.data, stayed);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (creating) return;
    const here = stillHere();
    const shown = stillShown();
    setCreating(true);
    setFailure(null);
    await create(here, shown);
    setCreating(false);
  };

  return {
    ref,
    draft,
    suggested: !ownKey,
    creating,
    failure,
    change,
    typeKey: (value: string) => {
      setOwnKey(value !== '');
      change({ key: value.toUpperCase() });
    },
    submit,
  };
}

type Form = ReturnType<typeof useNewProject>;

const LATER = 'Choose now. A later change does not clean stored text.';

function PrivacySentence({ form }: { form: Form }) {
  const { draft } = form;
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-sm font-semibold text-ink-strong">Privacy</p>
      <p data-testid="project-privacy">
        The desk hides{' '}
        <span className="inline-block max-w-full">
          <Word
            what="what the desk hides"
            items={PRIVACY_PROFILES.map((profile) => (
              <DropdownMenuItem
                key={profile.value}
                checked={draft.privacy === profile.value}
                hint={profile.line}
                onSelect={() => form.change({ privacy: profile.value })}
              >
                {profile.label}
              </DropdownMenuItem>
            ))}
          >
            {privacyProfile(draft.privacy).hidden}
          </Word>
          .
        </span>
      </p>
      <p className="text-sm text-ink-quiet">{LATER}</p>
    </div>
  );
}

function PrivacyFold({ form }: { form: Form }) {
  const chosen = privacyProfile(form.draft.privacy);
  return (
    <div data-testid="project-privacy">
      <Fold title={`Privacy: ${chosen.label}`} note={chosen.stays}>
        <Options
          label="What the desk hides in errors"
          value={form.draft.privacy}
          options={PRIVACY_PROFILES.map((profile) => ({
            value: profile.value,
            name: profile.label,
            hint: profile.line,
          }))}
          onChange={(privacy) => form.change({ privacy })}
        />
        <p className="mt-2 text-sm text-ink-quiet">{LATER}</p>
      </Fold>
    </div>
  );
}

export function NewProjectForm({
  form,
  focused = false,
  folded = false,
  cancel,
  className,
}: {
  form: Form;
  focused?: boolean;
  folded?: boolean;
  cancel?: ReactNode;
  className?: string;
}) {
  const { draft, creating, failure } = form;
  const nameField = useRef<HTMLInputElement>(null);
  const keyField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focused) nameField.current?.focus({ preventScroll: true });
  }, [focused]);
  const arrived = form.suggested ? draft.key : '';
  useLayoutEffect(() => {
    if (arrived !== '' && document.activeElement === keyField.current) keyField.current?.select();
  }, [arrived]);
  return (
    <form
      ref={form.ref}
      className={cn('flex max-w-160 flex-col gap-5.5', className)}
      noValidate
      onSubmit={(event) => void form.submit(event)}
      aria-label="New project"
      data-testid="new-project-form"
    >
      <Field label="Name" error={reasonAt(failure, 'name')}>
        {(control) => (
          <Input
            {...control}
            ref={nameField}
            value={draft.name}
            placeholder="Online shop"
            autoComplete="off"
            readOnly={creating}
            data-testid="project-name-input"
            onChange={(event) => form.change({ name: event.target.value })}
          />
        )}
      </Field>
      <Field label="Key" hint="2 to 10 capitals and digits. It can never change." error={reasonAt(failure, 'key')}>
        {(control) => (
          <Input
            {...control}
            ref={keyField}
            value={draft.key}
            placeholder="SHOP"
            autoComplete="off"
            readOnly={creating}
            maxLength={10}
            className="max-w-50 font-mono"
            data-testid="project-key"
            onChange={(event) => form.typeKey(event.target.value)}
          />
        )}
      </Field>
      {folded ? <PrivacyFold form={form} /> : <PrivacySentence form={form} />}
      {unplacedReason(failure, ['name', 'key']) === null ? null : (
        <Hint tone="danger">
          <span data-testid="project-problem">{unplacedReason(failure, ['name', 'key'])}</span>
        </Hint>
      )}
      <div className="flex flex-wrap items-center gap-4">
        <Button type="submit" loading={creating} data-testid="project-save">
          Create project
        </Button>
        {cancel}
      </div>
    </form>
  );
}
