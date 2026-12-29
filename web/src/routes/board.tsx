import type { ApiResult, SavedBoardView, Ticket, TicketChoices } from '@web/api.ts';
import { edgeOf } from '@web/arrival-model.ts';
import { reloadIfQuiet, reloadUnlessBusy } from '@web/auto-refresh.ts';
import { done, failed } from '@web/bar.ts';
import {
  type BoardFilter,
  filterSearch,
  isFiltered,
  isWordsAlone,
  knownFilter,
  knownPeople,
  matches,
  NO_FILTER,
  ordered,
  readFilter,
} from '@web/board-filter-model.ts';
import {
  emptyBoard,
  groupsOf,
  type Neighbours,
  neighboursOf,
  olderByStatus,
  onBoard,
  poolOf,
  trailOf,
} from '@web/board-groups-model.ts';
import { useBoardList } from '@web/board-list-context.ts';
import { applyMovedTicket, bodySearchNotice, canForce } from '@web/board-model.ts';
import { narrowsOnServer, serverCanSayAll, serverQuery, unloadedOf } from '@web/board-server-model.ts';
import {
  describeViewError,
  filterOfView,
  keepView,
  keptAs,
  removeView,
  viewFiltersOf,
  withoutView,
  withView,
} from '@web/board-views-model.ts';
import { BoardBand, type SearchState } from '@web/components/board-band.tsx';
import type { Served } from '@web/components/board-filter-menu.tsx';
import { BoardGroup, groupId } from '@web/components/board-group.tsx';
import { ChangedNotice } from '@web/components/changed-notice.tsx';
import { BoardSkeleton, LoadFailure } from '@web/components/feedback.tsx';
import { KeepViewDialog } from '@web/components/keep-view-dialog.tsx';
import { Panel } from '@web/components/panel.tsx';
import type { ColumnActions, Drop } from '@web/components/status-column.tsx';
import type { CardContext } from '@web/components/ticket-card.tsx';
import { environmentName } from '@web/environment-names.ts';
import { focusHeadingAt } from '@web/focus-after-removal.ts';
import { nowIso } from '@web/format.ts';
import { ALL_PROJECTS_PARAM } from '@web/project-scope-model.ts';
import type { Resource } from '@web/resource-controller.ts';
import { number } from '@web/say.ts';
import { applyPlace, readPlace } from '@web/scroll-place.ts';
import { useSession } from '@web/session.tsx';
import { canAdminister } from '@web/settings-model.ts';
import { projectName, useShell } from '@web/shell.ts';
import { movesFrom } from '@web/status-moves.ts';
import { type Found, searchBoard } from '@web/ticket-search.ts';
import { BAR_REGION } from '@web/ui/bar-region.ts';
import { Button, linkButtonStyle } from '@web/ui/button.tsx';
import { Warn, Warnings } from '@web/ui/voice.tsx';
import { useAutoRefresh } from '@web/use-auto-refresh.ts';
import { type Shows, useHeld } from '@web/use-held.ts';
import { PHONE, useMediaQuery } from '@web/use-media-query.ts';
import { usePageTitle } from '@web/use-page-title.ts';
import { usePointedLast } from '@web/use-pointed-last.ts';
import { useResource } from '@web/use-resource.ts';
import { useStale } from '@web/use-stale.ts';
import { useTicketActions } from '@web/use-ticket-actions.ts';
import type { BoardScroll } from '@web/view-memory.ts';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';

const NOT_SEARCHED: Promise<ApiResult<Found | null>> = Promise.resolve({ ok: true, data: null });
const NOT_COUNTED: Promise<ApiResult<TicketChoices | null>> = Promise.resolve({ ok: true, data: null });
const NONE_OLDER: ReadonlyMap<string, number> = new Map();

function ready<T>(handle: { resource: Resource<T> }): T | null {
  return handle.resource.state === 'ready' ? handle.resource.data : null;
}

const ASIDE = 'max-w-206 px-12 py-9 max-wide:px-8 max-tablet:px-1.5 max-tablet:py-4';

