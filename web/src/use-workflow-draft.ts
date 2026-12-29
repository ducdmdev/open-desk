import type { ApiResult, LifecycleRole, Workflow, WorkflowDeleted, WorkflowSaveRequest } from '@web/api.ts';
import { busy, done, failed, inTurn, settle } from '@web/bar.ts';
import { describeApiError } from '@web/board-model.ts';
import { useUnsaved } from '@web/components/unsaved-guard.tsx';
import { useSession } from '@web/session.tsx';
import { changedByOf, notSaved, passing, savedFirst } from '@web/settings-save-model.ts';
import { useClosingQuestion } from '@web/use-closing-question.ts';
import { useWorkflowTickets } from '@web/use-workflow-tickets.ts';
import { merge } from '@web/workflow-merge-model.ts';
import {
  addStatus,
  broken,
  changed,
  type Deleted,
  type Draft,
  deleteBlocked,
  draftOf,
  type Edit,
  type Facts,
  finalKeys,
  moveTo,
  type Place,
  removeNew,
  requestOf,
  setCounted,
  setEnd,
  setEverywhere,
  setMeaning,
  setMove,
  setRow,
  setStart,
  shift,
  statusOf,
  update,
} from '@web/workflow-model.ts';
import {
  brokenWords,
  deletedSaid,
  deleteRefusal,
  lostWords,
  type Refused,
  refusedAs,
  serverRefusal,
  shownName,
} from '@web/workflow-words-model.ts';
import { useRef, useState } from 'react';
import { flushSync } from 'react-dom';

export type Shown = Refused & { turn: number; focus: boolean };

type Conflict = { by: string | null; left: boolean; lost: readonly string[] };

type Deleting = { key: string; name: string; held: number };

type State = {
  revision: string;
  base: Draft;
  draft: Draft;
  gone: readonly Deleted[];
  open: string | null;
  refused: Shown | null;
  conflict: Conflict | null;
};

const SAVE_BUTTON = '[data-save-bar] button';
export const ADD_BUTTON = '[data-testid="workflow-add"]';

function addedGone(gone: readonly Deleted[], more: readonly Deleted[]): Deleted[] {
  const keys = new Set(more.map((entry) => entry.key));
  return [...gone.filter((entry) => !keys.has(entry.key)), ...more];
}

function started(workflow: Workflow): State {
  const base = draftOf(workflow);
  const gone = workflow.deleted ?? [];
  return { revision: workflow.revision, base, draft: base, gone, open: null, refused: null, conflict: null };
}

const stillThere = (draft: Draft, key: string | null) =>
  key !== null && statusOf(draft, key) !== undefined ? key : null;

function taken(state: State, workflow: Workflow, keys: ReadonlyMap<string, string>): State {
  const base = draftOf(workflow);
  const open = state.open === null ? null : (keys.get(state.open) ?? state.open);
  const gone = addedGone(state.gone, workflow.deleted ?? []).filter((entry) => !statusOf(base, entry.key));
  return {
    ...state,
    revision: workflow.revision,
    base,
    draft: base,
    gone,
    open: stillThere(base, open),
    refused: null,
    conflict: null,
  };
}

function typedKept(before: State, next: State): State {
  if (!changed(before.base, before.draft)) return next;
  const { draft } = merge(before.base, next.base, before.draft);
  return { ...next, draft, open: stillThere(draft, before.open) };
}

const refusedEdit = (edit: Extract<Edit, { ok: false }>): Refused => refusedAs(edit.key, edit.refusal);

const settled = (conflict: Conflict | null) => (conflict?.left === false ? null : conflict);

