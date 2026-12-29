import { decoded } from '@web/address.ts';
import type { ApiError, Me } from '@web/api.ts';
import { REFRESH_INTERVAL_MS } from '@web/auto-refresh.ts';
import { ask, busy, deskBar, failed, inTurn, settle } from '@web/bar.ts';
import { createBoardList } from '@web/board-list.ts';
import { BoardListContext } from '@web/board-list-context.ts';
import { describeApiError } from '@web/board-model.ts';
import { browserDrafts } from '@web/browser-drafts.ts';
import { AccountMenu } from '@web/components/account-menu.tsx';
import { AnswerBar } from '@web/components/answer-bar.tsx';
import { BrandMark } from '@web/components/brand-mark.tsx';
import { BrokenDialog } from '@web/components/dead-end.tsx';
import { Find } from '@web/components/find.tsx';
import { NewTicketDialog } from '@web/components/new-ticket-dialog.tsx';
import { NotificationBell } from '@web/components/notification-bell.tsx';
import { PanelProvider, usePanelPlace } from '@web/components/panel.tsx';
import { SessionEnded } from '@web/components/session-ended.tsx';
import { ShortcutList } from '@web/components/shortcut-list.tsx';
import { forgetDrafts, hasCommentDrafts, newTicketDraftName, readDraft } from '@web/draft-store.ts';
import { epochMs, nowIso } from '@web/format.ts';
import { loadInstallation, useInstallation, useInstallationName } from '@web/installation.ts';
import { createNewTicketMemory, keepsSomething, type NewTicketMemory } from '@web/new-ticket-model.ts';
import { createRefusedDrafts, RefusedDraftsContext } from '@web/refused-drafts.ts';
import { besideTryAgain } from '@web/say.ts';
import { type Session, SessionContext, useApi, useSession } from '@web/session.tsx';
import { canAdminister } from '@web/settings-model.ts';
import { type Shell, ShellContext, useShell } from '@web/shell.ts';
import { findKeysLabel, opensFind, type ShortcutAction } from '@web/shortcuts-model.ts';
import { Button } from '@web/ui/button.tsx';
import { cn } from '@web/ui/cn.ts';
import { Say, Sub, TOOL_STYLE } from '@web/ui/voice.tsx';
import { Wait } from '@web/ui/wait.tsx';
import { UnsavedContext, type UnsavedPlace } from '@web/unsaved-work.ts';
import { PHONE, useMediaQuery } from '@web/use-media-query.ts';
import { focusingHeading, usePageFocus } from '@web/use-page-focus.ts';
import { usePageTitle } from '@web/use-page-title.ts';
import { useProjectScope } from '@web/use-project-scope.ts';
import { useResource } from '@web/use-resource.ts';
import { useShortcuts } from '@web/use-shortcuts.ts';
import { SIGN_OUT_QUESTION } from '@web/use-sign-out-asks.ts';
import { createViewMemory, forgetFor, neighbours } from '@web/view-memory.ts';
import { Plus, Search } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, Outlet, useLocation, useNavigate } from 'react-router';

const RETRY_MS = 5000;

const LATE_MS = 5000;

const NO_ANSWER: ApiError = { kind: 'network' };

const LIST_FRESH_MS = REFRESH_INTERVAL_MS - 500;

const FRAME =
  'grid h-dvh grid-cols-[minmax(390px,30%)_minmax(0,1fr)] max-wide:grid-cols-[minmax(350px,35%)_minmax(0,1fr)] max-desk:block max-desk:h-auto';

const FRAME_BAND = 'grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] max-wide:grid-cols-[minmax(0,1fr)]';

const PANEL =
  'relative flex min-h-0 min-w-0 flex-col overflow-y-auto bg-deep px-8.5 pt-5.5 pb-6.5 text-deep-on [scrollbar-width:none] max-wide:px-7 max-desk:overflow-visible max-tablet:px-5 max-tablet:pt-3 max-tablet:pb-4.5';

const PANEL_BAND =
  'grid grid-cols-[minmax(0,1fr)_auto] content-start items-end gap-x-10 gap-y-2 overflow-visible px-8 pt-3.5 pb-4.5 max-wide:px-8 max-tablet:flex max-tablet:items-stretch max-tablet:px-5 max-tablet:pt-3 max-tablet:pb-4';

const PAGE =
  '@container min-w-0 px-12 pt-9 pb-20 max-wide:px-8 max-wide:pt-7.5 max-wide:pb-17.5 max-tablet:px-5 max-tablet:pt-5.5 max-tablet:pb-15';

