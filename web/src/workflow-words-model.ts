import type { ApiError, LifecycleRole } from '@web/api.ts';
import { count, firstName, list, number } from '@web/say.ts';
import { savedFirst } from '@web/settings-save-model.ts';
import { oneSpaced } from '@web/text-match.ts';
import type { Loss } from '@web/workflow-merge-model.ts';
import {
  broken,
  type Deleted,
  type Draft,
  endOf,
  endsOf,
  everywhere,
  type Facts,
  finalKeys,
  isCloseTarget,
  PLACES,
  type Place,
  placeOf,
  type Refusal,
  STATUS_PALETTE,
  type Status,
  statusesIn,
  statusOf,
  type Use,
} from '@web/workflow-model.ts';

type Known = {
  tickets: Readonly<Record<string, number>>;
  untracked: Readonly<Record<string, readonly string[]>> | null;
  gone: readonly Deleted[];
};

export type ProjectLink = { key: string; name: string };

export type Refused = {
  key: string | null;
  field: 'name' | null;
  text: string;
  ticket: string | null;
  projects: readonly ProjectLink[];
};

const PLACES_SAID = 3;
const NAMED_AT_MOST = 3;

const MEANING_WORDS: Record<LifecycleRole, string> = {
  in_review: 'When a pull request opens',
  fix_merged: 'When a fix is merged',
  deployed: 'When an environment runs the fix',
  released: 'When the fix is live',
};

export function meaningWords(role: LifecycleRole | null): string {
  return role === null ? 'By hand' : MEANING_WORDS[role];
}

export function colorName(value: string): string {
  const found = STATUS_PALETTE.find((entry) => entry.value.toLowerCase() === value.toLowerCase());
  return found?.label ?? 'Its own colour';
}

function placeName(place: Place): string {
  return PLACES.find((entry) => entry.key === place)?.name ?? place;
}

const inPlaceName = (place: Place) => (place === 'archive' ? 'the archive' : placeName(place));

export function shownName(status: Pick<Status, 'name' | 'saved'>): string {
  const name = status.name.trim();
  if (name !== '') return name;
  return status.saved ? 'Unnamed status' : 'New status';
}

const holds = (draft: Draft, role: LifecycleRole) => draft.statuses.some((status) => status.role === role);

function projectsOf(uses: readonly Use[]): string[] {
  return [...new Set(uses.map((use) => use.projectName))];
}

const environmentsOf = (uses: readonly Use[], project: string) =>
  uses.filter((use) => use.projectName === project).map((use) => use.environment);

export function usedBy(uses: readonly Use[]): string {
  const projects = projectsOf(uses);
  if (projects.length >= PLACES_SAID) {
    return `${count(uses.length, 'environment')} of ${count(projects.length, 'project')}.`;
  }
  return projects.map((project) => `${project}: ${environmentsOf(uses, project).join(', ')}.`).join(' ');
}

function runWords(uses: readonly Use[]): string {
  const names = [...new Set(uses.map((use) => use.environment))];
  if (names.length === 0) return 'No environment uses it';
  if (names.length > PLACES_SAID) return `When 1 of ${number(names.length)} environments runs the fix`;
  return `When ${list(names, 'or')} runs the fix`;
}

export function rowWords(status: Status, draft: Draft, uses: Facts['uses'] | null): string | null {
  if (status.initial) return 'New tickets start here';
  switch (status.role) {
    case 'in_review':
    case 'fix_merged':
    case 'released':
      return MEANING_WORDS[status.role];
    case 'deployed':
      return uses === null ? null : runWords(uses[status.key] ?? []);
    case null: {
      if (endOf(draft)?.key !== status.key) return null;
      if (holds(draft, 'released')) return 'When a ticket closes without a release';
      return MEANING_WORDS[holds(draft, 'fix_merged') ? 'released' : 'fix_merged'];
    }
    default:
      return status.role satisfies never;
  }
}

export function closingReasons(draft: Draft): string[] {
  const issue = 'its issue on GitHub is closed without a fix';
  if (!holds(draft, 'fix_merged')) return ['its fix is merged', issue];
  const unfollowed = 'nothing follows its release and the fix is merged';
  if (holds(draft, 'released')) return [unfollowed, issue];
  return ['the environment that closes tickets runs its fix', unfollowed, issue];
}

export const statusesSay = (total: number) => `${count(total, 'status', 'statuses')}.`;

export const UNSAVED = 'The workflow is not saved.';