export function useWorkflowDraft(workflow: Workflow, uses: Facts['uses']) {
  const { api } = useSession();
  const [state, setState] = useState(() => started(workflow));
  const [saving, setSaving] = useState(false);
  const [counting, setCounting] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Deleting | null>(null);
  const [removing, setRemoving] = useState(false);
  const sending = useRef(false);
  const dragged = useRef<{ start: Draft; refused: boolean } | null>(null);
  const keys = state.base.statuses.map((status) => status.key);
  const { counts, untracked, known: ticketsKnown } = useWorkflowTickets(keys, state.revision);
  const facts: Facts = { base: state.base, tickets: counts, untracked: untracked ?? {}, uses };
  const dirty = changed(state.base, state.draft);
  useUnsaved(dirty);
  const latest = useRef({ state, facts });
  latest.current = { state, facts };
  const closing = useClosingQuestion(() => {
    const { state: now } = latest.current;
    return JSON.stringify(requestOf(now.revision, now.draft, now.gone));
  });

  const refuse = (refused: Refused, focus = false) =>
    setState((now) => ({
      ...now,
      open: focus ? (refused.key ?? now.open) : now.open,
      refused: { ...refused, turn: (now.refused?.turn ?? 0) + 1, focus },
    }));

  const change = (next: (draft: Draft) => Draft) =>
    setState((now) => ({ ...now, draft: next(now.draft), refused: null, conflict: settled(now.conflict) }));

  const apply = (edit: Edit): Edit => {
    if (edit.ok) change(() => edit.draft);
    else refuse(refusedEdit(edit));
    return edit;
  };

  const current = () => latest.current.state.draft;
  const known = () => latest.current.facts;

  const open = (key: string | null) => setState((now) => ({ ...now, open: key }));

  const remove = (key: string) => {
    if (apply(removeNew(current(), key, known())).ok) open(null);
  };

  const actions = {
    rename: (key: string, name: string) => change((draft) => update(draft, key, { name })),
    recolor: (key: string, color: string) => change((draft) => update(draft, key, { color })),
    start: (key: string) => change((draft) => setStart(draft, key)),
    end: (key: string) => change((draft) => setEnd(draft, key)),
    counted: (key: string, closed: boolean) => change((draft) => setCounted(draft, key, closed, known())),
    move: (from: string, to: string, on: boolean) => change((draft) => setMove(draft, from, to, on)),
    row: (from: string, on: boolean) => change((draft) => setRow(draft, from, on)),
    everywhere: (on: boolean) => change((draft) => setEverywhere(draft, on, known().base)),
    meaning: (key: string, role: LifecycleRole | null) => apply(setMeaning(current(), key, role, known())),
    place: (key: string, place: Place) => apply(moveTo(current(), key, place, null, known())),
    step: (key: string, by: -1 | 1) => apply(shift(current(), key, by, known())),
    add: (place: Place) => {
      const result = addStatus(current(), place, known());
      if (!result.ok) {
        refuse(refusedAs(null, result.refusal));
        return null;
      }
      change(() => result.draft);
      open(result.key);
      return result.key;
    },
    remove,
    toggle: (key: string) => open(latest.current.state.open === key ? null : key),
    discard: () => {
      closing.drop();
      setState((now) => ({
        ...now,
        draft: now.base,
        open: stillThere(now.base, now.open),
        refused: null,
        conflict: null,
      }));
    },
  };

  const drag = {
    start: () => {
      dragged.current = { start: current(), refused: false };
    },
    put: (key: string, place: Place, before: string | null) => {
      const held = dragged.current;
      if (held === null) return null;
      const edit = moveTo(held.start, key, place, before, known());
      held.refused = !edit.ok;
      return apply(edit);
    },
    end: () => {
      const held = dragged.current;
      dragged.current = null;
      if (held?.refused === true) setState((now) => ({ ...now, draft: held.start }));
    },
  };

  const theirsFirst = (theirs: Workflow, by: string | null) => {
    const { state: now } = latest.current;
    const theirDraft = draftOf(theirs);
    const merged = merge(now.base, theirDraft, now.draft);
    const left = changed(theirDraft, merged.draft);
    setState((at) => ({
      ...at,
      revision: theirs.revision,
      base: theirDraft,
      draft: merged.draft,
      gone: addedGone(at.gone, theirs.deleted ?? []),
      open: stillThere(merged.draft, at.open),
      refused: null,
      conflict: { by, left, lost: merged.lost.map((loss) => lostWords(loss, by)) },
    }));
    failed(left ? `${savedFirst(by)} Save again.` : savedFirst(by));
  };

  const answered = (result: ApiResult<Workflow>, request: WorkflowSaveRequest) => {
    if (result.ok) {
      const { state: now } = latest.current;
      const made = finalKeys(now.draft, now.gone);
      setState((at) => taken(at, result.data, made));
      done('Workflow saved.');
      return;
    }
    const { error } = result;
    if (error.kind === 'unauthorized') {
      settle();
      return;
    }
    if (error.kind === 'request_failed' && error.detail?.closing !== undefined) {
      settle();
      document.querySelector<HTMLElement>(SAVE_BUTTON)?.focus();
      const since = JSON.stringify(request);
      const again = () => latestSave.current();
      closing.put(error.detail.closing, () => send({ ...request, closeTickets: true }), { since, again });
      return;
    }
    if (error.kind === 'request_failed' && error.code === 'workflow_changed' && error.detail?.workflow !== undefined) {
      theirsFirst(error.detail.workflow, changedByOf(error));
      return;
    }
    const refused = serverRefusal(error, latest.current.state.draft, latest.current.facts);
    if (refused === null) {
      const again = { name: 'Try again', main: true, run: () => latestSave.current() };
      closing.offer(notSaved(describeApiError(error)), ...(passing(error) ? [again] : []));
      return;
    }
    if (refused.key === null || statusOf(latest.current.state.draft, refused.key) === undefined) {
      failed(notSaved(refused.text));
      return;
    }
    settle();
    refuse(refused, true);
  };

  const send = (request: WorkflowSaveRequest) => {
    if (sending.current) return;
    sending.current = true;
    inTurn(() => {
      busy('Saving');
      setSaving(true);
      void api.putWorkflow(request).then((result) => {
        sending.current = false;
        flushSync(() => setSaving(false));
        answered(result, request);
      });
    });
  };

  const save = () => {
    const { state: now } = latest.current;
    if (!changed(now.base, now.draft)) return;
    const wrong = broken(now.draft, now.base);
    if (wrong === null) {
      send(requestOf(now.revision, now.draft, now.gone));
      return;
    }
    const { key, field, rule } = wrong;
    refuse({ key, field, text: brokenWords(rule), ticket: null, projects: [] }, true);
  };
  const latestSave = useRef(save);
  latestSave.current = save;

  const startDelete = (key: string) => {
    const status = statusOf(current(), key);
    if (status === undefined || counting !== null) return;
    if (!status.saved) {
      remove(key);
      return;
    }
    if (changed(latest.current.state.base, current())) return;
    const blocked = deleteBlocked(current(), key, known());
    if (blocked !== null) {
      refuse(refusedEdit({ ok: false, key, refusal: blocked }));
      return;
    }
    setCounting(key);
    void api.countTickets(key).then((result) => {
      setCounting(null);
      if (result.ok) setDeleting({ key, name: shownName(status), held: result.data });
      else failed(`Not deleted. ${describeApiError(result.error)}`);
    });
  };

  const removed = (result: ApiResult<WorkflowDeleted>, asked: Deleting, target: string | null) => {
    if (result.ok) {
      const goal = target === null ? undefined : statusOf(latest.current.state.base, target);
      flushSync(() => setDeleting(null));
      document.querySelector<HTMLElement>(ADD_BUTTON)?.focus();
      setState((at) => {
        const next = typedKept(at, { ...taken(at, result.data.workflow, new Map()), open: null });
        return { ...next, gone: addedGone(next.gone, [{ key: asked.key, name: asked.name }]) };
      });
      done(deletedSaid(asked.name, result.data.moved, goal === undefined ? null : shownName(goal)));
      return;
    }
    const { error } = result;
    if (error.kind === 'unauthorized') return;
    if (error.kind === 'request_failed' && error.code === 'workflow_changed' && error.detail?.workflow !== undefined) {
      const theirs = error.detail.workflow;
      const by = changedByOf(error);
      setDeleting(null);
      const { base, draft } = latest.current.state;
      if (changed(base, draft)) theirsFirst(theirs, by);
      else setState((at) => taken(at, theirs, new Map()));
      failed(`${savedFirst(by)} Delete it again if you still want to.`);
      return;
    }
    if (error.kind === 'request_failed' && error.code === 'move_target_required') {
      setDeleting({ ...asked, held: error.detail?.ticketCount ?? asked.held });
      return;
    }
    const refused = deleteRefusal(error, asked.key, known());
    if (refused === null) {
      failed(`Not deleted. ${describeApiError(error)}`);
      return;
    }
    setDeleting(null);
    if (refused.key === null) failed(refused.text);
    else refuse(refused, true);
  };

  const confirmDelete = (target: string | null) => {
    if (deleting === null || removing) return;
    const asked = deleting;
    const moveTo = asked.held > 0 ? target : null;
    setRemoving(true);
    void api.deleteWorkflowStatus(asked.key, { moveTo, revision: latest.current.state.revision }).then((result) => {
      setRemoving(false);
      removed(result, asked, moveTo);
    });
  };

  return {
    state,
    facts,
    untracked,
    ticketsKnown,
    dirty,
    saving,
    actions,
    drag,
    save,
    asked: closing.asked,
    deletion: {
      counting,
      deleting,
      removing,
      start: startDelete,
      cancel: () => setDeleting(null),
      confirm: confirmDelete,
    },
  };
}

export type WorkflowDraftState = ReturnType<typeof useWorkflowDraft>;
