import type { ApiClient, ApiError, BoardViewFilters, SavedBoardView } from '@web/api.ts';
import {
  type BoardFilter,
  type BoardKind,
  filterSearch,
  type Known,
  MAX_WORDS,
  NOBODY,
  UNASSIGNED,
} from '@web/board-filter-model.ts';
import { describeApiError } from '@web/board-model.ts';
import { ruleMessage } from '@web/new-ticket-model.ts';
import { oneSpaced } from '@web/text-match.ts';

export const MAX_VIEW_NAME_LENGTH = 80;
export const VIEW_LIMIT = 50;

export type BoardViewsApi = Pick<ApiClient, 'createBoardView' | 'deleteBoardView'>;

type ViewAction = 'keep' | 'remove';

export type ViewOutcome<T> = { ok: true; value: T } | { ok: false; message: string };

const KIND_OF_SOURCE = { error: 'error', github: 'issue', desk: 'filed' } as const;
const SOURCE_OF_KIND = { error: 'error', bug: 'desk', issue: 'github', filed: 'desk' } as const;

const FULL = `You have ${VIEW_LIMIT} views. Remove 1 first.`;

type Assignee = BoardViewFilters['assignee'];
type Creator = NonNullable<BoardViewFilters['createdBy']>;

function whoOf(assignee: Assignee, meId: string): string | null {
  switch (assignee.kind) {
    case 'all':
      return null;
    case 'me':
      return meId;
    case 'none':
      return UNASSIGNED;
    case 'nobody':
      return NOBODY;
    case 'user':
      return assignee.id;
    default:
      return assignee satisfies never;
  }
}

function byOf(creator: Creator, meId: string): string | null {
  switch (creator.kind) {
    case 'all':
      return null;
    case 'me':
      return meId;
    case 'user':
      return creator.id;
    default:
      return creator satisfies never;
  }
}

function kindOf(filters: BoardViewFilters): BoardKind | null {
  if (filters.kind != null) return filters.kind;
  return filters.origin.source === null ? null : KIND_OF_SOURCE[filters.origin.source];
}

export function filterOfView(filters: BoardViewFilters, meId: string): BoardFilter {
  const words = filters.text.slice(0, MAX_WORDS);
  return {
    who: whoOf(filters.assignee, meId),
    by: byOf(filters.createdBy ?? { kind: 'all' }, meId),
    kind: kindOf(filters),
    is: filters.is ?? null,
    label: filters.label,
    severity: filters.severity,
    priority: filters.priority,
    environment: filters.environment,
    muted: filters.muted === true,
    words,
    search: filters.submitted && words.trim() !== '',
    order: filters.order ?? 'urgent',
  };
}

function userOf(id: string, known: Known) {
  return { kind: 'user' as const, id, handle: known.get(id)?.handle ?? 'somebody' };
}

function assigneeOf(who: string | null, meId: string, known: Known): Assignee {
  if (who === null) return { kind: 'all' };
  if (who === meId) return { kind: 'me' };
  if (who === UNASSIGNED) return { kind: 'none' };
  return who === NOBODY ? { kind: 'nobody' } : userOf(who, known);
}

function creatorOf(by: string, meId: string, known: Known): Creator {
  return by === meId ? { kind: 'me' } : userOf(by, known);
}

export function viewFiltersOf(
  filter: BoardFilter,
  project: string | null,
  meId: string,
  known: Known,
): BoardViewFilters {
  const words = filter.words.trim();
  const source = filter.kind === null ? null : SOURCE_OF_KIND[filter.kind];
  return {
    text: words,
    submitted: filter.search && words !== '',
    origin: { source, project },
    assignee: assigneeOf(filter.who, meId, known),
    ...(filter.by === null ? {} : { createdBy: creatorOf(filter.by, meId, known) }),
    label: filter.label,
    severity: filter.severity,
    priority: filter.priority,
    environment: filter.environment,
    ...(filter.muted ? { muted: true } : {}),
    ...(filter.kind === null ? {} : { kind: filter.kind }),
    ...(filter.is === null ? {} : { is: filter.is }),
    ...(filter.order === 'urgent' ? {} : { order: filter.order }),
  };
}

