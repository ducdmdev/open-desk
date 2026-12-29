import { ticketAttachments } from '@desk/database/schemas/ticket-attachments.ts';
import { type HistoryVia, ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import type { A2uiProblem } from '@desk/domain/a2ui-document.ts';
import {
  ATTACHMENT_TYPES,
  type AttachmentType,
  detectAttachment,
  fallbackFileName,
  fileBaseName,
  nameWithExtension,
  sanitizeFileName,
} from '@desk/domain/attachment-types.ts';
import { type NotificationEvent, notifyInvolved } from '@desk/domain/notifications.ts';
import { privacyOfTicket } from '@desk/domain/privacy.ts';
import { ofVisibleTicket, type ProjectAccess } from '@desk/domain/project-access.ts';
import {
  actorLabel,
  buildTicketHistoryRow,
  type DbExecutor,
  SYSTEM_JOB_ACTOR,
  type TicketActor,
} from '@desk/domain/ticket-context.ts';
import { findTicketId, lockTicket } from '@desk/domain/tickets.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import type { ProfileRules, RedactUtility } from '@desk/utilities/redact.ts';
import { and, asc, count, eq, inArray, isNotNull, isNull, lt, lte, notInArray, or, sql } from 'drizzle-orm';

export type AttachmentObject = { stream: ReadableStream<Uint8Array>; size: number };

export type AttachmentReadOptions = { signal?: AbortSignal | undefined };

export type AttachmentStore = {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  open(key: string, options?: AttachmentReadOptions): Promise<AttachmentObject | null>;
  delete(key: string): Promise<void>;
};

export type AttachmentLimits = { maxBytes: number; perTicket: number };

export type AttachmentDeps = {
  db: DbExecutor;
  clock: DateUtility;
  ids: IdUtility;
  store: AttachmentStore | null;
  limits: AttachmentLimits;
  redact: Pick<RedactUtility, 'forProfile'>;
  access: ProjectAccess;
};

export type AttachmentPorts = Omit<AttachmentDeps, 'access'>;

export type AttachmentView = {
  id: string;
  fileName: string;
  contentType: AttachmentType;
  sizeBytes: number;
  uploadedBy: { userId: string; handle: string | null };
  via: HistoryVia | null;
  createdAt: string;
};

export const ABANDONED_UPLOAD_AFTER_MS = 3_600_000;
export const STUCK_DELETE_AFTER_MS = 300_000;
export const SWEEP_BATCH = 50;
export const RETRY_BASE_MS = 300_000;
export const RETRY_MAX_MS = 3_600_000;
export const LATE_WRITE_WINDOW_MS = 300_000;
export const ATTACHMENT_ADDED_FIELD = 'attachment_added';
export const ATTACHMENT_REMOVED_FIELD = 'attachment_removed';

export function retryDelayMs(failures: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, failures - 1), RETRY_MAX_MS);
}

const LIVE_STATES = ['uploading', 'ready'] as const;
const ATTACHED: NotificationEvent = { kind: 'attached', statusName: null };
const FALLBACK_NAME = 'attachment';

export function attachmentObjectKey(ticketId: string, attachmentId: string): string {
  return `tickets/${ticketId}/${attachmentId}`;
}

export function attachmentUri(ticketKey: string, attachmentId: string): string {
  return `desk://tickets/${ticketKey}/attachments/${attachmentId}`;
}

const attachmentSelection = {
  attachment: ticketAttachments,
  uploaderHandle: users.handle,
};

type AttachmentRow = typeof ticketAttachments.$inferSelect;

function contentTypeOf(value: string): AttachmentType {
  const type = ATTACHMENT_TYPES.find((candidate) => candidate === value);
  if (type === undefined) throw new Error('a stored attachment has a content type that is not accepted');
  return type;
}

