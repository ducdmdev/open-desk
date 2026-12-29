import type { ApiError, ApiResult, NotificationFeed, NotificationItem } from '@web/api.ts';
import { createAutoRefresh, REFRESH_INTERVAL_MS, type RefreshClock } from '@web/auto-refresh.ts';
import { describeApiError } from '@web/board-model.ts';
import {
  bellLabel,
  createInbox,
  describeInboxProblem,
  eventText,
  hasOlder,
  type Inbox,
  type InboxApi,
  pollPaused,
  type ReadyInbox,
  senderText,
  staleText,
  unreadBadge,
} from '@web/notifications-model.ts';
import { describe, expect, test } from 'vitest';

type Reply = ApiResult<NotificationFeed>;

function item(id: string, over: Partial<NotificationItem> = {}): NotificationItem {
  return {
    id,
    kind: 'commented',
    ticketKey: 'DESK-12',
    ticketTitle: 'Export stops halfway',
    actorName: 'Cara',
    statusName: null,
    createdAt: '2026-10-05T09:00:00Z',
    ...over,
  };
}

function feed(ids: readonly string[], unreadCount = ids.length, nextCursor: string | null = null): Reply {
  return { ok: true, data: { notifications: ids.map((id) => item(id)), unreadCount, nextCursor } };
}

function failed(error: ApiError): Reply {
  return { ok: false, error };
}

const OFFLINE: ApiError = { kind: 'network' };

async function flush(): Promise<void> {
  for (let turn = 0; turn < 8; turn += 1) await Promise.resolve();
}

function fakeServer() {
  const calls: string[] = [];
  const waiting: ((reply: Reply) => void)[] = [];
  const hold = (call: string): Promise<Reply> =>
    new Promise((resolve) => {
      calls.push(call);
      waiting.push(resolve);
    });
  const api: InboxApi = {
    listNotifications: (cursor, read) => {
      const list = read === true ? 'list read' : 'list';
      return hold(cursor === null ? list : `${list} after ${cursor}`);
    },
    readNotification: (id) => hold(`read ${id}`),
    readAllNotifications: () => hold('read all'),
  };
  const answer = async (reply: Reply, position = 0): Promise<void> => {
    const [resolve] = waiting.splice(position, 1);
    if (resolve === undefined) throw new Error('no request is waiting');
    resolve(reply);
    await flush();
  };
  return { api, calls, answer };
}

async function loaded(reply: Reply) {
  const server = fakeServer();
  const inbox = createInbox(server.api);
  void inbox.refresh();
  await server.answer(reply);
  return { ...server, inbox };
}

function ready(inbox: Inbox): ReadyInbox {
  const state = inbox.snapshot();
  if (state.phase !== 'ready') throw new Error(`the inbox is ${state.phase}`);
  return state;
}

function shownIds(inbox: Inbox): string[] {
  return ready(inbox).items.map((entry) => entry.id);
}

function tickingClock() {
  const delays: number[] = [];
  let due: (() => void) | null = null;
  const clock: RefreshClock = {
    after: (delayMs, run) => {
      delays.push(delayMs);
      due = run;
      return () => {
        due = null;
      };
    },
  };
  const tick = (): void => {
    const run = due;
    due = null;
    run?.();
  };
  return { clock, tick, delays };
}

