import type { ApiClient, ErrorSource } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { type ChangeAnswer, changeAtOnce } from '@web/change-at-once.ts';
import { describeSourceError } from '@web/error-sources-model.ts';
import { changedByOf, notSaved, passing } from '@web/settings-save-model.ts';

type Switching = {
  api: ApiClient;
  projectKey: string;
  adopt: (saved: ErrorSource) => void;
  reload: () => void;
};

export function switchSource(
  deps: Switching,
  source: { key: string; displayName: string; revision: number },
  enabled: boolean,
): void {
  const { api, projectKey, adopt, reload } = deps;
  const name = source.displayName;
  const step = async (revision: number, on: boolean, undoable: boolean): Promise<ChangeAnswer> => {
    const result = await api.updateErrorSource(projectKey, source.key, { revision, enabled: on });
    if (result.ok) {
      adopt(result.data);
      if (!undoable) return { status: 'done', said: 'Undone.' };
      const said = on ? `${name} is on again.` : `${name} is off.`;
      return { status: 'done', said, undo: () => step(result.data.revision, !on, false) };
    }
    const { error } = result;
    if (error.kind === 'unauthorized') return { status: 'held' };
    if (passing(error)) return { status: 'failed', message: notSaved(describeApiError(error)), again: true };
    reload();
    const current = error.kind === 'request_failed' ? error.detail?.currentSource : undefined;
    if (current === undefined) {
      return { status: 'failed', message: notSaved(describeSourceError(error)), again: false };
    }
    return {
      status: 'stale',
      by: changedByOf(error),
      mine: () => step(current.revision, on, undoable),
      theirs: reload,
    };
  };
  changeAtOnce(() => step(source.revision, enabled, true));
}
