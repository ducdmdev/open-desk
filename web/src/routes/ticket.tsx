import {
  type ApiError,
  type ApiResult,
  type Attachment,
  type HistoryEntry,
  type LinkCandidate,
  type LinkKind,
  loadTicketPage,
  type Ticket,
  type TicketLifecycle,
} from '@web/api.ts';
import { ATTACHMENT_ACCEPT, isAttachmentsDisabled, limitsSentence } from '@web/attachments-model.ts';
import { autoRefreshPaused, REFRESH_INTERVAL_MS, reloadIfQuiet } from '@web/auto-refresh.ts';
import { done, failed } from '@web/bar.ts';
import { describeApiError, projectList } from '@web/board-model.ts';
import { type CommentEditOutcome, editRefusalReloads, overtakenSentence, replaceComment } from '@web/comment-model.ts';
import { BackToToday, DeadEnd } from '@web/components/dead-end.tsx';
import { LoadFailure } from '@web/components/feedback.tsx';
import { LabelDialog } from '@web/components/label-dialog.tsx';
import { LinkDialog } from '@web/components/link-dialog.tsx';
import { Panel } from '@web/components/panel.tsx';
import { PromptDialog } from '@web/components/prompt-dialog.tsx';
import { ReadingPlace } from '@web/components/reading-place.tsx';
import { RenameTitle } from '@web/components/rename-title.tsx';
import { MissingLine, Story } from '@web/components/story.tsx';
import { StoryNow } from '@web/components/story-now.tsx';
import { TicketBelow } from '@web/components/ticket-below.tsx';
import { CommentBox } from '@web/components/ticket-comment-box.tsx';
import { TicketMore } from '@web/components/ticket-more.tsx';
import { TicketCrumbs, TicketVoice } from '@web/components/ticket-panel.tsx';
import type { TicketWords } from '@web/components/ticket-words.tsx';
import { UnsavedGuard, useUnsaved } from '@web/components/unsaved-guard.tsx';
import { commentDraftName } from '@web/draft-store.ts';
import { nowIso } from '@web/format.ts';
import { useInstallationName } from '@web/installation.ts';
import { nextStep } from '@web/next-step-model.ts';
import { withAnswer, yourAnswerCameLate } from '@web/question-model.ts';
import { unsentReason, type WriteRefusal, writeRefusal } from '@web/refusal-model.ts';
import { useRefusedDrafts } from '@web/refused-drafts.ts';
import type { Resource } from '@web/resource-controller.ts';
import { clock, moment } from '@web/say.ts';
import { useSession } from '@web/session.tsx';
import { canAdminister } from '@web/settings-model.ts';
import { staleSentence } from '@web/settings-save-model.ts';
import { useShell } from '@web/shell.ts';
import { archiveTarget, returnTarget } from '@web/status-moves.ts';
import type { StoryInput, StoryPerson } from '@web/story-beat.ts';
import {
  arrivalIn,
  type Fold,
  filterOffered,
  filterStory,
  foldAt,
  foldStory,
  followedFrom,
  mergedHistory,
  SHOWS,
  type Show,
  storyOf,
} from '@web/story-model.ts';
import { menuEntries } from '@web/ticket-choices-model.ts';
import { canonicalKeyOf } from '@web/ticket-key.ts';
import { askedBlock, type DeedAct, detailsOf, promptDeed, togetherLists } from '@web/ticket-panel-model.ts';
import { Button } from '@web/ui/button.tsx';
import { DropdownMenuItem } from '@web/ui/dropdown-menu.tsx';
import { Warn, Warnings } from '@web/ui/voice.tsx';
import { Wait } from '@web/ui/wait.tsx';
import { Word } from '@web/ui/word.tsx';
import { leftQuestion } from '@web/upload-queue.ts';
import { useAnswering } from '@web/use-answering.ts';
import { useAtOnce } from '@web/use-at-once.ts';
import { useAutoRefresh } from '@web/use-auto-refresh.ts';
import { useCommentEditors } from '@web/use-comment-editors.ts';
import { BESIDE, useMediaQuery } from '@web/use-media-query.ts';
import { usePageTitle } from '@web/use-page-title.ts';
import { useResource } from '@web/use-resource.ts';
import { useSeen } from '@web/use-seen.ts';
import { useSessionBack } from '@web/use-session-back.ts';
import { useShortcuts } from '@web/use-shortcuts.ts';
import { useSignOutAsks } from '@web/use-sign-out-asks.ts';
import { useStillHere } from '@web/use-still-here.ts';
import { slowly, useTicketActions } from '@web/use-ticket-actions.ts';
import { type Loaded, useReread, useTicketChanges } from '@web/use-ticket-changes.ts';
import { useUploads } from '@web/use-uploads.ts';
import { ArrowDown } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { Temporal } from 'temporal-polyfill';