describe('the bell', () => {
  test.concurrent('shows no number with nothing unread, and the new item after one refresh tick', async () => {
    const { inbox, calls, answer } = await loaded(feed([]));
    const time = tickingClock();
    const refresher = createAutoRefresh({
      intervalMs: REFRESH_INTERVAL_MS,
      clock: time.clock,
      visible: () => true,
      paused: () => pollPaused(inbox.snapshot()),
      reload: inbox.refresh,
    });
    let published = 0;
    inbox.subscribe(() => {
      published += 1;
    });
    const quiet = { badge: unreadBadge(inbox.snapshot()), label: bellLabel(inbox.snapshot()) };

    refresher.start();
    time.tick();
    await answer(feed(['n1']));
    refresher.stop();

    expect(quiet).toEqual({ badge: null, label: 'Notices' });
    expect(time.delays[0]).toBe(REFRESH_INTERVAL_MS);
    expect(calls).toEqual(['list', 'list']);
    expect(unreadBadge(inbox.snapshot())).toBe('1');
    expect(bellLabel(inbox.snapshot())).toBe('1 new notice');
    expect(shownIds(inbox)).toEqual(['n1']);
    expect(published).toBe(1);
  });

  test.concurrent('offers a retry after a failed first load', async () => {
    const broken = await loaded(failed({ kind: 'request_failed', status: 500, code: 'internal_error' }));
    const phase = broken.inbox.snapshot().phase;
    const polled = pollPaused(broken.inbox.snapshot());

    void broken.inbox.refresh();
    await broken.answer(feed(['n1']));

    expect([phase, polled]).toEqual(['failed', false]);
    expect(shownIds(broken.inbox)).toEqual(['n1']);
  });

  test.concurrent('words the three kinds of item', () => {
    const texts = [
      eventText({ kind: 'assigned', statusName: null }),
      eventText({ kind: 'commented', statusName: null }),
      eventText({ kind: 'moved', statusName: 'In review' }),
    ];

    expect(texts).toEqual(['assigned you', 'wrote a comment', 'moved it to In review']);
  });

  test.concurrent('words questions, files and what the desk did itself', () => {
    const said = (over: Partial<NotificationItem>) => `${senderText(item('n', over))} ${eventText(item('n', over))}`;

    expect([
      said({ kind: 'asked', actorName: 'Alice Novak', byYou: true, via: 'mcp' }),
      said({ kind: 'asked', actorName: 'Bob Meyer', byYou: false, via: 'mcp' }),
      said({ kind: 'answered', actorName: 'Dana Fischer', byYou: false, via: 'ui' }),
      said({ kind: 'attached', actorName: 'Dana Fischer', via: 'ui' }),
      said({ kind: 'reopened', actorName: null, via: null }),
      said({ kind: 'released', actorName: null, environmentName: 'Production', via: null }),
    ]).toEqual([
      'Your AI has a question',
      "Bob's AI has a question",
      'Dana Fischer answered your AI',
      'Dana Fischer added a file',
      'The desk opened it again: the error is back',
      'The desk closed it, the fix is live in Production',
    ]);
  });

  test.concurrent('counts in the name of the button', async ({ expect }) => {
    const { inbox } = await loaded(feed(['n1', 'n2'], 7));

    expect([bellLabel(inbox.snapshot()), bellLabel({ phase: 'loading' })]).toEqual(['7 new notices', 'Notices']);
  });

  test.concurrent('says since when an old list is old, and when something else failed only that', ({ expect }) => {
    const offline = { action: 'refresh' as const, error: OFFLINE };
    const broken = { action: 'refresh' as const, error: { kind: 'request_failed' as const, status: 500, code: 'x' } };
    const at = new Date(2026, 9, 5, 14, 2).toISOString();
    const now = new Date(2026, 9, 5, 15, 0).toISOString();

    expect(staleText(offline, at, now)).toBe('As of 14:02. The desk does not answer.');
    expect(staleText(broken, at, now)).toBe(`As of 14:02. ${describeApiError(broken.error)}`);
    expect(staleText({ action: 'refresh', error: { kind: 'unauthorized' } }, at, now)).toBeNull();
    expect(staleText({ action: 'read', error: OFFLINE }, at, now)).toBeNull();
  });
});

