import '@web/styles.css';
import { createApiClient, type FetchLike } from '@web/api.ts';
import { DESK_ROUTES } from '@web/app.tsx';
import { InstallationGate } from '@web/components/installation-gate.tsx';
import { LeaveContext } from '@web/leave.ts';
import { ApiContext } from '@web/session.tsx';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { render } from 'vitest-browser-react';

const AT = '2026-12-13T12:00:00.000Z';

export type Answer = { status: number; body: unknown } | 'offline';

type Call = { method: string; path: string; body: unknown };

type DoorDesk = {
  calls: Call[];
  left: string[];
  answers: Map<string, Answer | Promise<Answer>>;
  path: () => string;
};

export const ALICE = {
  id: 'u-alice',
  handle: 'alice',
  displayName: 'Alice Novak',
  role: 'admin',
  disabled: false,
  createdAt: AT,
  via: 'session',
  expiresAt: AT,
};

export const INSTALLATION = { name: 'open-desk', accent: '#0b7285', signIn: 'organization-or-invitation' };

export const ok = (body: unknown): Answer => ({ status: 200, body });

export const failing = (status: number, error: string): Answer => ({ status, body: { error } });

export async function openDoor(
  path: string,
  answers: Record<string, Answer | Promise<Answer>> = {},
): Promise<DoorDesk> {
  const desk: DoorDesk = {
    calls: [],
    left: [],
    answers: new Map(
      Object.entries({ 'GET /api/installation': ok(INSTALLATION), 'GET /api/me': ok(ALICE), ...answers }),
    ),
    path: () => `${router.state.location.pathname}${router.state.location.search}`,
  };
  const fetch: FetchLike = async (target, init) => {
    const url = new URL(target, 'http://desk.invalid');
    const method = init.method ?? 'GET';
    const body: unknown = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    desk.calls.push({ method, path: url.pathname, body });
    const answer = await (desk.answers.get(`${method} ${url.pathname}`) ?? failing(404, 'not_found'));
    if (answer === 'offline') throw new TypeError('offline');
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { 'content-type': 'application/json' },
    });
  };
  const api = createApiClient({ fetch, onUnauthorized: () => undefined });
  const router = createMemoryRouter(DESK_ROUTES, { initialEntries: [path] });
  await render(
    <LeaveContext.Provider value={(url) => desk.left.push(url)}>
      <ApiContext.Provider value={api}>
        <InstallationGate>
          <RouterProvider router={router} />
        </InstallationGate>
      </ApiContext.Provider>
    </LeaveContext.Provider>,
  );
  return desk;
}
