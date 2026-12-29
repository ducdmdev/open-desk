import { createApiClient, type FetchLike } from '@web/api.ts';
import { DESK_ROUTES } from '@web/app.tsx';
import { InstallationGate } from '@web/components/installation-gate.tsx';
import { ApiContext } from '@web/session.tsx';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { render } from 'vitest-browser-react';
import desk from './fixtures/desk.json';

type Answers = Record<string, { status: number; body: unknown }>;

export const RECORDED = desk;

function recorded(answers: Answers): FetchLike {
  return async (path) => {
    const answer = answers[path] ?? { status: 404, body: { error: 'not_found' } };
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { 'content-type': 'application/json' },
    });
  };
}

export async function openDesk(path: string, answers: Answers = desk.signedIn): Promise<void> {
  const api = createApiClient({ fetch: recorded(answers), onUnauthorized: () => undefined });
  const router = createMemoryRouter(DESK_ROUTES, { initialEntries: [path] });
  await render(
    <ApiContext.Provider value={api}>
      <InstallationGate>
        <RouterProvider router={router} />
      </InstallationGate>
    </ApiContext.Provider>,
  );
}
