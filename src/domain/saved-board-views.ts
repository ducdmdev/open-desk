import { savedBoardViews } from '@desk/database/schemas/saved-board-views.ts';
import type { JsonValue } from '@desk/database/schemas/ticket-history.ts';
import { privaciesOfProjects } from '@desk/domain/privacy.ts';
import { type ProjectAccess, seesEveryProject } from '@desk/domain/project-access.ts';
import { loadProjectRecords } from '@desk/domain/projects.ts';
import { BoardFiltersInput, hasSavedFilters, type SavedBoardFilters } from '@desk/domain/saved-board-view-input.ts';
import type { DbExecutor, DeskTx, TicketDeps } from '@desk/domain/ticket-context.ts';
import type { FreeTextRule } from '@desk/utilities/free-text-gate.ts';
import type { ProfileRules, RedactUtility } from '@desk/utilities/redact.ts';
import { and, asc, count, eq, isNull, type SQL, sql } from 'drizzle-orm';

export const SAVED_BOARD_VIEW_LIMIT = 50;

const VIEWS_LOCK = 'desk.saved-board-views';

export type SavedBoardView = { id: string; name: string; filters: SavedBoardFilters };

export type SavedBoardViewDeps = Pick<TicketDeps, 'db' | 'clock' | 'ids' | 'access'> & {
  redact: Pick<RedactUtility, 'strictestOf'>;
};

export type SavedBoardViewReadDeps = Pick<TicketDeps, 'db' | 'access'>;

export type ViewGateField = 'name' | 'text' | 'label' | 'environment' | 'assignee' | 'createdBy';
export type ViewGateFailure = { field: ViewGateField; rule: FreeTextRule };

export type CreateSavedBoardView = { userId: string; name: string; filters: SavedBoardFilters };

export type CreateSavedBoardViewResult =
  | { status: 'created'; view: SavedBoardView }
  | { status: 'no_filters' }
  | { status: 'view_limit_reached' }
  | { status: 'unknown_project' }
  | { status: 'text_refused'; failures: ViewGateFailure[] };

export type DeleteSavedBoardView = { userId: string; id: string };

export type DeleteSavedBoardViewResult = { status: 'deleted' } | { status: 'not_found' };

type StoredView = { id: string; name: string; filters: unknown };

function viewOf(row: StoredView): SavedBoardView | null {
  const filters = BoardFiltersInput.safeParse(row.filters);
  return filters.success ? { id: row.id, name: row.name, filters: filters.data } : null;
}

async function rulesFor(deps: SavedBoardViewDeps, filters: SavedBoardFilters): Promise<ProfileRules> {
  return deps.redact.strictestOf(await privaciesOfProjects(deps.db, deps.access, filters.origin.project));
}

function gateFailure(rules: ProfileRules, field: ViewGateField, value: string | null): ViewGateFailure[] {
  if (value === null || value === '') return [];
  const verdict = rules.gate(value, [], { ignoreLeadingListMarker: true });
  return verdict.ok ? [] : [{ field, rule: verdict.rule }];
}

function filterFailures(rules: ProfileRules, filters: SavedBoardFilters): ViewGateFailure[] {
  return [
    ...gateFailure(rules, 'text', filters.text),
    ...gateFailure(rules, 'label', filters.label),
    ...gateFailure(rules, 'environment', filters.environment),
    ...gateFailure(rules, 'assignee', filters.assignee.kind === 'user' ? filters.assignee.handle : null),
    ...gateFailure(rules, 'createdBy', filters.createdBy?.kind === 'user' ? filters.createdBy.handle : null),
  ];
}

function storedFilters({ createdBy, muted, kind, is, order, ...filters }: SavedBoardFilters): JsonValue {
  return {
    ...filters,
    ...(createdBy == null ? {} : { createdBy }),
    ...(muted === true ? { muted } : {}),
    ...(kind == null ? {} : { kind }),
    ...(is == null ? {} : { is }),
    ...(order == null ? {} : { order }),
  };
}

