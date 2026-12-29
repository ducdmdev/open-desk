import type { ApiClient, ApiResult, BoardSearchQuery, Ticket, TicketList } from '@web/api.ts';
import { searchBoardWords } from '@web/ticket-search.ts';
import { describe, expect, test } from 'vitest';

const row = (number: number): Ticket => ({
  id: `t-${number}`,
  key: `SHOP-${number}`,
  number,
  title: `title ${number}`,
  status: { key: 'backlog', name: 'Backlog', category: 'open', color: '#64748b' },
  project: { key: 'SHOP', name: 'Storefront' },
  assignees: [],
  environments: [],
  labels: [],
  githubLabels: [],
  source: 'desk',
  createdAt: '2026-11-13T08:00:00.000Z',
  createdBy: 'user:u1',
});

function fakeDesk(total: number, coverages: TicketList['githubBodySearch'][] = [], failAt: number | null = null) {
  const asked: BoardSearchQuery[] = [];
  const all = Array.from({ length: total }, (_, index) => row(index + 1));
  const api: Pick<ApiClient, 'searchBoard'> = {
    searchBoard: async (query): Promise<ApiResult<TicketList>> => {
      asked.push(query);
      if (failAt === asked.length) return { ok: false, error: { kind: 'network' } };
      const tickets = all.slice(query.offset, query.offset + 200);
      const githubBodySearch = coverages[asked.length - 1] ?? 'complete';
      return { ok: true, data: { tickets, total, limit: 200, offset: query.offset, githubBodySearch } };
    },
  };
  return { api, asked };
}

const words = (text: string, project: string | null = null, bodies = true) => ({ words: text, project, bodies });

describe('the search for words on the server', () => {
  test.concurrent('asks for the words and the project alone, and reads every page', async () => {
    const desk = fakeDesk(450);

    const found = await searchBoardWords(desk.api, words('cache', 'SHOP'));

    expect(found.ok && [found.data.tickets.length, found.data.total, found.data.coverage]).toEqual([
      450,
      450,
      'complete',
    ]);
    expect(desk.asked.map((query) => query.offset)).toEqual([0, 200, 400]);
    expect(desk.asked[0]).toEqual({
      text: 'cache',
      project: 'SHOP',
      source: null,
      assignee: null,
      createdBy: null,
      label: null,
      severity: null,
      priority: null,
      environment: null,
      muted: false,
      offset: 0,
    });
  });

  test.concurrent('stops at the tickets the board can hold', async () => {
    const desk = fakeDesk(2500);

    const found = await searchBoardWords(desk.api, words('a'));

    expect(found.ok && [found.data.tickets.length, found.data.total]).toEqual([2000, 2500]);
    expect(desk.asked).toHaveLength(10);
  });

  test.concurrent('says that GitHub was not searched whole when any page says so', async () => {
    const found = await searchBoardWords(fakeDesk(450, ['complete', 'rate_limited', 'complete']).api, words('a'));

    expect(found.ok && found.data.coverage).toBe('rate_limited');
  });

  test.concurrent('leaves the GitHub issues out when asked to, and stops once the words have changed', async () => {
    const desk = fakeDesk(450);
    let still = true;

    const found = await searchBoardWords(desk.api, words('cache', null, false), () => {
      const current = still;
      still = false;
      return current;
    });

    expect(desk.asked.map((query) => [query.offset, query.bodies])).toEqual([
      [0, false],
      [200, false],
    ]);
    expect(found.ok && found.data.tickets.length).toBe(400);
  });

  test.concurrent('fails as a whole when a page cannot be read', async () => {
    const found = await searchBoardWords(fakeDesk(450, [], 2).api, words('a'));

    expect(found).toEqual({ ok: false, error: { kind: 'network' } });
  });
});
