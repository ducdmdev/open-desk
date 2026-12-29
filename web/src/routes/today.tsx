import type { ActivityFeed, ProjectView, SetupState, Workflow } from '@web/api.ts';
import { edgeOf, type Held } from '@web/arrival-model.ts';
import { reloadIfQuiet, reloadUnlessBusy } from '@web/auto-refresh.ts';
import { canForce } from '@web/board-model.ts';
import { type ChangeContext, type FeedEntry, feedEntries, outcomesFirst } from '@web/change-model.ts';
import { ChangedNotice } from '@web/components/changed-notice.tsx';
import { LoadFailure } from '@web/components/feedback.tsx';
import { NothingConnected } from '@web/components/nothing-connected.tsx';
import { Panel } from '@web/components/panel.tsx';
import { ProjectStands } from '@web/components/project-stands.tsx';
import { PromptDialog } from '@web/components/prompt-dialog.tsx';
import { Scope } from '@web/components/scope.tsx';
import { DeskStillToAdd } from '@web/components/still-to-add.tsx';
import type { RowContext } from '@web/components/ticket-row.tsx';
import { NewsView } from '@web/components/today-news.tsx';
import { type PanelFacts, TodayPanel, TroubleWords } from '@web/components/today-panel.tsx';
import { type Loaded, type SinceFeed, SinceSection, TicketSection } from '@web/components/today-sections.tsx';
import { environmentName } from '@web/environment-names.ts';
import { focusHeadingAt } from '@web/focus-after-removal.ts';
import { nowIso } from '@web/format.ts';
import { useInstallationName } from '@web/installation.ts';
import type { Resource } from '@web/resource-controller.ts';
import { moment } from '@web/say.ts';
import { applyPlace, readPlace, watchPlace } from '@web/scroll-place.ts';
import { useSession } from '@web/session.tsx';
import { canAdminister } from '@web/settings-model.ts';
import { PROJECTS_PATH, projectSettingsPath } from '@web/settings-pages-model.ts';
import { projectName, useShell } from '@web/shell.ts';
import { answerPath } from '@web/ticket-key.ts';
import {
  inScope,
  needsPerson,
  openS1Of,
  PILE_NAMES,
  type Piles,
  pilesOf,
  projectStands,
  quietHeadline,
  readTodayAddress,
  type Standing,
  sickSources,
  standingsOf,
  type TodayAddress,
  todaySearch,
  troubleOf,
  waitingOf,
  worstOf,
  yoursBelow,
} from '@web/today-model.ts';
import { canConnect, NO_SOURCE, NO_TICKET_YET, tellAdmins, waitingForYou } from '@web/today-words.ts';
import { Button, linkButtonStyle } from '@web/ui/button.tsx';
import { Say, Sub, Warn, Warnings } from '@web/ui/voice.tsx';
import { Wait } from '@web/ui/wait.tsx';
import { useAutoRefresh } from '@web/use-auto-refresh.ts';
import { useHeld } from '@web/use-held.ts';
import { usePageTitle } from '@web/use-page-title.ts';
import { type Stale, useStale } from '@web/use-stale.ts';
import { type TicketActions, useTicketActions } from '@web/use-ticket-actions.ts';
import { useTodayData } from '@web/use-today.ts';
import type { KeptNews, Place, TodayMemory, TodaySides } from '@web/view-memory.ts';
import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link, useLocation, useNavigate } from 'react-router';

const AT_ONCE = { needs: 6, yours: 6, pile: 10, news: 20 } as const;
const IN_THE_FEED = 6;
const MORE = 20;
const AT_TOP: Place = { main: 0, window: 0 };
const COLUMN = 'max-w-206';
const HEADINGS = '[data-testid^="today-"] h2';

type Part = keyof typeof AT_ONCE;

type TodayData = ReturnType<typeof useTodayData>;

type Kept = TodayMemory['held'];

const FirstRunGuide = lazy(async () => ({
  default: (await import('@web/components/first-run-guide.tsx')).FirstRunGuide,
}));

function ready<T>(handle: { resource: Resource<T> }): T | null {
  return handle.resource.state === 'ready' ? handle.resource.data : null;
}

function Loading() {
  return (
    <div aria-busy="true" data-testid="today-loading" className={COLUMN}>
      <Wait rows={7} />
    </div>
  );
}

