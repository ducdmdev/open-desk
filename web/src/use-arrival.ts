import type { SourceStatus } from '@web/api.ts';
import { useSession } from '@web/session.tsx';
import { useAutoRefresh } from '@web/use-auto-refresh.ts';
import { useResource } from '@web/use-resource.ts';
import { useState } from 'react';

const POLL_MS = 2_000;

export function useArrival(projectKey: string, sourceKey: string, watch: boolean): SourceStatus['firstTicket'] {
  const { api } = useSession();
  const { resource, reload } = useResource(
    () => api.errorSourceStatus(projectKey, sourceKey),
    `arrival:${projectKey}:${sourceKey}`,
  );
  const [waited, setWaited] = useState(false);
  const ticket = resource.state === 'ready' ? resource.data.firstTicket : null;
  if (resource.state === 'ready' && ticket === null && !waited) setWaited(true);
  useAutoRefresh({ reload, paused: !watch || ticket !== null, intervalMs: POLL_MS });
  return waited ? ticket : null;
}
