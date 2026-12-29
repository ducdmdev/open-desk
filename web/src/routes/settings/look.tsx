import type { ApiError, Installation } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { AccentChoice } from '@web/components/accent-choice.tsx';
import { AccentSamples } from '@web/components/accent-samples.tsx';
import { SettingsFailed, SettingsPage, SettingsWait } from '@web/components/settings-page.tsx';
import { applyInstallation } from '@web/installation.ts';
import {
  checkLook,
  deskSentence,
  hexOf,
  LOOK_NAMES,
  type LookValues,
  lookChanged,
  lookRefusal,
  lookRequest,
  NAME_HINT,
  SAME_FOR_ALL,
  savedLook,
} from '@web/look-model.ts';
import { useSession } from '@web/session.tsx';
import { passing } from '@web/settings-save-model.ts';
import { DEFAULT_ACCENT } from '@web/theme/accent.ts';
import { Field } from '@web/ui/field.tsx';
import { Input } from '@web/ui/input.tsx';
import { SaveBar } from '@web/ui/save-bar.tsx';
import { useResource } from '@web/use-resource.ts';
import { type SaveAnswer, useSettingsForm } from '@web/use-settings-form.ts';
import { useEffect, useState } from 'react';

function refusedLook(error: ApiError): SaveAnswer<LookValues, string> {
  if (error.kind === 'unauthorized') return { status: 'held' };
  if (passing(error)) return { status: 'failed', message: describeApiError(error) };
  return { status: 'refused', ...lookRefusal(error) };
}

function useLookForm(saved: Installation, adopt: (next: Installation) => void) {
  const { api } = useSession();
  const save = async (
    values: LookValues,
    changed: readonly (keyof LookValues)[],
    revision: string,
  ): Promise<SaveAnswer<LookValues, string>> => {
    const latest = await api.installation();
    if (!latest.ok) return refusedLook(latest.error);
    const theirs = savedLook(latest.data);
    if (theirs.revision !== revision) {
      adopt(latest.data);
      return { status: 'stale', by: null, theirs };
    }
    const result = await api.saveInstallation(lookRequest(latest.data, values, changed));
    if (!result.ok) return refusedLook(result.error);
    adopt(result.data);
    return { status: 'saved', saved: savedLook(result.data) };
  };
  return useSettingsForm({
    page: 'Name and accent',
    current: savedLook(saved),
    names: LOOK_NAMES,
    check: checkLook,
    changed: lookChanged,
    save,
  });
}

function Look({ saved, update }: { saved: Installation; update: (change: () => Installation) => void }) {
  const adopt = (next: Installation) => {
    update(() => next);
    applyInstallation(next);
  };
  const form = useLookForm(saved, adopt);
  useEffect(() => {
    applyInstallation(saved);
  }, [saved]);
  const typed = hexOf(form.values.accent);
  const [right, setRight] = useState(typed ?? hexOf(saved.accent) ?? DEFAULT_ACCENT);
  if (typed !== null && typed !== right) setRight(typed);
  const accent = typed ?? right;
  const theirs = (field: keyof LookValues) => {
    const said = form.theirs[field];
    return said === undefined ? undefined : <span className="text-warning-ink">{said}</span>;
  };
  return (
    <SettingsPage name="Name and accent" say={deskSentence(saved.name)} sub={SAME_FOR_ALL} testId="settings-desk">
      <form
        ref={form.ref}
        className="mt-4.5 flex flex-col gap-5.5"
        noValidate
        onSubmit={form.submit}
        data-testid="installation-form"
        aria-label="Name and accent"
      >
        <Field label="Name" error={form.errors.name} hint={theirs('name') ?? NAME_HINT}>
          {(control) => (
            <Input
              {...control}
              value={form.values.name}
              autoComplete="off"
              readOnly={form.saving}
              data-testid="installation-name"
              onChange={(event) => form.set({ name: event.target.value })}
            />
          )}
        </Field>
        <AccentChoice
          value={form.values.accent}
          shown={accent}
          error={form.errors.accent}
          hint={theirs('accent')}
          saving={form.saving}
          onChange={(next) => form.set({ accent: next })}
        />
        <AccentSamples accent={accent} name={form.values.name.trim() || saved.name} />
        <button type="submit" hidden />
        <SaveBar
          changed={form.dirty}
          saving={form.saving}
          name="Save for everybody"
          onSave={form.save}
          onDiscard={form.discard}
        />
      </form>
    </SettingsPage>
  );
}

export function LookPage() {
  const { api } = useSession();
  const { resource, reload, update } = useResource(() => api.installation(), 'installation');
  if (resource.state === 'loading') return <SettingsWait testId="installation-loading" />;
  if (resource.state === 'error') {
    return (
      <SettingsFailed
        name="Name and accent"
        error={resource.error}
        onRetry={() => void reload()}
        testId="installation-error"
      />
    );
  }
  return <Look saved={resource.data} update={update} />;
}
