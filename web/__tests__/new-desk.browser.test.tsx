import { beforeEach, describe, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { openPages, ticketOf, workflowOf } from './pages-desk.tsx';
import { NOTHING_SET_UP, openSettings, projectView, type SettingsState } from './settings-desk.tsx';

const testId = (id: string) => page.getByTestId(id);
const link = (name: string) => page.getByRole('link', { name });

const BASE = workflowOf([
  ['backlog', 'Backlog'],
  ['closed', 'Closed'],
  ['archived', 'Archived'],
]);

const WITH_ARCHIVE = {
  ...BASE,
  statuses: BASE.statuses.map((status) => ({
    ...status,
    category: status.key === 'backlog' ? 'open' : 'done',
    boardVisibility: status.key === 'archived' ? 'archive' : 'column',
  })),
  transitions: [{ id: 'closed-archived', from: 'closed', to: 'archived', name: 'Archive' }],
};

const CLOSED_TICKETS = [ticketOf(1, 'closed', 'Shipped last month'), ticketOf(2, 'backlog', 'Next thing')];

const SHOP_WITH_A_REPOSITORY = projectView('SHOP', 'Online shop', {
  isDefault: true,
  repos: [{ repo: 'acme/shop', issues: 'all' }],
});

function afterTheFirstError(
  have: Omit<SettingsState['setup']['have'], 'tickets'>,
  aiClientUsed = false,
): Partial<SettingsState> {
  return {
    projects: [SHOP_WITH_A_REPOSITORY],
    setup: {
      ...NOTHING_SET_UP,
      project: { key: 'SHOP', name: 'Online shop' },
      source: { project: 'SHOP', key: 'shop-web', kind: 'http' },
      firstTicket: { key: 'SHOP-1', title: 'checkout: TypeError in sumCart', project: 'SHOP' },
      aiClientUsed,
      have: { ...have, tickets: true },
    },
  };
}

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

describe('GitHub links a person does not see', () => {
  test('are counted on the ticket with the reason, never shown as none', async () => {
    await openPages('/tickets/DESK-1', {
      tickets: [
        ticketOf(1, 'in-review', 'Totals are wrong', {
          hiddenLinks: { count: 2, why: 'your account does not see GitHub links. Ask an admin of this desk.' },
        }),
      ],
    });

    await expect.element(testId('links-hidden')).toHaveTextContent('2 GitHub links are hidden from you. An admin can');
    await settled();
    expect(sideways()).toEqual([]);
    await inBothModes();
  });

  test('a single one is said in the singular', async () => {
    await openPages('/tickets/DESK-1', {
      tickets: [ticketOf(1, 'in-review', 'Totals are wrong', { hiddenLinks: { count: 1, why: 'ask an admin.' } })],
    });

    await expect.element(testId('links-hidden')).toHaveTextContent('1 GitHub link is hidden from you. An admin can');
  });

  test('a ticket without any says nothing about links', async () => {
    await openPages('/tickets/DESK-1', { tickets: [ticketOf(1, 'in-review', 'Totals are wrong')] });

    await expect.element(testId('story-now')).toBeVisible();
    expect(testId('links-hidden').query()).toBeNull();
    expect(page.getByRole('button', { name: /more links?$/ }).query()).toBeNull();
  });
});

describe('a finished ticket', () => {
  test('is put away through its Move, into the archive', async () => {
    await openPages('/board', { tickets: CLOSED_TICKETS, workflow: WITH_ARCHIVE });

    await expect.element(testId('move-menu-DESK-1')).toBeInTheDocument();
    await page.elementLocator(testId('move-menu-DESK-1').element().closest('li') ?? document.body).hover();
    await testId('move-menu-DESK-1').click();

    await expect.element(page.getByRole('menuitem', { name: 'Archived' })).toBeVisible();
  });

  test('has no Move where no move is allowed', async () => {
    await openPages('/board', {
      tickets: CLOSED_TICKETS,
      workflow: { ...WITH_ARCHIVE, transitions: [] },
      role: 'member',
    });

    await expect.element(testId('ticket-card').first()).toBeVisible();
    expect(testId('move-menu-DESK-1').query()).toBeNull();
  });
});

describe('what is still to add after the first error', () => {
  test('offers only what is missing, the own AI client also where somebody else has one', async () => {
    await openSettings('/today', afterTheFirstError({ repositories: ['SHOP'], people: true, aiClient: true }));

    await expect.element(link('Connect it')).toHaveAttribute('href', '/connect');
    expect(link('Add repository').query()).toBeNull();
    expect(link('Invite person').query()).toBeNull();
  });

  test('offers repositories to a project without one and people to a desk of one', async () => {
    await openSettings('/today', afterTheFirstError({ repositories: [], people: false, aiClient: true }, true));

    await expect.element(link('Add repository')).toHaveAttribute('href', '/settings/projects/SHOP/repositories');
    await expect.element(link('Invite person')).toHaveAttribute('href', '/settings/people');
    expect(link('Connect it').query()).toBeNull();
  });

  test('is not there when nothing is missing', async () => {
    const desk = await openSettings(
      '/today',
      afterTheFirstError({ repositories: ['SHOP'], people: true, aiClient: true }, true),
    );

    await expect.poll(() => desk.calls.some((call) => call.path === '/api/setup')).toBe(true);
    await settled();
    expect(testId('next-steps').query()).toBeNull();
  });
});