describe('reading items', () => {
  test.concurrent('opening an item answers its ticket path once the server marked it read', async () => {
    const { inbox, calls, answer } = await loaded(feed(['n1', 'n2']));

    const opening = inbox.open(item('n1', { ticketKey: 'DESK-41' }));
    const second = await inbox.open(item('n2'));
    const pausedMeanwhile = pollPaused(inbox.snapshot());
    await answer(feed(['n2']));

    expect(await opening).toBe('/tickets/DESK-41?at=new');
    expect(second).toBeNull();
    expect(pausedMeanwhile).toBe(true);
    expect(calls).toEqual(['list', 'read n1']);
    expect(unreadBadge(inbox.snapshot())).toBe('1');
  });

  test.concurrent('a poll sent before a read cannot put the item back', async () => {
    const { inbox, answer } = await loaded(feed(['n1', 'n2']));

    void inbox.refresh();
    void inbox.open(item('n1'));
    await answer(feed(['n2']), 1);
    await answer(feed(['n1', 'n2']));

    expect(shownIds(inbox)).toEqual(['n2']);
    expect(ready(inbox).unreadCount).toBe(1);
  });

  test.concurrent('a failed read keeps the count, opens nothing and can be tried again', async () => {
    const { inbox, answer } = await loaded(feed(['n1']));

    const refused = inbox.open(item('n1'));
    await answer(failed(OFFLINE));
    const kept = ready(inbox);
    const retried = inbox.open(item('n1'));
    await answer(feed([]));

    expect(await refused).toBeNull();
    expect(kept.unreadCount).toBe(1);
    expect(kept.problem === null ? null : describeInboxProblem(kept.problem)).toContain('Not marked as read.');
    expect(await retried).toBe('/tickets/DESK-12?at=new');
    expect(ready(inbox).problem).toBeNull();
    expect(unreadBadge(inbox.snapshot())).toBeNull();
  });

  test.concurrent('mark all as read empties the list and the number', async () => {
    const { inbox, calls, answer } = await loaded(feed(['n1', 'n2'], 70, 'c1'));

    void inbox.markAllRead();
    await answer(feed([]));

    expect(calls).toEqual(['list', 'read all']);
    expect(shownIds(inbox)).toEqual([]);
    expect(ready(inbox).nextCursor).toBeNull();
    expect(unreadBadge(inbox.snapshot())).toBeNull();
  });

  test.concurrent('a failed refresh keeps the last list and the next good one clears the warning', async () => {
    const { inbox, answer } = await loaded(feed(['n1']));

    void inbox.refresh();
    await answer(failed(OFFLINE));
    const warned = ready(inbox);
    void inbox.refresh();
    await answer(feed(['n2', 'n1']));

    expect(warned.items.map((entry) => entry.id)).toEqual(['n1']);
    expect(warned.problem).toEqual({ action: 'refresh', error: OFFLINE });
    expect(ready(inbox).problem).toBeNull();
    expect(shownIds(inbox)).toEqual(['n2', 'n1']);
  });
});

describe('opening a ticket', () => {
  test.concurrent('marks what waits for it as read, and leaves the rest', async ({ expect }) => {
    const server = fakeServer();
    const inbox = createInbox(server.api);
    const first = item('n1');
    const other = item('n2', { ticketKey: 'DESK-41' });
    const second = item('n3');
    const answer = (notifications: NotificationItem[]) =>
      server.answer({ ok: true, data: { notifications, unreadCount: notifications.length, nextCursor: null } });
    void inbox.refresh();
    await answer([first, other, second]);

    const reading = inbox.readTicket('DESK-12');
    await answer([other, second]);
    await answer([other]);
    await reading;

    expect(server.calls).toEqual(['list', 'read n1', 'read n3']);
    expect(shownIds(inbox)).toEqual(['n2']);
  });

  test.concurrent('stops at a failure and asks no item twice', async ({ expect }) => {
    const server = fakeServer();
    const inbox = createInbox(server.api);
    void inbox.refresh();
    await server.answer(feed(['n1', 'n2']));

    const refused = inbox.readTicket('DESK-12');
    await server.answer(failed(OFFLINE));
    await refused;
    const stubborn = inbox.readTicket('DESK-12');
    await server.answer(feed(['n1', 'n2']));
    await server.answer(feed(['n1', 'n2']));
    await stubborn;

    expect(server.calls).toEqual(['list', 'read n1', 'read n1', 'read n2']);
  });
});

