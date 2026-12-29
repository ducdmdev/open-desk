import type {
  BoardVisibility,
  LifecycleRole,
  TrackedEnvironment,
  Workflow,
  WorkflowCategory,
  WorkflowSaveRequest,
} from '@web/api.ts';
import { GROUPS, type GroupKey, groupOfStatus } from '@web/board-groups-model.ts';
import { oneSpaced } from '@web/text-match.ts';

export const STATUS_PALETTE: readonly { value: string; label: string }[] = [
  { value: '#64748b', label: 'Slate' },
  { value: '#0ea5e9', label: 'Sky' },
  { value: '#3b82f6', label: 'Blue' },
  { value: '#6366f1', label: 'Indigo' },
  { value: '#8b5cf6', label: 'Violet' },
  { value: '#a855f7', label: 'Purple' },
  { value: '#ec4899', label: 'Pink' },
  { value: '#ef4444', label: 'Red' },
  { value: '#f97316', label: 'Orange' },
  { value: '#f59e0b', label: 'Amber' },
  { value: '#16a34a', label: 'Green' },
  { value: '#14b8a6', label: 'Teal' },
];

const NAME_LIMIT = 64;
export const STATUS_LIMIT = 50;

const KEY_LIMIT = 64;
const KEY_SEPARATOR = /[^a-z0-9]+/g;
const EDGE_DASHES = /^-+|-+$/g;
const NEW_KEY = /^new:(\d+)$/;

export type Place = GroupKey | 'archive';

export const PLACES: readonly { key: Place; name: string }[] = [
  ...GROUPS,
  { key: 'archive', name: 'Only in the archive' },
];

export type Status = {
  key: string;
  saved: boolean;
  name: string;
  color: string;
  category: WorkflowCategory;
  visibility: BoardVisibility;
  role: LifecycleRole | null;
  initial: boolean;
  terminal: boolean;
};

export type Draft = { statuses: Status[]; moves: string[] };

export type Use = { project: string; projectName: string; environment: string; environmentKey: string };

export type Facts = {
  base: Draft;
  tickets: Readonly<Record<string, number>>;
  untracked: Readonly<Record<string, readonly string[]>>;
  uses: Readonly<Record<string, readonly Use[]>>;
};

export type Deleted = { key: string; name: string };

export type Refusal =
  | { rule: 'initial' | 'close_target' | 'no_close_target' | 'too_many' }
  | { rule: 'environments'; uses: readonly Use[] }
  | { rule: 'untracked'; tickets: readonly string[] }
  | { rule: 'occupied'; count: number };

export type Edit = { ok: true; draft: Draft } | { ok: false; key: string | null; refusal: Refusal };

type AddEdit = { ok: true; draft: Draft; key: string } | { ok: false; key: null; refusal: Refusal };

export const moveId = (from: string, to: string) => `${from}>${to}`;

export function endsOf(move: string): [string, string] {
  const at = move.indexOf('>');
  return [move.slice(0, at), move.slice(at + 1)];
}

export function placeOf(status: Pick<Status, 'category' | 'role' | 'visibility'>): Place {
  const { category, role, visibility } = status;
  return groupOfStatus({ category, lifecycleRole: role, boardVisibility: visibility }) ?? 'archive';
}

export function statusesIn(draft: Draft, place: Place): Status[] {
  return draft.statuses.filter((status) => placeOf(status) === place);
}

export function inPlaces(statuses: readonly Status[]): Status[] {
  return PLACES.flatMap(({ key }) => statuses.filter((status) => placeOf(status) === key));
}

export function draftOf(workflow: Workflow): Draft {
  const statuses = [...workflow.statuses]
    .sort((left, right) => left.position - right.position)
    .map(
      (status): Status => ({
        key: status.key,
        saved: true,
        name: status.name,
        color: status.color,
        category: status.category,
        visibility: status.boardVisibility ?? 'column',
        role: status.lifecycleRole ?? null,
        initial: status.isInitial,
        terminal: status.isTerminal,
      }),
    );
  const moves = workflow.transitions.map((move) => moveId(move.from, move.to)).sort();
  return { statuses: inPlaces(statuses), moves };
}

export function statusOf(draft: Draft, key: string): Status | undefined {
  return draft.statuses.find((status) => status.key === key);
}