export function lonelySay(draft: Draft): string | null {
  const end = endOf(draft)?.key;
  const lonely = draft.statuses
    .filter(
      (status) =>
        status.role === null &&
        !status.initial &&
        status.key !== end &&
        !draft.moves.some((move) => endsOf(move)[1] === status.key),
    )
    .map((status) => status.name.trim())
    .filter((name) => name !== '');
  if (lonely.length === 0) return null;
  const to = lonely.length > NAMED_AT_MOST ? count(lonely.length, 'status', 'statuses') : list(lonely, 'or');
  return `No move leads to ${to} yet.`;
}

export function toldSay(draft: Draft, key: string): string {
  const status = statusOf(draft, key);
  if (status === undefined) return '';
  const place = placeOf(status);
  const near = statusesIn(draft, place);
  const at = near.findIndex((each) => each.key === key) + 1;
  return `${shownName(status)} is ${number(at)} of ${number(near.length)} in ${inPlaceName(place)}.`;
}

const tickets = (total: number) => count(total, 'ticket');

function closedLine(name: string, shuts: boolean, held: number | undefined): string {
  if (held === undefined) return shuts ? `Tickets in ${name} count as closed.` : `Tickets in ${name} are open again.`;
  if (held === 0) return shuts ? `${name} counts as closed.` : `${name} counts as open.`;
  if (shuts) return `${tickets(held)} in ${name} ${held === 1 ? 'counts' : 'count'} as closed.`;
  return `${tickets(held)} in ${name} ${held === 1 ? 'is' : 'are'} open again.`;
}

function boardLine(name: string, from: Place, to: Place, held: number | undefined): string {
  if (to === 'archive') {
    if (held === undefined || held === 0) return `${name} leaves the board.`;
    return `${tickets(held)} in ${name} ${held === 1 ? 'leaves' : 'leave'} the board.`;
  }
  if (from === 'archive') return `${name} comes onto the board${held ? `, with ${tickets(held)}` : ''}.`;
  return `${name} moves to ${placeName(to)}.`;
}

function colorLine(name: string, color: string): string {
  const colour = colorName(color);
  return STATUS_PALETTE.some((entry) => entry.label === colour)
    ? `${name} turns ${colour.toLowerCase()}.`
    : `${name} gets its own colour.`;
}

function statusLines(was: Status, status: Status, held: number | undefined): string[] {
  const name = shownName(status);
  const typed = oneSpaced(status.name);
  const lines: string[] = [];
  if (typed === '') lines.push(`${was.name} needs a name.`);
  else if (typed !== oneSpaced(was.name)) lines.push(`${was.name} becomes ${typed}.`);
  if (status.color !== was.color) lines.push(colorLine(name, status.color));
  const shuts = status.category === 'done';
  const reshut = shuts !== (was.category === 'done');
  if (reshut) lines.push(closedLine(name, shuts, held));
  const from = placeOf(was);
  const to = placeOf(status);
  const told = reshut && (held ?? 0) > 0 && to !== 'archive' && from !== 'archive';
  if (from !== to && !told) lines.push(boardLine(name, from, to, held));
  if (from === to && was.role === 'deployed' && status.role === null) {
    lines.push(`Environments can no longer bring tickets to ${name}.`);
  }
  return lines;
}

function newLine(status: Status, key: string | undefined, gone: readonly Deleted[]): string {
  if (status.name.trim() === '') {
    const place = placeOf(status);
    return `${place === 'archive' ? 'The archive' : placeName(place)} gets a new status.`;
  }
  const back = gone.some((entry) => entry.key === key);
  return back ? `${status.name.trim()} comes back, with its history.` : `${status.name.trim()} is new.`;
}

const GAINED: Record<LifecycleRole, (name: string) => string> = {
  in_review: (name) => `An open pull request brings tickets to ${name}.`,
  fix_merged: (name) => `A merged fix brings tickets to ${name}.`,
  deployed: (name) => `Environments can bring tickets to ${name}.`,
  released: (name) => `A live fix brings tickets to ${name}.`,
};

function mergedInstead(draft: Draft): string {
  return endOf(draft) === null ? 'A merged fix moves no ticket any more.' : 'A merged fix closes its ticket.';
}

function lostLines(base: Draft, draft: Draft): string[] {
  const lost = (role: LifecycleRole) => holds(base, role) && !holds(draft, role);
  return [
    ...(lost('in_review') ? ['An open pull request moves no ticket any more.'] : []),
    ...(lost('fix_merged') ? [mergedInstead(draft)] : []),
  ];
}

type MoveWords = { one: (from: string, to: string) => string; many: (total: number) => string };