function sourcesPath(covered: readonly { key: string }[]): string {
  const [only, another] = covered;
  if (only === undefined || another !== undefined) return PROJECTS_PATH;
  return projectSettingsPath(only.key, 'sources');
}

function reportedIn(sides: TodaySides, project: string | null): boolean {
  const covered = inScope(sides.overview?.projects ?? [], project);
  return covered.some((entry) => entry.sources.length > 0);
}

function EmptyToday({
  project,
  name,
  sides,
  stale,
}: {
  project: string | null;
  name: string | null;
  sides: TodaySides;
  stale: string | null;
}) {
  const { me } = useSession();
  const shell = useShell();
  const admin = canAdminister(me);
  const projects = sides.overview?.projects ?? null;
  const covered = projects === null ? null : inScope(projects, project);
  const missing = covered?.every((entry) => entry.sources.length === 0) ?? false;
  const trouble = projects === null ? [] : troubleOf(sickSources(projects, project), nowIso());
  const admins = sides.setup?.admins ?? [];
  const connects = admin && missing;
  return (
    <Panel>
      <Scope />
      <Say data-testid="today-empty">{name === null ? 'No tickets yet.' : `No tickets in ${name} yet.`}</Say>
      {missing ? (
        <Sub>
          {NO_SOURCE}
          {admin ? null : ` ${canConnect(admins)}`}
        </Sub>
      ) : null}
      <div className="mt-4.5 flex flex-wrap items-center gap-2 max-tablet:mt-3.5">
        {connects ? (
          <Link to={sourcesPath(covered ?? [])} className={linkButtonStyle('deep')} data-testid="connect-source">
            Connect an error source
          </Link>
        ) : null}
        {shell.canStartTicket ? (
          <Button variant={connects ? 'deep-outline' : 'deep'} onClick={shell.startTicket} data-testid="file-ticket">
            New ticket
          </Button>
        ) : null}
      </div>
      <Warnings>
        {trouble.length === 0 ? null : (
          <Warn data-testid="today-trouble">
            <TroubleWords parts={trouble} admin={admin} />
            {admin ? null : ` ${tellAdmins(admins)}`}
          </Warn>
        )}
        {stale === null ? null : <Warn data-testid="today-refresh-error">{stale}</Warn>}
      </Warnings>
    </Panel>
  );
}

type Changes = {
  feed: ActivityFeed | null;
  entries: readonly FeedEntry[];
  resource: Resource<ActivityFeed>;
  retry: () => void;
};

function sinceFeed({ feed, entries, resource, retry }: Changes): Loaded<SinceFeed> {
  if (feed !== null) {
    const { tickets, throughClients } = feed.totals;
    return { state: 'ready', data: { entries, tickets, throughClients } };
  }
  return resource.state === 'error' ? { state: 'failed', retry } : { state: 'loading' };
}

function shownKeys(
  view: TodayAddress['show'],
  piles: Piles,
  needs: readonly Standing[],
  entries: readonly FeedEntry[],
  yours: readonly Standing[],
): string[] {
  const keyOf = (standing: Standing) => standing.ticket.key;
  if (view === 'news') return [];
  if (view !== null) return piles[view].map(keyOf);
  const told = entries.slice(0, IN_THE_FEED).map((entry) => entry.ticket.key);
  return [...new Set([...needs.map(keyOf), ...told, ...yours.map(keyOf)])];
}

type Snapshot = { shown: Held; ranks: ReadonlyMap<string, number>; waiting: number; show: () => void };

type BodyProps = {
  project: string | null;
  data: TodayData;
  snapshot: Snapshot;
  sides: TodaySides;
  actions: TicketActions;
  address: TodayAddress;
  onAddress: (next: Partial<TodayAddress>) => void;
  limitOf: (part: Part) => number;
  onMore: (part: Part) => void;
  allProjects: boolean;
  onAllProjects: () => void;
  above: ReactNode;
  stale: string | null;
  news: KeptNews | null;
  onKeepNews: (news: KeptNews) => void;
};

