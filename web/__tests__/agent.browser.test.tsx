import '@web/styles.css';
import { createApiClient, type FetchLike, type Me, type ProjectView, type Ticket, type Workflow } from '@web/api.ts';
import { AnswerBar } from '@web/components/answer-bar.tsx';
import { TicketRoute } from '@web/routes/ticket.tsx';
import { ApiContext, SessionContext } from '@web/session.tsx';
import { ShellContext } from '@web/shell.ts';
import { createMemoryRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-react';
import { PAGE_ALONE } from './standalone.ts';

const AT = '2026-11-13T08:00:00.000Z';

const testId = (id: string) => page.getByTestId(id);

beforeEach(async () => {
  await page.viewport(1440, 900);
});

const ME: Me = {
  id: 'u-alice',
  handle: 'alice',
  role: 'admin',
  disabled: false,
  createdAt: AT,
  via: 'session',
  expiresAt: AT,
};

const SHOP: ProjectView = {
  key: 'SHOP',
  name: 'Online shop',
  description: 'The web shop.',
  isDefault: true,
  repos: [],
  areaLabels: ['cart'],
  issueLabels: [],
  workRules: null,
  privacy: 'standard',
  agentEnabled: true,
  agentDailyUsdCap: null,
  revision: 1,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const WORKFLOW: Workflow = {
  statuses: [
    {
      id: 's-new',
      key: 'new',
      name: 'New',
      position: 0,
      category: 'open',
      color: '#64748b',
      isInitial: true,
      isTerminal: false,
    },
  ],
  transitions: [],
  revision: 'rev-1',
};

const TICKET: Ticket = {
  id: 't-7',
  key: 'SHOP-7',
  number: 7,
  title: 'cart.save: write failed',
  status: { key: 'new', name: 'New', category: 'open', color: '#64748b' },
  assignees: [],
  environments: ['production'],
  labels: [],
  source: 'error',
  githubLabels: [],
  project: { key: 'SHOP', name: 'Online shop' },
  createdAt: AT,
  createdBy: 'system:ingest',
};

async function openTicket(lastProblem: string): Promise<void> {
  const fetch: FetchLike = async (path) => {
    const { pathname } = new URL(path, 'http://desk.invalid');
    if (pathname === '/api/workflow') return json(WORKFLOW);
    if (pathname === '/api/projects') return json({ projects: [SHOP] });
    if (pathname === '/api/tickets/SHOP-7') {
      const lastRun = { end: 'project_cap', code: 'project_cap', at: AT };
      const analysisControl = { running: false, cannotStart: null, lastProblem, lastRun };
      return json({ ticket: { ...TICKET, comments: [], history: [], links: [] }, analysisControl });
    }
    if (pathname === '/api/tickets/SHOP-7/history') return json({ history: [] });
    if (pathname === '/api/tickets/SHOP-7/lifecycle') {
      return json({ lifecycle: { configured: false, fixes: [], environments: [] } });
    }
    if (pathname === '/api/tickets/SHOP-7/attachments') {
      const limits = { maxBytes: 1, perTicket: 1 };
      return json({ attachments: [], limits, confirmationRequired: false });
    }
    return json({ error: 'not_found' }, 404);
  };
  const api = createApiClient({ fetch, onUnauthorized: () => undefined });
  const router = createMemoryRouter([{ path: '/tickets/:key', element: <TicketRoute /> }], {
    initialEntries: ['/tickets/SHOP-7'],
  });
  await render(
    <ApiContext.Provider value={api}>
      <SessionContext.Provider value={{ api, me: ME, signOut: async () => undefined }}>
        <ShellContext.Provider value={PAGE_ALONE}>
          <div className="p-6">
            <RouterProvider router={router} />
          </div>
          <AnswerBar />
        </ShellContext.Provider>
      </SessionContext.Provider>
    </ApiContext.Provider>,
  );
}

describe('Ticket without an analysis', () => {
  test('says why the last run was skipped in the story, and asks only what is so now', async () => {
    await openTicket('the project’s daily limit stopped the run.');

    await expect.element(page.getByText("The AI agent skipped it. This project's limit was used up.")).toBeVisible();
    await testId('ticket-menu').click();
    await page.getByRole('menuitem', { name: 'Ask the AI agent', exact: true }).click();

    await expect.element(page.getByRole('alertdialog')).toHaveTextContent("A run costs money and uses today's limit.");
    expect(page.getByRole('alertdialog').element().textContent).not.toContain('was skipped');
  });
});