async function addedThrough(
  db: DbExecutor,
  ticketId: string,
  attachmentIds: readonly string[],
): Promise<Map<string, HistoryVia>> {
  if (attachmentIds.length === 0) return new Map();
  const attachmentId = sql<string>`${ticketHistory.toValue} ->> 'id'`;
  const rows = await db
    .select({ attachmentId, via: ticketHistory.via })
    .from(ticketHistory)
    .where(
      and(
        eq(ticketHistory.ticketId, ticketId),
        eq(ticketHistory.field, ATTACHMENT_ADDED_FIELD),
        inArray(attachmentId, [...attachmentIds]),
      ),
    );
  return new Map(rows.map((row) => [row.attachmentId, row.via]));
}

function toView(
  deps: Pick<AttachmentDeps, 'clock'>,
  row: AttachmentRow,
  handle: string | null,
  via: HistoryVia | null,
): AttachmentView {
  return {
    id: row.id,
    fileName: row.fileName ?? FALLBACK_NAME,
    contentType: contentTypeOf(row.contentType),
    sizeBytes: row.sizeBytes,
    uploadedBy: { userId: row.uploadedByUserId, handle },
    via,
    createdAt: deps.clock.fromDate(row.createdAt).toString(),
  };
}

function attachmentQuery(db: DbExecutor) {
  return db
    .select(attachmentSelection)
    .from(ticketAttachments)
    .innerJoin(users, eq(users.id, ticketAttachments.uploadedByUserId));
}

export type CountResult = number;

export async function countReadyAttachments(db: DbExecutor, ticketId: string): Promise<CountResult> {
  const [row] = await db
    .select({ n: count() })
    .from(ticketAttachments)
    .where(and(eq(ticketAttachments.ticketId, ticketId), eq(ticketAttachments.state, 'ready')));
  return row?.n ?? 0;
}

export type AddAttachmentInput = {
  key: string;
  fileName: string | null;
  contentType: string | null;
  bytes: Uint8Array;
  confirmNoPersonalData: boolean;
  actor: TicketActor;
};

export type AttachmentRefusal =
  | 'attachments_disabled'
  | 'ticket_not_found'
  | 'confirmation_required'
  | 'payload_too_large'
  | 'attachment_empty'
  | 'attachment_type_refused'
  | 'attachment_malformed'
  | 'attachment_type_mismatch'
  | 'attachment_limit_reached'
  | 'attachment_storage_unavailable'
  | 'attachment_unavailable';

export type AddAttachmentResult =
  | { status: 'created'; attachment: AttachmentView }
  | { status: 'attachment_malformed'; problems: A2uiProblem[] }
  | { status: AttachmentRefusal };

type Reserved =
  | { status: 'reserved'; ticketId: string; attachmentId: string; objectKey: string }
  | { status: 'ticket_not_found' | 'attachment_limit_reached' };

async function rulesOfTicket(
  deps: Pick<AttachmentDeps, 'access' | 'redact'>,
  db: DbExecutor,
  ticketId: string,
): Promise<ProfileRules> {
  return deps.redact.forProfile(await privacyOfTicket(db, deps.access, { id: ticketId }));
}

export async function needsConfirmation(
  deps: Pick<AttachmentDeps, 'db' | 'access' | 'redact'>,
  key: string,
): Promise<boolean> {
  const ticketId = await findTicketId(deps, key);
  return ticketId !== null && (await rulesOfTicket(deps, deps.db, ticketId)).confirmsPersonalData;
}

function passesGate(rules: ProfileRules, text: string): boolean {
  return rules.gate(text, [], { ignoreLeadingListMarker: true }).ok;
}

function pickFileName(rules: ProfileRules, raw: string | null, contentType: AttachmentType, ordinal: number): string {
  const fallback = fallbackFileName(ordinal, contentType);
  if (raw === null) return fallback;
  const original = fileBaseName(raw);
  if (!passesGate(rules, original)) return fallback;
  const sanitized = sanitizeFileName(original);
  if (sanitized === null) return fallback;
  const named = nameWithExtension(sanitized, contentType);
  return passesGate(rules, named) ? named : fallback;
}