function EmptyBoard({ says, connect, onFile }: { says: string; connect: string | null; onFile: (() => void) | null }) {
  return (
    <div data-testid="board-empty" className={ASIDE}>
      <p className="text-lg text-ink-quiet">{says}</p>
      <div className="mt-4 flex flex-wrap gap-2">
        {connect === null ? null : (
          <Link to={connect} className={linkButtonStyle('default')} data-testid="connect-source">
            Connect an error source
          </Link>
        )}
        {onFile === null ? null : (
          <Button variant={connect === null ? 'default' : 'outline'} onClick={onFile} data-testid="file-ticket">
            New ticket
          </Button>
        )}
      </div>
    </div>
  );
}

export function BoardPage() {
  const { api, me } = useSession();
  const shell = useShell();
  const { project, memory } = shell;
  const location = useLocation();
  const navigate = useNavigate();
  const phone = useMediaQuery(PHONE);
  const pointedLast = usePointedLast();
  usePageTitle('Board', projectName(shell, project));

  const lists = useBoardList();
  const board = useResource(() => lists.load(project), `board:${project ?? ''}`);
  const overview = useResource(() => api.projectOverview(), 'board-overview');
  const people = useResource(() => api.people(), 'board-people');
  const views = useResource(() => api.listBoardViews(), `board-views:${me.id}`);
  const setup = useResource(() => api.setup(), 'board-setup');

  const scope = project ?? '';
  const [kept] = useState(() => (memory.board?.held?.scope === scope ? memory.board.held : null));
  const stale = useStale(board.resource, scope, kept?.at ?? null);
  const data = ready(board);
  const latest = useMemo(() => {
    if (data === null) return null;
    const { tickets, total, statusTotals = null, workflow } = data;
    const edge = total > tickets.length ? edgeOf(tickets) : null;
    return { tickets, total, statusTotals, edge, loaded: tickets.length, workflow, feed: null };
  }, [data]);

  const seesGithub = me.githubVisible !== false;
  const listed = ready(people);
  const saved = ready(views);
  const asked = useMemo(() => readFilter(location.search), [location.search]);
  const complete = listed !== null;
  const wanted = useMemo(() => {
    const people = knownPeople({ people: listed ?? [], tickets: latest?.tickets ?? [], views: saved ?? [], me });
    return knownFilter(asked, people, { complete, seesGithub });
  }, [asked, listed, latest, saved, me, complete, seesGithub]);
  const projects = ready(overview)?.projects;
  const environments = useMemo(
    () => new Map((projects ?? []).map((entry) => [entry.key, entry.environments])),
    [projects],
  );
  const placeName = useCallback(
    (project: string, environment: string) => environmentName(environments.get(project), environment),
    [environments],
  );

  const beyond = latest !== null && latest.total > latest.tickets.length;
  const placesUnknown = beyond && wanted.environment !== null && overview.resource.state === 'loading';
  const askFrom = { meId: me.id, project, environments };
  const sent = beyond ? wanted : { ...NO_FILTER, words: asked.words, search: asked.search };
  const query = narrowsOnServer(sent) && !placesUnknown ? serverQuery(sent, askFrom) : null;
  const counting = beyond && !placesUnknown ? serverQuery(wanted, askFrom) : null;
  const search = useResource<Found | null>(
    () => (query === null ? NOT_SEARCHED : searchBoard(api, query)),
    `board-search:${JSON.stringify(query)}`,
  );
  const choices = useResource<TicketChoices | null>(
    () => (counting === null ? NOT_COUNTED : api.ticketChoices(counting)),
    `board-choices:${JSON.stringify(counting)}`,
  );
  const found = ready(search);
  const foundKeys = useMemo(
    () => (found === null ? null : new Set(found.tickets.map((ticket) => ticket.key))),
    [found],
  );

  const shows = useMemo((): Shows | undefined => {
    if (latest === null) return undefined;
    const facts = { now: nowIso(), seesGithub, found: foundKeys, placeName };
    return (ticket, newest) => onBoard([ticket], newest.workflow).length > 0 && matches(ticket, wanted, facts);
  }, [latest, wanted, seesGithub, foundKeys, placeName]);
  const held = useHeld(latest, scope, kept?.data ?? latest, shows);
  const { shown } = held;

  const known = useMemo(
    () => knownPeople({ people: listed ?? [], tickets: shown?.tickets ?? [], views: saved ?? [], me }),
    [listed, shown, saved, me],
  );
  const filter = useMemo(
    () => knownFilter(asked, known, { complete, seesGithub }),
    [asked, known, complete, seesGithub],
  );

  const pool = useMemo(
    () => (shown === null ? [] : poolOf(shown.tickets, shown.workflow, found?.tickets ?? null)),
    [shown, found],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: the time of the facts is read anew with the tickets
  const facts = useMemo(
    () => ({ now: nowIso(), seesGithub, found: foundKeys, placeName }),
    [seesGithub, foundKeys, pool, placeName],
  );
  const matched = useMemo(() => pool.filter((ticket) => matches(ticket, filter, facts)), [pool, filter, facts]);
  const sorted = useMemo(
    () => ordered(matched, filter.order, facts.now, held.ranks),
    [matched, filter.order, facts.now, held.ranks],
  );
  const [moved, setMoved] = useState<string | null>(null);
  const workflow = shown?.workflow ?? null;
  const truncated = shown !== null && shown.total > shown.tickets.length;
  const older = useMemo(
    () => (truncated && shown.statusTotals != null ? olderByStatus(shown.statusTotals, pool) : NONE_OLDER),
    [truncated, shown, pool],
  );
  const total = pool.length + [...older.values()].reduce((sum, rest) => sum + rest, 0);
  const unfiltered = !isFiltered(filter);
  const pending = placesUnknown || (query !== null && search.resource.state === 'loading');
  const answered = beyond && query !== null ? found : null;
  const unloaded = answered === null ? 0 : unloadedOf(answered);
  const columnOlder = useMemo(() => {
    if (unfiltered) return older;
    if (answered?.statusTotals == null || unloaded === 0 || !serverCanSayAll(filter)) return NONE_OLDER;
    return olderByStatus(answered.statusTotals, matched);
  }, [unfiltered, older, answered, unloaded, filter, matched]);
  const counted = unfiltered || columnOlder !== NONE_OLDER;
  const groups = useMemo(
    () => (workflow === null ? [] : groupsOf(workflow, sorted, moved, { older: columnOlder, counted })),
    [workflow, sorted, moved, columnOlder, counted],
  );
  const askAgain = useRef(() => undefined);
  askAgain.current = () => {
    if (!beyond) return;
    void search.reload();
    void choices.reload();
  };
  const adopted = useRef(held.version);
  useEffect(() => {
    const before = adopted.current;
    adopted.current = held.version;
    if (before > 0 && held.version > before) askAgain.current();
  }, [held.version]);

  const tickets = useRef(pool);
  tickets.current = pool;
  const follow = useRef<{ key: string; status: string } | null>(null);
  const landing = useRef<{ gone: string; to: Neighbours } | null>(null);
  const groupsNow = useRef(groups);
  groupsNow.current = groups;
  const actions = useTicketActions({
    workflow,
    aiClientUsed: true,
    onChanged: (ticket) => {
      held.mine(ticket.key);
      const before = tickets.current.find((entry) => entry.key === ticket.key);
      if (before !== undefined && before.status.key !== ticket.status.key) {
        setMoved(ticket.key);
        follow.current = { key: ticket.key, status: ticket.status.key };
      }
      if (before !== undefined && workflow !== null && onBoard([ticket], workflow).length === 0) {
        const to = neighboursOf(groupsNow.current, ticket.key);
        landing.current = to === null ? null : { gone: ticket.key, to };
      }
      board.update((current) => ({ ...current, ...applyMovedTicket(current.workflow, current, ticket) }));
      search.update((current) =>
        current === null || workflow === null
          ? current
          : { ...current, tickets: applyMovedTicket(workflow, current, ticket).tickets },
      );
      void board.reload();
      askAgain.current();
    },
  });
  useAutoRefresh({
    reload: async () => {
      const again = shown === null ? reloadIfQuiet(board) : reloadUnlessBusy(board);
      await Promise.all([again, reloadIfQuiet(overview)]);
    },
    paused: shell.creating || actions.pending.size > 0,
  });

  const [dragging, setDragging] = useState<Ticket | null>(null);
  const onDrag = useCallback((ticket: Ticket | null) => setDragging(ticket), []);
  const move = useRef(actions.move);
  move.current = actions.move;
  const onMove = useCallback((ticket: Ticket, status: string) => move.current(ticket, status), []);
  const onDrop = useCallback((key: string, status: string) => {
    setDragging(null);
    const ticket = tickets.current.find((entry) => entry.key === key);
    if (ticket !== undefined && ticket.status.key !== status) move.current(ticket, status);
  }, []);
  const dropOf = (status: string): Drop => {
    if (dragging === null || dragging.status.key === status || workflow === null) return null;
    return movesFrom(workflow, dragging).allowed.some((option) => option.key === status) ? 'allowed' : 'refused';
  };

  const address = `${location.pathname}${location.search}`;
  const [limits, setLimits] = useState<Record<string, number>>(() => ({ ...memory.board?.limits }));
  const foldKey = (status: string) => `${filterSearch(filter, project)} ${status}`;
  const columnActions: ColumnActions = {
    pending: actions.pending,
    onDrag,
    onDrop,
    onMove,
    onOpen: (status, opened) => setLimits((current) => ({ ...current, [foldKey(status)]: opened })),
  };

  const written = new URLSearchParams(location.search).get('project');
  const show = (next: BoardFilter, replace = false) => {
    void navigate({ pathname: '/board', search: filterSearch(next, written) }, { replace });
  };
  const openView = (view: SavedBoardView) => {
    const chosen = view.filters.origin.project;
    shell.choose(chosen);
    const several = (shell.projects?.length ?? 0) > 1;
    const inAddress = several ? (chosen ?? ALL_PROJECTS_PARAM) : chosen;
    void navigate({ pathname: '/board', search: filterSearch(filterOfView(view.filters, me.id), inAddress) });
  };
  const bringBack = async (view: SavedBoardView): Promise<void> => {
    const result = await api.createBoardView({ name: view.name, filters: view.filters });
    if (!result.ok) return failed(describeViewError(result.error, 'keep'));
    views.update((current) => withView(current, result.data));
  };
  const forget = async (view: SavedBoardView): Promise<void> => {
    const outcome = await removeView(api, view.id);
    if (!outcome.ok) return failed(outcome.message, { name: 'Try again', main: true, run: () => void forget(view) });
    views.update((current) => withoutView(current, view.id));
    done(`“${view.name}” is removed.`, () => void bringBack(view));
  };
  const [showingAll, setShowingAll] = useState(false);
  useEffect(() => {
    if (!showingAll || isFiltered(filter)) return;
    setShowingAll(false);
    focusHeadingAt('[data-testid^="board-group-"] h2');
  }, [showingAll, filter]);
  const [keeping, setKeeping] = useState(false);
  const justKept = useRef(false);
  useEffect(() => {
    if (keeping || !justKept.current) return undefined;
    justKept.current = false;
    const later = window.setTimeout(() => document.querySelector<HTMLElement>('[data-kept]')?.focus(), 0);
    return () => window.clearTimeout(later);
  }, [keeping]);
  const keep = async (name: string) => {
    const filters = viewFiltersOf(filter, project, me.id, known);
    const outcome = await keepView(api, name, filters, saved ?? []);
    if (outcome.ok) {
      if (saved === null) void views.reload();
      else views.update((current) => withView(current, outcome.value));
      done(`View kept as “${outcome.value.name}”.`);
      justKept.current = true;
    }
    return outcome;
  };

  const searchState: SearchState = {
    pending,
    saying: query !== null && query.bodies !== false ? 'Searching the texts of GitHub issues' : 'Searching',
    notice: found === null ? null : bodySearchNotice(found.coverage),
    retry: query !== null && search.resource.state === 'error' ? () => void search.reload() : null,
  };
  const served = ((): Served | null => {
    if (!beyond) return null;
    if (choices.resource.state === 'error') return { state: 'failed', retry: () => void choices.reload() };
    const data = ready(choices);
    if (data === null) return { state: 'loading' };
    return { state: 'ready', choices: data, counted: serverCanSayAll(wanted) && !wanted.search };
  })();

  const scroll = useRef<BoardScroll | null>(memory.board?.scroll ?? null);
  const node = useRef<HTMLDivElement | null>(null);
  const boardRef = useCallback(
    (element: HTMLDivElement | null) => {
      node.current = element;
      const left = scroll.current;
      if (element === null || left === null) return;
      scroll.current = null;
      if (left.address !== address) return;
      window.requestAnimationFrame(() => {
        element.scrollLeft = left.across;
        for (const [group, top] of Object.entries(left.groups)) {
          const list = element.querySelector(`[data-group="${group}"]`);
          if (list !== null) list.scrollTop = top;
        }
        applyPlace(left.page);
      });
    },
    [address],
  );
  const addressNow = useRef(address);
  addressNow.current = address;
  useLayoutEffect(
    () => () => {
      const element = node.current;
      if (element === null) return;
      const lists = [...element.querySelectorAll<HTMLElement>('[data-group]')];
      memory.board = {
        held: memory.board?.held ?? null,
        limits: memory.board?.limits ?? {},
        scroll: {
          address: addressNow.current,
          page: readPlace(),
          across: element.scrollLeft,
          groups: Object.fromEntries(lists.map((list) => [list.dataset.group ?? '', list.scrollTop])),
        },
      };
    },
    [memory],
  );

  useEffect(() => {
    memory.board = {
      held: shown === null ? null : { scope, data: shown, at: stale.loadedAt },
      limits,
      scroll: memory.board?.scroll ?? null,
    };
    const keys = trailOf(groups);
    if (keys.length > 0) memory.trail = { back: address, keys };
  });

  useEffect(() => {
    const wanted = landing.current;
    if (wanted === null || document.querySelector(`[data-ticket="${CSS.escape(wanted.gone)}"]`) !== null) return;
    landing.current = null;
    const active = document.activeElement;
    if (active !== null && active !== document.body && active.closest(`[${BAR_REGION}]`) === null) return;
    const card = wanted.to.keys
      .map((key) => document.querySelector<HTMLElement>(`[data-ticket="${CSS.escape(key)}"] [data-row]`))
      .find((found) => found !== null);
    const heading = document.getElementById(`${groupId(wanted.to.group)}-name`);
    if (card === undefined && heading !== null) heading.tabIndex = -1;
    (card ?? heading)?.focus({ preventScroll: true });
  });

  useEffect(() => {
    const wanted = follow.current;
    if (wanted === null) return;
    const card = document.querySelector<HTMLElement>(`[data-ticket="${CSS.escape(wanted.key)}"]`);
    if (card?.closest('[data-status]')?.getAttribute('data-status') !== wanted.status) return;
    follow.current = null;
    const active = document.activeElement;
    if (active !== null && active !== document.body && !active.matches('h1') && !card.contains(active)) return;
    card.querySelector<HTMLElement>('[data-row]')?.focus({ preventScroll: true });
    card.scrollIntoView({ block: 'nearest' });
  });

  const context = useMemo(
    (): CardContext | null =>
      workflow === null ? null : { meId: me.id, seesGithub, admin: canForce(me), workflow, names: known, environments },
    [workflow, me, seesGithub, known, environments],
  );

  const failure =
    shown === null && board.resource.state === 'error' && board.resource.error.kind !== 'unauthorized'
      ? board.resource.error
      : null;
  const matching = (): number | null => {
    if (unfiltered) return total;
    if (!beyond) return isWordsAlone(filter) && found !== null ? Math.max(matched.length, found.total) : matched.length;
    if (pending) return null;
    return answered !== null && serverCanSayAll(filter) ? matched.length + unloaded : matched.length;
  };

  const lookedAt = (): { loaded: number; total: number | null } | null => {
    if (!truncated || shown === null) return null;
    if (unfiltered) return { loaded: shown.tickets.length, total: older.size > 0 ? total : shown.total };
    if (pending) return null;
    if (answered === null) return { loaded: shown.tickets.length, total: null };
    if (unloaded === 0) return null;
    if (serverCanSayAll(filter)) return { loaded: matched.length, total: matched.length + unloaded };
    return { loaded: answered.tickets.length, total: null };
  };

  const body = (() => {
    if (shown === null || context === null) return failure === null ? <BoardSkeleton columns={4} /> : null;
    if (pool.length === 0) {
      const empty = emptyBoard({
        admin: canAdminister(me),
        project,
        projects: ready(overview)?.projects ?? null,
        admins: ready(setup)?.admins ?? [],
      });
      const files = shell.canStartTicket && me.role !== 'collector';
      return <EmptyBoard {...empty} onFile={files ? shell.startTicket : null} />;
    }
    if (matched.length === 0 && !searchState.pending) {
      return (
        <div data-testid="board-no-match" className={ASIDE}>
          <p className="text-lg text-ink-quiet">
            {beyond && !(answered !== null && unloaded === 0) ? 'None of the loaded tickets fits.' : 'No ticket fits.'}
          </p>
          <Button
            variant="outline"
            className="mt-3"
            onClick={() => {
              setShowingAll(true);
              show(NO_FILTER);
            }}
          >
            Show all {number(total)}
          </Button>
        </div>
      );
    }
    return (
      <div
        ref={boardRef}
        data-testid="board"
        className="grid min-h-0 flex-1 grid-cols-[repeat(4,minmax(17.5rem,1fr))] gap-[clamp(0.875rem,1.8vw,1.625rem)] overflow-x-auto overflow-y-hidden min-[75rem]:grid-cols-[repeat(4,minmax(13.75rem,1fr))] max-desk:h-[calc(100dvh-1.25rem)] max-desk:flex-none max-tablet:block max-tablet:h-auto max-tablet:overflow-visible"
      >
        {groups.map((group) => (
          <BoardGroup
            key={group.key}
            group={group}
            context={context}
            actions={columnActions}
            dropOf={dropOf}
            phone={phone}
            openedOf={(status) => limits[foldKey(status)] ?? 0}
            quiet={pointedLast}
          />
        ))}
      </div>
    );
  })();

  return (
    <>
      <Panel band>
        {failure !== null ? (
          <LoadFailure what="The board" error={failure} onRetry={() => void board.reload()} testId="board-error" />
        ) : (
          <BoardBand
            facts={
              shown === null
                ? null
                : {
                    scope: { tickets: pool, filter, facts, meId: me.id, known, onFilter: show, served },
                    views: {
                      views: views.resource,
                      onOpen: openView,
                      onRemove: (view) => void forget(view),
                      onRetry: () => void views.reload(),
                    },
                    matched: matching(),
                    total,
                    groups,
                    kept: isFiltered(filter) ? keptAs(saved ?? [], filter, project, me.id) : null,
                    truncated: lookedAt(),
                  }
            }
            search={searchState}
            onOrder={(order) => show({ ...filter, order })}
            onShowAll={() => show(NO_FILTER)}
            onKeep={() => setKeeping(true)}
          />
        )}
        <Warnings className="col-span-full w-full">
          {stale.sentence === null ? null : <Warn data-testid="board-refresh-error">{stale.sentence}</Warn>}
        </Warnings>
      </Panel>
      <div className="relative flex min-h-0 flex-1 flex-col gap-2">
        <ChangedNotice
          waiting={held.waiting}
          onShow={held.show}
          heading='[data-testid^="board-group-"] h2'
          className="desk:absolute desk:top-auto desk:bottom-6 desk:left-1/2 desk:m-0 desk:h-auto desk:-translate-x-1/2"
        />
        {body}
      </div>
      {keeping ? <KeepViewDialog onKeep={keep} onClose={() => setKeeping(false)} /> : null}
    </>
  );
}