export function usesOf(
  environments: readonly TrackedEnvironment[],
  nameOf: (project: string) => string,
): Record<string, Use[]> {
  const uses: Record<string, Use[]> = {};
  const named = environments
    .map((environment) => ({ environment, projectName: nameOf(environment.project) }))
    .sort((left, right) => left.projectName.localeCompare(right.projectName));
  for (const { environment, projectName } of named) {
    const { statusKey, project, name, key } = environment;
    if (statusKey === null || statusKey === undefined) continue;
    const held = uses[statusKey] ?? [];
    uses[statusKey] = [...held, { project, projectName, environment: name, environmentKey: key }];
  }
  return uses;
}

const isResolved = (role: LifecycleRole | null): role is 'fix_merged' | 'deployed' =>
  role === 'fix_merged' || role === 'deployed';

const UNIQUE: readonly LifecycleRole[] = ['fix_merged', 'in_review', 'released'];

export function isCloseTarget(status: Status): boolean {
  return status.category === 'done' && status.role === null && status.visibility === 'column';
}

export function endOf(draft: Draft): Status | null {
  const targets = draft.statuses.filter(isCloseTarget);
  return targets.find((status) => status.terminal) ?? targets[0] ?? null;
}

export function canStart(status: Status): boolean {
  return status.role === null && status.category !== 'done' && status.visibility === 'column';
}

const binds = (draft: Draft) => draft.statuses.some((status) => status.role !== null);
const closes = (draft: Draft) => draft.statuses.some(isCloseTarget);

function closingBroken(before: Draft, after: Draft): Refusal | null {
  if (!binds(after) || closes(after) || (binds(before) && !closes(before))) return null;
  return { rule: closes(before) ? 'close_target' : 'no_close_target' };
}

function changedPlacing(before: Draft, after: Draft): Status[] {
  return after.statuses.filter((status) => {
    const was = statusOf(before, status.key);
    if (was === undefined) return true;
    return (
      was.category !== status.category ||
      was.visibility !== status.visibility ||
      was.role !== status.role ||
      was.initial !== status.initial
    );
  });
}

function refusalOf(status: Status, facts: Facts): Refusal | null {
  if (status.initial && !canStart(status)) return { rule: 'initial' };
  const uses = facts.uses[status.key] ?? [];
  if (uses.length > 0 && status.role !== 'deployed') return { rule: 'environments', uses };
  const saved = statusOf(facts.base, status.key);
  if (saved === undefined || saved.role === status.role) return null;
  const waiting = facts.untracked[status.key] ?? [];
  if (isResolved(status.role) && waiting.length > 0) return { rule: 'untracked', tickets: waiting };
  const held = facts.tickets[status.key] ?? 0;
  if (status.role === 'released' && held > 0) return { rule: 'occupied', count: held };
  return null;
}

function checked(before: Draft, after: Draft, key: string, facts: Facts): Edit {
  for (const status of changedPlacing(before, after)) {
    const refusal = refusalOf(status, facts);
    if (refusal !== null) return { ok: false, key: status.key, refusal };
  }
  const closing = closingBroken(before, after);
  return closing === null ? { ok: true, draft: after } : { ok: false, key, refusal: closing };
}

const unchanged = (draft: Draft): Edit => ({ ok: true, draft });

function changeOne(draft: Draft, key: string, change: (status: Status) => Status): Draft {
  return { ...draft, statuses: draft.statuses.map((status) => (status.key === key ? change(status) : status)) };
}

export function update(draft: Draft, key: string, fields: Partial<Pick<Status, 'name' | 'color'>>): Draft {
  return changeOne(draft, key, (status) => ({ ...status, ...fields }));
}

const heldByAnother = (draft: Draft, role: LifecycleRole, key: string) =>
  draft.statuses.some((status) => status.key !== key && status.role === role);

const givenUp = (status: Status): Status => ({ ...status, role: placeOf(status) === 'way' ? 'deployed' : null });

function meaning(status: Status, role: LifecycleRole | null): Status {
  if (role === 'released') return { ...status, role, category: 'done', visibility: 'archive' };
  if (role === null) return { ...status, role };
  return { ...status, role, category: status.category === 'done' ? 'active' : status.category, terminal: false };
}

const MEANINGS: Record<Place, readonly (LifecycleRole | null)[]> = {
  waiting: [],
  work: [null, 'in_review'],
  way: ['fix_merged', 'deployed'],
  done: [],
  archive: [null, 'released'],
};

export function meaningsOf(status: Status): (LifecycleRole | null)[] {
  const offered = MEANINGS[placeOf(status)];
  if (offered.includes(status.role) || status.role === null) return [...offered];
  return [...new Set([null, ...offered, status.role])];
}

