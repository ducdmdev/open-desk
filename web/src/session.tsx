import type { ApiClient, Me } from '@web/api.ts';
import type { SessionWatch } from '@web/session-watch.ts';
import { createContext, useContext } from 'react';

export type Session = { api: ApiClient; me: Me; signOut: () => Promise<void> };

export const ApiContext = createContext<ApiClient | null>(null);
export const SessionContext = createContext<Session | null>(null);
export const SessionWatchContext = createContext<SessionWatch | null>(null);

export function useApi(): ApiClient {
  const api = useContext(ApiContext);
  if (api === null) throw new Error('useApi outside ApiContext');
  return api;
}

export function useSession(): Session {
  const session = useContext(SessionContext);
  if (session === null) throw new Error('useSession outside SessionContext');
  return session;
}