describe('older items', () => {
  test.concurrent('stay while a tick finds nothing new, and closing the list goes back to the newest', async () => {
    const { inbox, calls, answer } = await loaded(feed(['n3', 'n2'], 3, 'c1'));

    void inbox.loadOlder();
    await answer(feed(['n2', 'n1'], 3));
    void inbox.refresh();
    await answer(feed(['n3', 'n2'], 3, 'c1'));
    const polled = { ids: shownIds(inbox), cursor: ready(inbox).nextCursor };
    void inbox.collapse();
    await answer(feed(['n3', 'n2'], 3, 'c1'));

    expect(calls).toEqual(['list', 'list after c1', 'list', 'list']);
    expect(polled).toEqual({ ids: ['n3', 'n2', 'n1'], cursor: null });
    expect(shownIds(inbox)).toEqual(['n3', 'n2']);
    expect(ready(inbox).nextCursor).toBe('c1');
  });

  test.concurrent('give way to a new item on the next tick with the list open, and it can be opened', async () => {
    const { inbox, calls, answer } = await loaded(feed(['n3', 'n2'], 3, 'c1'));
    const time = tickingClock();
    const refresher = createAutoRefresh({
      intervalMs: REFRESH_INTERVAL_MS,
      clock: time.clock,
      visible: () => true,
      paused: () => pollPaused(inbox.snapshot()),
      reload: inbox.refresh,
    });
    void inbox.loadOlder();
    await answer(feed(['n2', 'n1'], 3));

    refresher.start();
    time.tick();
    await answer(feed(['n4', 'n3'], 4, 'c2'));
    refresher.stop();
    const ticked = { ids: shownIds(inbox), badge: unreadBadge(inbox.snapshot()), cursor: ready(inbox).nextCursor };
    const opening = inbox.open(item('n4', { ticketKey: 'DESK-41' }));
    await answer(feed(['n3', 'n2'], 3, 'c1'));

    expect(ticked).toEqual({ ids: ['n4', 'n3'], badge: '4', cursor: 'c2' });
    expect(await opening).toBe('/tickets/DESK-41?at=new');
    expect(calls).toEqual(['list', 'list after c1', 'list', 'read n4']);
  });

  test.concurrent('asked for before a new item arrived are dropped when their reply comes late', async () => {
    const { inbox, answer } = await loaded(feed(['n3', 'n2'], 3, 'c1'));

    void inbox.loadOlder();
    void inbox.refresh();
    await answer(feed(['n4', 'n3'], 4, 'c2'), 1);
    await answer(feed(['n1'], 3));

    expect(shownIds(inbox)).toEqual(['n4', 'n3']);
    expect(unreadBadge(inbox.snapshot())).toBe('4');
    expect(ready(inbox)).toMatchObject({ nextCursor: 'c2', loadingOlder: false });
  });

  test.concurrent('leave the list when a tick finds fewer unread than they were loaded under', async () => {
    const elsewhere = await loaded(feed(['n4', 'n3'], 4, 'c1'));
    const emptied = await loaded(feed(['n4', 'n3'], 4, 'c1'));

    void elsewhere.inbox.loadOlder();
    await elsewhere.answer(feed(['n2', 'n1'], 4));
    void elsewhere.inbox.refresh();
    await elsewhere.answer(feed(['n4', 'n3'], 3, 'c1'));
    void emptied.inbox.loadOlder();
    await emptied.answer(feed([]));
    void emptied.inbox.refresh();
    await emptied.answer(feed([]));

    expect(shownIds(elsewhere.inbox)).toEqual(['n4', 'n3']);
    expect(ready(elsewhere.inbox).nextCursor).toBe('c1');
    expect(shownIds(emptied.inbox)).toEqual([]);
  });

  test.concurrent('a failure to load them keeps the list and the cursor', async () => {
    const { inbox, answer } = await loaded(feed(['n2'], 2, 'c1'));

    void inbox.loadOlder();
    await answer(failed(OFFLINE));

    expect(shownIds(inbox)).toEqual(['n2']);
    expect(ready(inbox)).toMatchObject({ nextCursor: 'c1', loadingOlder: false, problem: { action: 'older' } });
  });

  test.concurrent('a reply that arrives after mark all as read is dropped', async () => {
    const { inbox, answer } = await loaded(feed(['n2'], 2, 'c1'));

    void inbox.loadOlder();
    void inbox.markAllRead();
    await answer(feed([]), 1);
    await answer(feed(['n1'], 2));

    expect(shownIds(inbox)).toEqual([]);
    expect(unreadBadge(inbox.snapshot())).toBeNull();
  });
});