export function setMeaning(draft: Draft, key: string, role: LifecycleRole | null, facts: Facts): Edit {
  const status = statusOf(draft, key);
  if (status === undefined || status.role === role) return unchanged(draft);
  const statuses = draft.statuses.map((each) => {
    if (each.key === key) return meaning(each, role);
    return role !== null && UNIQUE.includes(role) && each.role === role ? givenUp(each) : each;
  });
  return checked(draft, { ...draft, statuses: inPlaces(statuses) }, key, facts);
}

function restored(status: Status, saved: Status, draft: Draft): Status {
  const { category, visibility, terminal } = saved;
  const back = { ...status, category, visibility, terminal, role: saved.role };
  const taken = saved.role !== null && UNIQUE.includes(saved.role) && heldByAnother(draft, saved.role, status.key);
  return taken ? givenUp(back) : back;
}

function placed(status: Status, place: Place, draft: Draft, base: Draft): Status {
  const saved = statusOf(base, status.key);
  if (saved !== undefined && placeOf(saved) === place) return restored(status, saved, draft);
  const column = { ...status, visibility: 'column' as const };
  switch (place) {
    case 'waiting':
      return { ...column, category: 'open', role: null };
    case 'work':
      return { ...column, category: 'active', role: status.role === 'in_review' ? 'in_review' : null };
    case 'way': {
      const merged = heldByAnother(draft, 'fix_merged', status.key) ? 'deployed' : 'fix_merged';
      const role = isResolved(status.role) ? status.role : merged;
      return { ...column, category: 'active', role, terminal: false };
    }
    case 'done':
      return { ...column, category: 'done', role: null };
    case 'archive': {
      const role = status.role === 'released' ? 'released' : null;
      return { ...status, category: 'done', visibility: 'archive', role };
    }
    default:
      return place satisfies never;
  }
}

export function moveTo(draft: Draft, key: string, place: Place, before: string | null, facts: Facts): Edit {
  const status = statusOf(draft, key);
  if (status === undefined) return unchanged(draft);
  const next = placeOf(status) === place ? status : placed(status, place, draft, facts.base);
  const others = draft.statuses.filter((each) => each.key !== key);
  const at = before === null ? -1 : others.findIndex((each) => each.key === before);
  const statuses = at === -1 ? [...others, next] : [...others.slice(0, at), next, ...others.slice(at)];
  return checked(draft, { ...draft, statuses: inPlaces(statuses) }, key, facts);
}

export function shift(draft: Draft, key: string, by: -1 | 1, facts: Facts): Edit {
  const status = statusOf(draft, key);
  if (status === undefined) return unchanged(draft);
  const place = placeOf(status);
  const near = statusesIn(draft, place);
  const at = near.findIndex((each) => each.key === key);
  if (by === -1 && at > 0) return moveTo(draft, key, place, near[at - 1]?.key ?? null, facts);
  if (by === 1 && at < near.length - 1) return moveTo(draft, key, place, near[at + 2]?.key ?? null, facts);
  const next = PLACES[PLACES.findIndex((entry) => entry.key === place) + by];
  if (next === undefined) return unchanged(draft);
  const before = by === 1 ? (statusesIn(draft, next.key)[0]?.key ?? null) : null;
  return moveTo(draft, key, next.key, before, facts);
}

function freshColor(draft: Draft): string {
  const used = new Set(draft.statuses.map((status) => status.color));
  const free = STATUS_PALETTE.find((entry) => !used.has(entry.value));
  return (free ?? STATUS_PALETTE[draft.statuses.length % STATUS_PALETTE.length])?.value ?? '';
}

export function addStatus(draft: Draft, place: Place, facts: Facts): AddEdit {
  if (draft.statuses.length >= STATUS_LIMIT) return { ok: false, key: null, refusal: { rule: 'too_many' } };
  const taken = draft.statuses.map((status) => Number(NEW_KEY.exec(status.key)?.[1] ?? 0));
  const key = `new:${1 + Math.max(0, ...taken)}`;
  const blank: Status = {
    key,
    saved: false,
    name: '',
    color: freshColor(draft),
    category: 'active',
    visibility: 'column',
    role: null,
    initial: false,
    terminal: false,
  };
  const statuses = inPlaces([...draft.statuses, placed(blank, place, draft, facts.base)]);
  const result = checked(draft, { ...draft, statuses }, key, facts);
  return result.ok ? { ...result, key } : { ok: false, key: null, refusal: result.refusal };
}

export function removeNew(draft: Draft, key: string, facts: Facts): Edit {
  const status = statusOf(draft, key);
  if (status === undefined || status.saved) return unchanged(draft);
  let statuses = draft.statuses.filter((each) => each.key !== key);
  if (status.initial) {
    const saved = facts.base.statuses.find((each) => each.initial)?.key;
    const next = statuses.find((each) => each.key === saved && canStart(each)) ?? statuses.find(canStart);
    statuses = statuses.map((each) => ({ ...each, initial: each.key === next?.key }));
  }
  const moves = draft.moves.filter((move) => !endsOf(move).includes(key));
  return checked(draft, { statuses, moves }, key, facts);
}

