import { type NotificationKind, notifications } from '@desk/database/schemas/notifications.ts';
import { type HistoryVia, ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { privacyOfTicket } from '@desk/domain/privacy.ts';
import { ofVisibleTicket, type ProjectAccess, SYSTEM_ACCESS, visibleTickets } from '@desk/domain/project-access.ts';
import { type AssigneeRow, activeAssigneeRows, liveHuman } from '@desk/domain/ticket-assignees.ts';
import { actorLabel, SYSTEM_JOB_ACTOR, type TicketActor, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { loadTitleFacts } from '@desk/domain/ticket-rows.ts';
import { redactRules } from '@desk/utilities/redact.ts';
import { and, count, desc, eq, gte, inArray, isNotNull, isNull, lt, or } from 'drizzle-orm';

export const NOTIFICATION_PAGE_SIZE = 50;
export const NOTIFICATION_READ_DAYS = 35;
export const TAKEN_BACK_MS = 10_000;

export type NotificationDeps = Pick<TicketDeps, 'db' | 'clock' | 'ids'>;

export type NotificationEvent = { kind: NotificationKind; statusName: string | null; environmentName?: string };

export type DeskOutcome = { kind: 'reopened' } | { kind: 'released'; environmentName: string };

export type NotificationView = {
  id: string;
  kind: NotificationKind;
  ticketKey: string;
  ticketTitle: string;
  headline: string;
  actorName: string | null;
  byYou: boolean;
  statusName: string | null;
  environmentName: string | null;
  via: HistoryVia | null;
  createdAt: string;
};

export type NotificationPage = {
  notifications: NotificationView[];
  unreadCount: number;
  nextCursor: string | null;
};

export type NotificationCursor = { createdAt: string; id: string };

export type ReadNotificationResult = { status: 'read' } | { status: 'not_found' };

type Delivery = {
  ticketId: string;
  actor: TicketActor;
  recipientIds: readonly string[];
  events: readonly NotificationEvent[];
  now: Date;
  once?: Set<string> | undefined;
  alsoTheActor?: boolean;
};

const ASSIGNED: NotificationEvent = { kind: 'assigned', statusName: null };
const ASKED: NotificationEvent = { kind: 'asked', statusName: null };
const ANSWERED: NotificationEvent = { kind: 'answered', statusName: null };

export function currentAssigneeIds(members: readonly AssigneeRow[], primary: string | null): string[] {
  if (members.length > 0) return members.map((member) => member.userId);
  return primary === null ? [] : [primary];
}

async function store(
  deps: NotificationDeps,
  input: {
    ticketId: string;
    recipientIds: readonly string[];
    events: readonly NotificationEvent[];
    actor: { userId: string | null; via: HistoryVia | null; label: string };
    now: Date;
  },
): Promise<string[]> {
  if (input.recipientIds.length === 0) return [];
  const recipients = await deps.db
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.id, [...input.recipientIds]), liveHuman));
  if (recipients.length === 0) return [];
  await deps.db.insert(notifications).values(
    recipients.flatMap((recipient) =>
      input.events.map((event) => ({
        id: deps.ids.generate(),
        recipientUserId: recipient.id,
        ticketId: input.ticketId,
        actorUserId: input.actor.userId,
        kind: event.kind,
        statusName: event.statusName,
        environmentName: event.environmentName ?? null,
        via: input.actor.via,
        createdAt: input.now,
        createdBy: input.actor.label,
      })),
    ),
  );
  return recipients.map((recipient) => recipient.id);
}

async function deliver(deps: NotificationDeps, input: Delivery): Promise<void> {
  const { actor, events, now, once } = input;
  if (actor.kind !== 'user' || actor.userId === null || events.length === 0) return;
  const actorUserId = actor.userId;
  const recipientIds = [...new Set(input.recipientIds)].filter(
    (id) => (input.alsoTheActor === true || id !== actorUserId) && once?.has(id) !== true,
  );
  const told = await store(deps, {
    ticketId: input.ticketId,
    recipientIds,
    events,
    actor: { userId: actorUserId, via: actor.via, label: actorLabel(actor) },
    now,
  });
  for (const id of told) once?.add(id);
}

export async function notifyAssigned(
  deps: NotificationDeps,
  input: { ticketId: string; actor: TicketActor; added: readonly string[]; now: Date },
): Promise<void> {
  const { added, ...rest } = input;
  await deliver(deps, { ...rest, recipientIds: added, events: [ASSIGNED] });
}

export async function notifyAsked(
  deps: NotificationDeps,
  input: { ticketId: string; actor: TicketActor; askedUserId: string; now: Date; once: Set<string> },
): Promise<void> {
  const { askedUserId, ...rest } = input;
  await deliver(deps, { ...rest, recipientIds: [askedUserId], events: [ASKED], alsoTheActor: true });
}