const PAGE_BAND =
  'flex h-full min-h-0 flex-col px-[clamp(1.125rem,2.2vw,2rem)] pt-5 pb-0 max-wide:px-[clamp(1.125rem,2.2vw,2rem)] max-wide:pt-5 max-wide:pb-0 max-desk:h-auto max-tablet:px-3.5 max-tablet:pt-4.5 max-tablet:pb-15';

const MAIN = 'min-h-0 min-w-0 overflow-y-auto max-desk:overflow-visible';

const TEXT = 'mt-[clamp(1.375rem,6vh,3.75rem)] min-w-0 max-desk:mt-5 max-tablet:mt-3.5';

const BRAND = 'flex min-w-0 items-center gap-2.5 rounded-entry pointer-coarse:min-h-target max-tablet:min-h-target';

function Brand({ to }: { to: string | null }) {
  const name = useInstallationName();
  const inside = (
    <>
      <BrandMark />
      <b className="truncate text-lg font-bold" title={name}>
        {name}
      </b>
    </>
  );
  if (to === null) return <span className={BRAND}>{inside}</span>;
  return (
    <Link to={to} className={BRAND}>
      {inside}
    </Link>
  );
}

function Nav({ me, band }: { me: Me; band: boolean }) {
  const { todayPath, boardPath, archivePath } = useShell();
  const { pathname } = useLocation();
  const places = [
    { to: todayPath, path: '/today', label: 'Today' },
    { to: boardPath, path: '/board', label: 'Board' },
    { to: archivePath, path: '/archive', label: 'Archive' },
    ...(canAdminister(me) ? [{ to: '/settings', path: '/settings', label: 'Settings' }] : []),
  ];
  return (
    <nav
      aria-label="Pages"
      className={cn(
        'order-3 -mx-2.25 mt-3 flex w-full gap-0.5 max-tablet:mt-0.5',
        band &&
          'order-none mt-0 mr-auto ml-3.5 w-auto max-tablet:order-3 max-tablet:-mx-2.25 max-tablet:mt-0.5 max-tablet:w-full',
      )}
    >
      {places.map((place) => {
        const current = pathname === place.path || (place.path === '/settings' && pathname.startsWith('/settings/'));
        return (
          <Link
            key={place.path}
            to={place.to}
            aria-current={current ? 'page' : undefined}
            className="inline-flex items-center rounded-entry px-2.25 py-1.25 font-medium whitespace-nowrap text-deep-quiet hover:bg-deep-lift hover:text-deep-on aria-[current=page]:font-bold aria-[current=page]:text-deep-on pointer-coarse:min-h-target max-tablet:min-h-target"
          >
            {place.label}
          </Link>
        );
      })}
    </nav>
  );
}

function useQuestionOfThePage(): void {
  const { pathname, search } = useLocation();
  const place = pathname.startsWith('/settings') ? `${pathname}${search}` : pathname;
  const asked = useRef(place);
  useLayoutEffect(() => {
    if (asked.current === place) return;
    asked.current = place;
    if (deskBar.snapshot()?.tone === 'ask') deskBar.dismiss();
  }, [place]);
}

