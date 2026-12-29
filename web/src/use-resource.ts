import type { ApiResult } from '@web/api.ts';
import { createResourceController, type Resource, type ResourceSnapshot } from '@web/resource-controller.ts';
import { useSessionBack } from '@web/use-session-back.ts';
import { useCallback, useEffect, useRef, useState } from 'react';

export type ResourceHandle<T> = {
  resource: Resource<T>;
  reload: () => Promise<void>;
  update: (change: (current: T) => T) => void;
};

export function useResource<T>(load: () => Promise<ApiResult<T>>, key: string): ResourceHandle<T> {
  const loadRef = useRef(load);
  loadRef.current = load;
  const [snapshot, setSnapshot] = useState<ResourceSnapshot<T>>({ key, resource: { state: 'loading' } });
  const [controller] = useState(() =>
    createResourceController<T>({ initialKey: key, load: () => loadRef.current(), onChange: setSnapshot }),
  );

  useEffect(() => {
    void controller.run(key);
  }, [controller, key]);

  const reload = useCallback(() => controller.run(key), [controller, key]);
  const update = useCallback((change: (current: T) => T) => controller.update(change), [controller]);

  const resource: Resource<T> = snapshot.key === key ? snapshot.resource : { state: 'loading' };
  useSessionBack(() => {
    if (lostToSignOut(resource)) void reload();
  });
  return { resource, reload, update };
}

function lostToSignOut(resource: Resource<unknown>): boolean {
  if (resource.state === 'error') return resource.error.kind === 'unauthorized';
  return resource.state === 'ready' && resource.refreshError?.kind === 'unauthorized';
}