const RUNNING_REFRESH_MS = 2_000;

const NO_HISTORY: ApiResult<HistoryEntry[]> = { ok: true, data: [] };

const COLUMN =
  'flex min-w-0 max-w-206 flex-col gap-4 desk:min-h-[calc(100dvh-2.25rem)] desk:max-wide:min-h-[calc(100dvh-1.875rem)] -mb-20 max-wide:-mb-17.5 max-tablet:-mb-15';

export function TicketRoute() {
  const { key = '' } = useParams();
  const { search } = useLocation();
  const canonical = canonicalKeyOf(key);
  if (canonical !== null) return <Navigate to={{ pathname: `/tickets/${canonical}`, search }} replace />;
  return <TicketPage key={key} ticketKey={key} />;
}

type Arrival = { atNew: boolean; answer: string | null };

function useArrivedWith(): [Arrival, (done: Partial<Arrival>) => void] {
  const [search, setSearch] = useSearchParams();
  const [wanted, setWanted] = useState<Arrival>(() => ({
    atNew: search.get('at') === 'new',
    answer: search.get('answer'),
  }));
  useEffect(() => {
    if (!search.has('at') && !search.has('answer')) return;
    const next = new URLSearchParams(search);
    next.delete('at');
    next.delete('answer');
    setSearch(next, { replace: true });
  }, [search, setSearch]);
  return [wanted, (done) => setWanted((current) => ({ ...current, ...done }))];
}

type Baseline = { page: string[] | null; files: string[] | null; older: string[] | null };

function useArrivals(data: Loaded | null, files: readonly Attachment[] | null, older: readonly HistoryEntry[] | null) {
  const baseline = useRef<Baseline>({ page: null, files: null, older: null });
  const [read, setRead] = useState<ReadonlySet<string>>(() => new Set());
  const seen = baseline.current;
  if (data !== null && seen.page === null) {
    seen.page = [...data.ticket.history, ...data.ticket.comments].map((entry) => entry.id);
  }
  if (files !== null && seen.files === null) seen.files = files.map((file) => file.id);
  if (older !== null && seen.older === null) seen.older = older.map((entry) => entry.id);
  const known = new Set([...(seen.page ?? []), ...(seen.files ?? []), ...(seen.older ?? []), ...read]);
  return { known, acknowledge: (ids: readonly string[]) => setRead((current) => new Set([...current, ...ids])) };
}

function useKeptHistory(recent: readonly HistoryEntry[] | undefined): HistoryEntry[] {
  const kept = useRef(new Map<string, HistoryEntry>());
  for (const entry of recent ?? []) kept.current.set(entry.id, entry);
  return [...kept.current.values()];
}

function bringAboveTheBox(line: HTMLElement): void {
  const box = document.querySelector('[data-comment-box]')?.getBoundingClientRect().top ?? window.innerHeight;
  const { top, bottom, height } = line.getBoundingClientRect();
  if (top >= 0 && bottom <= box) return;
  line.scrollIntoView({ block: height > box ? 'start' : 'end' });
}

function useSentLine(): (commentId: string) => void {
  const [sent, setSent] = useState<string | null>(null);
  useEffect(() => {
    if (sent === null) return;
    let second = 0;
    const first = window.requestAnimationFrame(() => {
      second = window.requestAnimationFrame(() => {
        const line = document.getElementById(`story-comment-${sent}`);
        if (line !== null) bringAboveTheBox(line);
        setSent(null);
      });
    });
    return () => {
      window.cancelAnimationFrame(first);
      window.cancelAnimationFrame(second);
    };
  }, [sent]);
  return setSent;
}