async function reserve(
  deps: AttachmentDeps,
  input: Pick<AddAttachmentInput, 'key' | 'fileName' | 'bytes' | 'actor'> & { contentType: AttachmentType },
  uploader: string,
): Promise<Reserved> {
  return deps.db.transaction(async (tx): Promise<Reserved> => {
    const ticket = await lockTicket(tx, input.key, deps.access);
    if (ticket === undefined) return { status: 'ticket_not_found' };
    const [live] = await tx
      .select({ n: count() })
      .from(ticketAttachments)
      .where(and(eq(ticketAttachments.ticketId, ticket.id), inArray(ticketAttachments.state, LIVE_STATES)));
    if ((live?.n ?? 0) >= deps.limits.perTicket) return { status: 'attachment_limit_reached' };
    const [ever] = await tx
      .select({ n: count() })
      .from(ticketAttachments)
      .where(eq(ticketAttachments.ticketId, ticket.id));
    const attachmentId = deps.ids.generate();
    const objectKey = attachmentObjectKey(ticket.id, attachmentId);
    const rules = await rulesOfTicket(deps, tx, ticket.id);
    await tx.insert(ticketAttachments).values({
      id: attachmentId,
      ticketId: ticket.id,
      objectKey,
      fileName: pickFileName(rules, input.fileName, input.contentType, (ever?.n ?? 0) + 1),
      contentType: input.contentType,
      sizeBytes: input.bytes.byteLength,
      state: 'uploading',
      uploadedByUserId: uploader,
      createdAt: deps.clock.nowDate(),
      createdBy: actorLabel(input.actor),
    });
    return { status: 'reserved', ticketId: ticket.id, attachmentId, objectKey };
  });
}

async function publish(
  deps: AttachmentDeps,
  reserved: { ticketId: string; attachmentId: string },
  actor: TicketActor,
): Promise<AttachmentView | null> {
  return deps.db.transaction(async (tx): Promise<AttachmentView | null> => {
    const now = deps.clock.nowDate();
    await tx.select({ id: tickets.id }).from(tickets).where(eq(tickets.id, reserved.ticketId)).for('no key update');
    const [row] = await tx
      .update(ticketAttachments)
      .set({ state: 'ready', updatedAt: now, updatedBy: actorLabel(actor) })
      .where(and(eq(ticketAttachments.id, reserved.attachmentId), eq(ticketAttachments.state, 'uploading')))
      .returning();
    if (row === undefined) return null;
    await tx.insert(ticketHistory).values(
      buildTicketHistoryRow(deps, {
        ticketId: row.ticketId,
        actor,
        change: {
          field: ATTACHMENT_ADDED_FIELD,
          from: null,
          to: { id: row.id, contentType: row.contentType, sizeBytes: row.sizeBytes },
        },
        now,
      }),
    );
    await tx
      .update(tickets)
      .set({ updatedAt: now, updatedBy: actorLabel(actor) })
      .where(eq(tickets.id, row.ticketId));
    await notifyInvolved(
      { db: tx, clock: deps.clock, ids: deps.ids },
      { ticketId: row.ticketId, actor, events: [ATTACHED], now },
    );
    const [uploader] = await tx.select({ handle: users.handle }).from(users).where(eq(users.id, row.uploadedByUserId));
    return toView(deps, row, uploader?.handle ?? null, actor.via);
  });
}

async function settledView(deps: AttachmentDeps, attachmentId: string): Promise<AttachmentView | null> {
  try {
    const [row] = await attachmentQuery(deps.db)
      .where(and(eq(ticketAttachments.id, attachmentId), eq(ticketAttachments.state, 'ready')))
      .limit(1);
    if (row === undefined) return null;
    const through = await addedThrough(deps.db, row.attachment.ticketId, [attachmentId]);
    return toView(deps, row.attachment, row.uploaderHandle, through.get(attachmentId) ?? null);
  } catch {
    return null;
  }
}

type Retiring = Pick<AttachmentRow, 'id' | 'objectKey' | 'state' | 'attempts'>;

type Settled = 'done' | 'retry' | 'superseded';

type SettleOptions = { recheckAfterMs?: number };

