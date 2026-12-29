import '@web/styles.css';
import { createApiClient } from '@web/api.ts';
import { createDeskRouter } from '@web/app.tsx';
import { InstallationGate } from '@web/components/installation-gate.tsx';
import { createPresence } from '@web/presence.ts';
import { watchPresence } from '@web/presence-watch.ts';
import { ApiContext, SessionWatchContext } from '@web/session.tsx';
import { createSessionWatch } from '@web/session-watch.ts';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router/dom';

const container = document.getElementById('root');
if (container === null) throw new Error('missing #root');

const router = createDeskRouter();
const sessionWatch = createSessionWatch();
const presence = createPresence(() => performance.now());
watchPresence(presence, window);
const api = createApiClient({
  fetch: (path, init) => window.fetch(path, init),
  onUnauthorized: sessionWatch.lost,
  onWarning: (message) => console.warn(message),
  away: presence.away,
});

createRoot(container).render(
  <StrictMode>
    <ApiContext.Provider value={api}>
      <SessionWatchContext.Provider value={sessionWatch}>
        <InstallationGate>
          <RouterProvider router={router} />
        </InstallationGate>
      </SessionWatchContext.Provider>
    </ApiContext.Provider>
  </StrictMode>,
);