function Pill({ say, onClick }: { say: string; onClick: () => void }) {
  return (
    <div className="pointer-events-none absolute inset-x-0 -top-9 flex justify-center px-4.5 max-tablet:px-3.5">
      <Button
        className="pointer-events-auto min-w-0 shrink shadow-dialog pointer-coarse:min-h-target"
        title={say}
        onClick={onClick}
        data-pill
        data-testid="arrived"
      >
        <span className="truncate">{say}</span>
        <ArrowDown aria-hidden />
      </Button>
    </div>
  );
}

function FilesWaiting({ files }: { files: number }) {
  useUnsaved(files > 0, leftQuestion(files));
  return null;
}

function useBackToHeadline(ready: boolean): () => void {
  const retried = useRef(false);
  useEffect(() => {
    if (!retried.current || !ready) return;
    retried.current = false;
    if (document.activeElement !== document.body) return;
    document.querySelector<HTMLElement>('[data-testid="ticket-title"]')?.focus();
  }, [ready]);
  return () => {
    retried.current = true;
  };
}

function useNamesFailed(resource: Resource<unknown>): boolean {
  const failed = useRef(false);
  if (resource.state === 'error') failed.current = resource.error.kind !== 'unauthorized';
  if (resource.state === 'ready') failed.current = false;
  return failed.current;
}

function Loading({ ticketKey }: { ticketKey: string }) {
  return (
    <>
      <Panel>
        <TicketCrumbs ticketKey={ticketKey} />
        <Wait rows={4} />
      </Panel>
      <div data-testid="ticket-loading" aria-busy="true" className="max-w-206">
        <span className="sr-only">Loading the ticket</span>
        <Wait rows={7} />
      </div>
    </>
  );
}

function Unloaded({ ticketKey, error, onRetry }: { ticketKey: string; error: ApiError; onRetry: () => void }) {
  return (
    <Panel>
      <TicketCrumbs ticketKey={ticketKey} />
      <LoadFailure what={ticketKey} error={error} onRetry={onRetry} testId="ticket-error" />
    </Panel>
  );
}