function leaseEnd(deps: Pick<AttachmentDeps, 'clock'>): Date {
  return deps.clock.toDate(deps.clock.now().add({ milliseconds: STUCK_DELETE_AFTER_MS }));
}

function finishedChanges(
  deps: Pick<AttachmentDeps, 'clock'>,
  row: Retiring,
  now: Date,
  options: SettleOptions,
): Partial<typeof ticketAttachments.$inferInsert> {
  const by = actorLabel(SYSTEM_JOB_ACTOR);
  if (row.state === 'failed') return { nextAttemptAt: null, updatedAt: now, updatedBy: by };
  return {
    state: row.state === 'sweeping' ? 'failed' : 'deleted',
    nextAttemptAt:
      options.recheckAfterMs === undefined
        ? null
        : deps.clock.toDate(deps.clock.now().add({ milliseconds: options.recheckAfterMs })),
    updatedAt: now,
    updatedBy: by,
    deletedAt: now,
    deletedBy: by,
  };
}

async function settle(
  deps: Pick<AttachmentDeps, 'db' | 'clock'>,
  store: AttachmentStore,
  row: Retiring,
  options: SettleOptions = {},
): Promise<Settled> {
  try {
    await store.delete(row.objectKey);
  } catch {
    await deferRetry(deps, row);
    return 'retry';
  }
  try {
    const [done] = await deps.db
      .update(ticketAttachments)
      .set(finishedChanges(deps, row, deps.clock.nowDate(), options))
      .where(and(eq(ticketAttachments.id, row.id), eq(ticketAttachments.state, row.state)))
      .returning({ id: ticketAttachments.id });
    return done === undefined ? 'superseded' : 'done';
  } catch {
    return 'retry';
  }
}

async function deferRetry(deps: Pick<AttachmentDeps, 'db' | 'clock'>, row: Retiring): Promise<void> {
  try {
    const failures = row.attempts + 1;
    await deps.db
      .update(ticketAttachments)
      .set({
        attempts: failures,
        nextAttemptAt: deps.clock.toDate(deps.clock.now().add({ milliseconds: retryDelayMs(failures) })),
        updatedAt: deps.clock.nowDate(),
        updatedBy: actorLabel(SYSTEM_JOB_ACTOR),
      })
      .where(and(eq(ticketAttachments.id, row.id), eq(ticketAttachments.state, row.state)));
  } catch {
    return;
  }
}

async function abandon(
  deps: AttachmentDeps,
  store: AttachmentStore,
  reserved: { attachmentId: string },
): Promise<void> {
  try {
    const now = deps.clock.nowDate();
    const [claimed] = await deps.db
      .update(ticketAttachments)
      .set({
        state: 'sweeping',
        nextAttemptAt: leaseEnd(deps),
        updatedAt: now,
        updatedBy: actorLabel(SYSTEM_JOB_ACTOR),
      })
      .where(and(eq(ticketAttachments.id, reserved.attachmentId), eq(ticketAttachments.state, 'uploading')))
      .returning();
    if (claimed !== undefined) await settle(deps, store, claimed, { recheckAfterMs: LATE_WRITE_WINDOW_MS });
  } catch {
    return;
  }
}

async function discardLateObject(
  deps: AttachmentDeps,
  store: AttachmentStore,
  reserved: { attachmentId: string; objectKey: string },
): Promise<void> {
  try {
    await store.delete(reserved.objectKey);
  } catch {
    try {
      const [owing] = await deps.db
        .select({
          id: ticketAttachments.id,
          objectKey: ticketAttachments.objectKey,
          state: ticketAttachments.state,
          attempts: ticketAttachments.attempts,
        })
        .from(ticketAttachments)
        .where(and(eq(ticketAttachments.id, reserved.attachmentId), eq(ticketAttachments.state, 'failed')));
      if (owing !== undefined) await deferRetry(deps, owing);
    } catch {
      return;
    }
  }
}

const DETECTION_REFUSALS = {
  empty: 'attachment_empty',
  refused: 'attachment_type_refused',
  malformed: 'attachment_malformed',
  mismatch: 'attachment_type_mismatch',
} as const;