const ENDING: MoveWords = {
  one: (from, to) => `The move from ${from} to ${to} ends.`,
  many: (total) => `${count(total, 'move')} end.`,
};

const NEW: MoveWords = {
  one: (from, to) => `The move from ${from} to ${to} is new.`,
  many: (total) => `${count(total, 'new move')}.`,
};

function movesSaid(moves: readonly string[], draft: Draft, words: MoveWords): string[] {
  if (moves.length > NAMED_AT_MOST) return [words.many(moves.length)];
  const named = (key: string) => {
    const status = statusOf(draft, key);
    return status === undefined ? key : shownName(status);
  };
  return moves.map((move) => {
    const [from, to] = endsOf(move);
    return words.one(named(from), named(to));
  });
}

function endLines(base: Draft, draft: Draft): string[] {
  const end = endOf(draft);
  const was = endOf(base);
  if (end === null) return was === null ? [] : ['No status takes closed tickets any more.'];
  const lostLive = holds(base, 'released') && !holds(draft, 'released');
  return end.key === was?.key && !lostLive ? [] : [`The desk closes tickets into ${shownName(end)}.`];
}

export function startSay(draft: Draft): string | null {
  const start = draft.statuses.find((status) => status.initial);
  return start === undefined ? null : `New tickets start in ${shownName(start)}.`;
}

function startLines(base: Draft, draft: Draft): string[] {
  const startOf = (of: Draft) => of.statuses.find((status) => status.initial)?.key;
  const said = startSay(draft);
  return startOf(draft) !== startOf(base) && said !== null ? [said] : [];
}

function orderLines(base: Draft, draft: Draft): string[] {
  return PLACES.flatMap(({ key: place, name }) => {
    const now = statusesIn(draft, place).map((status) => status.key);
    const before = statusesIn(base, place)
      .map((status) => status.key)
      .filter((key) => now.includes(key));
    return before.join() === now.filter((key) => before.includes(key)).join() ? [] : [`${name} has a new order.`];
  });
}

function moveLines(base: Draft, draft: Draft): string[] {
  if (everywhere(draft) && !everywhere(base)) return ['Members can move tickets anywhere.'];
  if (draft.moves.length === 0 && base.moves.length > 0) return ['Members can move no ticket.'];
  const known = new Set(draft.statuses.map((status) => status.key));
  const ended = base.moves.filter((move) => !draft.moves.includes(move) && endsOf(move).every((key) => known.has(key)));
  const added = draft.moves.filter((move) => !base.moves.includes(move));
  return [...movesSaid(ended, draft, ENDING), ...movesSaid(added, draft, NEW)];
}

function sweepLines(base: Draft, draft: Draft, untracked: Known['untracked']): string[] {
  if (base.statuses.some(isCloseTarget) || !draft.statuses.some(isCloseTarget)) return [];
  if (untracked === null) return ['Tickets waiting for a release may close.'];
  const waiting = draft.statuses
    .filter((status) => status.saved && (status.role === 'fix_merged' || status.role === 'deployed'))
    .reduce((total, status) => total + (untracked[status.key]?.length ?? 0), 0);
  if (waiting === 0) return [];
  return [`${tickets(waiting)} waiting for a release ${waiting === 1 ? 'closes' : 'close'}.`];
}

export function effectsOf(base: Draft, draft: Draft, { tickets: held, untracked, gone }: Known): string[] {
  const keys = finalKeys(draft, gone);
  const each = draft.statuses.flatMap((status) => {
    const was = statusOf(base, status.key);
    const own =
      was === undefined ? [newLine(status, keys.get(status.key), gone)] : statusLines(was, status, held[status.key]);
    const gained =
      status.role !== null && status.role !== (was?.role ?? null) ? [GAINED[status.role](shownName(status))] : [];
    return [...own, ...gained];
  });
  return [
    ...each,
    ...lostLines(base, draft),
    ...startLines(base, draft),
    ...endLines(base, draft),
    ...orderLines(base, draft),
    ...moveLines(base, draft),
    ...sweepLines(base, draft, untracked),
  ];
}

function environmentWords(uses: readonly Use[]): string {
  const [first] = uses;
  if (first !== undefined && uses.length === 1) {
    return `${first.environment} of ${first.projectName} uses it. Give the environment another status first.`;
  }
  const projects = projectsOf(uses);
  const [project] = projects;
  const subject =
    project !== undefined && projects.length === 1
      ? `${list(environmentsOf(uses, project))} of ${project}`
      : count(uses.length, 'environment');
  return `${subject} use it. Give them another status first.`;
}

