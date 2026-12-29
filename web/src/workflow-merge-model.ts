import type { LifecycleRole } from '@web/api.ts';
import { oneSpaced } from '@web/text-match.ts';
import {
  canStart,
  type Draft,
  endOf,
  endsOf,
  inPlaces,
  isCloseTarget,
  moveId,
  PLACES,
  type Place,
  placeOf,
  type Status,
} from '@web/workflow-model.ts';

export type Loss =
  | { kind: 'gone' | 'gone_moves' | 'twice' | 'color' | 'meaning'; name: string }
  | { kind: 'name'; mine: string; theirs: string }
  | { kind: 'start'; kept: 'mine' | 'theirs' }
  | { kind: 'closing' | 'order' };

type Merged = { draft: Draft; lost: Loss[] };

type Keys = (key: string) => string;

type Step = { statuses: Status[]; lost: Loss[] };

const UNIQUE: readonly LifecycleRole[] = ['fix_merged', 'in_review', 'released'];

const byKey = (draft: Draft) => new Map(draft.statuses.map((status) => [status.key, status]));

const sameMeaning = (left: Status, right: Status) =>
  left.category === right.category && left.visibility === right.visibility && left.role === right.role;

const startOf = (draft: Draft) => draft.statuses.find((status) => status.initial)?.key;

const movesOf = (draft: Draft, key: string) => draft.moves.filter((move) => endsOf(move).includes(key)).join();

function edited(was: Status, mine: Status, their: Status): { next: Status; lost: Loss[] } {
  let next = their;
  const lost: Loss[] = [];
  const name = oneSpaced(mine.name);
  if (name !== oneSpaced(was.name)) {
    if (their.name !== was.name && their.name !== name) lost.push({ kind: 'name', mine: name, theirs: their.name });
    next = { ...next, name: mine.name };
  }
  if (mine.color !== was.color) {
    if (their.color !== was.color && their.color !== mine.color) lost.push({ kind: 'color', name: next.name });
    next = { ...next, color: mine.color };
  }
  if (!sameMeaning(was, mine)) {
    if (!sameMeaning(was, their) && !sameMeaning(their, mine)) lost.push({ kind: 'meaning', name: next.name });
    const { category, visibility, role, terminal } = mine;
    next = { ...next, category, visibility, role, terminal };
  }
  return { next, lost };
}

function insertedLike(result: Status[], status: Status, mine: Draft, keys: Keys): Status[] {
  const before = mine.statuses.slice(0, mine.statuses.indexOf(status)).reverse();
  const held = new Set(result.map((each) => each.key));
  const after = before.map((each) => keys(each.key)).find((key) => held.has(key));
  const at = after === undefined ? 0 : result.findIndex((each) => each.key === after) + 1;
  return [...result.slice(0, at), status, ...result.slice(at)];
}

function statusesMerged(base: Draft, theirs: Draft, mine: Draft): Step & { keys: Keys } {
  const inBase = byKey(base);
  const inTheirs = byKey(theirs);
  const twins = new Map<string, string>();
  const keys: Keys = (key) => twins.get(key) ?? key;
  const lost: Loss[] = [];
  let result = theirs.statuses.map((status) => ({ ...status }));
  for (const status of mine.statuses) {
    const was = inBase.get(status.key);
    const their = inTheirs.get(status.key);
    if (was !== undefined && their !== undefined) {
      const change = edited(was, status, their);
      lost.push(...change.lost);
      result = result.map((each) => (each.key === status.key ? change.next : each));
      continue;
    }
    if (was !== undefined) {
      const touched =
        oneSpaced(status.name) !== oneSpaced(was.name) || status.color !== was.color || !sameMeaning(was, status);
      if (touched) lost.push({ kind: 'gone', name: was.name });
      else if (movesOf(mine, status.key) !== movesOf(base, status.key))
        lost.push({ kind: 'gone_moves', name: was.name });
      continue;
    }
    const name = oneSpaced(status.name).toLowerCase();
    const twin = theirs.statuses.find((each) => !inBase.has(each.key) && oneSpaced(each.name).toLowerCase() === name);
    if (name !== '' && twin !== undefined) {
      twins.set(status.key, twin.key);
      if (twin.color !== status.color || !sameMeaning(twin, status)) lost.push({ kind: 'twice', name: twin.name });
      continue;
    }
    result = insertedLike(result, status, mine, keys);
  }
  return { statuses: result, keys, lost };
}

function movesMerged(base: Draft, theirs: Draft, mine: Draft, keys: Keys, statuses: readonly Status[]): string[] {
  const mapped = (move: string) => {
    const [from, to] = endsOf(move);
    return moveId(keys(from), keys(to));
  };
  const removed = new Set(base.moves.filter((move) => !mine.moves.includes(move)));
  const added = mine.moves.filter((move) => !base.moves.includes(move)).map(mapped);
  const known = new Set(statuses.map((status) => status.key));
  const moves = new Set([...theirs.moves.filter((move) => !removed.has(move)), ...added]);
  return [...moves].filter((move) => endsOf(move).every((key) => known.has(key))).sort();
}