function Frame({ newTicket }: { newTicket: NewTicketMemory }) {
  const { api, me, signOut } = useSession();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const scope = useProjectScope(api);
  const templates = useResource(() => api.ticketTemplates(), 'ticket-templates');
  const [creating, setCreating] = useState(false);
  const [listing, setListing] = useState(false);
  const [finding, setFinding] = useState(false);
  const panel = usePanelPlace();
  const phone = useMediaQuery(PHONE);
  const root = useRef<HTMLDivElement>(null);
  const side = useRef<HTMLElement>(null);
  const main = useRef<HTMLElement>(null);
  const [memory] = useState(createViewMemory);
  const offered = useRef<(() => void) | null>(null);
  const wanted = useRef(false);
  const shown = useRef(pathname);
  usePageFocus(root);
  useQuestionOfThePage();
  useEffect(() => forgetFor(memory, pathname), [memory, pathname]);

  useLayoutEffect(() => {
    if (shown.current === pathname) return;
    shown.current = pathname;
    if (pathname !== '/today') wanted.current = false;
    if (main.current !== null) main.current.scrollTop = 0;
    if (side.current !== null) side.current.scrollTop = 0;
    window.scrollTo(0, 0);
  }, [pathname]);

  const offerScope = useCallback((open: () => void) => {
    offered.current = open;
    if (wanted.current) {
      wanted.current = false;
      open();
    }
    return () => {
      if (offered.current === open) offered.current = null;
    };
  }, []);

  const openNewTicket = () => {
    void templates.reload();
    setCreating(true);
  };

  const shell: Shell = {
    ready: scope.ready,
    project: scope.project,
    projects: scope.projects,
    todayPath: scope.todayPath,
    boardPath: scope.boardPath,
    archivePath: scope.archivePath,
    notice: scope.notice,
    choose: scope.choose,
    reloadProjects: () => void scope.reload(),
    offerScope,
    showTicketProject: scope.showTicketProject,
    canStartTicket: me.role !== 'collector',
    creating,
    startTicket: openNewTicket,
    memory,
  };

  const step = (direction: 'previous' | 'next'): boolean => {
    const current = pathname.startsWith('/tickets/') ? decoded(pathname.slice('/tickets/'.length)) : null;
    if (current === null || memory.trail === null) return false;
    const target = neighbours(memory.trail.keys, current)?.[direction] ?? null;
    if (target === null) return false;
    void navigate(`/tickets/${target}`);
    return true;
  };

  const walkRows = (by: number): boolean => {
    const rows = [...(main.current?.querySelectorAll<HTMLElement>('[data-row]') ?? [])];
    if (rows.length === 0) return false;
    const from = rows.findIndex((row) => row.matches(':focus'));
    rows[Math.max(0, Math.min(rows.length - 1, from + by))]?.focus();
    return true;
  };

  const chooseProject = (): boolean => {
    if ((scope.projects?.length ?? 0) <= 1) return false;
    if (offered.current !== null) {
      offered.current();
      return true;
    }
    if (pathname === '/today') return false;
    wanted.current = true;
    void navigate(scope.todayPath);
    return true;
  };

  useShortcuts((action: ShortcutAction) => {
    switch (action) {
      case 'go-today':
        void navigate(shell.todayPath);
        return true;
      case 'go-board':
        void navigate(shell.boardPath);
        return true;
      case 'go-archive':
        void navigate(shell.archivePath);
        return true;
      case 'next-ticket':
        return pathname.startsWith('/tickets/') ? step('next') : walkRows(1);
      case 'previous-ticket':
        return pathname.startsWith('/tickets/') ? step('previous') : walkRows(-1);
      case 'new-ticket':
        if (shell.canStartTicket) openNewTicket();
        return shell.canStartTicket;
      case 'find':
        setFinding(true);
        return true;
      case 'switch-project':
        return chooseProject();
      case 'copy-prompt':
        return false;
      case 'help':
        setListing(true);
        return true;
      default:
        return action satisfies never;
    }
  });

  useEffect(() => {
    const listen = (event: KeyboardEvent) => {
      if (!opensFind(event)) return;
      event.preventDefault();
      setFinding(true);
    };
    window.addEventListener('keydown', listen, true);
    return () => window.removeEventListener('keydown', listen, true);
  }, []);

  const waiting = !scope.ready && (pathname === '/today' || pathname === '/board' || pathname === '/archive');
  const tool = phone || panel.footed;

  return (
    <ShellContext.Provider value={shell}>
      <PanelProvider value={panel.place}>
        <div ref={root} className={cn(FRAME, panel.band && FRAME_BAND)} data-testid="desk">
          <aside ref={side} data-tone="deep" data-testid="panel" className={cn(PANEL, panel.band && PANEL_BAND)}>
            <a
              href="#main"
              className="sr-only rounded-control bg-deep-on font-semibold text-deep-ink focus:not-sr-only focus:absolute focus:top-3.5 focus:left-5 focus:z-sticky focus:px-3.5 focus:py-2"
            >
              Skip to the page
            </a>
            <div
              data-testid="panel-top"
              className={cn(
                '-mr-2.5 flex min-h-10 flex-wrap items-center gap-x-3.5',
                panel.band && 'col-span-full flex-nowrap max-tablet:flex-wrap',
              )}
            >
              <div className={cn('flex min-w-0', panel.band ? 'max-tablet:flex-1' : 'flex-1')}>
                <Brand to={shell.todayPath} />
              </div>
              <Nav me={me} band={panel.band} />
              <div className="ml-auto flex shrink-0 items-center gap-0.5 max-tablet:gap-0" data-testid="panel-tools">
                {tool ? (
                  <button
                    type="button"
                    className={TOOL_STYLE}
                    aria-label="Find"
                    title="Find"
                    onClick={() => setFinding(true)}
                    data-testid="find-button"
                  >
                    <Search className="size-5" aria-hidden />
                  </button>
                ) : null}
                {tool && shell.canStartTicket ? (
                  <button
                    type="button"
                    className={TOOL_STYLE}
                    aria-label="New ticket"
                    title="New ticket"
                    onClick={shell.startTicket}
                    data-testid="new-ticket-button"
                  >
                    <Plus className="size-5.25" aria-hidden />
                  </button>
                ) : null}
                <NotificationBell key={me.id} />
                <AccountMenu
                  me={me}
                  onSignOut={() => inTurn(() => void signOut())}
                  onShowShortcuts={() => setListing(true)}
                />
              </div>
            </div>
            <div className={cn(TEXT, panel.band && 'mt-0 max-tablet:mt-3')}>
              <SessionEnded userId={me.id} />
              {scope.notice === null ? null : (
                <output data-testid="unknown-project" className="mb-3 block text-md text-deep-quiet">
                  {scope.notice}
                </output>
              )}
              <div
                ref={panel.setTextSlot}
                data-page=""
                data-testid="panel-text"
                className={cn(panel.band && 'flex flex-wrap items-baseline gap-x-4 gap-y-1 [&_h1]:text-2xl [&_p]:mt-0')}
              />
              {panel.written ? null : <Wait rows={4} />}
            </div>
            <div ref={panel.setFootSlot} className="mt-auto min-w-0 empty:hidden" />
            {tool ? null : (
              <div className={cn('mt-auto flex items-center justify-end gap-2 pt-6', panel.band && 'pt-0')}>
                <Button
                  type="button"
                  variant="deep-outline"
                  className={cn(
                    'h-11 min-w-0 justify-start bg-deep-sunken pr-3.25 pl-3.75 font-medium text-deep-quiet',
                    panel.band ? 'w-42.5' : 'flex-1',
                  )}
                  onClick={() => setFinding(true)}
                  data-testid="find-button"
                >
                  <Search aria-hidden />
                  Find
                  <kbd aria-hidden className="ml-auto font-sans text-xs font-semibold">
                    {findKeysLabel(navigator.userAgent)}
                  </kbd>
                </Button>
                {shell.canStartTicket ? (
                  <Button
                    type="button"
                    variant="deep-outline"
                    className="h-11 pr-4.5 pl-3.5"
                    onClick={shell.startTicket}
                    data-testid="new-ticket-button"
                  >
                    <Plus aria-hidden />
                    New ticket
                  </Button>
                ) : null}
              </div>
            )}
          </aside>
          <main ref={main} id="main" tabIndex={-1} className={MAIN}>
            <div data-page="" className={cn(PAGE, panel.band && PAGE_BAND)}>
              {waiting ? (
                <div aria-busy="true" data-testid="projects-pending">
                  <Wait rows={7} />
                </div>
              ) : (
                <Outlet />
              )}
            </div>
          </main>
        </div>
        <BrokenDialog onBroken={() => setCreating(false)}>
          {creating ? (
            <NewTicketDialog
              templates={templates}
              project={scope.project}
              memory={newTicket}
              onClose={() => setCreating(false)}
            />
          ) : null}
        </BrokenDialog>
        <BrokenDialog onBroken={() => setListing(false)}>
          {listing ? <ShortcutList onClose={() => setListing(false)} /> : null}
        </BrokenDialog>
        <BrokenDialog onBroken={() => setFinding(false)}>
          {finding ? <Find open onClose={() => setFinding(false)} onShortcuts={() => setListing(true)} /> : null}
        </BrokenDialog>
        <AnswerBar />
      </PanelProvider>
    </ShellContext.Provider>
  );
}

