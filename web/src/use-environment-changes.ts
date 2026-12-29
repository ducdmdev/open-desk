import type { ClosingTickets } from '@web/api.ts';
import { failed } from '@web/bar.ts';
import { type ChangeAnswer, changeAtOnce } from '@web/change-at-once.ts';
import {
  closedSentence,
  type Goals,
  goalSaid,
  heldSaid,
  lead,
  movedBy,
  orderSaid,
  type Place,
  problemWith,
  removedSaid,
  stoppedName,
  stoppedToo,
  switchSaid,
  wrongs,
} from '@web/environments-model.ts';
import { notSaved } from '@web/settings-save-model.ts';
import type { ClosingQuestion } from '@web/use-closing-question.ts';
import type { EnvironmentStore, Stored } from '@web/use-environments.ts';

type Op = (places: readonly Place[]) => Place[] | null;

type Change = {
  acted: string;
  op: Op;
  back: Op;
  said: (before: readonly Place[], after: readonly Place[]) => string;
  done?: (() => void) | undefined;
  inUse?: (held: ClosingTickets | undefined) => void;
};

export function useEnvironmentChanges({
  store,
  repos,
  goals,
  app,
  question,
}: {
  store: EnvironmentStore;
  repos: readonly string[];
  goals: Goals;
  app: boolean;
  question: ClosingQuestion;
}) {
  const run = (change: Change) => {
    const commit = async (from: Stored, next: Place[], closing: number, undoing: boolean): Promise<ChangeAnswer> => {
      const since = question.now();
      const sent = await store.send(next, from.revision, closing > 0);
      switch (sent.status) {
        case 'saved': {
          change.done?.();
          const what = undoing ? 'Undone.' : change.said(from.places, next);
          const undo = undoing || closing > 0 ? undefined : () => step(sent.stored, true);
          return { status: 'done', said: `${what}${closedSentence(closing)}`, undo };
        }
        case 'closes': {
          const close = () => changeAtOnce(() => commit(from, next, sent.closing.count, undoing));
          const again = () => changeAtOnce(() => step(store.latest.current, undoing));
          question.put(sent.closing, close, { also: stoppedToo(stoppedName(from.places, next)), since, again });
          return { status: 'held' };
        }
        case 'stale':
          return { status: 'stale', by: sent.by, mine: () => step(sent.theirs, undoing), theirs: () => undefined };
        case 'inUse':
          change.inUse?.(sent.held);
          return { status: 'held' };
        case 'refused':
          return { status: 'failed', message: notSaved(sent.refusal.message), again: false };
        case 'failed':
          return { status: 'failed', message: notSaved(sent.message), again: true };
        case 'held':
          return { status: 'held' };
        default:
          return sent satisfies never;
      }
    };

    const step = async (from: Stored, undoing: boolean): Promise<ChangeAnswer> => {
      const next = (undoing ? change.back : change.op)(from.places);
      if (next === null) return { status: 'held' };
      const [wrong] = wrongs(next, repos, goals);
      if (wrong !== undefined) {
        return { status: 'failed', message: problemWith(next, change.acted, wrong), again: false };
      }
      return commit(from, next, 0, undoing);
    };

    let from: Stored | null = null;
    changeAtOnce(() => {
      from ??= store.latest.current;
      return step(from, false);
    });
  };

  const nameOf = (key: string) => store.latest.current.places.find((place) => place.key === key)?.name ?? key;

  const move = (key: string, by: number, done: () => void) =>
    run({
      acted: key,
      op: (places) => movedBy(places, key, by),
      back: (places) => movedBy(places, key, -by),
      said: (_, after) => orderSaid(nameOf(key), after.findIndex((place) => place.key === key) + 1),
      done,
    });

  const goal = (key: string, to: string) => {
    const before = store.latest.current.places;
    run({
      acted: key,
      op: (places) => lead(places, key, to),
      back: (places) =>
        places.map((place) => {
          const was = before.find((entry) => entry.key === place.key);
          return was === undefined ? place : { ...place, isClosing: was.isClosing, statusKey: was.statusKey };
        }),
      said: (from, after) => goalSaid(from, after, key, goals),
    });
  };

  const switched = (places: readonly Place[], key: string, enabled: boolean) =>
    places.map((place) => (place.key === key ? { ...place, enabled } : place));

  const turn = (key: string, on: boolean, done?: () => void) =>
    run({
      acted: key,
      op: (places) => switched(places, key, on),
      back: (places) => switched(places, key, !on),
      said: () => switchSaid(nameOf(key), on, app),
      done,
    });

  const remove = (key: string, done: () => void) => {
    const before = store.latest.current.places;
    const at = before.findIndex((place) => place.key === key);
    const removed = before[at];
    if (removed === undefined) return;
    run({
      acted: key,
      op: (places) => places.filter((place) => place.key !== key),
      back: (places) =>
        places.some((place) => place.key === key) ? null : [...places.slice(0, at), removed, ...places.slice(at)],
      said: () => removedSaid(removed.name),
      done,
      inUse: (held) => {
        const paused = switched(store.latest.current.places, key, false);
        const pause = removed.enabled && wrongs(paused, repos, goals).length === 0;
        const act = { name: 'Pause it', main: true, run: () => turn(key, false) };
        failed(heldSaid(removed.name, held), ...(pause ? [act] : []));
      },
    });
  };

  return { move, goal, turn, remove };
}

export type EnvironmentChanges = ReturnType<typeof useEnvironmentChanges>;