function oneStart(base: Draft, theirs: Draft, mine: Draft, keys: Keys, statuses: Status[]): Step {
  const chosen = startOf(mine);
  if (chosen === undefined || chosen === startOf(base)) return { statuses, lost: [] };
  const key = keys(chosen);
  const found = statuses.find((status) => status.key === key);
  if (found === undefined || !canStart(found)) return { statuses, lost: [{ kind: 'start', kept: 'theirs' }] };
  const other = startOf(theirs);
  const lost: Loss[] = other !== startOf(base) && other !== key ? [{ kind: 'start', kept: 'mine' }] : [];
  return { statuses: statuses.map((status) => ({ ...status, initial: status.key === key })), lost };
}

function startable(mine: Draft, keys: Keys, statuses: Status[]): Step {
  const held = statuses.find((status) => status.initial);
  if (held !== undefined && canStart(held)) return { statuses, lost: [] };
  const own = statuses.find((status) => status.key === keys(startOf(mine) ?? ''));
  const next = own !== undefined && canStart(own) ? own : statuses.find(canStart);
  const lost: Loss[] = [{ kind: 'start', kept: 'mine' }];
  return { statuses: statuses.map((status) => ({ ...status, initial: status.key === next?.key })), lost };
}

function oneEnd(base: Draft, theirs: Draft, mine: Draft, keys: Keys, statuses: Status[]): Step {
  const chosen = endOf(mine)?.key;
  const before = endOf(base)?.key;
  if (chosen === undefined || chosen === before) return { statuses, lost: [] };
  const key = keys(chosen);
  const found = statuses.find((status) => status.key === key);
  if (found === undefined || !isCloseTarget(found)) return { statuses, lost: [] };
  const other = endOf(theirs)?.key;
  const lost: Loss[] = other !== before && other !== key ? [{ kind: 'closing' }] : [];
  const marked = statuses.map((status) =>
    isCloseTarget(status) ? { ...status, terminal: status.key === key } : status,
  );
  return { statuses: marked, lost };
}

function oneHolder(mine: Draft, keys: Keys, statuses: Status[]): Step {
  const lost: Loss[] = [];
  let result = statuses;
  for (const role of UNIQUE) {
    const holders = result.filter((status) => status.role === role);
    if (holders.length < 2) continue;
    const chosen = mine.statuses.find((status) => status.role === role)?.key;
    const kept = holders.find((status) => status.key === keys(chosen ?? '')) ?? holders[0];
    for (const other of holders.filter((status) => status !== kept)) {
      lost.push({ kind: 'meaning', name: other.name });
      const role = placeOf(other) === 'way' ? 'deployed' : null;
      result = result.map((status) => (status.key === other.key ? { ...status, role } : status));
    }
  }
  return { statuses: result, lost };
}

function reordered(statuses: Status[], order: readonly string[]): Status[] {
  const moved = new Set(order);
  const queue = order.flatMap((key) => statuses.find((status) => status.key === key) ?? []);
  return statuses.map((status) => (moved.has(status.key) ? (queue.shift() ?? status) : status));
}

function orderOfPlace(base: Draft, theirs: Draft, mine: Draft, keys: Keys, place: Place) {
  const inPlace = (draft: Draft) =>
    draft.statuses.filter((status) => placeOf(status) === place).map((status) => keys(status.key));
  const before = inPlace(base);
  const chosen = inPlace(mine);
  const theirOrder = inPlace(theirs);
  const known = new Set(base.statuses.map((status) => status.key));
  const stayed = before.filter((key) => chosen.includes(key));
  const arrived = chosen.some((key) => known.has(key) && !before.includes(key));
  const mineChanged = arrived || stayed.join() !== chosen.filter((key) => stayed.includes(key)).join();
  const theirsStayed = before.filter((key) => theirOrder.includes(key));
  const theirsChanged = theirsStayed.join() !== theirOrder.filter((key) => theirsStayed.includes(key)).join();
  const shared = chosen.filter((key) => theirOrder.includes(key));
  const clash = theirsChanged && theirOrder.filter((key) => shared.includes(key)).join() !== shared.join();
  return { order: mineChanged ? chosen : null, clash: mineChanged && clash };
}

function ordered(base: Draft, theirs: Draft, mine: Draft, keys: Keys, statuses: Status[]): Step {
  let result = statuses;
  let clashed = false;
  for (const { key: place } of PLACES) {
    const { order, clash } = orderOfPlace(base, theirs, mine, keys, place);
    if (order === null) continue;
    const members = new Set(result.filter((status) => placeOf(status) === place).map((status) => status.key));
    result = reordered(
      result,
      order.filter((key) => members.has(key)),
    );
    clashed ||= clash;
  }
  const lost: Loss[] = clashed ? [{ kind: 'order' }] : [];
  return { statuses: result, lost };
}

export function merge(base: Draft, theirs: Draft, mine: Draft): Merged {
  const { statuses, keys, lost } = statusesMerged(base, theirs, mine);
  const chosen = oneStart(base, theirs, mine, keys, statuses);
  const started = startable(mine, keys, chosen.statuses);
  const ended = oneEnd(base, theirs, mine, keys, started.statuses);
  const held = oneHolder(mine, keys, ended.statuses);
  const arranged = ordered(base, theirs, mine, keys, inPlaces(held.statuses));
  const draft = {
    statuses: inPlaces(arranged.statuses),
    moves: movesMerged(base, theirs, mine, keys, arranged.statuses),
  };
  return { draft, lost: [...lost, ...chosen.lost, ...started.lost, ...ended.lost, ...held.lost, ...arranged.lost] };
}