function untrackedWords(found: readonly string[]): string {
  const [first = 'A ticket', ...more] = found;
  if (more.length === 0) return `${first} is here. Its release is not followed. Close it first.`;
  return `${first} and ${number(more.length)} more are here. Their releases are not followed. Close them first.`;
}

function occupiedWords(total: number): string {
  const held = total === 0 ? '' : ` ${tickets(total)} ${total === 1 ? 'is' : 'are'} here.`;
  return `Only an empty status can take these.${held}`;
}

const RULE_WORDS = new Map<string, string>(
  Object.entries({
    name_missing: 'It needs a name.',
    name_long: 'At most 64 characters.',
    name_unspelled: 'It needs a letter or a digit.',
    too_many: 'A desk has at most 50 statuses.',
    empty: 'A workflow needs at least 1 status.',
    initial_count: 'Exactly 1 status starts new tickets.',
    released_not_done: 'Only a closed status takes live fixes.',
    lifecycle_on_done: 'A closed status takes no release step.',
    fix_merged_count: 'Only 1 status takes merged fixes.',
    in_review_count: 'Only 1 status takes open pull requests.',
    released_count: 'Only 1 status takes live fixes.',
    initial_invalid: 'New tickets start here. Choose another start first.',
    released_must_archive: 'Live fixes go to the archive only.',
    close_target_missing: 'Closed tickets need a status. First add a Done status.',
    duplicate_key: '2 statuses share a key.',
    duplicate_name: 'Another status has this name.',
    invalid_key: 'A status key is not valid.',
    self_transition: 'A status cannot move to itself.',
    duplicate_transition: 'A move is listed 2 times.',
  }),
);

const REFUSED = 'The desk refused the workflow.';

export function brokenWords(rule: string): string {
  return RULE_WORDS.get(rule) ?? REFUSED;
}

export function refusalWords(refusal: Refusal): string {
  switch (refusal.rule) {
    case 'initial':
      return brokenWords('initial_invalid');
    case 'environments':
      return environmentWords(refusal.uses);
    case 'untracked':
      return untrackedWords(refusal.tickets);
    case 'occupied':
      return occupiedWords(refusal.count);
    case 'close_target':
      return 'Closed tickets need it. First add another Done status.';
    case 'no_close_target':
      return brokenWords('close_target_missing');
    case 'too_many':
      return brokenWords('too_many');
    default:
      return refusal satisfies never;
  }
}

type Detail = NonNullable<Extract<ApiError, { kind: 'request_failed' }>['detail']>;

const at = (key: string | null, text: string, links: Partial<Pick<Refused, 'ticket' | 'projects'>> = {}): Refused => ({
  key,
  field: null,
  text,
  ticket: null,
  projects: [],
  ...links,
});

function projectLinks(uses: readonly Use[]): ProjectLink[] {
  const named = new Map(uses.map((use) => [use.project, use.projectName]));
  return [...named].map(([key, name]) => ({ key, name })).sort((left, right) => left.name.localeCompare(right.name));
}

export function refusedAs(key: string | null, refusal: Refusal): Refused {
  return at(key, refusalWords(refusal), {
    ticket: refusal.rule === 'untracked' ? (refusal.tickets[0] ?? null) : null,
    projects: refusal.rule === 'environments' ? projectLinks(refusal.uses) : [],
  });
}

function namedUses(found: NonNullable<Detail['uses']>, status: string, facts: Facts): Use[] {
  return found
    .filter((use) => use.status === status)
    .map((use) => {
      const known = facts.uses[status]?.find(
        (each) => each.project === use.project && each.environmentKey === use.environment,
      );
      const { project, environment } = use;
      const projectName = use.projectName ?? project;
      return (
        known ?? { project, projectName, environment: use.environmentName ?? environment, environmentKey: environment }
      );
    });
}

function inUse(detail: Detail | undefined, facts: Facts): Refused {
  const found = detail?.uses ?? [];
  const [first] = found;
  if (first === undefined) return at(null, 'An environment uses a status.');
  const uses = namedUses(found, first.status, facts);
  return at(first.status, environmentWords(uses), { projects: projectLinks(uses) });
}

function untrackedAt(detail: Detail | undefined, draft: Draft, facts: Facts): Refused {
  const found = detail?.keys ?? [];
  const newly = draft.statuses.filter(
    (status) =>
      (status.role === 'fix_merged' || status.role === 'deployed') &&
      statusOf(facts.base, status.key)?.role !== status.role,
  );
  const held = newly.find((status) => facts.untracked[status.key]?.some((ticket) => found.includes(ticket)));
  return at((held ?? newly[0])?.key ?? null, untrackedWords(found), { ticket: found[0] ?? null });
}

