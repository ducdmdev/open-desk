import type { ApiClient, ApiError, ApiResult, Ticket, TicketDetail, Workflow } from '@web/api.ts';
import { ask, busy, done, failed, inTurn, settle } from '@web/bar.ts';
import { canForce, canRetry, describeApiError, statusOptions } from '@web/board-model.ts';
import { mutedSentence } from '@web/next-step-model.ts';
import { copiedSentence, NO_CLIENT_YET, promptFor } from '@web/prompt-model.ts';
import { useSession } from '@web/session.tsx';
import { useShell } from '@web/shell.ts';
import { movesFrom, offeredIn, unprovenRelease } from '@web/status-moves.ts';
import { muteRefusal, SOMEBODY, wasFaster, whoWasFaster } from '@web/ticket-changes-model.ts';
import { NOT_COPIED } from '@web/ui/use-copy.ts';
import { useRef, useState } from 'react';
import { useNavigate } from 'react-router';

const SLOW_MS = 400;
const CHANGED_SINCE = 'It stays as it is.';

type TicketPatcher = <T extends Ticket>(ticket: T) => T;

type ShownTicket = {
  atOnce: (key: string, change: TicketPatcher) => () => void;
  reread: () => Promise<unknown>;
};

export type TicketActions = {
  pending: ReadonlySet<string>;
  taking: ReadonlySet<string>;
  take: (ticket: Ticket) => void;
  stepBack: (ticket: Ticket) => void;
  move: (ticket: Ticket, status: string) => void;
  mute: (ticket: Ticket, muted: boolean) => void;
  copy: (ticket: Ticket) => void;
  run: (key: string, work: () => Promise<void>) => void;
};

export async function slowly<T>(work: () => Promise<T>): Promise<T> {
  const slow = window.setTimeout(() => busy('Saving'), SLOW_MS);
  try {
    return await work();
  } finally {
    window.clearTimeout(slow);
    settle();
  }
}

export function refused(what: string, error: ApiError, again: () => void, why?: string): void {
  if (error.kind === 'unauthorized') {
    settle();
    return;
  }
  const retry = canRetry(error) ? [{ name: 'Try again', run: again, main: true }] : [];
  failed(`${what} ${why ?? describeApiError(error)}`, ...retry);
}

type Entry = TicketDetail['history'][number];

async function whoChanged(
  api: Pick<ApiClient, 'getTicket' | 'people'>,
  key: string,
  fields: readonly string[],
  meId: string,
  isOwn: (entry: Entry) => boolean = () => false,
): Promise<string | null> {
  const [ticket, people] = await Promise.all([api.getTicket(key), api.people()]);
  if (!ticket.ok) return SOMEBODY;
  const names = people.ok ? people.data : [];
  const own = ticket.data.history.map(isOwn).lastIndexOf(true);
  const before = own === -1 ? ticket.data.history : ticket.data.history.slice(0, own);
  return whoWasFaster(before, fields, meId, (id) => {
    const person = names.find((found) => found.id === id);
    return person?.displayName?.trim() || person?.handle || null;
  });
}