async function lockViewsOf(tx: DeskTx, userId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`${VIEWS_LOCK}:${userId}`}))`);
}

async function projectShown(db: DbExecutor, access: ProjectAccess): Promise<(key: string | null) => boolean> {
  if (seesEveryProject(access)) return () => true;
  const keys = new Set((await loadProjectRecords(db, access)).map((record) => record.key));
  return (key) => key === null || keys.has(key);
}

function ownedView(input: { userId: string; id: string }): SQL | undefined {
  return and(
    eq(savedBoardViews.id, input.id),
    eq(savedBoardViews.userId, input.userId),
    isNull(savedBoardViews.deletedAt),
  );
}

async function findShownView(
  db: DbExecutor,
  access: ProjectAccess,
  input: { userId: string; id: string },
): Promise<SavedBoardView | null> {
  const [row] = await db
    .select({ id: savedBoardViews.id, name: savedBoardViews.name, filters: savedBoardViews.filters })
    .from(savedBoardViews)
    .where(ownedView(input));
  const view = row === undefined ? null : viewOf(row);
  if (view === null) return null;
  const shown = await projectShown(db, access);
  return shown(view.filters.origin.project) ? view : null;
}

export async function listSavedBoardViews(deps: SavedBoardViewReadDeps, userId: string): Promise<SavedBoardView[]> {
  const rows = await deps.db
    .select({ id: savedBoardViews.id, name: savedBoardViews.name, filters: savedBoardViews.filters })
    .from(savedBoardViews)
    .where(and(eq(savedBoardViews.userId, userId), isNull(savedBoardViews.deletedAt)))
    .orderBy(asc(sql`lower(${savedBoardViews.name})`), asc(savedBoardViews.createdAt), asc(savedBoardViews.id));
  const shown = await projectShown(deps.db, deps.access);
  return rows.flatMap((row) => {
    const view = viewOf(row);
    return view === null || !shown(view.filters.origin.project) ? [] : [view];
  });
}

export async function createSavedBoardView(
  deps: SavedBoardViewDeps,
  input: CreateSavedBoardView,
): Promise<CreateSavedBoardViewResult> {
  if (!hasSavedFilters(input.filters)) return { status: 'no_filters' };
  const shown = await projectShown(deps.db, deps.access);
  if (!shown(input.filters.origin.project)) return { status: 'unknown_project' };
  const rules = await rulesFor(deps, input.filters);
  const failures = [...gateFailure(rules, 'name', input.name), ...filterFailures(rules, input.filters)];
  if (failures.length > 0) return { status: 'text_refused', failures };
  return deps.db.transaction(async (tx): Promise<CreateSavedBoardViewResult> => {
    await lockViewsOf(tx, input.userId);
    const [held] = await tx
      .select({ total: count() })
      .from(savedBoardViews)
      .where(and(eq(savedBoardViews.userId, input.userId), isNull(savedBoardViews.deletedAt)));
    if ((held?.total ?? 0) >= SAVED_BOARD_VIEW_LIMIT) return { status: 'view_limit_reached' };
    const id = deps.ids.generate();
    await tx.insert(savedBoardViews).values({
      id,
      userId: input.userId,
      name: input.name,
      filters: storedFilters(input.filters),
      createdAt: deps.clock.nowDate(),
      createdBy: input.userId,
    });
    return { status: 'created', view: { id, name: input.name, filters: input.filters } };
  });
}

export async function deleteSavedBoardView(
  deps: Pick<SavedBoardViewDeps, 'db' | 'clock' | 'access'>,
  input: DeleteSavedBoardView,
): Promise<DeleteSavedBoardViewResult> {
  if (!seesEveryProject(deps.access) && (await findShownView(deps.db, deps.access, input)) === null) {
    return { status: 'not_found' };
  }
  const now = deps.clock.nowDate();
  const [row] = await deps.db
    .update(savedBoardViews)
    .set({ deletedAt: now, deletedBy: input.userId, updatedAt: now, updatedBy: input.userId })
    .where(ownedView(input))
    .returning({ id: savedBoardViews.id });
  return row === undefined ? { status: 'not_found' } : { status: 'deleted' };
}
