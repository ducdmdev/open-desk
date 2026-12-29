import type { ApiError, Me } from '@web/api.ts';
import { useApi } from '@web/session.tsx';
import { useResource } from '@web/use-resource.ts';
import { useState } from 'react';

type DoorSession = { asked: boolean } & (
  | { state: 'loading' }
  | { state: 'signed-out' }
  | { state: 'unanswered'; error: ApiError; retry: () => void }
  | { state: 'ready'; me: Me }
);

export function useDoorSession(): DoorSession {
  const api = useApi();
  const { resource, reload } = useResource(() => api.me(), 'door-session');
  const [asked, setAsked] = useState(false);
  if (resource.state === 'loading') return { asked, state: 'loading' };
  if (resource.state === 'ready') return { asked, state: 'ready', me: resource.data };
  if (resource.error.kind === 'unauthorized') return { asked, state: 'signed-out' };
  const retry = () => {
    setAsked(true);
    void reload();
  };
  return { asked, state: 'unanswered', error: resource.error, retry };
}
