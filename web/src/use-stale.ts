import type { ApiError } from '@web/api.ts';
import { nowIso } from '@web/format.ts';
import type { Resource } from '@web/resource-controller.ts';
import { staleSentence } from '@web/settings-save-model.ts';
import { useEffect, useState } from 'react';

export type Stale = { sentence: string | null; loadedAt: string | null };

type Missed = { scope: string; loadedAt: string | null; error: ApiError | null };

function settled(before: Missed, resource: Resource<unknown>): Missed {
  if (resource.state === 'error') return { ...before, error: resource.error };
  if (resource.state !== 'ready' || resource.refreshing) return before;
  const error = resource.refreshError;
  return { ...before, error, loadedAt: error === null ? nowIso() : before.loadedAt };
}

export function useStale(resource: Resource<unknown>, scope = '', keptAt: string | null = null): Stale {
  const [held, setHeld] = useState<Missed>(() => ({ scope, loadedAt: keptAt, error: null }));
  if (held.scope !== scope) setHeld({ scope, loadedAt: null, error: null });

  useEffect(() => {
    setHeld((before) => settled(before, resource));
  }, [resource]);

  const { error, loadedAt } = held.scope === scope ? held : { error: null, loadedAt: null };
  const sentence = error === null || loadedAt === null ? null : staleSentence(error, loadedAt, nowIso());
  return { sentence, loadedAt };
}
