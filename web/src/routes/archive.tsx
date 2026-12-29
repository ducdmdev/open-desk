import type { ApiClient, ApiResult, DeskPerson, Ticket, TicketList, Workflow } from '@web/api.ts';
import {
  ARCHIVE_KINDS,
  ARCHIVE_STEP,
  type ArchiveAddress,
  type ArchiveKind,
  archiveNote,
  archiveReply,
  archiveSearch,
  broughtBack,
  broughtBackTo,
  closedOnBoard,
  type EndingReader,
  endingOf,
  errorsLine,
  KIND_WORDS,
  type Moved,
  NO_WAY,
  readArchiveAddress,
  shelfOf,
  shownOfOldPage,
  sourceOfKind,
} from '@web/archive-model.ts';
import { edgeOf, type Held } from '@web/arrival-model.ts';
import { autoRefreshPaused } from '@web/auto-refresh.ts';
import { busy, done, failed, inTurn, settle } from '@web/bar.ts';
import { useBoardList } from '@web/board-list-context.ts';
import { canForce, canRetry, describeApiError, isArchiveStatus, statusOptions } from '@web/board-model.ts';
import { ChangedNotice } from '@web/components/changed-notice.tsx';
import { LoadFailure } from '@web/components/feedback.tsx';
import { Level } from '@web/components/level.tsx';
import { Panel } from '@web/components/panel.tsx';
import { Scope } from '@web/components/scope.tsx';
import { focusAfterRemoval } from '@web/focus-after-removal.ts';
import { nowIso } from '@web/format.ts';
import { ALL_PROJECTS_PARAM } from '@web/project-scope-model.ts';
import type { Resource } from '@web/resource-controller.ts';
import { glue, number } from '@web/say.ts';
import { applyPlace, readPlace, watchPlace } from '@web/scroll-place.ts';
import { useSession } from '@web/session.tsx';
import { canAdminister } from '@web/settings-model.ts';
import { WORKFLOW_PATH } from '@web/settings-pages-model.ts';
import { projectName, useShell } from '@web/shell.ts';
import { headlineText } from '@web/today-model.ts';
import { Button } from '@web/ui/button.tsx';
import { DropdownMenuItem } from '@web/ui/dropdown-menu.tsx';
import { Heading } from '@web/ui/heading.tsx';
import { Input } from '@web/ui/input.tsx';
import { Row, Rows } from '@web/ui/row.tsx';
import { Say, Sub, Warn, Warnings } from '@web/ui/voice.tsx';
import { Wait } from '@web/ui/wait.tsx';
import { Word } from '@web/ui/word.tsx';
import { useAutoRefresh } from '@web/use-auto-refresh.ts';
import { useHeld } from '@web/use-held.ts';
import { useNewRows } from '@web/use-new-rows.ts';
import { usePageTitle } from '@web/use-page-title.ts';
import { useResource } from '@web/use-resource.ts';
import { useStale } from '@web/use-stale.ts';
import { useTicketActions } from '@web/use-ticket-actions.ts';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';

const CHOOSE = 'font-semibold underline decoration-deep-word decoration-2 underline-offset-5';
const TYPING_MS = 250;
const SLOW_MS = 400;
const FIELD_FROM = 9;
const PAGE_LIMIT = 200;
const CLOSED_HEADING = '[data-testid="archive-closed"] h2';
const KEPT_HEADING = '[data-testid="archive-kept"] h2';

type ArchiveQuery = ArchiveAddress & { project: string | null; shown: number };

type ArchiveData = {
  scope: string;
  query: ArchiveQuery;
  workflow: Workflow;
  closed: Ticket[];
  closedTotal: number;
  archived: Ticket[];
  found: number;
  total: number;
};

async function loadArchivedRows(api: ApiClient, query: ArchiveQuery): Promise<ApiResult<TicketList>> {
  const words = query.words.trim();
  const tickets: Ticket[] = [];
  let answer: ApiResult<TicketList>;
  do {
    answer = await api.listArchive({
      text: words === '' ? null : words,
      source: sourceOfKind(query.kind),
      project: query.project,
      limit: Math.min(PAGE_LIMIT, query.shown - tickets.length),
      offset: tickets.length,
      bodies: query.search,
    });
    if (!answer.ok) return answer;
    tickets.push(...answer.data.tickets);
  } while (answer.data.tickets.length > 0 && tickets.length < Math.min(query.shown, answer.data.total));
  return { ok: true, data: { ...answer.data, tickets } };
}

