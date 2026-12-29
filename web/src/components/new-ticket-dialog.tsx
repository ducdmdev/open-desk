import type { ApiError, TicketTemplates } from '@web/api.ts';
import { type AttachmentLimits, limitsSentence } from '@web/attachments-model.ts';
import { done, failed, insist } from '@web/bar.ts';
import { canRetry } from '@web/board-model.ts';
import { browserDrafts } from '@web/browser-drafts.ts';
import { NewTicketFiles } from '@web/components/new-ticket-files.tsx';
import { NewTicketFoot, type Sending } from '@web/components/new-ticket-foot.tsx';
import { NewTicketHead } from '@web/components/new-ticket-head.tsx';
import { NewTicketMore, NewTicketQuestions } from '@web/components/new-ticket-questions.tsx';
import { NewTicketWaiting } from '@web/components/new-ticket-waiting.tsx';
import { closeDraft, isClosed, keepDraft, newTicketDraftName, readDraft } from '@web/draft-store.ts';
import { wrongContents } from '@web/file-contents.ts';
import {
  chosenProject,
  clearProblem,
  confirmsFiles,
  type DraftProblems,
  describeNewTicketError,
  draftProblems,
  emptyDraft,
  type FieldKey,
  filedSentence,
  hasContent,
  inMore,
  leftBehind,
  moreNote,
  type NewTicketDraft,
  type NewTicketMemory,
  newTicketRequest,
  openingDraft,
  patientNotice,
  placesOf,
  type RefusalLine,
  readStoredDraft,
  type StagedFile,
  sendStaged,
  shownTemplate,
  staysSentence,
  storedDraftText,
  templateParts,
  titleHint,
  withoutGoneProject,
  withoutLockedOut,
  withText,
} from '@web/new-ticket-model.ts';
import { writeRefusal } from '@web/refusal-model.ts';
import { useRefusedDrafts } from '@web/refused-drafts.ts';
import { useSession } from '@web/session.tsx';
import { useShell } from '@web/shell.ts';
import { toggledLabels } from '@web/ticket-choices-model.ts';
import { Dialog, DialogContent, DialogTitle } from '@web/ui/dialog.tsx';
import { measuredDialogFoot } from '@web/ui/measured-foot.ts';
import { useVisibleFrame } from '@web/ui/use-visible-frame.ts';
import { leaveUploads } from '@web/upload-handover.ts';
import { patientQuestion, sortUploads, uploadSentence } from '@web/upload-queue.ts';
import { PHONE, useMediaQuery } from '@web/use-media-query.ts';
import { type ResourceHandle, useResource } from '@web/use-resource.ts';
import { useSessionBack } from '@web/use-session-back.ts';
import { useStillHere } from '@web/use-still-here.ts';
import { carriesFiles, NO_FILE_STORE, pastedInto } from '@web/use-uploads.ts';
import { type CSSProperties, type KeyboardEvent, type RefObject, useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router';

function askPatients(names: readonly string[], add: () => void, leaveOut: () => void): void {
  const one = names.length === 1;
  insist(
    patientQuestion(names),
    () => undefined,
    { name: one ? 'No, add it' : 'No, add them', run: add, main: true },
    { name: one ? 'Leave it out' : 'Leave them out', run: leaveOut },
  );
}

function useFilesFromAnywhere(take: (files: readonly File[]) => void, onDrag: (dragging: boolean) => void): void {
  const latest = useRef({ take, onDrag });
  latest.current = { take, onDrag };
  useEffect(() => {
    let depth = 0;
    const hold = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      event.stopPropagation();
    };
    const over = (by: number) => {
      depth = Math.max(0, depth + by);
      latest.current.onDrag(depth > 0);
    };
    const enter = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      hold(event);
      over(1);
    };
    const leave = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      hold(event);
      over(-1);
    };
    const drop = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      hold(event);
      over(-depth);
      latest.current.take(Array.from(event.dataTransfer?.files ?? []));
    };
    const paste = (event: ClipboardEvent) => {
      const files = pastedInto(event);
      if (files.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      latest.current.take(files);
    };
    window.addEventListener('dragenter', enter, true);
    window.addEventListener('dragover', hold, true);
    window.addEventListener('dragleave', leave, true);
    window.addEventListener('drop', drop, true);
    window.addEventListener('paste', paste, true);
    return () => {
      window.removeEventListener('dragenter', enter, true);
      window.removeEventListener('dragover', hold, true);
      window.removeEventListener('dragleave', leave, true);
      window.removeEventListener('drop', drop, true);
      window.removeEventListener('paste', paste, true);
    };
  }, []);
}