export async function addAttachment(deps: AttachmentDeps, input: AddAttachmentInput): Promise<AddAttachmentResult> {
  const { store } = deps;
  if (store === null) return { status: 'attachments_disabled' };
  if (!input.confirmNoPersonalData && (await needsConfirmation(deps, input.key))) {
    return { status: 'confirmation_required' };
  }
  if (input.bytes.byteLength > deps.limits.maxBytes) return { status: 'payload_too_large' };
  const detected = detectAttachment(input.bytes, { contentType: input.contentType, fileName: input.fileName });
  if (detected.status === 'malformed' && detected.problems !== undefined) {
    return { status: 'attachment_malformed', problems: detected.problems };
  }
  if (detected.status !== 'ok') return { status: DETECTION_REFUSALS[detected.status] };
  const uploader = input.actor.userId;
  if (uploader === null) throw new Error('an attachment is added by a person');
  const reserved = await reserve(deps, { ...input, contentType: detected.contentType }, uploader);
  if (reserved.status !== 'reserved') return { status: reserved.status };
  try {
    await store.put(reserved.objectKey, input.bytes, detected.contentType);
  } catch {
    await abandon(deps, store, reserved);
    return { status: 'attachment_storage_unavailable' };
  }
  try {
    const published = await publish(deps, reserved, input.actor);
    if (published === null) {
      await discardLateObject(deps, store, reserved);
      return { status: 'attachment_unavailable' };
    }
    return { status: 'created', attachment: published };
  } catch {
    const settled = await settledView(deps, reserved.attachmentId);
    return settled === null ? { status: 'attachment_unavailable' } : { status: 'created', attachment: settled };
  }
}

export type ListAttachmentsResult =
  | { status: 'ok'; attachments: AttachmentView[]; confirmationRequired: boolean }
  | { status: 'attachments_disabled' | 'ticket_not_found' };

export async function listAttachments(deps: AttachmentDeps, key: string): Promise<ListAttachmentsResult> {
  if (deps.store === null) return { status: 'attachments_disabled' };
  const ticketId = await findTicketId(deps, key);
  if (ticketId === null) return { status: 'ticket_not_found' };
  const rows = await attachmentQuery(deps.db)
    .where(and(eq(ticketAttachments.ticketId, ticketId), eq(ticketAttachments.state, 'ready')))
    .orderBy(asc(ticketAttachments.createdAt), asc(ticketAttachments.id));
  const { confirmsPersonalData } = await rulesOfTicket(deps, deps.db, ticketId);
  const through = await addedThrough(
    deps.db,
    ticketId,
    rows.map((row) => row.attachment.id),
  );
  return {
    status: 'ok',
    attachments: rows.map((row) =>
      toView(deps, row.attachment, row.uploaderHandle, through.get(row.attachment.id) ?? null),
    ),
    confirmationRequired: confirmsPersonalData,
  };
}

export type OpenAttachmentResult =
  | { status: 'ok'; attachment: AttachmentView; object: AttachmentObject }
  | {
      status:
        | 'attachments_disabled'
        | 'ticket_not_found'
        | 'attachment_not_found'
        | 'attachment_missing'
        | 'attachment_integrity'
        | 'attachment_storage_unavailable';
    };

export async function openAttachment(
  deps: AttachmentDeps,
  input: { key: string; attachmentId: string; signal?: AbortSignal | undefined },
): Promise<OpenAttachmentResult> {
  const { store } = deps;
  if (store === null) return { status: 'attachments_disabled' };
  const ticketId = await findTicketId(deps, input.key);
  if (ticketId === null) return { status: 'ticket_not_found' };
  const [row] = await attachmentQuery(deps.db)
    .where(
      and(
        eq(ticketAttachments.id, input.attachmentId),
        eq(ticketAttachments.ticketId, ticketId),
        eq(ticketAttachments.state, 'ready'),
      ),
    )
    .limit(1);
  if (row === undefined) return { status: 'attachment_not_found' };
  try {
    const object = await store.open(row.attachment.objectKey, { signal: input.signal });
    if (object === null) return { status: 'attachment_missing' };
    if (object.size !== row.attachment.sizeBytes) {
      await object.stream.cancel();
      return { status: 'attachment_integrity' };
    }
    const through = await addedThrough(deps.db, ticketId, [row.attachment.id]);
    const attachment = toView(deps, row.attachment, row.uploaderHandle, through.get(row.attachment.id) ?? null);
    return { status: 'ok', attachment, object };
  } catch {
    return { status: 'attachment_storage_unavailable' };
  }
}