function Bare({ text, page, testId }: { text: ReactNode; page: ReactNode; testId: string }) {
  return (
    <div className={FRAME} data-testid={testId}>
      <aside data-tone="deep" data-testid="panel" className={PANEL}>
        <div className="flex min-h-10 items-center">
          <Brand to={null} />
        </div>
        <div className={TEXT}>{text}</div>
      </aside>
      <main className={MAIN}>
        <div className={PAGE}>{page}</div>
      </main>
    </div>
  );
}

export function FrameFailure() {
  usePageTitle('This page stopped working');
  return (
    <Bare
      testId="frame-failure"
      page={null}
      text={
        <>
          <Say>This page stopped working.</Say>
          <div className="mt-4.5">
            <Button type="button" variant="deep" onClick={() => window.location.reload()}>
              Load it again
            </Button>
          </div>
        </>
      }
    />
  );
}

function Unreachable({ error, pending, onRetry }: { error: ApiError; pending: boolean; onRetry: () => void }) {
  const offline = error.kind === 'network';
  const title = offline ? 'The desk does not answer' : 'The desk could not sign you in';
  usePageTitle(title);

  useEffect(() => {
    if (pending || error.kind === 'unauthorized') return;
    const timer = window.setTimeout(onRetry, RETRY_MS);
    window.addEventListener('focus', onRetry);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', onRetry);
    };
  }, [error, pending, onRetry]);

  return (
    <Bare
      testId="session-error"
      page={null}
      text={
        <>
          <Say>{`${title}.`}</Say>
          <Sub>{offline ? 'It tries again by itself.' : besideTryAgain(describeApiError(error))}</Sub>
          <div className="mt-4.5">
            <Button type="button" variant="deep" onClick={focusingHeading(onRetry)}>
              Try again
            </Button>
          </div>
        </>
      }
    />
  );
}