function changeContext(
  meId: string,
  workflow: Workflow,
  sides: TodaySides,
  names: ReadonlyMap<string, string>,
  deskName: string,
  listed: readonly ProjectView[] | null,
): ChangeContext {
  const projects = sides.overview?.projects ?? [];
  const found = (key: string) => projects.find((project) => project.key === key);
  return {
    meId,
    statuses: workflow.statuses,
    projectName: (key) => found(key)?.name ?? key,
    environmentName: (project, key) => environmentName(found(project)?.environments, key),
    personName: (id) => names.get(id) ?? null,
    deskName,
    ownRepos: (key) => listed?.find((project) => project.key === key)?.repos.map((setting) => setting.repo) ?? null,
  };
}

function TodayBody({
  project,
  data,
  snapshot,
  sides,
  actions,
  address,
  onAddress,
  limitOf,
  onMore,
  allProjects,
  onAllProjects,
  above,
  stale,
  news,
  onKeepNews,
}: BodyProps) {
  const { me } = useSession();
  const { memory, boardPath, projects: listed } = useShell();
  const location = useLocation();
  const deskName = useInstallationName();
  const { shown, ranks, waiting, show } = snapshot;
  const view = address.show;
  const now = nowIso();
  const seesGithub = me.githubVisible !== false;
  const projects = sides.overview?.projects ?? [];
  const names = new Map((sides.people ?? []).map((person) => [person.id, person.displayName ?? person.handle]));
  const standings = standingsOf(shown.tickets, { id: me.id, seesGithub }, shown.workflow, now).map((standing) => ({
    ...standing,
    urgency: ranks.get(standing.ticket.key) ?? standing.urgency,
  }));
  const piles = pilesOf(standings, me.id);
  const needs = needsPerson(piles);
  const yours = yoursBelow(piles, needs);
  const context = changeContext(me.id, shown.workflow, sides, names, deskName, listed);
  const entries = shown.feed === null ? [] : outcomesFirst(feedEntries(shown.feed, context));
  const fresh = entries.filter((entry) =>
    needs.every((standing) => standing.asks === null || standing.ticket.key !== entry.ticket.key),
  );

  const keys = shownKeys(view, piles, needs.slice(0, limitOf('needs')), fresh, yours.slice(0, limitOf('yours'))).join(
    ' ',
  );
  const back = `${location.pathname}${location.search}`;
  useEffect(() => {
    if (keys !== '') memory.trail = { back, keys: keys.split(' ') };
  }, [memory, back, keys]);
  const onTrail = useCallback(
    (told: readonly string[]) => {
      if (told.length > 0) memory.trail = { back, keys: told };
    },
    [memory, back],
  );

  const openS1 = openS1Of(standings);
  const waits = waitingOf(needs);
  const loaded = shown.loaded ?? shown.tickets.length;
  const countedTo = shown.total > loaded ? loaded : null;
  const quiet = quietHeadline(sides.overview?.projects ?? null, project, standings);
  const facts: PanelFacts = {
    standings: piles,
    openS1,
    worst: worstOf(openS1),
    trouble: troubleOf(sickSources(projects, project), now),
    admins: sides.setup?.admins ?? [],
    quiet,
    sourcesAt: canAdminister(me) && quiet === NO_SOURCE ? sourcesPath(inScope(projects, project)) : null,
    muted: shown.tickets.filter((ticket) => ticket.muted === true).length,
    news: shown.feed === null ? null : { changes: shown.feed.totals.changes, since: shown.feed.since },
    waiting:
      waits === null
        ? null
        : {
            says: waitingForYou(waits.openOnEach),
            to: waits.only === null ? null : answerPath(waits.only.key, waits.only.question),
          },
    counted: countedTo === null ? null : { shown: countedTo, total: shown.total },
    clientMissing: sides.aiClientUsed === false,
    stale,
  };
  const rows: RowContext = {
    meId: me.id,
    admin: canForce(me),
    seesGithub,
    now,
    workflow: shown.workflow,
    names,
    projects,
    actions,
  };
  const retry = () => void data.feed.reload();
  const overview = () => onAddress({ show: null });
  const [turnedTo, setTurnedTo] = useState<TodayAddress['show'] | undefined>(undefined);
  const turnTo = (next: Partial<TodayAddress> & Pick<TodayAddress, 'show'>) => {
    setTurnedTo(next.show);
    onAddress(next);
  };
  useEffect(() => {
    if (turnedTo === undefined || view !== turnedTo) return;
    setTurnedTo(undefined);
    focusHeadingAt(HEADINGS);
  }, [turnedTo, view]);
  const [toNeeds, setToNeeds] = useState(false);
  const showNeeds = () => {
    if (view !== null) overview();
    setToNeeds(true);
  };
  useEffect(() => {
    if (!toNeeds || view !== null) return;
    const frame = window.requestAnimationFrame(() => {
      const section = document.querySelector<HTMLElement>('[data-testid="today-needs"]');
      section?.scrollIntoView({ block: 'start' });
      section?.querySelector<HTMLElement>('[data-row]')?.focus({ preventScroll: true });
      setToNeeds(false);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [toNeeds, view]);

  const body = (() => {
    if (view === 'news') {
      const page = { feed: shown.feed, failed: data.feed.resource.state === 'error', retry, waiting, show };
      return (
        <NewsView
          address={address}
          project={project}
          page={page}
          workflow={shown.workflow}
          context={context}
          people={sides.people}
          limit={limitOf('news')}
          onMore={() => onMore('news')}
          onView={onAddress}
          onOverview={() => turnTo({ show: null })}
          onTrail={onTrail}
          left={news}
          onKeep={onKeepNews}
        />
      );
    }
    if (view !== null) {
      return (
        <TicketSection
          id="today-pile"
          title={PILE_NAMES[view].heading}
          empty={PILE_NAMES[view].empty}
          rows={piles[view]}
          limit={limitOf('pile')}
          onMore={() => onMore('pile')}
          context={rows}
          actions={
            <Button variant="text" onClick={() => turnTo({ show: null })}>
              Back to the overview
            </Button>
          }
        />
      );
    }
    return (
      <>
        {needs.length === 0 ? null : (
          <TicketSection
            id="today-needs"
            title="Needs a person"
            rows={needs}
            limit={limitOf('needs')}
            onMore={() => onMore('needs')}
            why
            context={rows}
          />
        )}
        <SinceSection
          title={shown.feed === null ? 'Since your last visit' : `Since ${moment(shown.feed.since, now)}`}
          feed={sinceFeed({ feed: shown.feed, entries: fresh, resource: data.feed.resource, retry })}
          quoted={fresh.length < entries.length}
          onAll={() => turnTo({ show: 'news', by: null, since: 'visit' })}
          onClients={() => turnTo({ show: 'news', by: 'clients', since: 'visit' })}
          now={now}
        />
        {yours.length === 0 ? null : (
          <TicketSection
            id="today-yours"
            title="Your tickets"
            rows={yours}
            limit={limitOf('yours')}
            onMore={() => onMore('yours')}
            context={rows}
          />
        )}
        {project === null && projects.length > 1 ? (
          <ProjectStands
            stands={projectStands(projects, standings, now)}
            all={allProjects}
            onAll={onAllProjects}
            now={now}
            admin={canAdminister(me)}
          />
        ) : null}
      </>
    );
  })();

  return (
    <>
      <TodayPanel
        facts={facts}
        view={view}
        onView={(next) => onAddress({ show: next, by: null, since: 'visit' })}
        onWaiting={showNeeds}
        admin={canAdminister(me)}
        seesGithub={seesGithub}
        boardLink={(params) => `${boardPath}${boardPath.includes('?') ? '&' : '?'}${params}`}
        now={now}
      />
      {view === 'news' ? null : <ChangedNotice waiting={waiting} onShow={show} heading={HEADINGS} />}
      <div className="flex flex-col gap-10.5 max-tablet:gap-7.5">
        {above}
        {body}
      </div>
    </>
  );
}

function TodayContent({
  project,
  name,
  data,
  kept,
  sides,
  above,
  stale,
}: {
  project: string | null;
  name: string | null;
  data: TodayData;
  kept: Kept;
  sides: TodaySides;
  above: ReactNode;
  stale: Stale;
}) {
  const shell = useShell();
  const { memory } = shell;
  const location = useLocation();
  const navigate = useNavigate();
  const address = readTodayAddress(location.search);
  const scope = project ?? '';
  const viewKey = `${scope}:${address.show ?? ''}:${address.by ?? ''}:${address.since}`;
  const board = ready(data.board);
  const feed = ready(data.feed);
  const waitsForFeed = data.feed.resource.state === 'loading' && (kept?.data.feed ?? null) !== null;
  const latest = useMemo(() => {
    if (board === null || waitsForFeed) return null;
    const loaded = board.loaded ?? board.tickets.length;
    const edge = board.total > loaded ? edgeOf(board.tickets.slice(0, loaded)) : null;
    return { tickets: board.tickets, total: board.total, loaded, edge, workflow: board.workflow, feed };
  }, [board, feed, waitsForFeed]);
  const held = useHeld(latest, scope, kept?.data ?? latest);
  const { shown } = held;
  const [limits, setLimits] = useState<Record<string, number>>(() => ({ ...memory.today?.limits }));
  const [allProjects, setAllProjects] = useState(() => memory.today?.allProjects ?? false);
  const places = useRef<Record<string, Place>>({ ...memory.today?.places });
  const news = useRef(memory.today?.news ?? null);
  const keepNews = useCallback(
    (next: KeptNews) => {
      news.current = next;
      if (memory.today !== null) memory.today.news = next;
    },
    [memory],
  );
  const stopWatching = useRef<(() => void) | null>(null);
  const follow = useRef<string | null>(null);
  const actions = useTicketActions({
    workflow: shown?.workflow ?? null,
    aiClientUsed: sides.aiClientUsed !== false,
    onChanged: (ticket) => {
      held.mine(ticket.key);
      follow.current = ticket.key;
      void data.board.reload();
      void data.feed.reload();
    },
  });
  useAutoRefresh({
    reload: async () => {
      await Promise.all([reloadUnlessBusy(data.board), reloadIfQuiet(data.feed), reloadIfQuiet(data.overview)]);
    },
    paused: shell.creating || actions.pending.size > 0,
  });

  const drawn = shown !== null;
  const openView = useRef(viewKey);
  openView.current = viewKey;
  useEffect(() => {
    if (!drawn) return;
    applyPlace(places.current[viewKey] ?? AT_TOP);
    const stop = watchPlace(() => {
      places.current[viewKey] = readPlace();
    });
    stopWatching.current = stop;
    return stop;
  }, [drawn, viewKey]);
  useLayoutEffect(
    () => () => {
      if (stopWatching.current === null) return;
      places.current[openView.current] = readPlace();
      stopWatching.current();
    },
    [],
  );

  useEffect(() => {
    const key = follow.current;
    if (key === null || shown === null) return;
    follow.current = null;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    document
      .querySelector<HTMLElement>(`[data-ticket="${CSS.escape(key)}"] [data-row]`)
      ?.focus({ preventScroll: true });
  }, [shown]);

  useEffect(() => {
    memory.today = {
      places: places.current,
      limits,
      allProjects,
      news: news.current,
      held: shown === null ? null : { scope, data: shown, sides, at: stale.loadedAt },
    };
  });

  const limitOf = (part: Part) => limits[`${viewKey}:${part}`] ?? AT_ONCE[part];
  const onMore = (part: Part) => {
    const key = `${viewKey}:${part}`;
    setLimits((current) => ({ ...current, [key]: (current[key] ?? AT_ONCE[part]) + MORE }));
  };
  const onAddress = (next: Partial<TodayAddress>) => {
    places.current[viewKey] = readPlace();
    void navigate({ pathname: location.pathname, search: todaySearch(location.search, next) });
  };

  const page = (() => {
    if (shown === null) return <Loading />;
    if (shown.tickets.length === 0 && (shown.feed?.tickets.length ?? 0) === 0) {
      return (
        <>
          <EmptyToday project={project} name={name} sides={sides} stale={stale.sentence} />
          {above}
          {reportedIn(sides, project) ? (
            <p className="text-md text-ink-quiet" data-testid="today-waiting-for-errors">
              {NO_TICKET_YET}
            </p>
          ) : null}
        </>
      );
    }
    return (
      <TodayBody
        project={project}
        data={data}
        snapshot={{ shown, ranks: held.ranks, waiting: held.waiting, show: held.show }}
        sides={sides}
        actions={actions}
        address={address}
        onAddress={onAddress}
        limitOf={limitOf}
        onMore={onMore}
        allProjects={allProjects}
        onAllProjects={() => setAllProjects(true)}
        above={above}
        stale={stale.sentence}
        news={news.current}
        onKeepNews={keepNews}
      />
    );
  })();

  return (
    <>
      <div className={COLUMN}>{page}</div>
      {actions.prompt === null ? null : <PromptDialog text={actions.prompt} onClose={actions.closePrompt} />}
    </>
  );
}

function AwaitingProgram({ admins, used, data }: { admins: readonly string[]; used: boolean; data: TodayData }) {
  useAutoRefresh({
    reload: async () => {
      await Promise.all([data.setup.reload(), data.board.reload()]);
    },
    paused: false,
  });
  return <NothingConnected admins={admins} aiClientUsed={used} />;
}

export function TodayPage() {
  const { me } = useSession();
  const shell = useShell();
  const { project, memory } = shell;
  const name = projectName(shell, project);
  const data = useTodayData(project);
  const [guideFrom, setGuideFrom] = useState<SetupState | null>(null);
  const [guideLeft, setGuideLeft] = useState(false);
  const [guideClosed, setGuideClosed] = useState(false);
  const kept = memory.today?.held?.scope === (project ?? '') ? memory.today.held : null;
  const boardStale = useStale(data.board.resource, project ?? '', kept?.at ?? null);
  const feedStale = useStale(data.feed.resource, project ?? '', kept?.at ?? null);
  const sides: TodaySides = {
    overview: ready(data.overview) ?? kept?.sides.overview ?? null,
    setup: ready(data.setup) ?? kept?.sides.setup ?? null,
    people: ready(data.people) ?? kept?.sides.people ?? null,
    aiClientUsed: ready(data.setup)?.aiClientUsed ?? kept?.sides.aiClientUsed ?? me.aiClientUsed ?? null,
  };

  const admin = canAdminister(me);
  const setup = ready(data.setup);
  const open = setup !== null && !setup.closed && !guideClosed;
  const nothingYet = open && setup.firstTicket === null && !setup.have.tickets;
  if (guideFrom === null && !guideLeft && admin && nothingYet) setGuideFrom(setup);
  const unconnected = !admin && nothingYet && setup.source === null;
  const newDesk = guideFrom !== null || unconnected;
  usePageTitle(newDesk ? 'A new desk' : 'Today', newDesk ? null : name);
  const leaveGuide = () => {
    setGuideLeft(true);
    setGuideFrom(null);
    data.expire();
    void Promise.all([data.board.reload(), data.feed.reload(), data.overview.reload(), data.setup.reload()]);
  };
  const closeGuide = () => {
    setGuideClosed(true);
    leaveGuide();
  };
  if (guideFrom !== null) {
    return (
      <Suspense fallback={<Loading />}>
        <FirstRunGuide initial={guideFrom} onClosed={closeGuide} onLeave={leaveGuide} />
      </Suspense>
    );
  }
  if (unconnected) return <AwaitingProgram admins={setup.admins} used={setup.aiClientUsed} data={data} />;

  const board = data.board.resource;
  if (kept === null) {
    const empty = board.state === 'ready' && board.data.tickets.length === 0;
    const deciding = empty && data.setup.resource.state === 'loading';
    const unread = sides.overview === null && data.overview.resource.state === 'loading';
    const signedOut = board.state === 'error' && board.error.kind === 'unauthorized';
    if (board.state === 'loading' || deciding || unread || signedOut) return <Loading />;
    if (board.state === 'error') {
      return (
        <Panel>
          <Scope />
          <LoadFailure what="Today" error={board.error} onRetry={() => void data.board.reload()} testId="today-error" />
        </Panel>
      );
    }
  }

  const known = guideClosed ? null : sides.setup;
  const past = known !== null && !known.closed && (known.firstTicket !== null || known.have.tickets);
  const above =
    admin && past ? (
      <DeskStillToAdd project={project ?? known.project?.key ?? null} setup={known} onClosed={closeGuide} />
    ) : null;
  const stale = boardStale.sentence === null ? { ...boardStale, sentence: feedStale.sentence } : boardStale;
  return (
    <TodayContent project={project} name={name} data={data} kept={kept} sides={sides} above={above} stale={stale} />
  );
}