describe('earlier items', () => {
  const earlier = (inbox: Inbox) => ready(inbox).earlier?.items.map((entry) => entry.id) ?? null;

  test.concurrent('come after the last unread page, newest first, and mark nothing', async () => {
    const { inbox, calls, answer } = await loaded(feed(['n4'], 2, 'c1'));
    const before = hasOlder(ready(inbox));

    void inbox.loadOlder();
    await answer(feed(['n3'], 2));
    const unread = { ids: shownIds(inbox), earlier: earlier(inbox), more: hasOlder(ready(inbox)) };
    void inbox.loadOlder();
    await answer(feed(['r2'], 2, 'r1'));
    void inbox.loadOlder();
    await answer(feed(['r1', 'r2'], 2));

    expect(before).toBe(true);
    expect(unread).toEqual({ ids: ['n4', 'n3'], earlier: null, more: true });
    expect(calls).toEqual(['list', 'list after c1', 'list read', 'list read after r1']);
    expect(shownIds(inbox)).toEqual(['n4', 'n3']);
    expect(earlier(inbox)).toEqual(['r2', 'r1']);
    expect(hasOlder(ready(inbox))).toBe(false);
    expect(unreadBadge(inbox.snapshot())).toBe('2');
  });

  test.concurrent('open their ticket without a write', async () => {
    const { inbox, calls, answer } = await loaded(feed([], 0));
    void inbox.loadOlder();
    await answer(feed(['r1'], 0));
    const found = ready(inbox).earlier?.items[0];

    const path = found === undefined ? null : await inbox.open(found);

    expect(path).toBe('/tickets/DESK-12?at=new');
    expect(calls).toEqual(['list', 'list read']);
  });

  test.concurrent('stay while a tick finds nothing new, and go when the list is closed', async () => {
    const { inbox, calls, answer } = await loaded(feed(['n1'], 1));
    void inbox.loadOlder();
    await answer(feed(['r1'], 1, 'r0'));
    void inbox.refresh();
    await answer(feed(['n1'], 1));
    const polled = earlier(inbox);
    void inbox.collapse();
    await answer(feed(['n1'], 1));

    expect(polled).toEqual(['r1']);
    expect(calls).toEqual(['list', 'list read', 'list', 'list']);
    expect(earlier(inbox)).toBeNull();
    expect(hasOlder(ready(inbox))).toBe(true);
  });

  test.concurrent('wait out a tick that is answered first', async () => {
    const { inbox, answer } = await loaded(feed(['n1'], 1));

    void inbox.loadOlder();
    void inbox.refresh();
    await answer(feed(['n1'], 1), 1);
    await answer(feed(['r1'], 1));

    expect(earlier(inbox)).toEqual(['r1']);
  });

  test.concurrent('are dropped by mark all as read, also a page still on its way', async () => {
    const { inbox, answer } = await loaded(feed(['n1'], 1));
    void inbox.loadOlder();
    await answer(feed(['r1'], 1, 'r0'));

    void inbox.loadOlder();
    void inbox.markAllRead();
    await answer(feed([], 0), 1);
    await answer(feed(['r0'], 1));

    expect(earlier(inbox)).toBeNull();
    expect(shownIds(inbox)).toEqual([]);
  });

  test.concurrent('say when they could not be loaded, and can be asked for again', async () => {
    const { inbox, answer } = await loaded(feed([], 0));

    void inbox.loadOlder();
    await answer(failed(OFFLINE));
    const broken = ready(inbox);
    void inbox.loadOlder();
    await answer(feed(['r1'], 0));

    expect(broken).toMatchObject({ earlier: null, loadingOlder: false, problem: { action: 'older' } });
    expect(earlier(inbox)).toEqual(['r1']);
  });
});