type FormProps = {
  templates: TicketTemplates;
  project: string | null;
  memory: NewTicketMemory;
  onClose: () => void;
  filing: RefObject<boolean>;
  title: RefObject<HTMLInputElement | null>;
  take: RefObject<((files: readonly File[]) => void) | null>;
  dragging: boolean;
  focusTitle: boolean;
};

function NewTicketForm({ templates, project, memory, onClose, filing, title, take, dragging, focusTitle }: FormProps) {
  const { api, me } = useSession();
  const shell = useShell();
  const navigate = useNavigate();
  const stillHere = useStillHere(({ pathname }) => pathname);
  const refused = useRefusedDrafts();
  const [storage] = useState(browserDrafts);
  const name = newTicketDraftName(me.id);
  const [restored] = useState(() => refused.ticket());
  const [held, setHeld] = useState(restored !== null);
  const [draft, setDraft] = useState(() =>
    openingDraft(
      restored?.draft ?? readStoredDraft(readDraft(storage, name)),
      templates,
      project,
      memory.files.length > 0,
    ),
  );
  const [files, setFiles] = useState(() => memory.files);
  const [aside, setAside] = useState(() => memory.aside);
  const [problems, setProblems] = useState<DraftProblems>(() => restored?.problems ?? {});
  const [line, setLine] = useState<RefusalLine | null>(() => restored?.line ?? null);
  const [note, setNote] = useState<string | null>(null);
  const [sending, setSending] = useState<Sending | null>(null);
  const [unfolded, setUnfolded] = useState(() => (restored !== null && inMore(restored.problems) ? 1 : 0));
  const [marks, setMarks] = useState(0);
  const [added, setAdded] = useState(0);
  const [focusing] = useState(focusTitle);
  const form = useRef<HTMLFormElement>(null);
  const chips = useRef<HTMLDivElement>(null);
  const shown = useRef(true);
  const checked = useRef(false);
  const listed = useResource(() => api.projects(), 'new-ticket-projects');
  const environments = useResource(() => api.getReleaseEnvironments(), 'new-ticket-environments');
  const people = useResource(() => api.people(), 'new-ticket-people');

  const template = shownTemplate(templates, draft.type);
  const parts = templateParts(template);
  const projects = listed.resource.state === 'ready' ? listed.resource.data.projects : shell.projects;
  const chosen = chosenProject(draft, projects);
  const places = placesOf(environments.resource.state === 'ready' ? environments.resource.data : null, chosen.key);

  const change = (next: NewTicketDraft, field?: FieldKey) => {
    setDraft(next);
    if (hasContent(next) && isClosed(storage, name)) setHeld(true);
    else if (!held || !hasContent(next)) {
      if (held) {
        setHeld(false);
        refused.keepTicket(null);
      }
      keepDraft(storage, name, storedDraftText(next, templates, chosenProject(next, projects).key));
    }
    if (field !== undefined) setProblems((current) => clearProblem(current, field));
  };

  const setStaged = (next: readonly StagedFile[]) => {
    memory.files = next;
    setFiles(next);
  };

  const stage = (taken: readonly File[], why: ReadonlyMap<File, string>): readonly StagedFile[] => {
    const made = taken.map((file, at) => ({
      id: memory.nextId + at,
      file,
      confirmed: false,
      problem: why.get(file) ?? null,
    }));
    memory.nextId += made.length;
    setStaged([...memory.files, ...made]);
    setAdded((times) => times + 1);
    return made;
  };

  const askAbout = (unsure: readonly StagedFile[], answered: (added: boolean) => void) => {
    const ids = new Set(unsure.map((entry) => entry.id));
    askPatients(
      unsure.map((entry) => entry.file.name),
      () => {
        setStaged(memory.files.map((entry) => (ids.has(entry.id) ? { ...entry, confirmed: true } : entry)));
        answered(true);
      },
      () => {
        setStaged(memory.files.filter((entry) => !ids.has(entry.id)));
        answered(false);
      },
    );
  };

  const stageChecked = async (taken: readonly File[], limits: AttachmentLimits) => {
    const wrong = await wrongContents(taken);
    if (filing.current) return;
    const count = memory.files.filter((entry) => entry.problem === null).length;
    const sorted = sortUploads(taken, { limits, count, wrong });
    const made = stage(taken, new Map(sorted.refused.map((entry) => [entry.file, entry.why])));
    const fits = made.filter((entry) => entry.problem === null);
    const counted = (kept: readonly StagedFile[]) => {
      if (sorted.refused.length === 0) return;
      const names = kept.map((entry) => entry.file.name);
      failed(uploadSentence({ added: names, refused: sorted.refused.length, failed: 0 }));
    };
    if (fits.length === 0 || !confirmsFiles(chosen.privacy)) return counted(fits);
    askAbout(fits, (kept) => counted(kept ? fits : []));
  };

  const addFiles = (taken: readonly File[]) => {
    if (taken.length === 0 || filing.current) return;
    if (templates.attachments === null) return failed(NO_FILE_STORE);
    void stageChecked(taken, templates.attachments);
  };
  take.current = addFiles;
  useSessionBack(() => setLine((current) => (current?.signedOut === true ? null : current)));

  const showProblems = (found: DraftProblems) => {
    setProblems(found);
    if (inMore(found)) setUnfolded((times) => times + 1);
    setMarks((times) => times + 1);
  };

  const refuse = (error: ApiError) => {
    const view = describeNewTicketError(error, templates, template);
    const next =
      view.line === null ? null : { text: view.line, retry: canRetry(error), signedOut: error.kind === 'unauthorized' };
    if (writeRefusal(error).refused) {
      setHeld(true);
      closeDraft(storage, name);
      refused.keepTicket({ draft, problems: view.fields, line: next });
    }
    showProblems(view.fields);
    setLine(next);
    if (error.kind !== 'request_failed') return;
    if (error.code === 'unknown_project') {
      void listed.reload();
      shell.reloadProjects();
    }
    if (error.code === 'assignee_invalid') void people.reload();
  };

  const fileTicket = async () => {
    if (filing.current) return;
    setLine(null);
    const found = draftProblems(draft, template, chosen);
    if (Object.keys(found).length > 0) return showProblems(found);
    const unsure = confirmsFiles(chosen.privacy)
      ? memory.files.filter((entry) => !entry.confirmed && entry.problem === null)
      : [];
    if (unsure.length > 0) {
      return askAbout(unsure, () => {
        if (shown.current) void latest.current.file();
      });
    }
    const here = stillHere();
    filing.current = true;
    setSending({ step: 'filing' });
    setProblems({});
    const result = await api.createTicket(newTicketRequest(draft, template, chosen.key, places));
    if (!result.ok) {
      filing.current = false;
      setSending(null);
      return refuse(result.error);
    }
    const { key } = result.data.ticket;
    const staged = memory.files;
    setHeld(false);
    refused.keepTicket(null);
    keepDraft(storage, name, '');
    memory.files = [];
    memory.aside = null;
    const left = await sendStaged(api, key, staged, (at, of) => setSending({ step: 'files', at, of }));
    leaveUploads(key, left);
    onClose();
    if (here()) void navigate(`/tickets/${key}`);
    const said = filedSentence(
      key,
      left.map((entry) => entry.file.name),
    );
    if (left.length === 0) done(said);
    else failed(said);
  };
  const latest = useRef({ draft, change, file: fileTicket });
  latest.current = { draft, change, file: fileTicket };

  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);

  useEffect(() => {
    if (held) refused.keepTicket({ draft, problems, line });
  }, [held, draft, problems, line, refused]);

  useEffect(() => {
    if (focusing) title.current?.focus();
  }, [focusing, title]);

  useEffect(() => {
    if (checked.current || listed.resource.state !== 'ready') return;
    checked.current = true;
    const moved = withoutGoneProject(latest.current.draft, listed.resource.data.projects, project);
    if (moved === null) return;
    latest.current.change(moved.draft, 'project');
    setNote(moved.note);
  }, [listed.resource, project]);

  useEffect(() => {
    if (people.resource.state !== 'ready') return;
    const out = withoutLockedOut(latest.current.draft, people.resource.data);
    if (out === null) return;
    latest.current.change(out.draft);
    setLine((current) => ({
      text: current === null ? out.note : `Not filed. ${out.note}`,
      retry: false,
      signedOut: false,
    }));
  }, [people.resource]);

  useEffect(() => {
    if (marks === 0) return;
    const marked = form.current?.querySelector<HTMLElement>('[aria-invalid="true"], [data-invalid="true"]');
    const target = marked ?? form.current?.querySelector<HTMLElement>('button[type="submit"]');
    target?.focus({ preventScroll: true });
    (marked?.closest<HTMLElement>('[data-field]') ?? target)?.scrollIntoView({ block: 'nearest' });
  }, [marks]);

  useEffect(() => {
    if (added > 0) chips.current?.scrollIntoView({ block: 'nearest' });
  }, [added]);

  const startOver = () => {
    memory.aside = { draft, files: memory.files, held: held ? { draft, problems, line } : null };
    setAside(memory.aside);
    setStaged([]);
    setProblems({});
    setLine(null);
    setNote(null);
    change({ ...emptyDraft(templates), project });
  };

  const bringBack = () => {
    if (aside === null) return;
    memory.aside = null;
    setAside(null);
    setStaged(aside.files);
    if (aside.held === null) return change(aside.draft);
    setHeld(true);
    setDraft(aside.held.draft);
    showProblems(aside.held.problems);
    setLine(aside.held.line);
    closeDraft(storage, name);
    refused.keepTicket(aside.held);
  };

  const typed = hasContent(draft) || files.length > 0;
  let restart: { label: string; run: () => void } | null = null;
  if (typed) restart = { label: 'Start over', run: startOver };
  else if (aside !== null) restart = { label: 'Bring it back', run: bringBack };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
    event.preventDefault();
    void fileTicket();
  };

  const limits = templates.attachments;

  return (
    <form
      ref={form}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void fileTicket();
      }}
      onKeyDown={onKeyDown}
      className="flex min-h-0 flex-1 flex-col"
    >
      {dragging && limits !== null ? (
        <p
          className="pointer-events-none absolute inset-x-3 top-3 z-overlay grid min-h-28 place-items-center rounded-surface bg-accent-tint p-6.5 text-center text-lg font-semibold text-accent-ink ring-[2.5px] ring-accent-line ring-inset"
          data-testid="new-ticket-drop"
        >
          Drop it to add it to the new ticket
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-y-auto" data-testid="new-ticket-body">
        <fieldset disabled={sending !== null} className="min-w-0">
          <NewTicketHead
            templates={templates}
            template={template}
            projects={projects}
            project={chosen}
            title={draft.title}
            titleRef={title}
            problems={problems}
            notice={patientNotice(chosen.privacy)}
            note={note}
            hint={titleHint(chosen.privacy, templates.title.help)}
            onType={(type) => {
              change({ ...draft, type });
              setProblems({});
              setLine(null);
            }}
            onProject={(key) => {
              const offered = placesOf(
                environments.resource.state === 'ready' ? environments.resource.data : null,
                key,
              );
              const kept = offered === null ? draft.environments : offered.map((place) => place.key);
              change(
                { ...draft, project: key, environments: draft.environments.filter((one) => kept.includes(one)) },
                'project',
              );
              setLine(null);
              setNote(null);
            }}
            onOpenProjects={() => void listed.reload()}
            onTitle={(value) => change({ ...draft, title: value }, 'title')}
          />
          <div className="flex flex-col gap-4.5 px-7 pt-5 pb-4 max-tablet:px-5 max-tablet:pt-4.5">
            <NewTicketQuestions
              parts={parts}
              draft={draft}
              problems={problems}
              stays={staysSentence(leftBehind(draft, templates, template))}
              onText={(field, value) => change(withText(draft, field, value), field)}
            />
            <NewTicketMore
              parts={parts}
              draft={draft}
              problems={problems}
              places={places}
              placesFailed={environments.resource.state === 'error'}
              note={moreNote(draft, parts, places)}
              unfolded={unfolded}
              onRetryPlaces={() => void environments.reload()}
              onPlace={(key, on) =>
                change({ ...draft, environments: toggledLabels(draft.environments, key, on) }, 'environments')
              }
              onText={(field, value) => change(withText(draft, field, value), field)}
              onLabels={(labels) => change({ ...draft, labels }, 'labels')}
            />
            {files.length === 0 ? null : (
              <div ref={chips}>
                <NewTicketFiles files={files} onRemove={(id) => setStaged(memory.files.filter((f) => f.id !== id))} />
              </div>
            )}
          </div>
        </fieldset>
      </div>
      <fieldset ref={measuredDialogFoot} disabled={sending !== null} className="min-w-0">
        <NewTicketFoot
          people={people.resource}
          assignees={draft.assignees}
          meId={me.id}
          severity={parts.severity === null ? null : { value: draft.severity }}
          severityProblem={problems.severity}
          restart={restart}
          sending={sending}
          line={line}
          onToggle={(id) =>
            change({ ...draft, assignees: toggledLabels(draft.assignees, id, !draft.assignees.includes(id)) })
          }
          onRetryPeople={() => void people.reload()}
          onSeverity={(severity) => change({ ...draft, severity }, 'severity')}
          files={limits === null ? null : { add: addFiles, hint: limitsSentence(limits) }}
          onRetry={() => void fileTicket()}
        />
      </fieldset>
    </form>
  );
}

