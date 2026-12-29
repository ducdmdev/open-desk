import type {
  ApiResult,
  Attachment,
  LinkCandidate,
  Priority,
  ReleaseTracking,
  Severity,
  TicketDetail,
  TicketProject,
  Workflow,
} from '@web/api.ts';
import { describeAssignError } from '@web/assignees-model.ts';
import { describeAttachmentError } from '@web/attachments-model.ts';
import { ask, done, failed } from '@web/bar.ts';
import { describeApiError } from '@web/board-model.ts';
import type { Renamed } from '@web/components/rename-title.tsx';
import type { PeopleChange } from '@web/components/ticket-words.tsx';
import { focusInList, PAPERCLIP } from '@web/focus-after-removal.ts';
import { unsentReason, writeRefusal } from '@web/refusal-model.ts';
import { useSession } from '@web/session.tsx';
import { canAdminister } from '@web/settings-model.ts';
import { DESK_AGENT_PATH, projectSettingsPath } from '@web/settings-pages-model.ts';
import {
  agentAsk,
  changedBy,
  groupQuestion,
  groupRefusal,
  overtakenBy,
  projectMoveWords,
  relationRefusal,
  done as said,
  trackingQuestion,
  wasFaster,
  whoWasFaster,
} from '@web/ticket-changes-model.ts';
import { toggledLabels } from '@web/ticket-choices-model.ts';
import type { DetailChange } from '@web/use-at-once.ts';
import type { ResourceHandle } from '@web/use-resource.ts';
import { refused, slowly, type TicketActions } from '@web/use-ticket-actions.ts';
import { useRef } from 'react';
import { useNavigate } from 'react-router';

export type Loaded = { workflow: Workflow; ticket: TicketDetail };

type Outcome = { said: string; undo?: (() => void) | undefined } | null;

type Write<T> = {
  failed: string;
  show?: DetailChange;
  send: () => Promise<ApiResult<T>>;
  why?: (error: Extract<ApiResult<T>, { ok: false }>['error']) => string;
  alsoRefused?: (error: Extract<ApiResult<T>, { ok: false }>['error']) => void;
  landed: (answer: T) => Promise<Outcome>;
};

const UNCHANGED = 'It stays as it is.';

const keep = () => undefined;

type TicketChanges = {
  severity: (value: Severity | null) => void;
  priority: (value: Priority | null) => void;
  people: (change: PeopleChange) => void;
  label: (name: string, on: boolean) => void;
  parent: (next: string | null, peer?: LinkCandidate) => void;
  blocker: (key: string, on: boolean, peer?: LinkCandidate) => void;
  group: (under: LinkCandidate) => void;
  ungroup: () => void;
  takeOut: (list: 'same' | 'parts' | 'waits', key: string) => void;
  tracking: (choice: ReleaseTracking) => void;
  project: (target: TicketProject) => void;
  ask: () => void;
  removeFile: (file: Attachment) => void;
  rename: (opened: string, title: string) => Promise<Renamed>;
  renamedBy: () => string;
};

type Reread = {
  reread: () => Promise<ApiResult<TicketDetail>>;
  knownHistory: () => ReadonlySet<string>;
  faster: (known: ReadonlySet<string>, field: string, seen: unknown) => Promise<string | null>;
  nameOf: (id: string) => string | null;
  server: () => TicketDetail | null;
};

export function useReread(
  page: ResourceHandle<Loaded>,
  key: string,
  people: readonly { id: string; name: string }[],
  alongside: () => void,
): Reread {
  const { api, me } = useSession();
  const server = useRef<TicketDetail | null>(null);
  server.current = page.resource.state === 'ready' ? page.resource.data.ticket : null;
  const names = useRef(people);
  names.current = people;

  const nameOf = (id: string) => names.current.find((person) => person.id === id)?.name ?? null;

  const reread = async () => {
    alongside();
    const fresh = await api.getTicket(key);
    if (fresh.ok) page.update((loaded) => ({ ...loaded, ticket: fresh.data }));
    else void page.reload();
    return fresh;
  };

  const knownHistory = () => new Set(server.current?.history.map((entry) => entry.id) ?? []);

  const faster = async (known: ReadonlySet<string>, field: string, seen: unknown): Promise<string | null> => {
    const fresh = await reread();
    return fresh.ok ? overtakenBy(fresh.data.history, known, { field, seen }, me.id, nameOf) : null;
  };

  return { reread, knownHistory, faster, nameOf, server: () => server.current };
}

