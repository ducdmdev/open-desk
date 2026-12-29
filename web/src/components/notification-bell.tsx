import { decoded } from '@web/address.ts';
import type { NotificationItem } from '@web/api.ts';
import { nowIso } from '@web/format.ts';
import {
  bellLabel,
  createInbox,
  DESK_SENDER,
  describeInboxProblem,
  eventText,
  hasOlder,
  type Inbox,
  type InboxState,
  pollPaused,
  type ReadyInbox,
  senderText,
  staleText,
  unreadBadge,
} from '@web/notifications-model.ts';
import { besideTryAgain, glue } from '@web/say.ts';
import { useApi } from '@web/session.tsx';
import { Button } from '@web/ui/button.tsx';
import { Face } from '@web/ui/face.tsx';
import { Popover, PopoverContent, PopoverTrigger } from '@web/ui/popover.tsx';
import { TOOL_STYLE } from '@web/ui/voice.tsx';
import { Wait } from '@web/ui/wait.tsx';
import { When } from '@web/ui/when.tsx';
import { useAutoRefresh } from '@web/use-auto-refresh.ts';
import { useSessionBack } from '@web/use-session-back.ts';
import { Bell } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useLocation, useNavigate } from 'react-router';

function ticketOn(pathname: string): string | null {
  return pathname.startsWith('/tickets/') ? decoded(pathname.slice('/tickets/'.length)) : null;
}

function NotificationRow({
  item,
  now,
  busy,
  onOpen,
}: {
  item: NotificationItem;
  now: string;
  busy: boolean;
  onOpen: () => void;
}) {
  return (
    <li data-testid="notification-row" data-kind={item.kind} data-notice={item.id}>
      <button
        type="button"
        onClick={onOpen}
        aria-disabled={busy}
        className="grid w-full cursor-pointer grid-cols-[auto_minmax(0,1fr)_auto] gap-2.75 rounded-entry px-2.75 py-2.25 text-left leading-snug hover:bg-surface-sunken active:bg-surface-active"
        data-testid="notification-open"
      >
        <Face name={item.actorName ?? DESK_SENDER} kind={item.actorName === null ? 'desk' : 'person'} size={30} />
        <span className="min-w-0 wrap-anywhere">
          <b>{senderText(item)}</b> {eventText(item)}
          <span className="line-clamp-2 text-sm text-ink-quiet" title={item.headline ?? item.ticketTitle}>
            {item.ticketKey} {glue(item.headline ?? item.ticketTitle)}
          </span>
        </span>
        <When at={item.createdAt} now={now} className="text-xs whitespace-nowrap text-ink-quiet" />
      </button>
    </li>
  );
}

function Earlier({
  items,
  now,
  busy,
  onOpen,
}: {
  items: readonly NotificationItem[];
  now: string;
  busy: boolean;
  onOpen: (item: NotificationItem) => void;
}) {
  if (items.length === 0) {
    return (
      <p className="px-2.75 py-1.5 text-sm text-ink-quiet" data-testid="notifications-no-earlier">
        No earlier ones.
      </p>
    );
  }
  return (
    <>
      <p className="px-2.75 pt-1.75 pb-1 text-xs font-medium text-ink-quiet">Earlier</p>
      <ul aria-label="Earlier" data-testid="notifications-earlier">
        {items.map((item) => (
          <NotificationRow key={item.id} item={item} now={now} busy={busy} onOpen={() => onOpen(item)} />
        ))}
      </ul>
    </>
  );
}

function ReadyList({
  feed,
  onOpen,
  onOlder,
  onRetry,
}: {
  feed: ReadyInbox;
  onOpen: (item: NotificationItem) => void;
  onOlder: (from: Element) => void;
  onRetry: (from: Element) => void;
}) {
  const now = nowIso();
  const stale = feed.problem === null ? null : staleText(feed.problem, feed.loadedAt, now);
  const failure = feed.problem === null ? null : describeInboxProblem(feed.problem);
  return (
    <>
      {stale === null ? null : (
        <p role="alert" className="px-2.75 py-1 text-sm text-warning-ink" data-testid="notifications-refresh-error">
          {besideTryAgain(stale)}{' '}
          <Button variant="text" onClick={(event) => onRetry(event.currentTarget)}>
            Try again
          </Button>
        </p>
      )}
      {failure === null ? null : (
        <p role="alert" className="px-2.75 py-1 text-sm text-danger-ink" data-testid="notifications-problem">
          {failure}
        </p>
      )}
      {feed.items.length === 0 ? null : (
        <ul aria-label="Unread" data-testid="notifications-list">
          {feed.items.map((item) => (
            <NotificationRow key={item.id} item={item} now={now} busy={feed.writing} onOpen={() => onOpen(item)} />
          ))}
        </ul>
      )}
      {feed.earlier === null ? null : (
        <Earlier items={feed.earlier.items} now={now} busy={feed.writing} onOpen={onOpen} />
      )}
      {!hasOlder(feed) ? null : (
        <button
          type="button"
          onClick={(event) => onOlder(event.currentTarget)}
          aria-disabled={feed.loadingOlder || feed.writing}
          className="flex min-h-row w-full cursor-pointer items-center rounded-entry px-2.75 py-1.5 text-left font-medium hover:bg-surface-sunken active:bg-surface-active pointer-coarse:min-h-target"
          data-testid="notifications-older"
        >
          {feed.loadingOlder ? 'Loading' : 'Show earlier ones'}
        </button>
      )}
    </>
  );
}

