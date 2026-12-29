import type { OverviewProject, Ticket } from '@web/api.ts';
import { breakableParts, cardFacts } from '@web/card-model.ts';
import { createViewMemory, forgetFor, neighbours } from '@web/view-memory.ts';
import { describe, expect, test } from 'vitest';

const ENVIRONMENTS: OverviewProject['environments'] = [
  { key: 'dev', name: 'Dev', closing: false, enabled: true },
  { key: 'production', name: 'Production', closing: true, enabled: true },
];

type CardTicket = Parameters<typeof cardFacts>[0];

function ticket(fields: Partial<CardTicket> = {}): CardTicket {
  return {
    key: 'SHOP-12',
    project: { key: 'SHOP', name: 'Storefront' },
    title: 'GET /checkout: CartError',
    headline: 'The basket could not be read',
    environments: ['dev'],
    occurrences: { count: 140, firstSeenAt: '2026-11-20T00:00:00Z', lastSeenAt: '2026-11-25T00:00:00Z' },
    errorsDay: { now: 138, before: 2 },
    ...fields,
  } satisfies Partial<Ticket>;
}

describe('what a card says', () => {
  test('its headline, where alone it happens and the errors of 24 hours', () => {
    expect(cardFacts(ticket(), ENVIRONMENTS)).toEqual({
      headline: 'The basket could not be read',
      project: null,
      only: 'Only on Dev',
      today: 138,
    });
  });

  test('the title where there is no headline, and no count without errors', () => {
    const typed = cardFacts(ticket({ headline: null, occurrences: null, errorsDay: null }), ENVIRONMENTS);

    expect(typed).toEqual({ headline: 'GET /checkout: CartError', project: null, only: null, today: 0 });
  });

  test('the project only where the key belongs to another one', () => {
    const moved = cardFacts(ticket({ project: { key: 'KIOSK', name: 'Store kiosk' } }), ENVIRONMENTS);

    expect(moved.project).toBe('Store kiosk');
    expect(cardFacts(ticket({ key: 'SHOPX-1' }), ENVIRONMENTS).project).toBe('Storefront');
  });

  test('a long code may break after its separators and nowhere else', () => {
    expect(breakableParts('ROLES-DEACTIVATE_CONFLICT_IN-USE').map((part) => part.text)).toEqual([
      'ROLES-',
      'DEACTIVATE_',
      'CONFLICT_',
      'IN-',
      'USE',
    ]);
    expect(breakableParts('checkout').map((part) => part.text)).toEqual(['checkout']);
  });
});

describe('the list a ticket was opened from', () => {
  test('names the ticket before and after', () => {
    expect(neighbours(['A-1', 'A-2', 'A-3'], 'A-2')).toEqual({ previous: 'A-1', next: 'A-3', position: 2, total: 3 });
    expect(neighbours(['A-1'], 'A-1')).toEqual({ previous: null, next: null, position: 1, total: 1 });
    expect(neighbours(['A-1'], 'A-9')).toBeNull();
  });

  test('is kept on a ticket and forgotten on another page', () => {
    const memory = createViewMemory();
    memory.trail = { back: '/board', keys: ['A-1'] };
    forgetFor(memory, '/tickets/A-1');
    expect(memory.trail).not.toBeNull();
    forgetFor(memory, '/settings');
    expect(memory.trail).toBeNull();
  });

  test('keeps the board as it was left over a ticket and forgets it elsewhere', () => {
    const memory = createViewMemory();
    const kept = { held: null, limits: { '/board?project=all ready': 50 }, scroll: null };
    memory.board = kept;
    forgetFor(memory, '/tickets/A-1');
    forgetFor(memory, '/board');
    expect(memory.board).toEqual(kept);
    forgetFor(memory, '/today');
    expect(memory.board).toBeNull();
  });

  test('keeps the place of Today over a ticket and forgets it elsewhere', () => {
    const memory = createViewMemory();
    const kept = { places: {}, limits: { '/today': 26 }, held: null, news: null, allProjects: false };
    memory.today = kept;
    memory.trail = { back: '/today?show=you', keys: ['A-1'] };
    forgetFor(memory, '/tickets/A-1');
    forgetFor(memory, '/today');
    expect([memory.today, memory.trail]).toEqual([kept, { back: '/today?show=you', keys: ['A-1'] }]);
    forgetFor(memory, '/board');
    expect(memory.today).toBeNull();
  });
});