export type RemoveAttachmentResult =
  | { status: 'removed'; attachment: { id: string; contentType: AttachmentType; sizeBytes: number } }
  | { status: 'attachments_disabled' | 'ticket_not_found' | 'attachment_not_found' };

export async function removeAttachment(
  deps: AttachmentDeps,
  input: { key: string; attachmentId: string; actor: TicketActor },
): Promise<RemoveAttachmentResult> {
  const { store, db } = deps;
  if (store === null) return { status: 'attachments_disabled' };
  const { actor } = input;
  const marked = await db.transaction(
    async (
      tx,
    ): Promise<{ status: 'ticket_not_found' | 'attachment_not_found' } | { status: 'marked'; row: AttachmentRow }> => {
      const ticket = await lockTicket(tx, input.key, deps.access);
      if (ticket === undefined) return { status: 'ticket_not_found' };
      const [row] = await tx
        .select()
        .from(ticketAttachments)
        .where(
          and(
            eq(ticketAttachments.id, input.attachmentId),
            eq(ticketAttachments.ticketId, ticket.id),
            eq(ticketAttachments.state, 'ready'),
          ),
        )
        .limit(1)
        .for('update');
      if (row === undefined) return { status: 'attachment_not_found' };
      const now = deps.clock.nowDate();
      const [deleting] = await tx
        .update(ticketAttachments)
        .set({
          state: 'deleting',
          fileName: null,
          nextAttemptAt: leaseEnd(deps),
          updatedAt: now,
          updatedBy: actorLabel(actor),
        })
        .where(eq(ticketAttachments.id, row.id))
        .returning();
      if (deleting === undefined) throw new Error('a locked attachment row vanished while it was being removed');
      await tx.insert(ticketHistory).values(
        buildTicketHistoryRow(deps, {
          ticketId: ticket.id,
          actor,
          change: {
            field: ATTACHMENT_REMOVED_FIELD,
            from: { id: row.id, contentType: row.contentType, sizeBytes: row.sizeBytes },
            to: null,
          },
          now,
        }),
      );
      await tx
        .update(tickets)
        .set({ updatedAt: now, updatedBy: actorLabel(actor) })
        .where(eq(tickets.id, ticket.id));
      return { status: 'marked', row: deleting };
    },
  );
  if (marked.status !== 'marked') return { status: marked.status };
  await settle(deps, store, marked.row);
  return {
    status: 'removed',
    attachment: {
      id: marked.row.id,
      contentType: contentTypeOf(marked.row.contentType),
      sizeBytes: marked.row.sizeBytes,
    },
  };
}

export type SweepOutcome = { abandoned: string[]; deleted: string[]; failed: string[] };

export type SweepOptions = {
  abandonedAfterMs: number;
  limit: number;
  ignoreSchedule?: boolean;
  exclude?: readonly string[];
};

const CLAIMED_STATES = ['deleting', 'sweeping'] as const;

const owedObjects = or(
  inArray(ticketAttachments.state, CLAIMED_STATES),
  and(eq(ticketAttachments.state, 'failed'), isNotNull(ticketAttachments.nextAttemptAt)),
);

