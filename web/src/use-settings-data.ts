import type { ApiResult } from '@web/api.ts';
import { useResource } from '@web/use-resource.ts';
import { useStale } from '@web/use-stale.ts';

export function useSettingsData<T>(load: () => Promise<ApiResult<T>>, key: string) {
  const handle = useResource(load, key);
  const { sentence } = useStale(handle.resource, key);
  return { ...handle, stale: handle.resource.state === 'ready' ? sentence : null };
}
