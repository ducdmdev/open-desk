import type { ApiError, ApiResult } from '@web/api.ts';

export type Resource<T> =
  | { state: 'loading' }
  | { state: 'error'; error: ApiError }
  | { state: 'ready'; data: T; refreshing: boolean; refreshError: ApiError | null };

export type ResourceSnapshot<T> = { key: string; resource: Resource<T> };

type ResourceController<T> = {
  run(key: string): Promise<void>;
  update(change: (data: T) => T): void;
  snapshot(): ResourceSnapshot<T>;
};

type ResourceControllerOptions<T> = {
  initialKey: string;
  load: (key: string) => Promise<ApiResult<T>>;
  onChange: (snapshot: ResourceSnapshot<T>) => void;
};

function settle<T>(previous: ResourceSnapshot<T>, key: string, result: ApiResult<T>): ResourceSnapshot<T> {
  if (result.ok) return { key, resource: { state: 'ready', data: result.data, refreshing: false, refreshError: null } };
  if (previous.key === key && previous.resource.state === 'ready') {
    return { key, resource: { ...previous.resource, refreshing: false, refreshError: result.error } };
  }
  return { key, resource: { state: 'error', error: result.error } };
}

export function createResourceController<T>(options: ResourceControllerOptions<T>): ResourceController<T> {
  let current: ResourceSnapshot<T> = { key: options.initialKey, resource: { state: 'loading' } };
  let generation = 0;

  const publish = (next: ResourceSnapshot<T>): void => {
    current = next;
    options.onChange(next);
  };

  return {
    async run(key) {
      generation += 1;
      const mine = generation;
      publish(
        current.key === key && current.resource.state === 'ready'
          ? { key, resource: { ...current.resource, refreshing: true } }
          : { key, resource: { state: 'loading' } },
      );
      const result = await options.load(key);
      if (mine !== generation) return;
      publish(settle(current, key, result));
    },
    update(change) {
      if (current.resource.state !== 'ready') return;
      generation += 1;
      publish({
        key: current.key,
        resource: { ...current.resource, data: change(current.resource.data), refreshing: false },
      });
    },
    snapshot: () => current,
  };
}