function TicketPage({ ticketKey: key }: { ticketKey: string }) {
  const { api, me } = useSession();
  const refusedDrafts = useRefusedDrafts();
  const { todayPath, showTicketProject } = useShell();
  const deskName = useInstallationName();
  const page = useResource(() => loadTicketPage(api, key), key);
  const lifecycle = useResource(() => api.getTicketLifecycle(key), key);
  const files = useResource(() => api.listAttachments(key), key);
  const projects = useResource(() => api.projects(), 'ticket-projects');
  const overview = useResource(() => api.projectOverview(), 'ticket-overview');
  const people = useResource(() => api.people(), 'desk-people');
  const templates = useResource(() => api.ticketTemplates(), 'ticket-templates');
  const [whole, setWhole] = useState(false);
  const older = useResource(
    () => (whole ? api.history(key) : Promise.resolve(NO_HISTORY)),
    whole ? `${key} whole` : key,
  );
  const [show, setShow] = useState<Show>('all');
  const [loadedAt, setLoadedAt] = useState<string | null>(null);
  const [newLine, setNewLine] = useState<HTMLLIElement | null>(null);
  const [reached, setReached] = useState(false);
  const [spoken, setSpoken] = useState<{ id: string; say: string } | null>(null);
  const [goTo, setGoTo] = useState<string | null>(null);
  const [linking, setLinking] = useState<LinkKind | null>(null);
  const [labelling, setLabelling] = useState(false);
  const [renaming, setRenaming] = useState<{ start: string; opened: string } | null>(() => {
    const held = refusedDrafts.title(key);
    return held === null ? null : { start: held.start, opened: held.opened };
  });
  const stillHere = useStillHere(({ pathname }) => pathname);
  const navigate = useNavigate();
  const [renameTyped, setRenameTyped] = useState(false);
  const [commentTyped, setCommentTyped] = useState(false);
  const menu = useRef<HTMLButtonElement>(null);
  const [arrivedWith, arrived] = useArrivedWith();
  const openedAtNew = arrivedWith.atNew;
  const answerInput = useRef<HTMLTextAreaElement>(null);
  const beside = useMediaQuery(BESIDE);
  const { resource } = page;
  const data = resource.state === 'ready' ? resource.data : null;
  const fileList = files.resource.state === 'ready' ? files.resource.data.attachments : null;
  const filesOff = files.resource.state === 'error' && isAttachmentsDisabled(files.resource.error);
  const olderList = whole && older.resource.state === 'ready' ? older.resource.data : null;
  const { known, acknowledge } = useArrivals(data, fileList, olderList);
  const keptHistory = useKeptHistory(data?.ticket.history);
  const folds = useRef<Partial<Record<Show, Fold>>>({});
  const showSent = useSentLine();
  const names = (people.resource.state === 'ready' ? people.resource.data : []).map((person) => ({
    id: person.id,
    handle: person.handle,
    name: person.displayName?.trim() || person.handle,
  }));
  const namesFailed = useNamesFailed(people.resource);
  const namesRetried = useBackToHeadline(people.resource.state === 'ready');
  const pageRetried = useBackToHeadline(page.resource.state === 'ready');
  const lostPage = useRef<ApiError | null>(null);
  if (page.resource.state === 'error') lostPage.current = page.resource.error;
  if (page.resource.state === 'ready') lostPage.current = null;

  const { atOnce, apply, changing } = useAtOnce();
  const shownTicket = data === null ? null : apply(data.ticket);
  const answering = useAnswering({ ticket: shownTicket, ticketKey: key, meId: me.id });
  const reading = useReread(page, key, names, () => void lifecycle.reload());
  const actions = useTicketActions({
    workflow: data?.workflow ?? null,
    aiClientUsed: me.aiClientUsed !== false,
    onChanged: (changed: Ticket) => page.update((loaded) => ({ ...loaded, ticket: { ...loaded.ticket, ...changed } })),
    shown: { atOnce, reread: reading.reread },
  });
  const reloadFiles = useCallback(async () => {
    await Promise.all([files.reload(), older.reload()]);
  }, [files.reload, older.reload]);
  const changes = useTicketChanges({
    ticket: shownTicket,
    workflow: data?.workflow ?? null,
    actions,
    atOnce,
    reading,
    dropFile: (id) =>
      files.update((list) => ({ ...list, attachments: list.attachments.filter((file) => file.id !== id) })),
    reloadFiles,
    reloadPeople: () => void people.reload(),
  });
  const uploads = useUploads({
    ticketKey: key,
    resource: files.resource,
    api,
    onArrived: async () => {
      await Promise.all([files.reload(), page.reload(), older.reload()]);
    },
  });

  const missing =
    resource.state === 'error' && resource.error.kind === 'request_failed' && resource.error.status === 404;
  const headline = shownTicket === null ? null : (shownTicket.headline ?? shownTicket.title);
  usePageTitle(...(missing ? [] : [headline === null ? key : `${key} ${headline}`]));
  const ticketProject = shownTicket?.project.key ?? null;
  useEffect(() => {
    showTicketProject(ticketProject);
    return () => showTicketProject(null);
  }, [ticketProject, showTicketProject]);

  useEffect(() => {
    if (resource.state === 'ready' && !resource.refreshing && resource.refreshError === null) setLoadedAt(nowIso());
  }, [resource]);

  const settled =
    data !== null &&
    lifecycle.resource.state !== 'loading' &&
    files.resource.state !== 'loading' &&
    people.resource.state !== 'loading' &&
    (data.ticket.type == null || templates.resource.state !== 'loading');

  useEffect(() => {
    if (!openedAtNew || !settled) return;
    arrived({ atNew: false });
    if (beside) document.getElementById('story-new')?.scrollIntoView({ block: 'start' });
  }, [openedAtNew, settled, beside, arrived]);

  const wantedAnswer = arrivedWith.answer;
  const boxShown = data !== null;
  useEffect(() => {
    if (wantedAnswer === null || !boxShown) return;
    if (answering.choices.some((found) => found.id === wantedAnswer)) answering.choose(wantedAnswer);
    answerInput.current?.focus();
    arrived({ answer: null });
  }, [wantedAnswer, boxShown, answering, arrived]);

  useSeen(
    () => newLine,
    settled && !reached,
    () => setReached(true),
  );

  const newest = useRef<{ id: string; sources: string[] } | null>(null);
  useSeen(
    () => (newest.current === null ? null : document.getElementById(`story-${newest.current.id}`)),
    settled,
    () => acknowledge(newest.current?.sources ?? []),
  );

  useEffect(() => {
    if (goTo === null) return;
    const target = document.getElementById(goTo);
    target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    target?.focus({ preventScroll: true });
    setGoTo(null);
  }, [goTo]);

  const analysisRuns = data?.ticket.analysisControl?.running === true;
  useAutoRefresh({
    reload: async () => {
      await Promise.all([page, lifecycle, files, older].map(reloadIfQuiet));
      if (templates.resource.state === 'error') await templates.reload();
      if (namesFailed) await people.reload();
    },
    paused: autoRefreshPaused(resource, changing || actions.pending.size > 0),
    intervalMs: analysisRuns ? RUNNING_REFRESH_MS : REFRESH_INTERVAL_MS,
  });

  const unsent = (what: string, why: string | null) =>
    failed(why === null ? `${key}: ${what}` : `${key}: ${what} ${why}`, {
      name: 'Open it',
      main: true,
      run: () => void navigate(`/tickets/${key}`),
    });

  const tellWhoWasFirst = async (questionId: string) => {
    const fresh = await reading.reread();
    const found = fresh.ok ? fresh.data.questions?.answered.find((question) => question.id === questionId) : undefined;
    done(yourAnswerCameLate(found?.answers[0], me.id));
  };

  const comment = async (body: string, answers: string | null): Promise<WriteRefusal | null> => {
    const fromBox = document.activeElement?.closest('[data-comment-box]') != null;
    const here = stillHere();
    const result = await slowly(() => api.addComment(key, body, answers ?? undefined));
    if (!result.ok) {
      if (result.error.kind === 'request_failed' && result.error.code === 'question_not_found') void page.reload();
      if (!here()) {
        const what = answers === null ? 'your comment is not sent.' : 'your answer is not sent.';
        unsent(what, unsentReason(result.error));
      }
      return writeRefusal(result.error);
    }
    const { alreadyAnswered, ...written } = result.data;
    const late = alreadyAnswered === true;
    if (show === 'clients' || show === 'did') setShow('all');
    setReached(true);
    if (fromBox) answerInput.current?.focus({ preventScroll: true });
    showSent(written.id);
    page.update((loaded) => {
      const ticket = { ...loaded.ticket, comments: [...loaded.ticket.comments, written] };
      if (answers === null || late) return { ...loaded, ticket };
      const by = { userId: me.id, handle: me.handle, name: me.displayName?.trim() || me.handle };
      const answer = { id: written.id, text: written.body, by, via: 'ui' as const, at: written.createdAt };
      return { ...loaded, ticket: withAnswer(ticket, answers, answer, me.id) };
    });
    if (answers !== null && late) await tellWhoWasFirst(answers);
    else void page.reload();
    return null;
  };

  const sendAsNew = async (body: string): Promise<CommentEditOutcome> => {
    const refusal = await comment(body, null);
    if (refusal === null) return { ok: true };
    return { ok: false, message: refusal.message, final: false, held: refusal.refused };
  };

  const editComment = async (commentId: string, body: string): Promise<CommentEditOutcome> => {
    const here = stillHere();
    const result = await slowly(() => api.editComment(key, commentId, body));
    if (!result.ok) {
      const final = editRefusalReloads(result.error);
      if (final) await page.reload();
      if (!here()) unsent('your change is not saved.', unsentReason(result.error));
      const { message, refused } = writeRefusal(result.error);
      const replied = result.error.kind === 'request_failed' && result.error.code === 'comment_has_reply';
      return { ok: false, message: refused ? message : describeApiError(result.error), final, held: refused, replied };
    }
    page.update((loaded) => ({
      ...loaded,
      ticket: { ...loaded.ticket, comments: replaceComment(loaded.ticket.comments, result.data) },
    }));
    void page.reload();
    return { ok: true };
  };
  const commentEditors = useCommentEditors({
    save: editComment,
    send: sendAsNew,
    overtaken: (commentId) => overtakenSentence(shownTicket?.comments ?? [], commentId, me.id, reading.nameOf),
    held: refusedDrafts.edits(key),
  });
  useSessionBack(commentEditors.forgive);
  const editTyped = useSyncExternalStore(commentEditors.subscribe, commentEditors.changed);
  useSignOutAsks({
    typed: commentTyped || renameTyped || editTyped,
    unsaved: renameTyped || editTyped,
    files: uploads.waiting,
  });

  useShortcuts((action) => {
    if (action !== 'copy-prompt' || data === null || shownTicket === null) return false;
    const reader = { id: me.id, seesGithub: me.githubVisible !== false };
    const step = nextStep(shownTicket, reader, data.workflow, nowIso());
    if (promptDeed(shownTicket, step) === null) return false;
    actions.copy(shownTicket);
    return true;
  });

  const trying = resource.state === 'loading' ? lostPage.current : null;
  if (
    trying === null &&
    (resource.state === 'loading' || (resource.state === 'error' && resource.error.kind === 'unauthorized'))
  ) {
    return <Loading ticketKey={key} />;
  }
  if (resource.state !== 'ready' || data === null || shownTicket === null) {
    if (missing) {
      return (
        <DeadEnd title={`Ticket ${key} not found`} say={`You can see no ticket ${key}.`} testId="ticket-not-found">
          <BackToToday to={todayPath} />
        </DeadEnd>
      );
    }
    const error = resource.state === 'error' ? resource.error : (trying ?? ({ kind: 'network' } as const));
    const retry = () => {
      pageRetried();
      void page.reload();
    };
    return <Unloaded ticketKey={key} error={error} onRetry={retry} />;
  }

  const { workflow } = data;
  const ticket = shownTicket;
  const fileHint = files.resource.state === 'ready' ? limitsSentence(files.resource.data.limits) : null;
  const now = nowIso();
  const seesGithub = me.githubVisible !== false;
  const deskPeople: StoryPerson[] = names;
  const lifecycleData: TicketLifecycle | null = lifecycle.resource.state === 'ready' ? lifecycle.resource.data : null;
  const template =
    templates.resource.state === 'ready'
      ? (templates.resource.data.templates.find((entry) => entry.type === ticket.type) ?? null)
      : null;
  const complete = olderList !== null || keptHistory.length >= (ticket.historyTotal ?? keptHistory.length);
  const storyInput: StoryInput = {
    ticket,
    history: mergedHistory(olderList ?? [], keptHistory),
    lifecycle: lifecycleData,
    places:
      overview.resource.state === 'ready'
        ? overview.resource.data.projects.find((entry) => entry.key === ticket.project.key)?.environments
        : null,
    files: fileList,
    filesOff,
    template,
    workflow,
    people: deskPeople,
    projectName: (project) => projectList(projects.resource)?.find((entry) => entry.key === project)?.name ?? project,
    repos:
      projectList(projects.resource)
        ?.find((entry) => entry.key === ticket.project.key)
        ?.repos.map((setting) => setting.repo) ?? null,
    deskName,
    me: { id: me.id, seesGithub, admin: canAdminister(me) },
    now,
    timeZone: Temporal.Now.timeZoneId(),
  };
  const story = storyOf(storyInput);
  const step = nextStep(ticket, { id: me.id, seesGithub }, workflow, now);
  const question = answering.choices.find((found) => found.id === answering.target?.id) ?? answering.choices[0] ?? null;
  const answerIt = () => {
    if (question !== null) answering.choose(question.id);
    answerInput.current?.focus();
  };
  const shownStory = filterStory(story, show);
  if (settled) folds.current[show] ??= foldAt(shownStory, complete);
  const reveal = (beatId: string) => {
    const { head, tail } = foldStory(story, { whole, complete, fold: folds.current.all });
    if (![...head, ...tail].some((found) => found.id === beatId)) setWhole(true);
    setShow('all');
    setGoTo(`story-${beatId}`);
  };
  const missedAt = lifecycle.resource.state === 'ready' ? lifecycle.resource.refreshError : null;
  const missed = resource.refreshError ?? missedAt;
  const stale = missed === null || loadedAt === null ? null : staleSentence(missed, loadedAt, now);
  const followed = followedFrom(
    [...storyInput.history, ...ticket.comments.map((found) => ({ ...found, actor: found.author }))],
    me.id,
  );
  const arrival = arrivalIn(story, new Set([...known, ...followed]), me.id);
  newest.current = arrival === null ? null : { id: arrival.id, sources: story.flatMap((beat) => beat.sources) };
  if (arrival !== null && (spoken?.id !== arrival.id || spoken.say !== arrival.say)) setSpoken(arrival);
  const visited = me.lastVisitAt ?? null;
  const pill = (() => {
    if (arrival !== null) {
      return {
        say: arrival.say,
        run: () => {
          acknowledge(story.flatMap((beat) => beat.sources));
          reveal(arrival.id);
        },
      };
    }
    if (newLine === null || reached || visited === null || !settled) return null;
    return {
      say: `New since ${moment(visited, now)}`,
      run: () => {
        setReached(true);
        setGoTo('story-new');
      },
    };
  })();

  const words: TicketWords = {
    move: (status) => actions.move(ticket, status),
    severity: changes.severity,
    priority: changes.priority,
    people: changes.people,
    takeOutParent: () => changes.parent(null),
    unblock: (other) => changes.blocker(other, false),
  };

  const act = (deed: DeedAct) => {
    menu.current?.focus();
    switch (deed) {
      case 'take':
        return actions.take(ticket);
      case 'unmute':
        return actions.mute(ticket, false);
      case 'archive': {
        const target = archiveTarget(workflow, ticket);
        return target === null ? undefined : actions.move(ticket, target);
      }
      case 'bringBack': {
        const target = returnTarget(workflow, ticket);
        return target === null ? undefined : actions.move(ticket, target);
      }
      case 'ungroup':
        return changes.ungroup();
      default:
        return deed satisfies never;
    }
  };

  const picked = (kind: LinkKind, candidate: LinkCandidate) => {
    if (kind === 'same') return changes.group(candidate);
    if (kind === 'parent') return changes.parent(candidate.key, candidate);
    return changes.blocker(candidate.key, true, candidate);
  };

  const entries = menuEntries({
    ticket,
    meId: me.id,
    admin: canAdminister(me),
    projects: projectList(projects.resource),
  });

  return (
    <div className={COLUMN} data-testid="ticket-detail">
      <Panel>
        <TicketCrumbs ticketKey={key} />
        <TicketVoice
          ticket={ticket}
          meId={me.id}
          people={namesFailed ? null : deskPeople}
          onRetryNames={() => {
            namesRetried();
            void people.reload();
          }}
          step={step}
          seesGithub={seesGithub}
          now={now}
          words={{
            ticket,
            workflow,
            admin: canAdminister(me),
            meId: me.id,
            people: people.resource.state === 'ready' ? people.resource.data : [],
            words,
          }}
          asked={question === null ? null : askedBlock(question, answering.choices.length, me.id)}
          busy={actions.taking.has(ticket.key)}
          onAnswer={answerIt}
          renaming={
            renaming === null ? null : (
              <RenameTitle
                start={renaming.start}
                opened={renaming.opened}
                current={data.ticket.title}
                restored={refusedDrafts.title(key)?.draft}
                renamedBy={changes.renamedBy()}
                onSave={async (title) => {
                  const here = stillHere();
                  const outcome = await changes.rename(renaming.opened, title);
                  if (outcome.ok) {
                    if (refusedDrafts.title(key)?.draft.trim() === title) refusedDrafts.keepTitle(key, null);
                  } else if (!here()) unsent('your title is not saved.', outcome.why);
                  return outcome;
                }}
                onClose={() => {
                  const here = stillHere();
                  if (!here()) return;
                  refusedDrafts.keepTitle(key, null);
                  setRenaming(null);
                  window.setTimeout(
                    () => document.querySelector<HTMLElement>('[data-testid="ticket-title"]')?.focus(),
                    0,
                  );
                }}
                onTyped={setRenameTyped}
                onDraft={(draft) => {
                  const { start, opened } = renaming;
                  refusedDrafts.keepTitle(key, draft.trim() === start ? null : { start, opened, draft });
                }}
              />
            )
          }
          more={
            <TicketMore
              ticket={ticket}
              entries={entries}
              trigger={menu}
              busy={actions.taking.has(ticket.key)}
              actions={{
                take: () => actions.take(ticket),
                stepBack: () => actions.stepBack(ticket),
                rename: () => setRenaming({ start: ticket.headline ?? ticket.title, opened: data.ticket.title }),
                severity: changes.severity,
                priority: changes.priority,
                label: changes.label,
                newLabel: () => setLabelling(true),
                link: setLinking,
                follow: changes.tracking,
                moveProject: changes.project,
                ask: changes.ask,
                mute: (muted) => actions.mute(ticket, muted),
              }}
            />
          }
          onCopy={() => actions.copy(ticket)}
          onAct={act}
        />
        <Warnings>{stale === null ? null : <Warn data-testid="ticket-refresh-error">{stale}</Warn>}</Warnings>
      </Panel>
      {uploads.dragging && !filesOff ? (
        <p
          className="pointer-events-none sticky top-4 z-overlay rounded-surface bg-accent-tint p-6.5 text-center text-lg font-semibold text-accent-ink ring-[2.5px] ring-accent-line ring-inset"
          data-testid="drop-target"
        >
          Drop it to add it to {ticket.key}
        </p>
      ) : null}
      {filterOffered(story) ? (
        <p className="-mt-4 -mb-3.5 flex justify-end text-ink-quiet" data-testid="story-shows">
          <Word
            what="what you see"
            quiet
            align="end"
            items={(Object.keys(SHOWS) as Show[]).map((value) => (
              <DropdownMenuItem key={value} checked={value === show} onSelect={() => setShow(value)}>
                {SHOWS[value]}
              </DropdownMenuItem>
            ))}
          >
            {SHOWS[show]}
          </Word>
        </p>
      ) : null}
      <Story
        beats={shownStory}
        earlier={{
          whole,
          complete,
          fold: folds.current[show],
          failed: older.resource.state === 'error',
          onShow: () => setWhole(true),
          onRetry: () => void older.reload(),
        }}
        lastVisitAt={visited}
        onNewLine={setNewLine}
        arriving={uploads}
        reading={ticket.analysisControl?.running === true}
        missing={
          files.resource.state === 'error' && !filesOff ? (
            <MissingLine
              say="The files could not be loaded."
              testId="files-error"
              onRetry={() => void files.reload()}
            />
          ) : null
        }
        nowAt={stale === null || loadedAt === null ? null : clock(loadedAt)}
        standing={
          <StoryNow
            ticket={ticket}
            lifecycle={lifecycle.resource}
            workflow={workflow}
            admin={canAdminister(me)}
            now={now}
            onRetry={() => void lifecycle.reload()}
          />
        }
        context={{
          ticketKey: key,
          api,
          editors: commentEditors,
          sectionsFailed: templates.resource.state === 'error',
          onRetrySections: () => void templates.reload(),
          onRemoveFile: changes.removeFile,
          onQuestion: reveal,
          now,
        }}
      />
      <TicketBelow
        lists={togetherLists(ticket, workflow, now)}
        details={detailsOf({ ticket, lifecycle: lifecycleData, people: deskPeople, meId: me.id, seesGithub, now })}
        now={now}
        onTakeOut={(list, other) => changes.takeOut(list.id, other)}
      />
      <output className="sr-only">{spoken === null ? null : <span key={spoken.id}>{spoken.say}</span>}</output>
      <UnsavedGuard>
        <FilesWaiting files={uploads.waiting} />
      </UnsavedGuard>
      <CommentBox
        draftName={commentDraftName(me.id, ticket.key)}
        me={me.displayName?.trim() || me.handle}
        meId={me.id}
        files={filesOff ? null : { accept: ATTACHMENT_ACCEPT, add: uploads.add, hint: fileHint }}
        pill={pill === null ? null : <Pill say={pill.say} onClick={pill.run} />}
        answering={answering}
        inputRef={answerInput}
        onSend={comment}
        onLanded={() => void page.reload()}
        onTyped={setCommentTyped}
      />
      {linking === null ? null : (
        <LinkDialog
          ticketKey={ticket.key}
          project={ticket.project.key}
          kind={linking}
          api={api}
          onClose={() => setLinking(null)}
          onPick={(candidate) => picked(linking, candidate)}
        />
      )}
      {labelling ? (
        <LabelDialog onClose={() => setLabelling(false)} onAdd={(name) => changes.label(name, true)} />
      ) : null}
      {actions.prompt === null ? null : <PromptDialog text={actions.prompt} onClose={actions.closePrompt} />}
      <ReadingPlace />
    </div>
  );
}