function NotificationBody({
  state,
  inbox,
  onOpen,
  onAsk,
}: {
  state: InboxState;
  inbox: Inbox;
  onOpen: (item: NotificationItem) => void;
  onAsk: (from: Element) => void;
}) {
  switch (state.phase) {
    case 'loading':
      return (
        <div className="px-2.75 py-2" data-testid="notifications-loading">
          <Wait rows={3} />
        </div>
      );
    case 'failed':
      return (
        <p role="alert" className="px-2.75 py-1 text-sm text-warning-ink" data-testid="notifications-error">
          Notices could not be loaded.{' '}
          <Button
            variant="text"
            onClick={(event) => {
              onAsk(event.currentTarget);
              void inbox.refresh();
            }}
          >
            Try again
          </Button>
        </p>
      );
    case 'ready':
      return (
        <ReadyList
          feed={state}
          onOpen={onOpen}
          onOlder={(from) => {
            onAsk(from);
            void inbox.loadOlder();
          }}
          onRetry={(from) => {
            onAsk(from);
            void inbox.refresh();
          }}
        />
      );
    default:
      return state satisfies never;
  }
}

function heading(state: InboxState): string {
  if (state.phase !== 'ready') return 'Notices';
  return state.unreadCount === 0 ? 'Nothing new' : 'For you';
}

function firstNoticeIn(root: HTMLElement | null): HTMLElement | null {
  return root?.querySelector<HTMLElement>('[data-testid="notification-open"]') ?? null;
}

function noticesIn(root: HTMLElement | null): HTMLElement[] {
  return [...(root?.querySelectorAll<HTMLElement>('[data-notice]') ?? [])];
}

function ReadAll({ state, onReadAll }: { state: InboxState; onReadAll: () => void }) {
  if (state.phase !== 'ready' || state.unreadCount === 0 || state.problem?.action === 'refresh') return null;
  return (
    <Button
      type="button"
      variant="text"
      aria-disabled={state.writing}
      onClick={onReadAll}
      data-testid="notifications-read-all"
    >
      Mark all as read
    </Button>
  );
}

export function NotificationBell() {
  const api = useApi();
  const navigate = useNavigate();
  const ticket = ticketOn(useLocation().pathname);
  const [inbox] = useState(() => createInbox(api));
  const state = useSyncExternalStore(inbox.subscribe, inbox.snapshot);
  const [open, setOpen] = useState(false);
  const leaving = useRef(false);
  const seeking = useRef(false);
  const content = useRef<HTMLDivElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const asked = useRef<{ from: Element; known: ReadonlySet<string | undefined> } | null>(null);
  const ready = state.phase === 'ready';

  useSessionBack(() => void inbox.refresh());

  useEffect(() => {
    if (!open || !seeking.current || state.phase !== 'ready' || document.activeElement !== title.current) return;
    seeking.current = false;
    firstNoticeIn(content.current)?.focus();
  }, [open, state]);

  useEffect(() => {
    const held = asked.current;
    if (!open || state.phase === 'loading' || held === null || held.from.isConnected) return;
    asked.current = null;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    const fresh = noticesIn(content.current).find((row) => !held.known.has(row.dataset.notice));
    (fresh?.querySelector<HTMLElement>('button') ?? title.current)?.focus();
  }, [open, state]);

  const ask = (from: Element) => {
    asked.current = { from, known: new Set(noticesIn(content.current).map((row) => row.dataset.notice)) };
  };

  const readAll = async () => {
    await inbox.markAllRead();
    const after = inbox.snapshot();
    if (after.phase === 'ready' && after.unreadCount === 0) title.current?.focus();
  };

  useEffect(() => {
    void inbox.refresh();
  }, [inbox]);
  useAutoRefresh({ reload: inbox.refresh, paused: pollPaused(state) });

  useEffect(() => {
    if (ticket !== null && ready) void inbox.readTicket(ticket);
  }, [inbox, ticket, ready]);

  const badge = unreadBadge(state);

  const show = (next: boolean) => {
    asked.current = null;
    setOpen(next);
    void (next ? inbox.refresh() : inbox.collapse());
  };

  const openTicket = (item: NotificationItem) => {
    void inbox.open(item).then((path) => {
      if (path === null) return;
      leaving.current = true;
      setOpen(false);
      navigate(path);
    });
  };

  return (
    <Popover open={open} onOpenChange={show}>
      <PopoverTrigger asChild>
        <button type="button" className={TOOL_STYLE} aria-label={bellLabel(state)} data-testid="notification-bell">
          <Bell className="size-5" aria-hidden />
          {badge === null ? null : (
            <span
              aria-hidden
              className="absolute top-0.5 right-px grid h-4.5 min-w-4.5 place-items-center rounded-full bg-deep-paper px-1 text-2xs font-bold text-deep-ink tabular-nums"
              data-testid="notification-count"
            >
              {badge}
            </span>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        ref={content}
        align="end"
        sideOffset={8}
        className="max-h-[min(35rem,var(--radix-popover-content-available-height,80vh))] w-102.5 max-w-[calc(100vw-1.25rem)] overflow-y-auto p-1.75"
        aria-label="Notices"
        data-testid="notifications-popover"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          const first = firstNoticeIn(content.current);
          seeking.current = first === null;
          (first ?? title.current)?.focus();
        }}
        onCloseAutoFocus={(event) => {
          if (!leaving.current) return;
          leaving.current = false;
          event.preventDefault();
        }}
      >
        <div className="flex min-h-9 items-center justify-between gap-3 px-2.75 pb-1.25">
          <h2
            ref={title}
            tabIndex={-1}
            className="rounded-mark text-md font-semibold text-ink-strong"
            data-testid={state.phase === 'ready' && state.unreadCount === 0 ? 'notifications-empty' : undefined}
          >
            {heading(state)}
          </h2>
          <ReadAll state={state} onReadAll={() => void readAll()} />
        </div>
        <NotificationBody state={state} inbox={inbox} onOpen={openTicket} onAsk={ask} />
      </PopoverContent>
    </Popover>
  );
}