export function NewTicketDialog({
  templates,
  project,
  memory,
  onClose,
}: {
  templates: ResourceHandle<TicketTemplates>;
  project: string | null;
  memory: NewTicketMemory;
  onClose: () => void;
}) {
  const filing = useRef(false);
  const title = useRef<HTMLInputElement>(null);
  const take = useRef<((files: readonly File[]) => void) | null>(null);
  const [dragging, setDragging] = useState(false);
  const [waited] = useState(() => templates.resource.state !== 'ready');
  const frame = useVisibleFrame(useMediaQuery(PHONE));
  useFilesFromAnywhere((files) => take.current?.(files), setDragging);
  const room: CSSProperties & { '--dialog-room'?: string } = {
    ...frame,
    ...(typeof frame?.height === 'number' ? { '--dialog-room': `${frame.height}px` } : {}),
  };
  const { resource } = templates;

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !filing.current) onClose();
      }}
    >
      <DialogContent
        data-testid="new-ticket-dialog"
        aria-describedby={undefined}
        initialFocus={title}
        closeButton={false}
        style={room}
        className="top-[9dvh] flex max-h-[84dvh] w-[min(37.5rem,calc(100%-1.5rem))] max-w-none translate-y-0 flex-col gap-0 overflow-hidden p-0 max-tablet:top-0 max-tablet:left-0 max-tablet:h-dvh max-tablet:max-h-dvh max-tablet:w-full max-tablet:translate-x-0 max-tablet:rounded-none max-tablet:border-0"
      >
        <DialogTitle className="sr-only">New ticket</DialogTitle>
        {resource.state === 'ready' ? (
          <NewTicketForm
            templates={resource.data}
            project={project}
            memory={memory}
            onClose={onClose}
            filing={filing}
            title={title}
            take={take}
            dragging={dragging}
            focusTitle={waited}
          />
        ) : (
          <NewTicketWaiting failed={resource.state === 'error'} onRetry={() => void templates.reload()} />
        )}
      </DialogContent>
    </Dialog>
  );
}
