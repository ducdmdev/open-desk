import { ticketAssignees } from '@desk/database/schemas/ticket-assignees.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { type UserRole, users } from '@desk/database/schemas/users.ts';
import { actorLabel, type DbExecutor, type TicketActor, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { and, asc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';

export const ASSIGNEE_LIMIT = 10;
export const ASSIGNEES_FIELD = 'assignees';

type AssigneeWriteDeps = Pick<TicketDeps, 'db' | 'clock' | 'ids'>;

export type GithubLoginState = 'verified' | 'unverified' | 'none';

export type AssigneeView = { id: string; handle: string; githubLogin: string | null };

type PersonColumns = { id: string; handle: string; githubLogin: string | null; githubId: number | null };

export function githubLoginState(person: Pick<PersonColumns, 'githubLogin' | 'githubId'>): GithubLoginState {
  if (person.githubLogin === null) return 'none';
  return person.githubId === null ? 'unverified' : 'verified';
}

export function personName(person: PersonColumns): { handle: string; githubLogin: string | null } {
  return { handle: person.handle, githubLogin: person.githubId === null ? null : person.githubLogin };
}

export type AssigneeProblem = {
  reason: 'unknown' | 'ambiguous' | 'too_many' | 'both_fields';
  index: number | null;
  list?: 'add' | 'remove';
};

export type ResolvedAssignees =
  | { status: 'ok'; userIds: string[] }
  | { status: 'invalid'; problems: AssigneeProblem[] };

export type AssigneeRow = { rowId: string; userId: string; createdAt: Date };

export type AssignableUser = {
  id: string;
  handle: string;
  githubLogin: string | null;
  githubLoginState: GithubLoginState;
};

export async function listAssignableUsers(db: DbExecutor): Promise<AssignableUser[]> {
  const rows = await db
    .select({ id: users.id, handle: users.handle, githubLogin: users.githubLogin, githubId: users.githubId })
    .from(users)
    .where(liveHuman)
    .orderBy(asc(users.handle), asc(users.id));
  return rows.map((row) => ({ id: row.id, ...personName(row), githubLoginState: githubLoginState(row) }));
}

export const namedHuman = and(ne(users.role, 'collector'), isNull(users.deletedAt));

export const liveHuman = and(namedHuman, eq(users.disabled, false));

export async function assigneeIsValid(db: DbExecutor, userId: string): Promise<boolean> {
  const [user] = await db
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, userId), liveHuman))
    .limit(1);
  return user !== undefined;
}

export const ID_SELECTOR_PREFIX = 'id:';

type Selector = { by: 'id' | 'any'; value: string };

function selectorOf(raw: string): Selector {
  const text = raw.trim().toLowerCase();
  return text.startsWith(ID_SELECTOR_PREFIX)
    ? { by: 'id', value: text.slice(ID_SELECTOR_PREFIX.length).trim() }
    : { by: 'any', value: text };
}

async function candidatesFor(db: DbExecutor, wanted: readonly Selector[], among = liveHuman) {
  const named = wanted.filter((selector) => selector.by === 'any' && selector.value !== '').map((s) => s.value);
  const ided = wanted.filter((selector) => selector.by === 'id' && selector.value !== '').map((s) => s.value);
  const conditions = [
    ...(named.length + ided.length === 0 ? [] : [inArray(sql`lower(${users.id})`, [...named, ...ided])]),
    ...(named.length === 0
      ? []
      : [inArray(sql`lower(${users.handle})`, named), inArray(sql`lower(${users.githubLogin})`, named)]),
  ];
  return conditions.length === 0
    ? []
    : db
        .select({ id: users.id, handle: users.handle, githubLogin: users.githubLogin, role: users.role })
        .from(users)
        .where(and(among, or(...conditions)));
}

function isNamed(selector: Selector, user: { id: string; handle: string; githubLogin: string | null }): boolean {
  if (selector.by === 'id') return user.id.toLowerCase() === selector.value;
  return (
    user.id.toLowerCase() === selector.value ||
    user.handle.toLowerCase() === selector.value ||
    user.githubLogin?.toLowerCase() === selector.value
  );
}