function compared(filter: BoardFilter, project: string | null): string {
  return filterSearch(
    {
      ...filter,
      label: filter.label?.toLowerCase() ?? null,
      environment: filter.environment?.toLowerCase() ?? null,
      words: filter.words.trim(),
    },
    project,
  );
}

export function keptAs(
  views: readonly SavedBoardView[],
  filter: BoardFilter,
  project: string | null,
  meId: string,
): SavedBoardView | null {
  const shown = compared(filter, project);
  return (
    views.find((view) => compared(filterOfView(view.filters, meId), view.filters.origin.project) === shown) ?? null
  );
}

export function nameProblem(name: string, views: readonly SavedBoardView[]): string | null {
  const wanted = oneSpaced(name);
  if (wanted === '') return 'It needs a name.';
  if (wanted.length > MAX_VIEW_NAME_LENGTH) return `At most ${MAX_VIEW_NAME_LENGTH} characters.`;
  const taken = views.some((view) => oneSpaced(view.name).toLowerCase() === wanted.toLowerCase());
  if (taken) return 'You have a view with this name.';
  return views.length >= VIEW_LIMIT ? FULL : null;
}

const GATE_FIELD_LABELS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    name: 'the name',
    text: 'the search text',
    label: 'the label',
    environment: 'the environment',
    assignee: 'the person',
    createdBy: 'who filed it',
  }),
);

const VIEW_MESSAGES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    no_filters: 'Set a filter first.',
    view_limit_reached: FULL,
    view_not_found: 'This view is gone already.',
    desk_tickets_unavailable: 'This desk cannot keep views right now. Nothing changed.',
    invalid_request: 'The desk refused this view.',
    session_required: 'Sign in again to keep views.',
  }),
);

const GATE_GENERAL = 'The privacy check refused the view. Remove secrets and personal data.';

const FAILED_VERB: Readonly<Record<ViewAction, string>> = { keep: 'Not kept.', remove: 'Not removed.' };

function gateMessage(error: ApiError, action: ViewAction): string {
  const failures = error.kind === 'request_failed' ? (error.detail?.gate ?? []) : [];
  const reasons = failures.map(
    (failure) => `Check ${GATE_FIELD_LABELS.get(failure.field) ?? 'the view'}. ${ruleMessage(failure.rule)}`,
  );
  return reasons.length === 0 ? GATE_GENERAL : `${FAILED_VERB[action]} ${reasons.join(' ')}`;
}

export function describeViewError(error: ApiError, action: ViewAction): string {
  if (error.kind !== 'request_failed') return describeApiError(error);
  if (error.code === 'text_refused') return gateMessage(error, action);
  return VIEW_MESSAGES.get(error.code) ?? describeApiError(error);
}

function byName(left: SavedBoardView, right: SavedBoardView): number {
  const first = left.name.toLowerCase();
  const second = right.name.toLowerCase();
  if (first < second) return -1;
  return first > second ? 1 : 0;
}

export function withView(views: readonly SavedBoardView[], view: SavedBoardView): SavedBoardView[] {
  return [...views.filter((candidate) => candidate.id !== view.id), view].sort(byName);
}

export function withoutView(views: readonly SavedBoardView[], id: string): SavedBoardView[] {
  return views.filter((candidate) => candidate.id !== id);
}

export async function keepView(
  api: BoardViewsApi,
  name: string,
  filters: BoardViewFilters,
  views: readonly SavedBoardView[],
): Promise<ViewOutcome<SavedBoardView>> {
  const problem = nameProblem(name, views);
  if (problem !== null) return { ok: false, message: problem };
  const result = await api.createBoardView({ name: name.trim(), filters });
  return result.ok ? { ok: true, value: result.data } : { ok: false, message: describeViewError(result.error, 'keep') };
}

export async function removeView(api: BoardViewsApi, id: string): Promise<ViewOutcome<string>> {
  const result = await api.deleteBoardView(id);
  if (result.ok) return { ok: true, value: result.data.deleted };
  const gone = result.error.kind === 'request_failed' && result.error.code === 'view_not_found';
  return gone ? { ok: true, value: id } : { ok: false, message: describeViewError(result.error, 'remove') };
}
