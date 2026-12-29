import type { ActivityFeed, ApiResult } from '@web/api.ts';
import { useBoardList } from '@web/board-list-context.ts';
import { nowIso } from '@web/format.ts';
import { useSession } from '@web/session.tsx';
import { loadToday } from '@web/today-board.ts';
import { type Span, spanSince } from '@web/today-model.ts';
import { useResource } from '@web/use-resource.ts';
import type { OlderPages } from '@web/view-memory.ts';
import { useState } from 'react';
import { Temporal } from 'temporal-polyfill';

export function useTodayData(project: string | null) {
  const { api } = useSession();
  const lists = useBoardList();
  const scope = project ?? '';
  const board = useResource(() => loadToday(api, lists, project), `today:${scope}`);
  const feed = useResource(() => api.activity({ project }), `today-feed:${scope}`);
  const overview = useResource(() => api.projectOverview(), 'today-overview');
  const setup = useResource(() => api.setup(), 'today-setup');
  const people = useResource(() => api.people(), 'today-people');
  return { board, feed, overview, setup, people, expire: lists.expire };
}

const NOTHING: Promise<ApiResult<ActivityFeed | null>> = Promise.resolve({ ok: true, data: null });

type ToldQuery = { project: string | null; by: string | null; since: Span };

export function useTold({ project, by, since }: ToldQuery, asked: boolean) {
  const { api } = useSession();
  const today = Temporal.Now.plainDateISO().toString();
  const key = asked ? `today-told:${project ?? ''}:${by ?? ''}:${since}:${today}` : 'today-told-idle';
  return useResource<ActivityFeed | null>(() => {
    if (!asked) return NOTHING;
    return api.activity({ project, by, since: spanSince(since, nowIso(), Temporal.Now.timeZoneId()) });
  }, key);
}

export function useOlderPages(
  first: ActivityFeed | null,
  key: string,
  query: Omit<ToldQuery, 'since'>,
  initial: OlderPages | null,
) {
  const { api } = useSession();
  const [older, setOlder] = useState<OlderPages | null>(initial);
  const [loading, setLoading] = useState(false);
  const kept = older?.key === key ? older : null;
  const cursor = kept === null ? (first?.nextCursor ?? null) : kept.cursor;
  const known = new Set(first?.tickets.map((ticket) => ticket.key));
  const tickets = [...(first?.tickets ?? []), ...(kept?.tickets ?? []).filter((ticket) => !known.has(ticket.key))];

  const more = async () => {
    if (cursor === null || loading) return;
    setLoading(true);
    const result = await api.activity({ ...query, cursor });
    setLoading(false);
    const before = kept?.tickets ?? [];
    setOlder(
      result.ok
        ? { key, tickets: [...before, ...result.data.tickets], cursor: result.data.nextCursor, failed: false }
        : { key, tickets: before, cursor, failed: true },
    );
  };

  return { tickets, cursor, loading, failed: kept?.failed === true, more, pages: older };
}