function invalidField(detail: Detail | undefined, draft: Draft): Refused {
  const [, index, field] = /^statuses\.(\d+)\.(\w+)$/.exec(detail?.fields?.[0] ?? '') ?? [];
  const status = index === undefined ? undefined : draft.statuses[Number(index)];
  if (status === undefined) return at(null, REFUSED);
  if (field !== 'name') return at(status.key, 'The desk refused this status.');
  return { ...at(status.key, 'The desk refused this name.'), field: 'name' };
}

export function serverRefusal(error: ApiError, draft: Draft, facts: Facts): Refused | null {
  if (error.kind !== 'request_failed' || error.status >= 500) return null;
  const { detail } = error;
  switch (error.code) {
    case 'invalid_workflow': {
      const found = broken(draft, facts.base);
      return at(found?.rule === detail?.reason ? (found?.key ?? null) : null, brokenWords(detail?.reason ?? ''));
    }
    case 'status_in_use':
      return inUse(detail, facts);
    case 'unknown_status':
    case 'status_removed':
      return at(null, 'The workflow changed meanwhile. Reload the page.');
    case 'role_on_occupied_status': {
      const [key = null] = detail?.keys ?? [];
      return at(key, occupiedWords(key === null ? 0 : (facts.tickets[key] ?? 0)));
    }
    case 'role_on_untracked_tickets':
      return untrackedAt(detail, draft, facts);
    case 'invalid_request':
      return invalidField(detail, draft);
    case 'forbidden':
      return at(null, 'Only admins change the workflow.');
    default:
      return null;
  }
}

export function deleteRefusal(error: ApiError, key: string, facts: Facts): Refused | null {
  if (error.kind !== 'request_failed') return null;
  switch (error.code) {
    case 'initial_status':
      return at(key, refusalWords({ rule: 'initial' }));
    case 'close_target_required':
      return at(key, refusalWords({ rule: 'close_target' }));
    case 'status_in_use':
      return inUse(error.detail, facts);
    case 'move_target_has_role':
    case 'move_target_invalid':
      return at(key, 'Choose another status for its tickets.');
    case 'status_not_found':
      return at(null, 'Somebody already deleted it.');
    default:
      return null;
  }
}

export function deleteLines(draft: Draft, key: string, held: number, target: string | null): string[] {
  const moving =
    held === 0 || target === null ? [] : [`${tickets(held)} ${held === 1 ? 'moves' : 'move'} to ${target}.`];
  const rest = {
    statuses: draft.statuses.filter((status) => status.key !== key),
    moves: draft.moves.filter((move) => !endsOf(move).includes(key)),
  };
  const ended = draft.moves.filter((move) => !rest.moves.includes(move));
  return [
    ...moving,
    ...movesSaid(ended, draft, ENDING),
    ...lostLines(draft, rest),
    ...endLines(draft, rest),
    'The same name brings it back, with history.',
  ];
}

export function deletedSaid(name: string, moved: number, target: string | null): string {
  if (moved === 0 || target === null) return `${name} is deleted.`;
  return `${name} is deleted. ${tickets(moved)} ${moved === 1 ? 'is' : 'are'} in ${target}.`;
}

export function conflictSay(by: string | null, left: boolean): string {
  return `${savedFirst(by)} ${left ? 'Your changes are on top.' : 'Nothing of yours is left.'}`;
}

export function lostWords(loss: Loss, by: string | null): string {
  switch (loss.kind) {
    case 'gone':
      return `${loss.name} is gone, and your change to it.`;
    case 'gone_moves':
      return `${loss.name} is gone, and your moves to it.`;
    case 'twice':
      return by === null
        ? `Both added ${loss.name}. Theirs stays.`
        : `${firstName(by)} added ${loss.name} too. Theirs stays.`;
    case 'name':
      return `Your name “${loss.mine}” replaces “${loss.theirs}”.`;
    case 'color':
      return `Your colour for ${loss.name} replaces theirs.`;
    case 'meaning':
      return `Your choice for ${loss.name} replaces theirs.`;
    case 'start':
      return loss.kept === 'mine' ? 'Your start status replaces theirs.' : 'Their start status stays.';
    case 'closing':
      return 'Your status for closed tickets replaces theirs.';
    case 'order':
      return 'Your order replaces theirs.';
    default:
      return loss satisfies never;
  }
}