export type NamedPerson = { userId: string; handle: string; role: UserRole };

export async function peopleNamed(db: DbExecutor, raw: string): Promise<NamedPerson[]> {
  const selector = selectorOf(raw);
  const candidates = await candidatesFor(db, [selector]);
  return candidates
    .filter((user) => isNamed(selector, user))
    .map((user) => ({ userId: user.id, handle: user.handle, role: user.role }));
}

export async function resolveAssignees(db: DbExecutor, selectors: readonly string[]): Promise<ResolvedAssignees> {
  if (selectors.length > ASSIGNEE_LIMIT) {
    return { status: 'invalid', problems: [{ reason: 'too_many', index: ASSIGNEE_LIMIT }] };
  }
  const wanted = selectors.map(selectorOf);
  const candidates = await candidatesFor(db, wanted);
  const problems: AssigneeProblem[] = [];
  const userIds: string[] = [];
  wanted.forEach((selector, index) => {
    const matches = new Set(candidates.filter((user) => isNamed(selector, user)).map((user) => user.id));
    const [only] = [...matches];
    if (only === undefined || matches.size > 1) {
      problems.push({ reason: matches.size > 1 ? 'ambiguous' : 'unknown', index });
      return;
    }
    if (!userIds.includes(only)) userIds.push(only);
  });
  return problems.length > 0 ? { status: 'invalid', problems } : { status: 'ok', userIds };
}

export async function resolveLeaving(
  db: DbExecutor,
  onTicket: readonly string[],
  selectors: readonly string[],
): Promise<ResolvedAssignees> {
  const wanted = selectors.map(selectorOf);
  const candidates = await candidatesFor(db, wanted, or(namedHuman, inArray(users.id, [...onTicket])));
  const problems: AssigneeProblem[] = [];
  const userIds: string[] = [];
  wanted.forEach((selector, index) => {
    const named = candidates.filter((user) => isNamed(selector, user));
    const [here, ...others] = named.filter((user) => onTicket.includes(user.id));
    if (others.length > 0) problems.push({ reason: 'ambiguous', index });
    else if (here !== undefined) userIds.push(here.id);
    else if (named.length === 0) problems.push({ reason: 'unknown', index });
  });
  return problems.length > 0 ? { status: 'invalid', problems } : { status: 'ok', userIds };
}

export async function activeAssigneeRows(db: DbExecutor, ticketId: string): Promise<AssigneeRow[]> {
  return db
    .select({ rowId: ticketAssignees.id, userId: ticketAssignees.userId, createdAt: ticketAssignees.createdAt })
    .from(ticketAssignees)
    .where(and(eq(ticketAssignees.ticketId, ticketId), isNull(ticketAssignees.deletedAt)))
    .orderBy(asc(ticketAssignees.createdAt), asc(ticketAssignees.id));
}

export async function loadAssigneeViews(
  db: DbExecutor,
  ticketsOfInterest: readonly { id: string; primary: string | null }[],
): Promise<Map<string, AssigneeView[]>> {
  const views = new Map<string, AssigneeView[]>();
  if (ticketsOfInterest.length === 0) return views;
  const rows = await db
    .select({
      ticketId: ticketAssignees.ticketId,
      id: users.id,
      handle: users.handle,
      githubLogin: users.githubLogin,
      githubId: users.githubId,
    })
    .from(ticketAssignees)
    .innerJoin(users, eq(users.id, ticketAssignees.userId))
    .where(
      and(
        inArray(
          ticketAssignees.ticketId,
          ticketsOfInterest.map((ticket) => ticket.id),
        ),
        isNull(ticketAssignees.deletedAt),
      ),
    )
    .orderBy(asc(ticketAssignees.createdAt), asc(ticketAssignees.id));
  const primaryOf = new Map(ticketsOfInterest.map((ticket) => [ticket.id, ticket.primary]));
  for (const row of rows) {
    const list = views.get(row.ticketId) ?? [];
    list.push({ id: row.id, ...personName(row) });
    views.set(row.ticketId, list);
  }
  for (const [ticketId, list] of views) {
    const primary = primaryOf.get(ticketId) ?? null;
    views.set(ticketId, [...list.filter((view) => view.id === primary), ...list.filter((view) => view.id !== primary)]);
  }
  return views;
}