export async function notifyAnswered(
  deps: NotificationDeps,
  input: { ticketId: string; actor: TicketActor; askerUserId: string; now: Date; once: Set<string> },
): Promise<void> {
  const { askerUserId, ...rest } = input;
  await deliver(deps, { ...rest, recipientIds: [askerUserId], events: [ANSWERED] });
}

async function toldOf(deps: NotificationDeps, ticketId: string, outcome: DeskOutcome): Promise<DeskOutcome> {
  if (outcome.kind !== 'released') return outcome;
  const rules = redactRules.forProfile(await privacyOfTicket(deps.db, SYSTEM_ACCESS, { id: ticketId }));
  return { ...outcome, environmentName: rules.redactText(outcome.environmentName) };
}

export async function notifyFromDesk(
  deps: NotificationDeps,
  input: { ticketId: string; outcome: DeskOutcome; now: Date },
): Promise<void> {
  const [ticket] = await deps.db
    .select({ assigneeUserId: tickets.assigneeUserId })
    .from(tickets)
    .where(eq(tickets.id, input.ticketId))
    .limit(1);
  if (ticket === undefined) return;
  const members = await activeAssigneeRows(deps.db, input.ticketId);
  await store(deps, {
    ticketId: input.ticketId,
    recipientIds: currentAssigneeIds(members, ticket.assigneeUserId),
    events: [{ statusName: null, ...(await toldOf(deps, input.ticketId, input.outcome)) }],
    actor: { userId: null, via: null, label: actorLabel(SYSTEM_JOB_ACTOR) },
    now: input.now,
  });
}

export async function notifyInvolved(
  deps: NotificationDeps,
  input: {
    ticketId: string;
    actor: TicketActor;
    events: readonly NotificationEvent[];
    now: Date;
    once?: Set<string> | undefined;
  },
): Promise<void> {
  if (input.actor.kind !== 'user' || input.events.length === 0) return;
  const [ticket] = await deps.db
    .select({ createdBy: tickets.createdBy, assigneeUserId: tickets.assigneeUserId })
    .from(tickets)
    .where(eq(tickets.id, input.ticketId))
    .limit(1);
  if (ticket === undefined) return;
  const members = await activeAssigneeRows(deps.db, input.ticketId);
  await deliver(deps, {
    ...input,
    recipientIds: [...currentAssigneeIds(members, ticket.assigneeUserId), ticket.createdBy],
  });
}

type Move = { ticketId: string; actor: TicketActor; from: string; to: string; now: Date };

async function moveBefore(deps: NotificationDeps, ticketId: string) {
  const [, before] = await deps.db
    .select({
      userId: ticketHistory.actorUserId,
      from: ticketHistory.fromValue,
      to: ticketHistory.toValue,
      at: ticketHistory.createdAt,
    })
    .from(ticketHistory)
    .where(and(eq(ticketHistory.ticketId, ticketId), eq(ticketHistory.field, 'status')))
    .orderBy(desc(ticketHistory.createdAt), desc(ticketHistory.id))
    .limit(2);
  return before;
}

export async function withdrawTakenBackMove(deps: NotificationDeps, move: Move): Promise<boolean> {
  const { ticketId, actor, now } = move;
  if (actor.kind !== 'user' || actor.userId === null) return false;
  const before = await moveBefore(deps, ticketId);
  if (before === undefined || before.userId !== actor.userId) return false;
  if (before.from !== move.to || before.to !== move.from) return false;
  if (now.getTime() - before.at.getTime() > TAKEN_BACK_MS) return false;
  const told = await deps.db
    .select({ id: notifications.id, readAt: notifications.readAt })
    .from(notifications)
    .where(
      and(
        eq(notifications.ticketId, ticketId),
        eq(notifications.kind, 'moved'),
        eq(notifications.actorUserId, actor.userId),
        gte(notifications.createdAt, before.at),
      ),
    );
  if (told.length === 0) return false;
  await deps.db
    .update(notifications)
    .set({ deletedAt: now, deletedBy: actorLabel(actor), updatedAt: now, updatedBy: actorLabel(actor) })
    .where(
      and(
        inArray(
          notifications.id,
          told.map((notice) => notice.id),
        ),
        isNull(notifications.readAt),
        isNull(notifications.deletedAt),
      ),
    );
  return told.every((notice) => notice.readAt === null);
}

function heldBy(userId: string, access: ProjectAccess) {
  return and(
    eq(notifications.recipientUserId, userId),
    isNull(notifications.deletedAt),
    isNull(tickets.deletedAt),
    visibleTickets(access),
  );
}

function unreadOf(userId: string, access: ProjectAccess) {
  return and(isNull(notifications.readAt), heldBy(userId, access));
}

function readSince(deps: Pick<TicketDeps, 'clock' | 'access'>, userId: string) {
  const since = deps.clock.now().subtract({ hours: 24 * NOTIFICATION_READ_DAYS });
  return and(
    isNotNull(notifications.readAt),
    gte(notifications.createdAt, deps.clock.toDate(since)),
    heldBy(userId, deps.access),
  );
}