export function useTicketActions({
  workflow,
  aiClientUsed,
  onChanged,
  shown,
}: {
  workflow: Workflow | null;
  aiClientUsed: boolean;
  onChanged: (ticket: Ticket) => void;
  shown?: ShownTicket | undefined;
}): TicketActions & { prompt: string | null; closePrompt: () => void } {
  const { api, me } = useSession();
  const { projects } = useShell();
  const navigate = useNavigate();
  const [pending, setPending] = useState<ReadonlySet<string>>(() => new Set());
  const [prompt, setPrompt] = useState<string | null>(null);
  const [taking, setTaking] = useState<ReadonlySet<string>>(() => new Set());
  const queues = useRef(new Map<string, Promise<void>>());

  const onTicket = (key: string, work: () => Promise<void>) => {
    inTurn(() => {
      setPending((keys) => new Set(keys).add(key));
      const before = queues.current.get(key) ?? Promise.resolve();
      const next = before.then(work, work);
      queues.current.set(key, next);
      void next.finally(() => setPending((keys) => new Set([...keys].filter((held) => held !== key))));
    });
  };

  const atOnce = (key: string, change: TicketPatcher) => shown?.atOnce(key, change) ?? (() => undefined);

  const statusName = (key: string) => workflow?.statuses.find((status) => status.key === key)?.name ?? key;

  const statusRef = (key: string) => workflow?.statuses.find((status) => status.key === key);

  const allowedFrom = (from: string) =>
    workflow === null ? [] : statusOptions(workflow, from).flatMap((option) => (option.allowed ? [option.key] : []));

  const openFrom = (ticket: Ticket) =>
    workflow === null ? [] : movesFrom(workflow, ticket).allowed.map((option) => option.key);

  const moved = (to: string): TicketPatcher => {
    const status = statusRef(to);
    return (ticket) =>
      status === undefined
        ? ticket
        : { ...ticket, status: { key: to, name: status.name, category: status.category, color: status.color } };
  };

  const held = async (key: string) => {
    const found = await slowly(() => api.getTicket(key));
    if (!found.ok) return found;
    const { status, releaseTracking } = found.data;
    const assignees = found.data.assignees.map((person) => person.id);
    return { ok: true as const, data: { assignees, status: status.key, releaseTracking } };
  };

  const taken =
    (on: boolean): TicketPatcher =>
    (ticket) => ({
      ...ticket,
      assignees: on
        ? [...ticket.assignees.filter((person) => person.id !== me.id), { id: me.id, handle: me.handle }]
        : ticket.assignees.filter((person) => person.id !== me.id),
    });

  const give = async (
    ticket: Ticket,
    send: () => Promise<ApiResult<{ ticket: Ticket }>>,
    patch: TicketPatcher,
    again: () => void,
  ): Promise<Ticket | null> => {
    const drop = atOnce(ticket.key, patch);
    const result = await slowly(send);
    if (!result.ok) {
      drop();
      refused(`${ticket.key} is not changed.`, result.error, again);
      return null;
    }
    onChanged(result.data.ticket);
    void shown?.reread();
    drop();
    return result.data.ticket;
  };

  const giveBack = (ticket: Ticket) =>
    onTicket(ticket.key, async () => {
      const found = await held(ticket.key);
      if (!found.ok) return refused(`${ticket.key} is still yours.`, found.error, () => giveBack(ticket));
      if (!found.data.assignees.includes(me.id)) {
        const name = await whoChanged(api, ticket.key, ['assignees'], me.id);
        return failed(wasFaster(name, CHANGED_SINCE));
      }
      const send = () => api.changeAssignees(ticket.key, [], [me.id]);
      if ((await give(ticket, send, taken(false), () => giveBack(ticket))) !== null)
        done(`${ticket.key} is not yours.`);
    });

  const takeNow = async (ticket: Ticket, again: () => void) => {
    const found = await held(ticket.key);
    if (!found.ok) return refused(`${ticket.key} is not yours.`, found.error, again);
    if (found.data.assignees.includes(me.id)) return done(`You have ${ticket.key} already.`);
    const send = () => api.changeAssignees(ticket.key, [me.id], []);
    if ((await give(ticket, send, taken(true), again)) !== null)
      done(`You have ${ticket.key}.`, () => giveBack(ticket));
  };

  const take = (ticket: Ticket) => {
    setTaking((keys) => new Set(keys).add(ticket.key));
    onTicket(ticket.key, async () => {
      try {
        await takeNow(ticket, () => take(ticket));
      } finally {
        setTaking((keys) => new Set([...keys].filter((key) => key !== ticket.key)));
      }
    });
  };

  const stepBack = (ticket: Ticket) =>
    onTicket(ticket.key, async () => {
      const send = () => api.changeAssignees(ticket.key, [], [me.id]);
      if ((await give(ticket, send, taken(false), () => stepBack(ticket))) !== null)
        done(`${ticket.key} is not yours.`, () => take(ticket));
    });

  const moveBack = (key: string, from: string, to: string, trackingWas: Ticket['releaseTracking']) =>
    onTicket(key, async () => {
      const again = () => moveBack(key, from, to, trackingWas);
      const found = await held(key);
      if (!found.ok) return refused(`${key} is not moved back.`, found.error, again);
      if (found.data.status !== to) {
        const name = await whoChanged(api, key, ['status'], me.id);
        return failed(wasFaster(name, CHANGED_SINCE));
      }
      const force = !allowedFrom(to).includes(from);
      const drop = atOnce(key, moved(from));
      const result = await slowly(() => api.moveTicket(key, { status: from, force, takeBack: true }));
      if (!result.ok) {
        drop();
        return refused(`${key} is not moved back.`, result.error, again);
      }
      onChanged(result.data.ticket);
      if (trackingWas != null && found.data.releaseTracking === 'tracked') {
        const followed = await slowly(() => api.updateTicket(key, { releaseTracking: trackingWas }));
        if (followed.ok) onChanged(followed.data);
      }
      await shown?.reread();
      drop();
      done(`${key} is back in ${statusName(from)}.`);
    });

  const explain = (ticket: Ticket, from: string, to: string, open: readonly string[], name: string | null) => {
    const standing = moved(from)(ticket);
    const ways = open.map((key) => ({ name: statusName(key), run: () => send(standing, key, false) }));
    const forced = canForce(me) ? [{ name: 'Move anyway', run: () => send(standing, to, true) }] : [];
    const said = `${statusName(from)} does not lead to ${statusName(to)}.`;
    ask(from === ticket.status.key ? said : wasFaster(name, said), ...ways, ...forced);
  };

  const send = (ticket: Ticket, to: string, force: boolean) => {
    const seen = ticket.status.key;
    const drop = atOnce(ticket.key, moved(to));
    onTicket(ticket.key, async () => {
      const result = await slowly(() => api.moveTicket(ticket.key, { status: to, force }));
      if (!result.ok) {
        drop();
        const { error } = result;
        if (error.kind === 'transition_not_allowed') {
          const elsewhere = error.from !== seen;
          const name = elsewhere ? await whoChanged(api, ticket.key, ['status'], me.id) : null;
          if (elsewhere) await shown?.reread();
          const open =
            workflow === null
              ? error.allowed
              : error.allowed.filter((key) => offeredIn(workflow, key, ticket.project.key));
          return explain(ticket, error.from, error.to, open, name);
        }
        if (error.kind === 'request_failed' && error.code === 'release_evidence_missing') {
          const closing = ticket.lifecycle?.environments.find((environment) => environment.isClosing === true);
          return failed(`${closing?.name ?? ticket.project.name} does not run the fix yet.`);
        }
        return refused(`${ticket.key} is not moved.`, error, () => send(ticket, to, force));
      }
      const answer = result.data;
      const from = answer.from ?? seen;
      onChanged(answer.ticket);
      await shown?.reread();
      const own = (entry: Entry) =>
        from !== to && entry.actor.userId === me.id && entry.via === 'ui' && entry.from === from && entry.to === to;
      const name = from === seen ? null : await whoChanged(api, ticket.key, ['status'], me.id, own);
      drop();
      const back = from !== to && (canForce(me) || allowedFrom(to).includes(from));
      const said = `${ticket.key} moved to ${statusName(to)}.`;
      const undo = back ? () => moveBack(ticket.key, from, to, answer.trackingWas) : undefined;
      done(wasFaster(name, said), undo);
    });
  };

  const move = (ticket: Ticket, to: string) => {
    const open = openFrom(ticket);
    if (open.includes(to)) return send(ticket, to, false);
    const unproven = workflow === null ? null : unprovenRelease(workflow, ticket, to);
    if (unproven !== null) return failed(unproven);
    explain(ticket, ticket.status.key, to, open, null);
  };

  const mute = (ticket: Ticket, muted: boolean) => {
    const drop = atOnce(ticket.key, (shownTicket) => ({ ...shownTicket, muted }));
    onTicket(ticket.key, async () => {
      const result = await slowly(() => api.muteTicket(ticket.key, muted));
      if (!result.ok) {
        drop();
        const what = muted ? `${ticket.key} is not muted.` : `${ticket.key} is still muted.`;
        return refused(what, result.error, () => mute(ticket, muted), muteRefusal(result.error));
      }
      if (result.data.ticket != null) onChanged(result.data.ticket);
      await shown?.reread();
      drop();
      if (!result.data.changed) {
        const name = await whoChanged(api, ticket.key, ['fingerprint_muted'], me.id);
        const said = muted ? `${ticket.key} was muted already.` : `${ticket.key} was not muted.`;
        return done(wasFaster(name, said));
      }
      const said = muted ? mutedSentence(ticket) : `${ticket.key} is not muted.`;
      done(said, () => mute(ticket, !muted));
    });
  };

  const repoOf = (ticket: Ticket): string | null => {
    if (ticket.pullRequest != null) return ticket.pullRequest.repo;
    const repos = projects?.find((project) => project.key === ticket.project.key)?.repos ?? [];
    return repos.length === 1 ? (repos[0]?.repo ?? null) : null;
  };

  const copy = (ticket: Ticket) => {
    const text = promptFor(ticket, {
      meId: me.id,
      seesGithub: me.githubVisible !== false,
      statuses: workflow?.statuses ?? [],
      url: `${window.location.origin}/tickets/${ticket.key}`,
    });
    const write = async () => {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        failed(NOT_COPIED, { name: 'Show it', run: () => setPrompt(text), main: true });
        return;
      }
      if (aiClientUsed) done(copiedSentence(repoOf(ticket)));
      else ask(NO_CLIENT_YET, { name: 'Connect one', run: () => void navigate('/connect'), main: true });
    };
    void write();
  };

  return {
    pending,
    taking,
    take,
    stepBack,
    move,
    mute,
    copy,
    run: onTicket,
    prompt,
    closePrompt: () => setPrompt(null),
  };
}