export function orderedIds(primary: string | null, ids: readonly string[]): string[] {
  return [...ids.filter((id) => id === primary), ...ids.filter((id) => id !== primary)];
}

type RowChanges = {
  ticketId: string;
  dropped: readonly AssigneeRow[];
  added: readonly string[];
  actor: TicketActor;
  now: Date;
};

async function writeRows(deps: AssigneeWriteDeps, input: RowChanges): Promise<void> {
  const { now, actor, dropped, added } = input;
  if (dropped.length > 0) {
    await deps.db
      .update(ticketAssignees)
      .set({ deletedAt: now, deletedBy: actorLabel(actor), updatedAt: now, updatedBy: actorLabel(actor) })
      .where(
        inArray(
          ticketAssignees.id,
          dropped.map((row) => row.rowId),
        ),
      );
  }
  if (added.length > 0) {
    await deps.db.insert(ticketAssignees).values(
      added.map((userId) => ({
        id: deps.ids.generate(),
        ticketId: input.ticketId,
        userId,
        createdAt: now,
        createdBy: actorLabel(actor),
      })),
    );
  }
}

async function bumpAssigneesRevision(deps: AssigneeWriteDeps, ticketId: string): Promise<void> {
  await deps.db
    .update(tickets)
    .set({ assigneesRevision: sql`${tickets.assigneesRevision} + 1` })
    .where(eq(tickets.id, ticketId));
}

export async function replaceAssignees(
  deps: AssigneeWriteDeps,
  input: {
    ticketId: string;
    current: readonly AssigneeRow[];
    nextIds: readonly string[];
    actor: TicketActor;
    now: Date;
  },
): Promise<void> {
  const dropped = input.current.filter((row) => !input.nextIds.includes(row.userId));
  const kept = new Set(input.current.map((row) => row.userId));
  const added = input.nextIds.filter((id) => !kept.has(id));
  await writeRows(deps, { ticketId: input.ticketId, dropped, added, actor: input.actor, now: input.now });
  if (dropped.length + added.length > 0) await bumpAssigneesRevision(deps, input.ticketId);
}

export function sameOrder(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => right[index] === id);
}

function commonPrefixLength(left: readonly string[], right: readonly string[]): number {
  const length = left.findIndex((id, index) => right[index] !== id);
  return length === -1 ? Math.min(left.length, right.length) : length;
}

export async function placeAssignees(
  deps: AssigneeWriteDeps,
  input: {
    ticketId: string;
    current: readonly AssigneeRow[];
    nextIds: readonly string[];
    actor: TicketActor;
    now: Date;
  },
): Promise<void> {
  const [primary, ...behind] = input.nextIds;
  const storedBehind = input.current
    .map((row) => row.userId)
    .filter((id) => id !== primary && input.nextIds.includes(id));
  const inPlace = new Set(storedBehind.slice(0, commonPrefixLength(storedBehind, behind)));
  const stays = (userId: string): boolean => userId === primary || inPlace.has(userId);
  const dropped = input.current.filter((row) => !stays(row.userId));
  const present = new Set(input.current.filter((row) => stays(row.userId)).map((row) => row.userId));
  const added = input.nextIds.filter((id) => !present.has(id));
  await writeRows(deps, { ticketId: input.ticketId, dropped, added, actor: input.actor, now: input.now });
  await bumpAssigneesRevision(deps, input.ticketId);
}

export async function insertAssignees(
  deps: AssigneeWriteDeps,
  input: { ticketId: string; userIds: readonly string[]; actor: TicketActor; now: Date },
): Promise<void> {
  await replaceAssignees(deps, {
    ticketId: input.ticketId,
    current: [],
    nextIds: input.userIds,
    actor: input.actor,
    now: input.now,
  });
}