export async function sweepAttachments(
  deps: Pick<AttachmentDeps, 'db' | 'clock' | 'store' | 'access'>,
  options: SweepOptions,
): Promise<SweepOutcome> {
  const outcome: SweepOutcome = { abandoned: [], deleted: [], failed: [] };
  const { store, db, clock } = deps;
  if (store === null) return outcome;
  const now = clock.nowDate();
  const abandonedBefore = clock.toDate(clock.now().subtract({ milliseconds: options.abandonedAfterMs }));
  const claimedAndDue =
    options.ignoreSchedule === true
      ? owedObjects
      : and(owedObjects, or(isNull(ticketAttachments.nextAttemptAt), lte(ticketAttachments.nextAttemptAt, now)));
  const due = and(
    or(and(eq(ticketAttachments.state, 'uploading'), lt(ticketAttachments.createdAt, abandonedBefore)), claimedAndDue),
    ofVisibleTicket(db, deps.access, ticketAttachments.ticketId),
  );
  const excluded = options.exclude ?? [];
  const dueSince = sql`case when ${ticketAttachments.state} = 'uploading' then ${ticketAttachments.createdAt} + ${options.abandonedAfterMs}::bigint * interval '1 millisecond' else coalesce(${ticketAttachments.nextAttemptAt}, ${ticketAttachments.updatedAt}, ${ticketAttachments.createdAt}) end`;
  const candidates = await db
    .select({ id: ticketAttachments.id })
    .from(ticketAttachments)
    .where(excluded.length === 0 ? due : and(due, notInArray(ticketAttachments.id, [...excluded])))
    .orderBy(asc(dueSince), asc(ticketAttachments.createdAt), asc(ticketAttachments.id))
    .limit(options.limit);
  for (const candidate of candidates) {
    try {
      const claimed = await db.transaction(async (tx): Promise<AttachmentRow | null> => {
        const [row] = await tx
          .select()
          .from(ticketAttachments)
          .where(and(eq(ticketAttachments.id, candidate.id), due))
          .limit(1)
          .for('update', { skipLocked: true });
        if (row === undefined) return null;
        const [taken] = await tx
          .update(ticketAttachments)
          .set({
            state: row.state === 'uploading' ? 'sweeping' : row.state,
            nextAttemptAt: leaseEnd(deps),
            updatedAt: now,
            updatedBy: actorLabel(SYSTEM_JOB_ACTOR),
          })
          .where(eq(ticketAttachments.id, row.id))
          .returning();
        return taken ?? null;
      });
      if (claimed === null) continue;
      const settled = await settle(deps, store, claimed);
      if (settled === 'retry') outcome.failed.push(claimed.id);
      else if (settled === 'done')
        (claimed.state === 'deleting' ? outcome.deleted : outcome.abandoned).push(claimed.id);
    } catch {
      outcome.failed.push(candidate.id);
    }
  }
  return outcome;
}

export async function readAttachmentBytes(object: AttachmentObject, maxBytes: number): Promise<Uint8Array | null> {
  if (object.size > maxBytes) {
    await object.stream.cancel();
    return null;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = object.stream.getReader();
  try {
    for (;;) {
      const read = await reader.read();
      if (read.done) break;
      total += read.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(read.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export type BufferGate = {
  run<T>(work: () => Promise<T>): Promise<{ status: 'ran'; value: T } | { status: 'busy' }>;
  acquire(): (() => void) | null;
};

export function createBufferGate(limit: number): BufferGate {
  let active = 0;
  const acquire = (): (() => void) | null => {
    if (active >= limit) return null;
    active += 1;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      active -= 1;
    };
  };
  return {
    acquire,
    async run(work) {
      const release = acquire();
      if (release === null) return { status: 'busy' };
      try {
        return { status: 'ran', value: await work() };
      } finally {
        release();
      }
    },
  };
}

export function attachmentRefusalDetails(code: string, limits: AttachmentLimits): Record<string, unknown> {
  switch (code) {
    case 'payload_too_large':
      return { maxBytes: limits.maxBytes };
    case 'attachment_limit_reached':
      return { perTicket: limits.perTicket };
    case 'attachment_type_refused':
      return { accepted: [...ATTACHMENT_TYPES] };
    default:
      return {};
  }
}

export const ATTACHMENT_BUFFER_SLOTS = 4;

export type AttachmentSurface = { deps: AttachmentPorts; gate: BufferGate };