export function useTicketChanges({
  ticket,
  workflow,
  actions,
  atOnce,
  reading,
  dropFile,
  reloadFiles,
  reloadPeople,
}: {
  ticket: TicketDetail | null;
  workflow: Workflow | null;
  actions: TicketActions;
  atOnce: (key: string, change: DetailChange) => () => void;
  reading: Reread;
  dropFile: (id: string) => void;
  reloadFiles: () => Promise<void>;
  reloadPeople: () => void;
}): TicketChanges {
  const { api, me } = useSession();
  const navigate = useNavigate();
  const shown = useRef(ticket);
  shown.current = ticket;
  const key = ticket?.key ?? '';
  const { reread, knownHistory, faster, nameOf, server } = reading;

  const write = <T>(work: Write<T>): void => {
    const drop = work.show === undefined ? keep : atOnce(key, work.show);
    actions.run(key, async () => {
      const result = await slowly(work.send);
      if (!result.ok) {
        drop();
        work.alsoRefused?.(result.error);
        refused(work.failed, result.error, () => write(work), work.why?.(result.error));
        return;
      }
      const outcome = await slowly(() => work.landed(result.data));
      drop();
      if (outcome !== null) done(outcome.said, outcome.undo);
    });
  };

  const undoable = (field: string, holds: (fresh: TicketDetail) => boolean, back: () => void) => (): void => {
    actions.run(key, async () => {
      const fresh = await slowly(reread);
      if (!fresh.ok) return refused(`${key} is not changed back.`, fresh.error, undoable(field, holds, back));
      if (!holds(fresh.data))
        return failed(wasFaster(whoWasFaster(fresh.data.history, [field], me.id, nameOf), UNCHANGED));
      back();
    });
  };

  const level = (field: 'severity' | 'priority', value: Severity | Priority | null): void => {
    const current = shown.current;
    if (current === null) return;
    const seen = current[field] ?? null;
    if (value === seen) return;
    const known = knownHistory();
    write({
      failed: `${key} is not changed.`,
      show: (before) => ({ ...before, [field]: value }),
      send: () => api.updateTicket(key, { [field]: value }),
      landed: async () => {
        const name = await faster(known, field, seen);
        const back = () => level(field, seen);
        return {
          said: wasFaster(name, said[field](key, value)),
          undo: undoable(field, (fresh) => (fresh[field] ?? null) === value, back),
        };
      },
    });
  };

  const changePeople = (change: PeopleChange): void => {
    const current = shown.current;
    if (current === null) return;
    const listed = new Map(current.assignees.map((person) => [person.id, person]));
    write({
      failed: `${key} is not changed.`,
      show: (before) => ({
        ...before,
        assignees: [
          ...before.assignees.filter((person) => !change.remove.includes(person.id)),
          ...change.add
            .filter((id) => !before.assignees.some((person) => person.id === id))
            .map((id) => listed.get(id) ?? { id, handle: nameOf(id) ?? id }),
        ],
      }),
      why: describeAssignError,
      alsoRefused: (error) => {
        if (error.kind !== 'request_failed' || error.code !== 'assignee_invalid') return;
        reloadPeople();
        void reread();
      },
      send: () => api.changeAssignees(key, change.add, change.remove),
      landed: async (answer) => {
        await reread();
        const ids = answer.ticket.assignees.map((person) => person.id);
        return {
          said: said.people(key, ids, me.id, nameOf),
          undo: () => changePeople({ add: change.remove, remove: change.add }),
        };
      },
    });
  };

  const label = (name: string, on: boolean): void => {
    write({
      failed: `${key} is not changed.`,
      show: (before) => ({ ...before, labels: toggledLabels(before.labels, name, on) }),
      send: () => api.changeLabels(key, on ? [name] : [], on ? [] : [name]),
      landed: async () => {
        await reread();
        return { said: 'Labels changed.', undo: () => label(name, !on) };
      },
    });
  };

  const peerOf = (peer: LinkCandidate) => ({ key: peer.key, title: peer.title, status: peer.status });

  const parent = (next: string | null, peer?: LinkCandidate): void => {
    const current = shown.current;
    const old = current?.relations?.parent ?? null;
    if (current === null || next === (old?.key ?? null)) return;
    const known = knownHistory();
    write({
      failed: `${key} is not changed.`,
      show: (before) =>
        before.relations == null
          ? before
          : {
              ...before,
              relations: {
                ...before.relations,
                parent: next === null || peer === undefined ? null : peerOf(peer),
              },
            },
      send: () =>
        next === null ? api.removeRelation(key, 'parent', old?.key ?? '') : api.addRelation(key, 'parent', next, true),
      why: relationRefusal,
      landed: async () => {
        const fresh = await reread();
        const taken = fresh.ok ? replacedParent(fresh.data, known) : null;
        const name = taken === null || taken === (old?.key ?? null) ? null : lastRelationWriter(fresh, known);
        return {
          said: wasFaster(name, said.parent(key, next)),
          undo: undoable(
            'relation',
            (now) => (now.relations?.parent?.key ?? null) === next,
            () => parent(old?.key ?? null, old === null ? undefined : candidateOf(old)),
          ),
        };
      },
    });
  };

  const replacedParent = (fresh: TicketDetail, known: ReadonlySet<string>): string | null => {
    const mine = fresh.history.find(
      (entry) => !known.has(entry.id) && entry.field === 'relation' && entry.actor.userId === me.id && entry.to == null,
    );
    const from = mine?.from;
    return typeof from === 'object' && from !== null && 'key' in from ? String(from.key) : null;
  };

  const lastRelationWriter = (fresh: ApiResult<TicketDetail>, known: ReadonlySet<string>): string | null => {
    if (!fresh.ok) return null;
    const others = fresh.data.history.filter((entry) => !known.has(entry.id) && entry.actor.userId !== me.id);
    return changedBy(others, ['relation'], me.id, nameOf);
  };

  const candidateOf = (peer: { key: string; title: string; status: TicketDetail['status'] }): LinkCandidate => ({
    ...peer,
    headline: peer.title,
    severity: null,
    project: { key: '', name: '' },
    errors: null,
  });

  const blocker = (other: string, on: boolean, peer?: LinkCandidate): void => {
    const held = shown.current?.relations?.blockedBy.find((found) => found.key === other);
    write({
      failed: `${key} is not changed.`,
      show: (before) => {
        if (before.relations == null) return before;
        const without = before.relations.blockedBy.filter((found) => found.key !== other);
        const blockedBy = on && peer !== undefined ? [...without, peerOf(peer)] : without;
        return { ...before, relations: { ...before.relations, blockedBy } };
      },
      send: () => (on ? api.addRelation(key, 'blocked_by', other) : api.removeRelation(key, 'blocked_by', other)),
      why: relationRefusal,
      landed: async () => {
        await reread();
        const back = () => blocker(other, !on, held === undefined ? peer : candidateOf(held));
        return { said: said.blocker(key, other, on), undo: back };
      },
    });
  };

  const groupRefused = (under: string) => (error: Parameters<typeof groupRefusal>[0]) =>
    groupRefusal(error, key, under);

  const ungroup = (restore: readonly string[] = []): void => {
    const under = shown.current?.canonicalKey ?? null;
    if (under === null) return;
    const known = knownHistory();
    write({
      failed: `${key} is still grouped.`,
      show: (before) => ({ ...before, canonicalKey: null }),
      send: async () => {
        const result = await api.ungroupTicket(key);
        if (!result.ok) return result;
        for (const child of restore) {
          const off = await api.ungroupTicket(child);
          if (!off.ok) return off;
          const back = await api.groupTicket(child, key);
          if (!back.ok) return back;
        }
        return result;
      },
      why: groupRefused(under),
      landed: async () => {
        const name = await faster(known, 'canonical_ticket', { ticket: under });
        return {
          said: wasFaster(name, said.group(key, null)),
          undo: undoable(
            'canonical_ticket',
            (now) => now.canonicalKey == null,
            () => groupUnder(under),
          ),
        };
      },
    });
  };

  const groupUnder = (under: string): void => {
    const known = knownHistory();
    write({
      failed: `${key} is not grouped.`,
      show: (before) => ({ ...before, canonicalKey: under }),
      send: () => api.groupTicket(key, under),
      why: groupRefused(under),
      landed: async (answer) => {
        const name = await faster(known, 'canonical_ticket', null);
        return {
          said: wasFaster(name, said.group(key, under)),
          undo: undoable(
            'canonical_ticket',
            (now) => now.canonicalKey === under,
            () => ungroup(answer.movedKeys),
          ),
        };
      },
    });
  };

  const group = (under: LinkCandidate): void => {
    const along = (shown.current?.grouped ?? []).map((entry) => entry.key);
    ask(
      groupQuestion(key, under.key, along),
      { name: 'Group them', main: true, run: () => groupUnder(under.key) },
      { name: 'Leave it', run: keep },
    );
  };

  const takeOut = (list: 'same' | 'parts' | 'waits', other: string): void => {
    const kind = list === 'parts' ? ('parent' as const) : ('blocked_by' as const);
    const restore = () =>
      write({
        failed: `${other} is not changed.`,
        send: (): Promise<ApiResult<unknown>> =>
          list === 'same' ? api.groupTicket(other, key) : api.addRelation(other, kind, key),
        why: list === 'same' ? groupRefused(key) : relationRefusal,
        landed: async () => {
          await reread();
          return { said: back[list] };
        },
      });
    const out = {
      same: said.group(other, null),
      parts: said.parent(other, null),
      waits: said.blocker(other, key, false),
    };
    const back = {
      same: said.group(other, key),
      parts: said.parent(other, key),
      waits: said.blocker(other, key, true),
    };
    write({
      failed: `${other} is not changed.`,
      show: (before) => ({
        ...before,
        grouped: list === 'same' ? (before.grouped ?? []).filter((entry) => entry.key !== other) : before.grouped,
        relations:
          before.relations == null
            ? before.relations
            : {
                ...before.relations,
                subTickets:
                  list === 'parts'
                    ? before.relations.subTickets.filter((peer) => peer.key !== other)
                    : before.relations.subTickets,
                blocks:
                  list === 'waits'
                    ? before.relations.blocks.filter((peer) => peer.key !== other)
                    : before.relations.blocks,
              },
      }),
      send: (): Promise<ApiResult<unknown>> =>
        list === 'same' ? api.ungroupTicket(other) : api.removeRelation(other, kind, key),
      why: list === 'same' ? groupRefused(key) : relationRefusal,
      landed: async () => {
        await reread();
        return { said: out[list], undo: restore };
      },
    });
  };

  const follow = (choice: ReleaseTracking): void => {
    const current = shown.current;
    if (current === null) return;
    const seen = current.releaseTracking ?? 'auto';
    const wasDone = current.status.category === 'done';
    const known = knownHistory();
    write({
      failed: `${key} is not changed.`,
      show: (before) => ({ ...before, releaseTracking: choice }),
      send: () => api.updateTicket(key, { releaseTracking: choice }),
      landed: async (answer) => {
        const name = await faster(known, 'releaseTracking', seen);
        const closed = !wasDone && answer.status.category === 'done';
        const tracked = answer.releaseTracked?.tracked === true;
        const back = () => follow(seen);
        return {
          said: wasFaster(name, said.tracking(key, { closed, tracked })),
          undo: closed
            ? undefined
            : undoable('releaseTracking', (now) => (now.releaseTracking ?? 'auto') === choice, back),
        };
      },
    });
  };

  const tracking = (choice: ReleaseTracking): void => {
    const current = shown.current;
    if (current === null || workflow === null || choice === (current.releaseTracking ?? 'auto')) return;
    const question = trackingQuestion(current, workflow, choice);
    if (question === null) {
      follow(choice);
      return;
    }
    ask(question, { name: 'Close it', main: true, run: () => follow(choice) }, { name: 'Leave it', run: keep });
  };

  const move = (target: TicketProject, clean: boolean): void => {
    const current = shown.current;
    if (current === null) return;
    const old = current.project;
    const known = knownHistory();
    write({
      failed: `${key} is not moved.`,
      show: (before) => ({ ...before, project: target }),
      send: () => api.updateTicket(key, { project: target.key }),
      landed: async () => {
        const name = await faster(known, 'project', old.key);
        const back = () => move(old, true);
        return {
          said: wasFaster(name, said.project(key, target.name)),
          undo: clean ? undoable('project', (now) => now.project.key === target.key, back) : undefined,
        };
      },
    });
  };

  const project = (target: TicketProject): void => {
    actions.run(key, async () => {
      const preview = await slowly(() => api.projectMove(key, target.key));
      if (!preview.ok) return refused(`${key} is not moved.`, preview.error, () => project(target));
      const words = projectMoveWords(preview.data, target.name);
      const clean = words === null && (shown.current?.grouped ?? []).length === 0;
      if (words === null) return move(target, clean);
      ask(words, { name: 'Move it', main: true, run: () => move(target, clean) }, { name: 'Leave it', run: keep });
    });
  };

  const startAgent = (): void => {
    write({
      failed: 'The AI agent did not start.',
      show: (before) =>
        before.analysisControl == null
          ? before
          : { ...before, analysisControl: { ...before.analysisControl, running: true } },
      send: () => api.analyseTicket(key),
      landed: async (answer) => {
        await reread();
        return answer.queued ? null : { said: 'The AI agent reads it already.' };
      },
    });
  };

  const askAgent = (): void => {
    const current = shown.current;
    if (current === null) return;
    const asked = agentAsk(current);
    if (asked === null) return;
    if (asked.kind === 'running') {
      done('The AI agent reads it already.');
      return;
    }
    if (asked.kind === 'ask') {
      ask(asked.say, { name: 'Ask the AI agent', main: true, run: startAgent }, { name: 'Leave it', run: keep });
      return;
    }
    const settings = asked.settings === 'project' ? projectSettingsPath(current.project.key, 'agent') : DESK_AGENT_PATH;
    const open = { name: 'Open its settings', run: () => void navigate(settings) };
    failed(asked.say, ...(asked.settings === null || !canAdminister(me) ? [] : [open]));
  };

  const removeFile = (file: Attachment): void => {
    const send = () => {
      const listed = document.querySelector(`[data-file="${CSS.escape(file.id)}"]`);
      const back = focusInList(listed, '[data-testid="story-file"]', 'button', PAPERCLIP);
      dropFile(file.id);
      window.setTimeout(back, 0);
      actions.run(key, async () => {
        const result = await slowly(() => api.removeAttachment(key, file.id));
        if (!result.ok) {
          await reloadFiles();
          const why = describeAttachmentError(result.error, null);
          return refused(`${file.fileName} is not removed.`, result.error, send, why);
        }
        await Promise.all([reloadFiles(), reread()]);
        done(`${file.fileName} removed.`);
      });
    };
    ask(
      `Remove ${file.fileName} for good?`,
      { name: 'Remove it', run: send },
      { name: 'Keep it', main: true, run: keep },
    );
  };

  const rename = async (opened: string, title: string): Promise<Renamed> => {
    const before = server()?.title ?? opened;
    const fresh = await slowly(() => api.getTicket(key));
    if (fresh.ok && fresh.data.title !== before && fresh.data.title !== title) {
      await reread();
      return { ok: false, message: null, why: 'Somebody renamed it first.' };
    }
    const result = await slowly(() => api.updateTicket(key, { title }));
    if (!result.ok) return { ok: false, message: writeRefusal(result.error).message, why: unsentReason(result.error) };
    await reread();
    const previous = fresh.ok ? fresh.data.title : opened;
    const back = () =>
      write({
        failed: `${key} is not renamed back.`,
        show: (ticketBefore) => ({ ...ticketBefore, title: previous }),
        send: () => api.updateTicket(key, { title: previous }),
        why: describeApiError,
        landed: async () => {
          await reread();
          return { said: 'The old title is back.' };
        },
      });
    done(
      'Title changed.',
      undoable('title', (now) => now.title === title, back),
    );
    return { ok: true };
  };

  const renamedBy = (): string => {
    const history = server()?.history ?? [];
    return whoWasFaster(history, ['title'], me.id, nameOf) ?? 'You';
  };

  return {
    severity: (value) => level('severity', value),
    priority: (value) => level('priority', value),
    people: changePeople,
    label,
    parent,
    blocker,
    group,
    ungroup: () => ungroup(),
    takeOut,
    tracking,
    project,
    ask: askAgent,
    removeFile,
    rename,
    renamedBy,
  };
}