export function setStart(draft: Draft, key: string): Draft {
  const status = statusOf(draft, key);
  if (status === undefined || !canStart(status)) return draft;
  return { ...draft, statuses: draft.statuses.map((each) => ({ ...each, initial: each.key === key })) };
}

export function setEnd(draft: Draft, key: string): Draft {
  const status = statusOf(draft, key);
  if (status === undefined || !isCloseTarget(status)) return draft;
  const marked = (each: Status) => (isCloseTarget(each) ? { ...each, terminal: each.key === key } : each);
  return { ...draft, statuses: draft.statuses.map(marked) };
}

export function setCounted(draft: Draft, key: string, closed: boolean, facts: Facts): Draft {
  const saved = statusOf(facts.base, key);
  const open = saved !== undefined && saved.category !== 'done' ? saved.category : 'active';
  return changeOne(draft, key, (status) =>
    placeOf(status) === 'archive' && status.role === null ? { ...status, category: closed ? 'done' : open } : status,
  );
}

export function allows(draft: Draft, from: string, to: string): boolean {
  return draft.moves.includes(moveId(from, to));
}

export function setMove(draft: Draft, from: string, to: string, on: boolean): Draft {
  if (from === to) return draft;
  const move = moveId(from, to);
  const rest = draft.moves.filter((each) => each !== move);
  return { ...draft, moves: on ? [...rest, move].sort() : rest };
}

export function setRow(draft: Draft, from: string, on: boolean): Draft {
  return draft.statuses.reduce((next, to) => setMove(next, from, to.key, on), draft);
}

function everyPair(draft: Draft): string[] {
  return draft.statuses.flatMap((from) =>
    draft.statuses.filter((to) => to.key !== from.key).map((to) => moveId(from.key, to.key)),
  );
}

export function everywhere(draft: Draft): boolean {
  const allowed = new Set(draft.moves);
  return everyPair(draft).every((move) => allowed.has(move));
}

export function setEverywhere(draft: Draft, on: boolean, base: Draft): Draft {
  if (on) return { ...draft, moves: everyPair(draft).sort() };
  const known = new Set(draft.statuses.map((status) => status.key));
  const saved = everywhere(base) ? [] : base.moves.filter((move) => endsOf(move).every((key) => known.has(key)));
  return { ...draft, moves: saved };
}

export function deleteBlocked(draft: Draft, key: string, facts: Facts): Refusal | null {
  if (statusOf(draft, key)?.initial === true) return { rule: 'initial' };
  const uses = facts.uses[key] ?? [];
  if (uses.length > 0) return { rule: 'environments', uses };
  const rest = { ...draft, statuses: draft.statuses.filter((status) => status.key !== key) };
  return binds(rest) && !closes(rest) && closes(draft) ? { rule: 'close_target' } : null;
}

export function deleteTargets(draft: Draft, key: string): Status[] {
  return draft.statuses.filter((status) => status.key !== key && status.role === null);
}

function canonical(draft: Draft): string {
  const end = endOf(draft)?.key;
  const statuses = draft.statuses.map((status) => [
    status.key,
    oneSpaced(status.name),
    status.color,
    status.category,
    status.visibility,
    status.role,
    status.initial,
    isCloseTarget(status) ? status.key === end : null,
  ]);
  return JSON.stringify([statuses, [...draft.moves].sort()]);
}

export function changed(base: Draft, draft: Draft): boolean {
  return canonical(base) !== canonical(draft);
}

export function slugKey(name: string): string {
  const slug = name.toLowerCase().replace(KEY_SEPARATOR, '-').replace(EDGE_DASHES, '');
  return slug.slice(0, KEY_LIMIT).replace(EDGE_DASHES, '');
}

function uniqueKey(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const tail = `-${suffix}`;
    const candidate = `${base.slice(0, KEY_LIMIT - tail.length).replace(EDGE_DASHES, '')}${tail}`;
    if (!taken.has(candidate)) return candidate;
  }
}

const sameName = (left: string, right: string) => oneSpaced(left).toLowerCase() === oneSpaced(right).toLowerCase();

