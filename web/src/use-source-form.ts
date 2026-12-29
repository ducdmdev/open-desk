import type { ErrorSource, ListedErrorSource, SourceKindView } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { describeSourceError } from '@web/error-sources-model.ts';
import { useSession } from '@web/session.tsx';
import { changedByOf, passing } from '@web/settings-save-model.ts';
import {
  changedValues,
  changesSettings,
  patchOfValues,
  refusedValues,
  type SourceValues,
  valueNames,
  valuesOfSource,
} from '@web/source-form-model.ts';
import { collectorEnv, collectorSettings } from '@web/source-lines-model.ts';
import { type Saved, type SettingsForm, useSettingsForm } from '@web/use-settings-form.ts';

const CHANGE_THE_COLLECTOR = 'Saved. Change it in the collector too.';

function fileOf(values: SourceValues): string {
  return collectorEnv('', '', collectorSettings(values), '', values.services ?? '');
}

export function useSourceForm({
  projectKey,
  source,
  kind,
  onSaved,
  onStale,
}: {
  projectKey: string;
  source: ListedErrorSource;
  kind: SourceKindView | undefined;
  onSaved: (saved: ErrorSource, changed: readonly string[]) => void;
  onStale: () => void;
}): SettingsForm<SourceValues> {
  const { api } = useSession();
  const savedOf = (current: ErrorSource): Saved<SourceValues> => ({
    values: valuesOfSource(current, kind),
    revision: current.revision,
  });
  return useSettingsForm<SourceValues>({
    page: 'Error sources',
    current: savedOf(source),
    names: valueNames(kind),
    check: () => null,
    restorable: (_, changed) => (source.issues ?? []).length === 0 || !changesSettings(changed),
    changed: changedValues,
    save: async (values, changed, revision) => {
      if (kind === undefined) return { status: 'failed', message: 'This desk does not know its kind.' };
      const result = await api.updateErrorSource(
        projectKey,
        source.key,
        patchOfValues(values, changed, kind, revision),
      );
      if (result.ok) {
        onSaved(result.data, changed);
        const stale = kind.heartbeat && fileOf(valuesOfSource(source, kind)) !== fileOf(savedOf(result.data).values);
        return { status: 'saved', saved: savedOf(result.data), said: stale ? CHANGE_THE_COLLECTOR : undefined };
      }
      const { error } = result;
      if (error.kind === 'unauthorized') return { status: 'held' };
      if (passing(error)) return { status: 'failed', message: describeApiError(error) };
      if (error.kind === 'request_failed' && error.detail?.currentSource !== undefined) {
        onStale();
        return { status: 'stale', by: changedByOf(error), theirs: savedOf(error.detail.currentSource) };
      }
      if (error.kind === 'request_failed' && error.code === 'error_source_not_found') {
        onStale();
        return { status: 'failed', message: describeSourceError(error) };
      }
      return { status: 'refused', ...refusedValues(error, kind) };
    },
  });
}