async function loadTotal(api: ApiClient, query: ArchiveQuery, found: number): Promise<ApiResult<number>> {
  if (query.words.trim() === '') return { ok: true, data: found };
  const answer = await api.listArchive({
    text: null,
    source: sourceOfKind(query.kind),
    project: query.project,
    limit: 1,
    offset: 0,
  });
  return answer.ok ? { ok: true, data: answer.data.total } : answer;
}

async function loadArchivePage(api: ApiClient, query: ArchiveQuery): Promise<ApiResult<ArchiveData>> {
  const [workflow, closed, archived] = await Promise.all([
    api.workflow(),
    api.listClosedOnBoard({ project: query.project, source: sourceOfKind(query.kind), limit: PAGE_LIMIT }),
    loadArchivedRows(api, query),
  ]);
  if (!workflow.ok) return workflow;
  if (!closed.ok) return closed;
  if (!archived.ok) return archived;
  const total = await loadTotal(api, query, archived.data.total);
  if (!total.ok) return total;
  return {
    ok: true,
    data: {
      scope: JSON.stringify(query),
      query,
      workflow: workflow.data,
      closed: closed.data.tickets,
      closedTotal: closed.data.total,
      archived: archived.data.tickets,
      found: archived.data.total,
      total: total.data,
    },
  };
}

function heldOf(data: ArchiveData): Held {
  const closed = closedOnBoard(data.closed, data.workflow, data.query);
  const shelved = new Set(data.workflow.statuses.filter(isArchiveStatus).map((status) => status.key));
  const closedEdge = data.closedTotal > data.closed.length ? edgeOf(data.closed) : null;
  const keptEdge = data.found > data.archived.length ? edgeOf(data.archived) : null;
  return {
    tickets: [...closed, ...data.archived],
    total: data.total,
    edge: (ticket) => (shelved.has(ticket.status.key) ? keptEdge : closedEdge),
    workflow: data.workflow,
    feed: null,
  };
}

type RowAction = { name: string; off: boolean; run: (from: HTMLElement) => void };

function ArchiveRow({ ticket, reader, action }: { ticket: Ticket; reader: EndingReader; action: RowAction | null }) {
  const ending = endingOf(ticket, reader);
  const errors = errorsLine(ticket, reader.now);
  const moved = !ticket.key.startsWith(`${ticket.project.key}-`);
  return (
    <Row
      data-ticket={ticket.key}
      data-testid="archive-row"
      level={<Level value={ticket.severity} />}
      title={glue(headlineText(ticket))}
      to={`/tickets/${ticket.key}`}
      meta={
        <>
          <span title={ticket.project.name}>{ticket.key}</span>
          {moved ? <span>{ticket.project.name}</span> : null}
          {errors === null ? null : <span>{glue(errors)}</span>}
        </>
      }
      actions={
        action === null ? undefined : (
          <Button variant="ghost" size="sm" disabled={action.off} onClick={(event) => action.run(event.currentTarget)}>
            {action.name}
          </Button>
        )
      }
    >
      <p>
        {glue(ending.text)}
        {ending.silent ? (
          <>
            {' '}
            <span className="text-success-ink">Silent since.</span>
          </>
        ) : null}
      </p>
    </Row>
  );
}

function ArchiveSentence({
  total,
  kind,
  onKind,
}: {
  total: number;
  kind: ArchiveKind;
  onKind: (kind: ArchiveKind) => void;
}) {
  if (total === 0 && kind === 'all') return 'The archive is empty.';
  const one = total < 2;
  const noun = (of: ArchiveKind) => (one ? KIND_WORDS[of].one : KIND_WORDS[of].many);
  return (
    <>
      {total === 0 ? 'No' : number(total)}{' '}
      <Word
        what="what you see"
        items={ARCHIVE_KINDS.map((entry) => (
          <DropdownMenuItem key={entry} checked={entry === kind} onSelect={() => onKind(entry)}>
            {KIND_WORDS[entry].many}
          </DropdownMenuItem>
        ))}
      >
        {noun(kind)}
      </Word>{' '}
      {one ? 'is' : 'are'} archived.
    </>
  );
}

function FindInArchive({ words, onType }: { words: string; onType: (words: string) => void }) {
  const [typed, setTyped] = useState(words);
  const sent = useRef(words);
  const send = useRef(onType);
  send.current = onType;

  useEffect(() => {
    if (words === sent.current) return;
    sent.current = words;
    setTyped(words);
  }, [words]);

  useEffect(() => {
    if (typed === sent.current) return;
    const timer = window.setTimeout(() => {
      sent.current = typed;
      send.current(typed);
    }, TYPING_MS);
    return () => window.clearTimeout(timer);
  }, [typed]);

  return (
    <Input
      value={typed}
      maxLength={200}
      aria-label="Find in the archive"
      placeholder="Find in the archive"
      autoComplete="off"
      className="mb-1 max-w-96"
      data-testid="archive-words"
      onChange={(event) => setTyped(event.target.value)}
    />
  );
}