function useLate(): boolean {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setLate(true), LATE_MS);
    return () => window.clearTimeout(timer);
  }, []);
  return late;
}

function BoardLists({ children }: { children: ReactNode }) {
  const api = useApi();
  const [lists] = useState(() => createBoardList(api, () => epochMs(nowIso()), LIST_FRESH_MS));
  return <BoardListContext.Provider value={lists}>{children}</BoardListContext.Provider>;
}

export function AppShell() {
  const api = useApi();
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const { resource, reload } = useResource(() => api.me(), 'me');
  const installation = useInstallation();
  const [failure, setFailure] = useState<ApiError | null>(null);
  const retry = useCallback(() => void reload(), [reload]);
  const [unsaved] = useState((): UnsavedPlace => ({ current: null }));
  const [newTicket] = useState(createNewTicketMemory);
  const [refused] = useState(createRefusedDrafts);
  const late = useLate();

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (refused.holds()) event.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [refused]);

  useEffect(() => {
    if (resource.state === 'error') setFailure(resource.error);
    if (resource.state === 'ready') setFailure(null);
  }, [resource]);

  useEffect(() => {
    if (resource.state === 'ready' && installation === null) void loadInstallation(api);
  }, [api, resource.state, installation]);

  const session = useMemo((): Session | null => {
    if (resource.state !== 'ready') return null;
    const endSession = async (): Promise<void> => {
      busy('Signing out');
      const result = await api.logout();
      if (!result.ok && result.error.kind !== 'unauthorized') {
        failed(`You are still signed in. ${describeApiError(result.error)}`, {
          name: 'Try again',
          run: () => inTurn(() => void endSession()),
          main: true,
        });
        return;
      }
      settle();
      unsaved.current?.(false)?.leave();
      forgetDrafts(browserDrafts());
      refused.clear();
      navigate('/login?signedOut=1', { replace: true });
    };
    const signOut = async (): Promise<void> => {
      const storage = browserDrafts();
      const kept = readDraft(storage, newTicketDraftName(resource.data.id));
      const commented = hasCommentDrafts(storage, resource.data.id);
      const typed = refused.holds() || commented || keepsSomething(kept, newTicket.files.length);
      const work = unsaved.current?.(typed) ?? (typed ? { question: SIGN_OUT_QUESTION } : null);
      if (work === null) return endSession();
      ask(
        work.question,
        { name: 'Leave', run: () => inTurn(() => void endSession()) },
        { name: 'Stay', main: true, escape: true, run: () => undefined },
      );
    };
    return { api, me: resource.data, signOut };
  }, [api, navigate, resource, unsaved, newTicket, refused]);

  const lost = resource.state === 'error' ? resource.error : failure;
  if (resource.state !== 'ready' && (lost !== null || late)) {
    if (lost?.kind === 'unauthorized') {
      return <Navigate to={`/login?returnTo=${encodeURIComponent(`${pathname}${search}`)}`} replace />;
    }
    return <Unreachable error={lost ?? NO_ANSWER} pending={lost === null} onRetry={retry} />;
  }
  if (session === null) {
    return (
      <div aria-busy="true">
        <Bare testId="session-loading" text={<Wait rows={4} />} page={<Wait rows={7} />} />
      </div>
    );
  }
  return (
    <SessionContext.Provider value={session}>
      <UnsavedContext.Provider value={unsaved}>
        <RefusedDraftsContext.Provider value={refused}>
          <BoardLists>
            <Frame newTicket={newTicket} />
          </BoardLists>
        </RefusedDraftsContext.Provider>
      </UnsavedContext.Provider>
    </SessionContext.Provider>
  );
}