export function finalKeys(draft: Draft, gone: readonly Deleted[]): Map<string, string> {
  const fresh = draft.statuses.filter((status) => !status.saved);
  const keys = new Map(draft.statuses.filter((status) => status.saved).map((status) => [status.key, status.key]));
  const taken = new Set(keys.values());
  for (const status of fresh) {
    const back = gone.find((entry) => sameName(entry.name, status.name) && !taken.has(entry.key));
    if (back === undefined) continue;
    keys.set(status.key, back.key);
    taken.add(back.key);
  }
  for (const status of fresh.filter((each) => !keys.has(each.key))) {
    const key = uniqueKey(slugKey(status.name) || 'status', taken);
    keys.set(status.key, key);
    taken.add(key);
  }
  return keys;
}

export function requestOf(revision: string, draft: Draft, gone: readonly Deleted[]): WorkflowSaveRequest {
  const keys = finalKeys(draft, gone);
  const keyOf = (key: string) => keys.get(key) ?? key;
  const rank = new Map(draft.statuses.map((status, index) => [status.key, index]));
  const ranked = (key: string) => rank.get(key) ?? 0;
  const moves = draft.moves
    .map(endsOf)
    .sort(([from, to], [other, next]) => ranked(from) - ranked(other) || ranked(to) - ranked(next));
  return {
    revision,
    statuses: draft.statuses.map((status) => ({
      key: keyOf(status.key),
      name: oneSpaced(status.name),
      category: status.category,
      color: status.color,
      isInitial: status.initial,
      isTerminal: status.terminal,
      lifecycleRole: status.role,
      boardVisibility: status.visibility,
    })),
    transitions: moves.map(([from, to]) => ({ from: keyOf(from), to: keyOf(to) })),
  };
}

type ServerRule =
  | 'empty'
  | 'duplicate_name'
  | 'initial_count'
  | 'released_not_done'
  | 'lifecycle_on_done'
  | 'fix_merged_count'
  | 'in_review_count'
  | 'released_count'
  | 'initial_invalid'
  | 'released_must_archive'
  | 'close_target_missing';

type Rule = 'name_missing' | 'name_long' | 'name_unspelled' | 'too_many' | ServerRule;

type Broken = { key: string | null; field: 'name' | null; rule: Rule };

function nameBroken(status: Status): Rule | null {
  const name = status.name.trim();
  if (name === '') return 'name_missing';
  if (name.length > NAME_LIMIT) return 'name_long';
  return !status.saved && slugKey(name) === '' ? 'name_unspelled' : null;
}

function ruleBroken(draft: Draft): Broken | null {
  const { statuses } = draft;
  const first = (test: (status: Status) => boolean) => statuses.find(test);
  const second = (role: LifecycleRole) => statuses.filter((status) => status.role === role)[1];
  const initials = statuses.filter((status) => status.initial);
  const released = (status: Status) => status.role === 'released';
  const checks: [ServerRule | 'too_many', Status | undefined][] = [
    ['too_many', statuses[STATUS_LIMIT]],
    ['initial_count', initials.length === 1 ? undefined : (initials[1] ?? first(canStart))],
    ['released_not_done', first((status) => released(status) && status.category !== 'done')],
    [
      'lifecycle_on_done',
      first((status) => status.role !== null && !released(status) && (status.terminal || status.category === 'done')),
    ],
    ['fix_merged_count', second('fix_merged')],
    ['in_review_count', second('in_review')],
    ['released_count', second('released')],
    ['initial_invalid', first((status) => status.initial && !canStart(status))],
    ['released_must_archive', first((status) => released(status) && status.visibility !== 'archive')],
    ['close_target_missing', closes(draft) ? undefined : first((status) => status.role !== null)],
  ];
  const [rule, status] = checks.find(([, offender]) => offender !== undefined) ?? [];
  return rule === undefined ? null : { key: status?.key ?? null, field: null, rule };
}

function takenName(draft: Draft, base: Draft): Status | undefined {
  const named = (status: Status) => {
    const before = statusOf(base, status.key);
    return before === undefined || !sameName(before.name, status.name);
  };
  return draft.statuses.find(
    (status, index) =>
      named(status) &&
      draft.statuses.some(
        (other, at) => other.key !== status.key && sameName(other.name, status.name) && (at < index || !named(other)),
      ),
  );
}

export function broken(draft: Draft, base: Draft): Broken | null {
  if (draft.statuses.length === 0) return { key: null, field: null, rule: 'empty' };
  for (const status of draft.statuses) {
    const rule = nameBroken(status);
    if (rule !== null) return { key: status.key, field: 'name', rule };
  }
  const taken = takenName(draft, base);
  if (taken !== undefined) return { key: taken.key, field: 'name', rule: 'duplicate_name' };
  return ruleBroken(draft);
}