function ShowMore({ count, onShow }: { count: number; onShow: (from: HTMLElement) => void }) {
  if (count <= 0) return null;
  return (
    <p className="mt-3">
      <Button variant="text" onClick={(event) => onShow(event.currentTarget)}>
        Show {number(count)} more
      </Button>
    </p>
  );
}

const closedTitle = (key: string) =>
  document.querySelector<HTMLElement>(`[data-testid="archive-closed"] [data-ticket="${key}"] [data-row]`);

const closedTitleAt = (index: number) => `[data-testid="archive-closed"] li:nth-child(${index + 1}) [data-row]`;

function useLanding() {
  const pending = useRef<(() => boolean) | null>(null);
  useLayoutEffect(() => {
    if (pending.current?.() === true) pending.current = null;
  });
  return {
    removes: (from: HTMLElement, ...headings: string[]) => {
      const land = focusAfterRemoval(from, ...headings);
      pending.current = () => {
        if (from.isConnected) return false;
        land();
        return true;
      };
    },
    bringsBack: (keys: readonly string[]) => {
      pending.current = () => {
        const title = keys.map(closedTitle).find((found) => found !== null);
        if (title === undefined) return false;
        const active = document.activeElement;
        if (active === null || active === document.body) title.focus();
        return true;
      };
    },
  };
}

function useLastList(resource: Resource<ArchiveData>, { project, kind }: ArchiveQuery): ArchiveData | null {
  const last = useRef<ArchiveData | null>(null);
  if (resource.state === 'ready') last.current = resource.data;
  if (resource.state === 'ready') return resource.data;
  const held = last.current;
  return held !== null && held.query.project === project && held.query.kind === kind ? held : null;
}

