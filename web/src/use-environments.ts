import type { ClosingTickets, ProjectEnvironments } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import {
  type EnvironmentRefusal,
  environmentRefusal,
  type Goals,
  inputOf,
  type Place,
  placesOf,
} from '@web/environments-model.ts';
import { useSession } from '@web/session.tsx';
import { changedByOf, passing } from '@web/settings-save-model.ts';
import { useShell } from '@web/shell.ts';
import { useRef } from 'react';

export type Stored = { places: Place[]; revision: number };

export type Sent =
  | { status: 'saved'; stored: Stored }
  | { status: 'closes'; closing: ClosingTickets }
  | { status: 'stale'; by: string | null; theirs: Stored }
  | { status: 'inUse'; held: ClosingTickets | undefined }
  | { status: 'refused'; refusal: EnvironmentRefusal }
  | { status: 'failed'; message: string }
  | { status: 'held' };

const storedOf = ({ environments, revision }: ProjectEnvironments): Stored => ({
  places: placesOf(environments),
  revision,
});

export function useEnvironmentStore({
  projectKey,
  data,
  goals,
  adopt,
  reload,
}: {
  projectKey: string;
  data: ProjectEnvironments;
  goals: Goals;
  adopt: (saved: ProjectEnvironments) => void;
  reload: () => void;
}) {
  const { api } = useSession();
  const shell = useShell();
  const latest = useRef(storedOf(data));
  if (data.revision >= latest.current.revision) latest.current = storedOf(data);

  const take = (read: ProjectEnvironments): Stored => {
    latest.current = storedOf(read);
    adopt(read);
    return latest.current;
  };

  const send = async (places: readonly Place[], revision: number, closeTickets: boolean): Promise<Sent> => {
    const environments = places.map(inputOf);
    const result = await api.putProjectEnvironments(projectKey, { revision, environments, closeTickets });
    if (result.ok) {
      const stored = take(result.data);
      reload();
      shell.reloadProjects();
      return { status: 'saved', stored };
    }
    const { error } = result;
    if (error.kind === 'unauthorized') return { status: 'held' };
    if (passing(error)) return { status: 'failed', message: describeApiError(error) };
    const closing = error.kind === 'request_failed' ? error.detail?.closing : undefined;
    if (closing !== undefined) return { status: 'closes', closing };
    if (error.kind === 'request_failed' && error.code === 'environment_in_use') {
      return { status: 'inUse', held: error.detail?.held };
    }
    reload();
    shell.reloadProjects();
    if (error.kind === 'request_failed' && error.code === 'project_changed') {
      const read = await api.projectEnvironments(projectKey);
      if (read.ok) return { status: 'stale', by: changedByOf(error), theirs: take(read.data) };
    }
    return { status: 'refused', refusal: environmentRefusal(error, goals.closed) };
  };

  return { latest, send };
}

export type EnvironmentStore = ReturnType<typeof useEnvironmentStore>;
