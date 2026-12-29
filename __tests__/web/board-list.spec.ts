import { createApiClient, type FetchLike } from '@web/api.ts';
import { createBoardList } from '@web/board-list.ts';
import { describe, expect, test } from 'vitest';

const WORKFLOW = { statuses: [], transitions: [], revision: 'r1' };

function desk() {
  const paths: string[] = [];
  let now = 0;
  let fails = false;
  const fetch: FetchLike = async (path, init) => {
    paths.push(`${init.method ?? 'GET'} ${path.split('?')[0]}`);
    if (fails) return new Response('{"error":"internal"}', { status: 500 });
    const body = path.startsWith('/api/workflow') ? WORKFLOW : { tickets: [], total: 0, limit: 200, offset: 0 };
    return new Response(JSON.stringify(path.startsWith('/api/setup') ? { closed: true } : body));
  };
  const api = createApiClient({ fetch, onUnauthorized: () => undefined });
  const list = createBoardList(api, () => now, 15_000);
  const lists = () => paths.filter((path) => path === 'GET /api/tickets').length;
  return {
    api,
    list,
    lists,
    later: (ms: number) => {
      now += ms;
    },
    fail: (value: boolean) => {
      fails = value;
    },
  };
}

describe('the tickets that Today and the board share', () => {
  test('are read once for both within the time of a refresh, also while the read is on its way', async () => {
    const { list, lists, later } = desk();

    const [first, second] = await Promise.all([list.load(null), list.load(null)]);
    later(14_999);
    const third = await list.load(null);

    expect([first, second, third].map((result) => result.ok)).toEqual([true, true, true]);
    expect(lists()).toBe(1);
  });

  test('are read again after that time, for another project, and after a write', async () => {
    const { api, list, lists, later } = desk();
    await list.load(null);

    later(15_000);
    await list.load(null);
    await list.load('SHOP');
    await api.closeSetup();
    await list.load(null);

    expect(lists()).toBe(4);
  });

  test('are read again when the reader asks, and after a read that failed', async () => {
    const { list, lists, fail } = desk();
    await list.load(null);
    list.expire();
    await list.load(null);
    fail(true);
    list.expire();
    const failed = await list.load(null);
    fail(false);
    const again = await list.load(null);

    expect([failed.ok, again.ok]).toEqual([false, true]);
    expect(lists()).toBe(4);
  });
});
