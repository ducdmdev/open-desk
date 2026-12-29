import type { ApiClient, ApiError, ApiResult, NotificationFeed, NotificationItem } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { nowIso } from '@web/format.ts';
import { actor } from '@web/say.ts';
import { staleSentence } from '@web/settings-save-model.ts';
import { newsPath } from '@web/ticket-key.ts';

export type InboxApi = Pick<ApiClient, 'listNotifications' | 'readNotification' | 'readAllNotifications'>;

type InboxAction = 'refresh' | 'older' | 'read' | 'read-all';

type InboxProblem = { action: InboxAction; error: ApiError };

export type EarlierItems = { items: NotificationItem[]; nextCursor: string | null };

export type ReadyInbox = {
  phase: 'ready';
  items: NotificationItem[];
  unreadCount: number;
  nextCursor: string | null;
  earlier: EarlierItems | null;
  paged: boolean;
  writing: boolean;
  loadingOlder: boolean;
  problem: InboxProblem | null;
  loadedAt: string;
};

export type InboxState = { phase: 'loading' } | { phase: 'failed'; error: ApiError } | ReadyInbox;

export type Inbox = {
  subscribe: (listener: () => void) => () => void;
  snapshot: () => InboxState;
  refresh: () => Promise<void>;
  loadOlder: () => Promise<void>;
  collapse: () => Promise<void>;
  open: (item: NotificationItem) => Promise<string | null>;
  readTicket: (ticketKey: string) => Promise<void>;
  markAllRead: () => Promise<void>;
};

const FAILED_ACTION: Readonly<Record<Exclude<InboxAction, 'refresh'>, string>> = {
  older: 'Earlier notices could not be loaded.',
  read: 'Not marked as read.',
  'read-all': 'Not marked as read.',
};

export const DESK_SENDER = 'The desk';

export function senderText(item: Pick<NotificationItem, 'actorName' | 'byYou' | 'via'>): string {
  if (item.actorName === null) return DESK_SENDER;
  if (item.byYou === true && item.via === 'mcp') return 'Your AI';
  return actor(item.actorName, item.via);
}

export function eventText(item: Pick<NotificationItem, 'kind' | 'statusName' | 'environmentName'>): string {
  switch (item.kind) {
    case 'assigned':
      return 'assigned you';
    case 'commented':
      return 'wrote a comment';
    case 'moved':
      return `moved it to ${item.statusName ?? 'another status'}`;
    case 'asked':
      return 'has a question';
    case 'answered':
      return 'answered your AI';
    case 'attached':
      return 'added a file';
    case 'reopened':
      return 'opened it again: the error is back';
    case 'released':
      return `closed it, the fix is live in ${item.environmentName ?? 'the closing environment'}`;
    default:
      return item.kind satisfies never;
  }
}

export function hasOlder({ nextCursor, earlier }: Pick<ReadyInbox, 'nextCursor' | 'earlier'>): boolean {
  return nextCursor !== null || earlier === null || earlier.nextCursor !== null;
}

export function unreadBadge(state: InboxState): string | null {
  return state.phase === 'ready' && state.unreadCount > 0 ? String(state.unreadCount) : null;
}

export function bellLabel(state: InboxState): string {
  const badge = unreadBadge(state);
  if (badge === null) return 'Notices';
  return badge === '1' ? '1 new notice' : `${badge} new notices`;
}

export function describeInboxProblem(problem: InboxProblem): string | null {
  return problem.action === 'refresh' ? null : `${FAILED_ACTION[problem.action]} ${describeApiError(problem.error)}`;
}

export function staleText(problem: InboxProblem, loadedAt: string, now: string): string | null {
  return problem.action === 'refresh' ? staleSentence(problem.error, loadedAt, now) : null;
}

export function pollPaused(state: InboxState): boolean {
  return state.phase === 'loading' || (state.phase === 'ready' && state.writing);
}

function firstPage(feed: NotificationFeed, loadedAt: string): ReadyInbox {
  return {
    phase: 'ready',
    items: feed.notifications,
    unreadCount: feed.unreadCount,
    nextCursor: feed.nextCursor,
    earlier: null,
    paged: false,
    writing: false,
    loadingOlder: false,
    problem: null,
    loadedAt,
  };
}

function olderPagesStillFollow(current: ReadyInbox, newest: NotificationFeed): boolean {
  return (
    (current.paged || current.loadingOlder) &&
    newest.nextCursor !== null &&
    newest.unreadCount === current.unreadCount &&
    newest.notifications.every((item, index) => current.items[index]?.id === item.id)
  );
}

function keptEarlier(current: ReadyInbox, newest: NotificationFeed): Partial<ReadyInbox> {
  if (newest.nextCursor !== null) return {};
  const { earlier } = current;
  return { earlier, paged: earlier !== null, loadingOlder: current.loadingOlder && current.nextCursor === null };
}