function olderThan(deps: Pick<TicketDeps, 'clock'>, cursor: NotificationCursor) {
  const at = deps.clock.toDate(deps.clock.parseIso(cursor.createdAt));
  return or(lt(notifications.createdAt, at), and(eq(notifications.createdAt, at), lt(notifications.id, cursor.id)));
}

function cursorOf(deps: Pick<TicketDeps, 'clock'>, row: { createdAt: Date; id: string }): string {
  return `${deps.clock.fromDate(row.createdAt).toString()}_${row.id}`;
}

function actorName(row: { actorHandle: string | null; actorDisplayName: string | null }): string | null {
  return row.actorDisplayName?.trim() || row.actorHandle;
}

export async function loadNotificationPage(
  deps: Pick<TicketDeps, 'db' | 'clock' | 'access'>,
  input: { userId: string; after: NotificationCursor | null; read?: boolean | undefined },
): Promise<NotificationPage> {
  const unread = unreadOf(input.userId, deps.access);
  const listed = input.read === true ? readSince(deps, input.userId) : unread;
  const after = input.after === null ? undefined : olderThan(deps, input.after);
  return deps.db.transaction(
    async (tx): Promise<NotificationPage> => {
      const [counted] = await tx
        .select({ total: count() })
        .from(notifications)
        .innerJoin(tickets, eq(tickets.id, notifications.ticketId))
        .where(unread);
      const rows = await tx
        .select({
          id: notifications.id,
          kind: notifications.kind,
          statusName: notifications.statusName,
          environmentName: notifications.environmentName,
          via: notifications.via,
          createdAt: notifications.createdAt,
          ticketId: tickets.id,
          ticketKey: tickets.key,
          ticketTitle: tickets.title,
          source: tickets.source,
          evidence: tickets.evidence,
          actorUserId: notifications.actorUserId,
          actorHandle: users.handle,
          actorDisplayName: users.displayName,
        })
        .from(notifications)
        .innerJoin(tickets, eq(tickets.id, notifications.ticketId))
        .leftJoin(users, eq(users.id, notifications.actorUserId))
        .where(and(listed, after))
        .orderBy(desc(notifications.createdAt), desc(notifications.id))
        .limit(NOTIFICATION_PAGE_SIZE + 1);
      const shown = rows.slice(0, NOTIFICATION_PAGE_SIZE);
      const last = shown.at(-1);
      const titles = await loadTitleFacts(
        { db: tx, clock: deps.clock, access: deps.access },
        shown.map((row) => ({ id: row.ticketId, title: row.ticketTitle, source: row.source, evidence: row.evidence })),
      );
      return {
        notifications: shown.map((row) => ({
          id: row.id,
          kind: row.kind,
          ticketKey: row.ticketKey,
          ticketTitle: row.ticketTitle,
          headline: titles.get(row.ticketId)?.headline ?? row.ticketTitle,
          actorName: actorName(row),
          byYou: row.actorUserId === input.userId,
          statusName: row.statusName,
          environmentName: row.environmentName,
          via: row.via,
          createdAt: deps.clock.fromDate(row.createdAt).toString(),
        })),
        unreadCount: counted?.total ?? 0,
        nextCursor: rows.length > shown.length && last !== undefined ? cursorOf(deps, last) : null,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

export async function readNotification(
  deps: Pick<TicketDeps, 'db' | 'clock' | 'access'>,
  input: { userId: string; id: string },
): Promise<ReadNotificationResult> {
  const own = and(
    eq(notifications.id, input.id),
    eq(notifications.recipientUserId, input.userId),
    isNull(notifications.deletedAt),
    ofVisibleTicket(deps.db, deps.access, notifications.ticketId),
  );
  const now = deps.clock.nowDate();
  const marked = await deps.db
    .update(notifications)
    .set({ readAt: now, updatedAt: now, updatedBy: input.userId })
    .where(and(own, isNull(notifications.readAt)))
    .returning({ id: notifications.id });
  if (marked.length > 0) return { status: 'read' };
  const [held] = await deps.db.select({ id: notifications.id }).from(notifications).where(own).limit(1);
  return held === undefined ? { status: 'not_found' } : { status: 'read' };
}

export async function readAllNotifications(
  deps: Pick<TicketDeps, 'db' | 'clock' | 'access'>,
  input: { userId: string },
): Promise<void> {
  const now = deps.clock.nowDate();
  await deps.db
    .update(notifications)
    .set({ readAt: now, updatedAt: now, updatedBy: input.userId })
    .where(
      and(
        eq(notifications.recipientUserId, input.userId),
        isNull(notifications.readAt),
        isNull(notifications.deletedAt),
        ofVisibleTicket(deps.db, deps.access, notifications.ticketId),
      ),
    );
}