export function ArchivePage() {
  const { api, me } = useSession();
  const shell = useShell();
  const { project, memory } = shell;
  usePageTitle('Archive', projectName(shell, project));
  const lists = useBoardList();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const address = readArchiveAddress(params);
  const here = `${location.pathname}${location.search}`;

  const filterKey = JSON.stringify([project, address.kind, address.words, address.search]);
  const remembered = memory.archive?.filterKey === filterKey ? memory.archive : null;
  const [opened, setOpened] = useState(() => ({ key: filterKey, shown: remembered?.shown ?? shownOfOldPage(params) }));
  const shownWanted = opened.key === filterKey ? opened.shown : ARCHIVE_STEP;
  const closedKey = JSON.stringify([project, address.kind]);
  const [unfolded, setUnfolded] = useState(() => ({ key: closedKey, drawn: remembered?.closed ?? ARCHIVE_STEP }));
  const closedWanted = unfolded.key === closedKey ? unfolded.drawn : ARCHIVE_STEP;
  const query: ArchiveQuery = { ...address, project, shown: shownWanted };
  const page = useResource(() => loadArchivePage(api, query), JSON.stringify(query));
  const people = useResource(() => api.people(), 'archive-people');

  const data = useLastList(page.resource, query);
  const stale = useStale(page.resource, `${project ?? ''}:${address.kind}`);

  const latest = useMemo(() => (data === null ? null : heldOf(data)), [data]);
  const held = useHeld(latest, data?.scope ?? '', null);
  const view = held.shown ?? latest;
  const workflow = view?.workflow ?? null;
  const archivedStatuses = new Set((workflow?.statuses ?? []).filter(isArchiveStatus).map((status) => status.key));
  const closed =
    view === null || workflow === null ? [] : closedOnBoard(view.tickets, workflow, { project, kind: address.kind });
  const archived = view?.tickets.filter((ticket) => archivedStatuses.has(ticket.status.key)) ?? [];
  const drawn = closed.slice(0, closedWanted);
  const kept = useNewRows<HTMLElement>(archived.length, 'removed');
  const unfold = useNewRows<HTMLElement>(drawn.length, 'removed');
  const landing = useLanding();

  const [archiving, setArchiving] = useState(false);
  const actions = useTicketActions({
    workflow,
    aiClientUsed: true,
    onChanged: (ticket) => {
      held.mine(ticket.key);
      lists.expire();
      void page.reload();
    },
  });
  useAutoRefresh({
    reload: page.reload,
    paused: autoRefreshPaused(page.resource, archiving || actions.pending.size > 0),
  });

  const statusName = (key: string) => workflow?.statuses.find((status) => status.key === key)?.name ?? key;

  const reread = async (keys: readonly string[]) => {
    for (const key of keys) held.mine(key);
    lists.expire();
    await page.reload();
  };

  const putBack = async (moved: readonly Moved[], from: string): Promise<void> => {
    if (workflow === null) return;
    const open = statusOptions(workflow, from).flatMap((option) => (option.allowed ? [option.key] : []));
    const back: string[] = [];
    const left: string[] = [];
    const unsent: Moved[] = [];
    let why = '';
    setArchiving(true);
    const slow = window.setTimeout(() => busy('Saving'), SLOW_MS);
    for (const entry of moved) {
      const { key, from: status } = entry;
      const current = await api.getTicket(key);
      if (current.ok && current.data.status.key !== from) {
        (current.data.status.key === status ? back : left).push(key);
        continue;
      }
      const force = canForce(me) && !open.includes(status);
      const result = current.ok ? await api.moveTicket(key, { status, force, takeBack: true }) : current;
      if (result.ok) back.push(key);
      else if (result.error.kind === 'unauthorized') {
        window.clearTimeout(slow);
        settle();
        setArchiving(false);
        return;
      } else if (canRetry(result.error)) {
        unsent.push(entry);
        why = describeApiError(result.error);
      } else left.push(key);
    }
    window.clearTimeout(slow);
    settle();
    await reread(back);
    if (back.length > 0) landing.bringsBack(back);
    setArchiving(false);
    const [only] = moved;
    const goal = moved.length === 1 && only !== undefined ? statusName(only.from) : null;
    const missed = unsent.map((entry) => entry.key);
    const said = broughtBack(back, goal, left, { keys: missed, why });
    if (unsent.length > 0) {
      failed(said, { name: 'Try again', main: true, run: () => inTurn(() => void putBack(unsent, from)) });
    } else if (back.length === 0) failed(said);
    else done(said);
  };

  const send = async (keys: readonly string[]): Promise<void> => {
    setArchiving(true);
    const slow = window.setTimeout(() => busy('Saving'), SLOW_MS);
    const result = await api.archiveTickets(keys);
    window.clearTimeout(slow);
    settle();
    if (!result.ok) {
      setArchiving(false);
      if (result.error.kind === 'unauthorized') return;
      failed(`Nothing is archived. ${describeApiError(result.error)}`, {
        name: 'Try again',
        main: true,
        run: () => archive(keys),
      });
      return;
    }
    const reply = archiveReply(result.data, statusName);
    await reread(reply.moved.map((entry) => entry.key));
    setArchiving(false);
    if (reply.moved.length === 0) failed(reply.said);
    else done(reply.said, () => inTurn(() => void putBack(reply.moved, result.data.to)));
  };

  const archive = (keys: readonly string[]) => inTurn(() => void send(keys));

  const show = (next: ArchiveAddress, replace = false) => {
    const written = params.get('project');
    const inAddress = written === null && project !== null ? project : written;
    setParams(new URLSearchParams(archiveSearch(next, inAddress ?? ALL_PROJECTS_PARAM)), { replace });
  };

  const listed = [...drawn, ...archived].map((ticket) => ticket.key).join(' ');
  useEffect(() => {
    if (listed !== '') memory.trail = { back: here, keys: listed.split(' ') };
  }, [memory, listed, here]);

  const filled = listed !== '';
  useLayoutEffect(() => {
    if (!filled) return;
    const keep = () => {
      memory.archive = { filterKey, place: readPlace(), shown: shownWanted, closed: closedWanted };
    };
    const known = memory.archive?.filterKey === filterKey ? memory.archive : null;
    if (known !== null) applyPlace(known.place);
    if (known !== null || Math.max(shownWanted, closedWanted) > ARCHIVE_STEP) keep();
    return watchPlace(keep);
  }, [memory, filterKey, filled, shownWanted, closedWanted]);

  const now = nowIso();
  const reader: EndingReader = {
    handle: me.handle,
    names: new Map(
      (people.resource.state === 'ready' ? people.resource.data : []).map((person: DeskPerson) => [
        person.handle,
        person.displayName ?? person.handle,
      ]),
    ),
    now,
  };
  const total = view?.total ?? 0;
  const beyond = data === null ? 0 : Math.max(0, data.closedTotal - data.closed.length);
  const note =
    data === null || workflow === null
      ? null
      : archiveNote({ workflow, closed: closed.length + beyond, total: data.total, kind: address.kind });
  const shelf = workflow !== null && shelfOf(workflow) !== null;
  const restore = workflow === null ? null : (broughtBackTo(workflow)?.key ?? null);
  const actionsOff = archiving || actions.pending.size > 0;

  const found = data?.found ?? 0;
  const field = total >= FIELD_FROM || address.words !== '';
  const more = Math.min(ARCHIVE_STEP, found - archived.length);

  const failure =
    data === null && page.resource.state === 'error' && page.resource.error.kind !== 'unauthorized'
      ? page.resource.error
      : null;

  const body = () => {
    if (failure !== null) return null;
    if (data === null) {
      return (
        <div aria-busy="true">
          <Wait rows={7} />
        </div>
      );
    }
    return (
      <>
        {closed.length === 0 ? null : (
          <section ref={unfold.list} aria-labelledby="archive-closed" data-testid="archive-closed">
            <Heading
              actions={
                shelf && closed.length > 1 ? (
                  <Button
                    variant="outline"
                    disabled={actionsOff}
                    onClick={(event) => {
                      landing.removes(event.currentTarget, CLOSED_HEADING, KEPT_HEADING);
                      archive(closed.slice(0, PAGE_LIMIT).map((ticket) => ticket.key));
                    }}
                  >
                    Archive all {number(Math.min(closed.length, PAGE_LIMIT))}
                  </Button>
                ) : undefined
              }
            >
              <span id="archive-closed">Closed, still on the board</span>
            </Heading>
            <Rows>
              {drawn.map((ticket, index) => (
                <ArchiveRow
                  key={ticket.key}
                  ticket={ticket}
                  reader={reader}
                  action={
                    shelf
                      ? {
                          name: 'Archive',
                          off: actionsOff,
                          run: (from) => {
                            landing.removes(from, closedTitleAt(index), CLOSED_HEADING, KEPT_HEADING);
                            archive([ticket.key]);
                          },
                        }
                      : null
                  }
                />
              ))}
            </Rows>
            <ShowMore
              count={Math.min(ARCHIVE_STEP, closed.length - drawn.length)}
              onShow={(from) => {
                unfold.note(from);
                setUnfolded({ key: closedKey, drawn: closedWanted + ARCHIVE_STEP });
              }}
            />
          </section>
        )}
        {data.total === 0 ? null : (
          <section ref={kept.list} aria-labelledby="archive-kept" data-testid="archive-kept">
            <Heading>
              <span id="archive-kept">Archived</span>
            </Heading>
            {field ? (
              <FindInArchive
                words={address.words}
                onType={(words) => show({ ...address, words, search: false }, true)}
              />
            ) : null}
            {archived.length === 0 && address.words.trim() !== '' ? (
              <p className="py-4 text-md text-ink-quiet" data-testid="archive-none">
                Nothing has these words.
              </p>
            ) : null}
            <Rows>
              {archived.map((ticket) => (
                <ArchiveRow
                  key={ticket.key}
                  ticket={ticket}
                  reader={reader}
                  action={
                    restore === null
                      ? null
                      : {
                          name: 'Bring back',
                          off: actionsOff,
                          run: (from) => {
                            landing.removes(from, KEPT_HEADING, CLOSED_HEADING);
                            actions.move(ticket, restore);
                          },
                        }
                  }
                />
              ))}
            </Rows>
            <ShowMore
              count={more}
              onShow={(from) => {
                kept.note(from);
                setOpened({ key: filterKey, shown: shownWanted + ARCHIVE_STEP });
              }}
            />
          </section>
        )}
      </>
    );
  };

  return (
    <>
      <Panel>
        <Scope />
        {failure !== null ? (
          <LoadFailure what="The archive" error={failure} onRetry={() => void page.reload()} testId="archive-error" />
        ) : (
          <Say data-testid="archive-total">
            {data === null ? (
              'Archive'
            ) : (
              <ArchiveSentence total={total} kind={address.kind} onKind={(kind) => show({ ...address, kind })} />
            )}
          </Say>
        )}
        {note === null || failure !== null ? null : (
          <Sub data-testid="archive-note">
            {note}
            {note === NO_WAY && canAdminister(me) ? (
              <>
                {' '}
                <Link to={WORKFLOW_PATH} className={CHOOSE}>
                  Choose one
                </Link>
              </>
            ) : null}
          </Sub>
        )}
        <Warnings>
          {stale.sentence === null ? null : <Warn data-testid="archive-refresh-error">{stale.sentence}</Warn>}
        </Warnings>
      </Panel>
      <ChangedNotice waiting={held.waiting} onShow={held.show} heading='[data-testid^="archive-"] h2' />
      <div className="flex max-w-206 flex-col gap-10.5 max-tablet:gap-7.5">{body()}</div>
    </>
  );
}