function refreshed(current: InboxState, result: ApiResult<NotificationFeed>, at: string): InboxState {
  if (!result.ok) {
    if (current.phase === 'ready') return { ...current, problem: { action: 'refresh', error: result.error } };
    return { phase: 'failed', error: result.error };
  }
  if (current.phase !== 'ready') return firstPage(result.data, at);
  const settled = current.problem?.action === 'refresh' || current.problem?.error.kind === 'unauthorized';
  const problem = settled ? null : current.problem;
  if (!olderPagesStillFollow(current, result.data)) {
    return { ...firstPage(result.data, at), problem, ...keptEarlier(current, result.data) };
  }
  const older = current.items.slice(result.data.notifications.length);
  return { ...current, items: [...result.data.notifications, ...older], problem, loadedAt: at };
}

function dropsPendingOlderPage(before: InboxState, after: InboxState): boolean {
  return before.phase === 'ready' && before.loadingOlder && after.phase === 'ready' && !after.loadingOlder;
}

function earlierWith(current: ReadyInbox, feed: NotificationFeed): ReadyInbox {
  const held = current.earlier?.items ?? [];
  const shown = new Set([...current.items, ...held].map((item) => item.id));
  const items = [...held, ...feed.notifications.filter((item) => !shown.has(item.id))];
  return {
    ...current,
    earlier: { items, nextCursor: feed.nextCursor },
    unreadCount: feed.unreadCount,
    paged: true,
    loadingOlder: false,
  };
}

function appended(current: ReadyInbox, feed: NotificationFeed): ReadyInbox {
  const shown = new Set(current.items.map((item) => item.id));
  return {
    ...current,
    items: [...current.items, ...feed.notifications.filter((item) => !shown.has(item.id))],
    unreadCount: feed.unreadCount,
    nextCursor: feed.nextCursor,
    paged: true,
    loadingOlder: false,
  };
}

export function createInbox(api: InboxApi, now: () => string = nowIso): Inbox {
  let current: InboxState = { phase: 'loading' };
  let polls = 0;
  let writes = 0;
  let lists = 0;
  const listeners = new Set<() => void>();

  const publish = (next: InboxState): void => {
    current = next;
    for (const listener of [...listeners]) listener();
  };

  const refresh = async (): Promise<void> => {
    polls += 1;
    const poll = polls;
    const written = writes;
    const result = await api.listNotifications(null);
    const outdated = poll !== polls || written !== writes || (current.phase === 'ready' && current.writing);
    if (outdated) return;
    const next = refreshed(current, result, now());
    if (dropsPendingOlderPage(current, next)) lists += 1;
    publish(next);
  };

  const write = async (
    action: 'read' | 'read-all',
    send: () => Promise<ApiResult<NotificationFeed>>,
  ): Promise<boolean> => {
    if (current.phase !== 'ready' || current.writing) return false;
    writes += 1;
    publish({ ...current, writing: true, problem: null });
    const result = await send();
    writes += 1;
    if (current.phase !== 'ready') return false;
    if (!result.ok) {
      publish({ ...current, writing: false, problem: { action, error: result.error } });
      return false;
    }
    lists += 1;
    publish(firstPage(result.data, now()));
    return true;
  };

  const readTicket = async (ticketKey: string): Promise<void> => {
    const tried = new Set<string>();
    for (;;) {
      if (current.phase !== 'ready') return;
      const item = current.items.find((entry) => entry.ticketKey === ticketKey && !tried.has(entry.id));
      if (item === undefined) return;
      tried.add(item.id);
      if (!(await write('read', () => api.readNotification(item.id)))) return;
    }
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => current,
    refresh,
    loadOlder: async () => {
      if (current.phase !== 'ready' || current.writing || current.loadingOlder) return;
      if (!hasOlder(current)) return;
      const list = lists;
      const read = current.nextCursor === null;
      const cursor = read ? (current.earlier?.nextCursor ?? null) : current.nextCursor;
      publish({ ...current, loadingOlder: true, problem: null });
      const result = await (read ? api.listNotifications(cursor, true) : api.listNotifications(cursor));
      if (list !== lists || current.phase !== 'ready') return;
      if (!result.ok) {
        publish({ ...current, loadingOlder: false, problem: { action: 'older', error: result.error } });
        return;
      }
      publish(read ? earlierWith(current, result.data) : appended(current, result.data));
    },
    collapse: async () => {
      if (current.phase !== 'ready' || !(current.paged || current.loadingOlder)) return;
      lists += 1;
      publish({ ...current, earlier: null, paged: false, loadingOlder: false });
      await refresh();
    },
    open: async (item) => {
      const earlier = current.phase === 'ready' ? (current.earlier?.items ?? []) : [];
      if (earlier.some((found) => found.id === item.id)) return newsPath(item.ticketKey);
      const read = await write('read', () => api.readNotification(item.id));
      return read ? newsPath(item.ticketKey) : null;
    },
    readTicket,
    markAllRead: async () => {
      await write('read-all', () => api.readAllNotifications());
    },
  };
}
