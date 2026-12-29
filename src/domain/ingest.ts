import { setImmediate as nextTurn } from 'node:timers/promises';
import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { errorEventKindEnum, fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { type IgnoreRuleField, ignoreRules } from '@desk/database/schemas/ignore-rules.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { type WorkflowCategory, workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { readsService } from '@desk/domain/error-sources.ts';
import { createIgnoreTally, type Ignored, type IgnoreTally } from '@desk/domain/ignore-tally.ts';
import { ingestSummary } from '@desk/domain/ingest-summary.ts';
import {
  claimNewTicket,
  NewTicketLimitReached,
  rememberNewTicket,
  reportTicketLimit,
} from '@desk/domain/new-ticket-limit.ts';
import { notifyFromDesk } from '@desk/domain/notifications.ts';
import { privacyOfTicket } from '@desk/domain/privacy.ts';
import { type ProjectAccess, visibleRecords } from '@desk/domain/project-access.ts';
import { judgeRelease } from '@desk/domain/release-regression.ts';
import { inRetriedTransaction } from '@desk/domain/retried-transaction.ts';
import {
  findSameFailure,
  homeOf,
  lockService,
  lockTicketsInReach,
  lockTrace,
  recordAnotherView,
  reportsOfTrace,
  takeOver,
} from '@desk/domain/same-failure.ts';
import {
  openSource,
  PAYLOAD_PROFILES,
  type PayloadProfile,
  type SourceKind,
  streamNameInput,
} from '@desk/domain/source-kinds.ts';
import {
  STRUCTURED_MAX_OPERATION,
  type StructuredErrorEvent,
  structuredKeyParts,
} from '@desk/domain/structured-wire.ts';
import {
  actorLabel,
  type BufferedTicketEvents,
  bufferTicketEvents,
  type DbExecutor,
  type DeskTx,
  SYSTEM_JOB_ACTOR,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import { recordReleaseRegression, supersedeFixes } from '@desk/domain/ticket-fixes.ts';
import { frameLine } from '@desk/domain/ticket-headline.ts';
import { addComment, createTicket, markRegression, moveTicket, updateFields } from '@desk/domain/tickets.ts';
import { lockWorkflowShared } from '@desk/domain/workflow.ts';
import { allowStructured, allowValue, type StructuredField } from '@desk/utilities/allowlist-formats.ts';
import type { FingerprintParts, FingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { globMatcher, type TextMatcher } from '@desk/utilities/glob.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import type { CauseIssue, PrivacyProfile, ProfileRules, RedactedFrame, RedactUtility } from '@desk/utilities/redact.ts';
import type { Slots } from '@desk/utilities/slots.ts';
import { sliceText, textDigest } from '@desk/utilities/storable-text.ts';
import { and, eq, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';

export const MAX_INGEST_BATCH = 500;
export const MAX_STORED_MESSAGE = 2_000;
export const MAX_SAMPLE_TRACE_IDS = 10;
export const MAX_SPAN_LINKS = 128;
export const INGEST_CONNECTIONS = 6;
const MAX_TITLE = 90;
const MAX_EXCERPT = 2_000;
const MAX_OPERATION = 300;
const MAX_ENVIRONMENTS = 50;
const MAX_WARNED_ENVIRONMENTS = 500;

const TOKEN = /^[\w.:/-]{1,120}$/;
const UNKNOWN_SERVICE = 'unknown';
const ERROR_CODE = /^[A-Za-z0-9][\w.:-]{0,119}$/;
const EXCEPTION_TYPE = /^[\w$.:<>-]{1,200}$/;
const HEX_ID = /^[0-9a-fA-F]{8,32}$/;

const FrameSchema = z.object({
  file: z.string().nonempty().max(300),
  line: z.number().int().nonnegative().nullish(),
  function: z.string().max(200).nullish(),
  foreign: z.boolean().nullish(),
});

export const ErrorEventSchema = z.object({
  source: streamNameInput,
  kind: z.enum(errorEventKindEnum.enumValues),
  naturalKey: z.string().nonempty().max(512),
  rawDigest: z.string().regex(/^[0-9a-f]{64}$/),
  occurredAt: z.iso.datetime({ offset: true }),
  service: z.string().regex(TOKEN),
  serviceVersion: z.string().max(120).nullish(),
  environment: z.string().max(120).nullish(),
  level: z.string().max(40).nullish(),
  operation: z.string().max(300).nullish(),
  errorCode: z.string().max(120).nullish(),
  exceptionType: z.string().max(200).nullish(),
  failureKind: z.string().max(120).nullish(),
  setupStep: z.string().max(120).nullish(),
  message: z.string().max(16_000),
  exceptionMessage: z.string().max(16_000).nullish(),
  exceptionCause: z.string().max(32_000).nullish(),
  stacktrace: z.string().max(32_000).nullish(),
  frames: z.array(FrameSchema).max(20).nullish(),
  traceId: z.string().nonempty().max(64).nullish(),
  spanId: z.string().nonempty().max(64).nullish(),
  coveredSpanIds: z.array(z.string().nonempty().max(64)).max(MAX_SPAN_LINKS).nullish(),
  ancestorSpanIds: z.array(z.string().nonempty().max(64)).max(MAX_SPAN_LINKS).nullish(),
  fingerprint: z.string().max(128).nullish(),
});

export type ErrorEvent = z.infer<typeof ErrorEventSchema>;

const FINGERPRINT_HASH = /^[0-9a-f]{64}$/;
const absent = z.null().nullish();

function strict(field: StructuredField) {
  return (value: string | null | undefined): boolean => value == null || allowStructured(field, value) !== null;
}

export const StructuredEventSchema = ErrorEventSchema.extend({
  naturalKey: z.string().regex(FINGERPRINT_HASH),
  serviceVersion: z.string().max(120).nullish().refine(strict('serviceVersion')),
  level: z.string().max(40).nullish().refine(strict('level')),
  operation: z.string().max(STRUCTURED_MAX_OPERATION).nullish().refine(strict('operation')),
  errorCode: z.string().max(120).nullish().refine(strict('errorCode')),
  exceptionType: z.string().max(200).nullish().refine(strict('exceptionType')),
  failureKind: z.string().max(120).nullish().refine(strict('failureKind')),
  setupStep: z.string().max(120).nullish().refine(strict('setupStep')),
  message: z.literal(''),
  exceptionMessage: absent,
  exceptionCause: absent,
  stacktrace: absent,
  traceId: z.string().nonempty().max(64).nullish().refine(strict('traceId')),
  spanId: z.string().nonempty().max(64).nullish().refine(strict('spanId')),
  coveredSpanIds: absent,
  ancestorSpanIds: absent,
  fingerprint: z.string().regex(FINGERPRINT_HASH),
});

export const IngestEnvelopeSchema = z.object({
  errorSourceKey: z.string().nonempty().max(64),
  payload: z.enum(PAYLOAD_PROFILES).nullish(),
  events: z.array(z.unknown()).max(MAX_INGEST_BATCH),
});

export type SanitizedErrorEvent = {
  source: ErrorEvent['source'];
  kind: ErrorEvent['kind'];
  naturalKey: string;
  rawDigest: string;
  occurredAt: string;
  service: string;
  serviceVersion: string | null;
  environment: string | null;
  level: string | null;
  operation: string | null;
  errorCode: string | null;
  exceptionType: string | null;
  failureKind: string | null;
  setupStep: string | null;
  message: string;
  exceptionMessage: null;
  exceptionCause: null;
  stacktrace: null;
  frames: RedactedFrame[];
  traceId: string | null;
  spanId: string | null;
  coveredSpanIds?: string[];
  ancestorSpanIds?: string[];
};

export type IssueView = { path: string[]; code: string };

export type SanitizeResult = { status: 'ok'; event: SanitizedErrorEvent } | { status: 'invalid'; issues: IssueView[] };

export type StructuredSanitizeResult =
  | { status: 'ok'; event: StructuredErrorEvent }
  | { status: 'invalid'; issues: IssueView[] };

type IncomingEvent =
  | { profile: 'redacted'; event: SanitizedErrorEvent; raw: unknown }
  | { profile: 'structured'; event: StructuredErrorEvent };

type IncomingResult = { status: 'ok'; incoming: IncomingEvent } | { status: 'invalid'; issues: IssueView[] };

export type IngestDeps = TicketDeps & {
  sourceKinds: readonly SourceKind[];
  redact: RedactUtility;
  fingerprint: FingerprintUtility;
  log?: LogUtility;
  warnedEnvironments?: Set<string>;
  limitNotices?: Map<string, number>;
  newTicketsPerHour?: number;
  ignoreTally?: IgnoreTally;
  slots?: Slots;
};

export type IngestItemStatus = 'accepted' | 'duplicate' | 'ignored' | 'rejected' | 'failed' | 'limited';
export type IngestRejection = { index: number; reason: 'invalid_event' | 'unstorable_event'; issues: IssueView[] };
export type TriageTrigger = 'new' | 'regression';
export type TriageRequest = { fingerprintId: string; ticketKey: string; trigger: TriageTrigger };

export type IngestSummary = {
  accepted: number;
  duplicates: number;
  ignored: number;
  failed: number;
  rejected: IngestRejection[];
  results: { index: number; status: IngestItemStatus }[];
  needsTriage: TriageRequest[];
  retryAfterSeconds?: number;
};

export type IngestResult =
  | ({ status: 'ok' } & IngestSummary)
  | { status: 'error_source_not_found' }
  | { status: 'error_source_disabled' }
  | { status: 'error_source_broken' }
  | { status: 'payload_mismatch' };

function tokenOrNull(rules: ProfileRules, value: string | null | undefined, pattern: RegExp): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return pattern.test(trimmed) && rules.isClean(trimmed) ? trimmed : null;
}

function hexOrNull(value: string | null | undefined): string | null {
  return value !== null && value !== undefined && HEX_ID.test(value) ? value.toLowerCase() : null;
}

function spanLinks<K extends 'coveredSpanIds' | 'ancestorSpanIds'>(
  field: K,
  values: readonly string[] | null | undefined,
): Partial<Record<K, string[]>> {
  const links: Partial<Record<K, string[]>> = {};
  const kept = (values ?? []).flatMap((value) => hexOrNull(value) ?? []);
  if (kept.length > 0) links[field] = kept;
  return links;
}

function describeIssues(issues: readonly CauseIssue[]): string {
  return issues
    .map((issue) => `${issue.code} at ${issue.path.length === 0 ? '<root>' : issue.path.join('.')}`)
    .join('; ');
}

function composeMessage(rules: ProfileRules, event: ErrorEvent): string {
  const message = event.message.trim();
  const exceptionMessage = event.exceptionMessage?.trim() ?? '';
  const causeIssues =
    event.exceptionCause === null || event.exceptionCause === undefined ? [] : rules.reduceCause(event.exceptionCause);
  const messageIssues =
    exceptionMessage.startsWith('[') || exceptionMessage.startsWith('{') ? rules.reduceCause(exceptionMessage) : [];
  const texts = [message];
  if (exceptionMessage !== '' && exceptionMessage !== message && messageIssues.length === 0)
    texts.push(exceptionMessage);
  const issues = [...messageIssues, ...causeIssues];
  if (issues.length > 0) texts.push(`cause: ${describeIssues(issues)}`);
  return sliceText(rules.redactText(texts.filter((text) => text !== '').join(' | ')), MAX_STORED_MESSAGE);
}

function sanitizeFrames(rules: ProfileRules, event: ErrorEvent): RedactedFrame[] {
  if (event.stacktrace !== null && event.stacktrace !== undefined) return rules.extractFrames(event.stacktrace);
  const frames = (event.frames ?? []).map((frame) => ({
    file: frame.file,
    line: frame.line ?? null,
    function: frame.function ?? null,
    ...(frame.foreign === true ? ({ foreign: true } as const) : {}),
  }));
  return rules.filterFrames(frames);
}

function issueViews(error: z.ZodError): IssueView[] {
  return error.issues.map((issue) => ({ path: issue.path.map(String), code: issue.code }));
}

function sanitizeFields(
  rules: ProfileRules,
  event: ErrorEvent,
  operationLimit: number,
): Omit<SanitizedErrorEvent, 'message'> {
  const operation =
    event.operation === null || event.operation === undefined ? '' : rules.redactText(event.operation).trim();
  return {
    source: event.source,
    kind: event.kind,
    naturalKey: event.naturalKey,
    rawDigest: event.rawDigest,
    occurredAt: event.occurredAt,
    service: tokenOrNull(rules, event.service, TOKEN) ?? UNKNOWN_SERVICE,
    serviceVersion: tokenOrNull(rules, event.serviceVersion, TOKEN),
    environment: tokenOrNull(rules, event.environment, TOKEN),
    level: tokenOrNull(rules, event.level, TOKEN)?.toLowerCase() ?? null,
    operation: operation === '' ? null : sliceText(operation, operationLimit),
    errorCode: tokenOrNull(rules, event.errorCode, ERROR_CODE),
    exceptionType: tokenOrNull(rules, event.exceptionType, EXCEPTION_TYPE),
    failureKind: tokenOrNull(rules, event.failureKind, ERROR_CODE),
    setupStep: tokenOrNull(rules, event.setupStep, ERROR_CODE),
    exceptionMessage: null,
    exceptionCause: null,
    stacktrace: null,
    frames: sanitizeFrames(rules, event),
    traceId: hexOrNull(event.traceId),
    spanId: hexOrNull(event.spanId),
    ...spanLinks('coveredSpanIds', event.coveredSpanIds),
    ...spanLinks('ancestorSpanIds', event.ancestorSpanIds),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function storableStrings(rules: ProfileRules, value: unknown): unknown {
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => [
      key,
      typeof field === 'string' && key !== 'naturalKey' ? rules.storableText(field) : field,
    ]),
  );
}

function storableEvent(rules: ProfileRules, raw: unknown): unknown {
  const event = storableStrings(rules, raw);
  if (!isRecord(event) || !Array.isArray(event.frames)) return event;
  return { ...event, frames: event.frames.map((frame) => storableStrings(rules, frame)) };
}

export function sanitizeErrorEvent(rules: ProfileRules, raw: unknown): SanitizeResult {
  const parsed = ErrorEventSchema.safeParse(storableEvent(rules, raw));
  if (!parsed.success) return { status: 'invalid', issues: issueViews(parsed.error) };
  const event = parsed.data;
  return {
    status: 'ok',
    event: {
      ...sanitizeFields(rules, event, MAX_OPERATION),
      message: composeMessage(rules, event),
    },
  };
}

export function strictestForm(redact: Pick<RedactUtility, 'strictest'>, raw: unknown): SanitizeResult {
  const once = sanitizeErrorEvent(redact.strictest, raw);
  return once.status === 'ok' ? sanitizeErrorEvent(redact.strictest, once.event) : once;
}

export type StructuredBinding = { environmentTag: string | null; services: readonly string[] };

const BoundFieldsSchema = z.object({ service: z.unknown(), environment: z.unknown() });

function bindingIssues(raw: unknown, binding: StructuredBinding): IssueView[] {
  const bound = BoundFieldsSchema.safeParse(raw);
  if (!bound.success) return [];
  const { service, environment } = bound.data;
  const issues: IssueView[] = [];
  if (typeof environment === 'string' && environment !== binding.environmentTag) {
    issues.push({ path: ['environment'], code: 'environment_mismatch' });
  }
  if (typeof service === 'string' && !readsService(binding.services, service)) {
    issues.push({ path: ['service'], code: 'service_not_allowed' });
  }
  return issues;
}

export function sanitizeStructuredEvent(
  deps: Pick<IngestDeps, 'redact'>,
  raw: unknown,
  binding: StructuredBinding,
): StructuredSanitizeResult {
  const parsed = StructuredEventSchema.safeParse(storableEvent(deps.redact.strictest, raw));
  const bound = bindingIssues(raw, binding);
  if (!parsed.success) return { status: 'invalid', issues: [...issueViews(parsed.error), ...bound] };
  if (bound.length > 0) return { status: 'invalid', issues: bound };
  const event = parsed.data;
  return {
    status: 'ok',
    event: {
      ...sanitizeFields(deps.redact.strictest, event, STRUCTURED_MAX_OPERATION),
      message: '',
      fingerprint: event.fingerprint,
    },
  };
}

function sanitizeIncoming(
  deps: Pick<IngestDeps, 'redact'>,
  rules: ProfileRules,
  profile: PayloadProfile,
  raw: unknown,
  binding: StructuredBinding,
): IncomingResult {
  if (profile === 'structured') {
    const result = sanitizeStructuredEvent(deps, raw, binding);
    return result.status === 'ok'
      ? { status: 'ok', incoming: { profile, event: result.event } }
      : { status: 'invalid', issues: result.issues };
  }
  const result = sanitizeErrorEvent(rules, raw);
  return result.status === 'ok'
    ? { status: 'ok', incoming: { profile, event: result.event, raw } }
    : { status: 'invalid', issues: result.issues };
}

export type ErrorSourceRow = {
  id: string;
  projectId: string;
  key: string;
  displayName: string;
  broken: boolean;
  payload: PayloadProfile | null;
  environmentTag: string | null;
  environmentByEvent: boolean;
  pushed: boolean;
  environment: string;
  services: string[];
  enabled: boolean;
  privacy: PrivacyProfile;
};
type CompiledRule = { id: string; field: IgnoreRuleField; matches: TextMatcher };

async function loadIgnoreRules(db: DbExecutor, projectId: string): Promise<CompiledRule[]> {
  const rows = await db
    .select({ id: ignoreRules.id, field: ignoreRules.field, pattern: ignoreRules.pattern })
    .from(ignoreRules)
    .where(
      and(
        eq(ignoreRules.enabled, true),
        isNull(ignoreRules.deletedAt),
        or(isNull(ignoreRules.projectId), eq(ignoreRules.projectId, projectId)),
      ),
    )
    .orderBy(ignoreRules.createdAt, ignoreRules.id);
  return rows.map((row) => ({ id: row.id, field: row.field, matches: globMatcher(row.pattern) }));
}

function eventEnvironment(errorSource: ErrorSourceRow, event: Pick<SanitizedErrorEvent, 'environment'>): string {
  return event.environment === null || event.environment === errorSource.environmentTag
    ? errorSource.environment
    : event.environment;
}

function ignoringRule(
  rules: readonly CompiledRule[],
  incoming: IncomingEvent,
  errorSource: ErrorSourceRow,
): CompiledRule | undefined {
  const { event } = incoming;
  const values: Record<IgnoreRuleField, string | null> = {
    service: event.service,
    operation: event.operation,
    message: incoming.profile === 'structured' ? null : incoming.event.message,
    environment: eventEnvironment(errorSource, event),
  };
  return rules.find((rule) => {
    const value = values[rule.field];
    return value !== null && rule.matches(value);
  });
}

function storedNaturalKey(
  errorSource: ErrorSourceRow,
  event: Pick<SanitizedErrorEvent, 'source' | 'naturalKey'>,
): string {
  return textDigest(`${errorSource.id}|${event.source}|${event.naturalKey}`);
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${sliceText(value, max - 1)}…`;
}

function systemTitle(
  parts: Pick<FingerprintParts, 'service' | 'operation' | 'codeOrType' | 'messageTemplate'>,
): string {
  const where = parts.operation ?? parts.service;
  const what = parts.codeOrType ?? (parts.messageTemplate === '' ? 'error' : parts.messageTemplate);
  return truncate(`${where}: ${what}`, MAX_TITLE);
}

function excerpt(event: Pick<SanitizedErrorEvent, 'message' | 'frames'>): string {
  const frames = event.frames.map(frameLine);
  return truncate((event.message === '' ? frames : [event.message, ...frames]).join('\n'), MAX_EXCERPT);
}

function fingerprintOf(deps: IngestDeps, incoming: IncomingEvent): { hash: string; parts: FingerprintParts } {
  switch (incoming.profile) {
    case 'structured':
      return { hash: incoming.event.fingerprint, parts: structuredKeyParts(incoming.event) };
    case 'redacted': {
      const strictest = strictestForm(deps.redact, incoming.raw);
      if (strictest.status !== 'ok') throw new Error('an accepted event has no strictest form');
      const parts = deps.fingerprint.keyParts(strictest.event);
      return { hash: deps.fingerprint.hash(parts), parts };
    }
    default:
      return incoming satisfies never;
  }
}

type StoreOutcome = { status: 'duplicate' } | { status: 'accepted'; triage: TriageRequest | null };

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'non-error thrown';
}

const DATA_ERROR_STATE = /^2[23][0-9A-Z]{3}$/;

function dataErrorState(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if ('code' in current && typeof current.code === 'string' && DATA_ERROR_STATE.test(current.code)) {
      return current.code;
    }
    current = current.cause;
  }
  return null;
}

function notStored(
  deps: IngestDeps,
  errorSourceKey: string,
  index: number,
  error: unknown,
): { status: 'failed' } | { status: 'unstorable' } {
  const code = dataErrorState(error);
  const where = { 'error.source': 'ingest.store', errorSourceKey, index } as const;
  if (code === null) {
    deps.log?.error('desk ingest could not store event', { ...where, 'exception.type': errorName(error) });
    return { status: 'failed' };
  }
  deps.log?.error('desk ingest rejected an event that can never be stored', { ...where, code });
  return { status: 'unstorable' };
}

type TicketLink = {
  id: string;
  key: string;
  environments: string[];
  closedAt: Date | null;
  deletedAt: Date | null;
  category: WorkflowCategory;
};

async function lockLinkedTicket(tx: DeskTx, fingerprintId: string): Promise<TicketLink | undefined> {
  const [row] = await tx
    .select({
      id: tickets.id,
      key: tickets.key,
      environments: tickets.environments,
      closedAt: tickets.closedAt,
      deletedAt: tickets.deletedAt,
      statusId: tickets.statusId,
    })
    .from(tickets)
    .where(eq(tickets.fingerprintId, fingerprintId))
    .limit(1)
    .for('no key update');
  if (row === undefined) return undefined;
  const { statusId, ...ticket } = row;
  const [status] = await tx
    .select({ category: workflowStatuses.category })
    .from(workflowStatuses)
    .where(eq(workflowStatuses.id, statusId));
  if (status === undefined) throw new Error('a ticket has no workflow status');
  return { ...ticket, category: status.category };
}

async function initialStatusKey(tx: DeskTx): Promise<string | null> {
  const [row] = await tx
    .select({ key: workflowStatuses.key })
    .from(workflowStatuses)
    .where(and(eq(workflowStatuses.isInitial, true), isNull(workflowStatuses.deletedAt)))
    .limit(1);
  return row?.key ?? null;
}

type EventContext = {
  deps: IngestDeps;
  nested: TicketDeps;
  tx: DeskTx;
  errorSource: ErrorSourceRow;
  event: SanitizedErrorEvent;
  parts: FingerprintParts;
  fingerprintId: string;
  environment: string;
  occurredAt: Date;
};

async function asToldOn(context: EventContext, ticket: TicketLink): Promise<EventContext> {
  const { deps, tx, errorSource } = context;
  if (deps.redact.strictest.isClean(errorSource.displayName)) return context;
  const rules = deps.redact.forProfile(await privacyOfTicket(tx, deps.access, { id: ticket.id }));
  return { ...context, errorSource: { ...errorSource, displayName: rules.redactText(errorSource.displayName) } };
}

async function openTicketFor(context: EventContext): Promise<TriageRequest | null> {
  const { deps, nested, tx, errorSource, event, parts, fingerprintId, environment } = context;
  const { clock, access, newTicketsPerHour } = deps;
  const limit = newTicketsPerHour === undefined ? {} : { newTicketsPerHour };
  await claimNewTicket({ tx, clock, access, ...limit }, errorSource.id);
  const created = await createTicket(nested, {
    source: 'error',
    actor: SYSTEM_JOB_ACTOR,
    project: { id: context.errorSource.projectId },
    fields: {
      title: systemTitle(parts),
      summary: ingestSummary({
        kind: event.kind,
        service: event.service,
        environment,
        pushed: errorSource.pushed,
      }),
      environments: [environment],
      evidence: {
        excerpt: excerpt(event),
        errorCode: event.errorCode,
        exceptionType: event.exceptionType,
        traceIds: event.traceId === null ? [] : [event.traceId],
      },
      fingerprintId,
    },
  });
  if (created.status !== 'created') return null;
  await rememberNewTicket({ tx, clock: deps.clock }, { fingerprintId, errorSourceId: errorSource.id });
  return { fingerprintId, ticketKey: created.ticket.key, trigger: 'new' };
}

function withEnvironment(environments: readonly string[], environment: string): string[] | null {
  const full = environments.length >= MAX_ENVIRONMENTS;
  return full || environments.includes(environment) ? null : [...environments, environment];
}

async function reopenRegression(
  context: EventContext,
  ticket: TicketLink,
  comment: string,
): Promise<TriageRequest | null> {
  const { nested, tx, environment, fingerprintId } = context;
  const target = await initialStatusKey(tx);
  if (target === null) return null;
  const moved = await moveTicket(nested, {
    key: ticket.key,
    to: target,
    force: true,
    comment,
    actor: SYSTEM_JOB_ACTOR,
  });
  if (moved.status !== 'moved') return null;
  const environments = withEnvironment(ticket.environments, environment);
  if (environments !== null) {
    await updateFields(nested, { key: ticket.key, patch: { environments }, actor: SYSTEM_JOB_ACTOR });
  }
  await markRegression(nested, { key: ticket.key, actor: SYSTEM_JOB_ACTOR });
  await notifyFromDesk(
    { db: tx, clock: nested.clock, ids: nested.ids },
    { ticketId: ticket.id, outcome: { kind: 'reopened' }, now: nested.clock.nowDate() },
  );
  return { fingerprintId, ticketKey: ticket.key, trigger: 'regression' };
}

function closedRegressionComment({ errorSource, environment }: EventContext): string {
  return `The error came back in ${environment}, from ${errorSource.displayName}.`;
}

function versionRegressionComment(context: EventContext, found: { version: string; prNumber: number }): string {
  return `${closedRegressionComment(context)} Version ${found.version} has fix #${found.prNumber}.`;
}

async function noteNewEnvironment(context: EventContext, ticket: TicketLink): Promise<void> {
  const { nested, errorSource, environment } = context;
  const environments = withEnvironment(ticket.environments, environment);
  if (environments === null) return;
  await updateFields(nested, { key: ticket.key, patch: { environments }, actor: SYSTEM_JOB_ACTOR });
  await addComment(nested, {
    key: ticket.key,
    kind: 'comment',
    body: `Seen in ${environment} for the first time, from ${errorSource.displayName}.`,
    actor: SYSTEM_JOB_ACTOR,
  });
}

async function regress(
  context: EventContext,
  ticket: TicketLink,
  input: { comment: string; supersede: boolean; release: { version: string; prNumber: number } | null },
): Promise<TriageRequest | null> {
  const request = await reopenRegression(context, ticket, input.comment);
  if (request === null) return null;
  if (input.supersede) {
    await supersedeFixes(context.nested, { ticketId: ticket.id, actor: SYSTEM_JOB_ACTOR, reason: 'regression' });
  }
  if (input.release !== null) {
    await recordReleaseRegression(context.nested, {
      ticketId: ticket.id,
      environment: context.environment,
      serviceVersion: context.event.serviceVersion,
      fixVersion: input.release.version,
      prNumber: input.release.prNumber,
      actor: SYSTEM_JOB_ACTOR,
    });
  }
  return request;
}

async function recordOccurrence(context: EventContext, ticket: TicketLink): Promise<null> {
  await noteNewEnvironment(context, ticket);
  return null;
}

function warnUnmappedEnvironment(context: EventContext): void {
  const { deps, errorSource, environment } = context;
  const { log, warnedEnvironments } = deps;
  const seen = `${errorSource.projectId}:${environment}`;
  if (log === undefined || warnedEnvironments === undefined || warnedEnvironments.has(seen)) return;
  if (warnedEnvironments.size >= MAX_WARNED_ENVIRONMENTS) return;
  warnedEnvironments.add(seen);
  const allowed = allowValue('environment', environment);
  log.warn(
    'desk ingest saw an environment that is no enabled release environment of its project; its errors have no release lifecycle',
    allowed === null ? { code: 'environment_not_allowlisted' } : { environment: allowed },
  );
}

async function applyWithoutLifecycle(context: EventContext, ticket: TicketLink): Promise<TriageRequest | null> {
  if (ticket.category !== 'done') return recordOccurrence(context, ticket);
  if (ticket.closedAt !== null && context.occurredAt.getTime() <= ticket.closedAt.getTime()) return null;
  return regress(context, ticket, {
    comment: closedRegressionComment(context),
    supersede: false,
    release: null,
  });
}

async function applyToTicket(context: EventContext, muted: boolean): Promise<TriageRequest | null> {
  if (muted) return null;
  await lockWorkflowShared(context.tx);
  const ticket = await lockLinkedTicket(context.tx, context.fingerprintId);
  if (ticket === undefined) return openTicketFor(context);
  if (ticket.deletedAt !== null) return null;
  const told = await asToldOn(context, ticket);
  const judgement = await judgeRelease(
    { db: context.tx, clock: context.deps.clock, access: context.deps.access },
    {
      ticketId: ticket.id,
      projectId: context.errorSource.projectId,
      environment: context.environment,
      occurredAt: context.occurredAt,
    },
  );
  switch (judgement.kind) {
    case 'regression':
      return regress(told, ticket, {
        comment: versionRegressionComment(told, judgement),
        supersede: true,
        release: { version: judgement.version, prNumber: judgement.prNumber },
      });
    case 'occurrence':
      if (judgement.reason !== 'unmapped_environment') return recordOccurrence(told, ticket);
      warnUnmappedEnvironment(context);
      return applyWithoutLifecycle(told, ticket);
    case 'not_applicable':
      return applyWithoutLifecycle(told, ticket);
    default:
      return judgement satisfies never;
  }
}

async function storeInTx(
  tx: DeskTx,
  deps: IngestDeps,
  errorSource: ErrorSourceRow,
  incoming: IncomingEvent,
  buffer: BufferedTicketEvents,
): Promise<StoreOutcome> {
  const { event } = incoming;
  const now = deps.clock.nowDate();
  const actor = actorLabel(SYSTEM_JOB_ACTOR);
  const occurredAt = deps.clock.toDate(deps.clock.parseIso(event.occurredAt));
  const stored = eventEnvironment(errorSource, event);
  const environment = errorSource.environmentByEvent ? stored : errorSource.environment;
  const { projectId } = errorSource;
  const { traceId, service } = event;
  const { hash, parts } = fingerprintOf(deps, incoming);
  const eventId = deps.ids.generate();
  if (traceId !== null) await lockTrace(tx, projectId, traceId);
  const reports =
    traceId === null ? [] : await reportsOfTrace(tx, deps.clock, { projectId, traceId, service, occurredAt, eventId });
  const alone = reports.length > 0;
  await lockService(tx, { projectId, service, alone });
  if (alone) {
    await lockWorkflowShared(tx);
    await lockTicketsInReach(tx, { projectId, hash, reports });
  }
  const [inserted] = await tx
    .insert(errorEvents)
    .values({
      id: eventId,
      errorSourceId: errorSource.id,
      source: event.source,
      naturalKey: storedNaturalKey(errorSource, event),
      occurredAt,
      service: event.service,
      serviceVersion: event.serviceVersion,
      environment: stored,
      level: event.level,
      kind: event.kind,
      operation: event.operation,
      errorCode: event.errorCode,
      exceptionType: event.exceptionType,
      failureKind: event.failureKind,
      setupStep: event.setupStep,
      messageRedacted: event.message,
      frames: event.frames,
      traceId: event.traceId,
      spanId: event.spanId,
      coveredSpanIds: event.coveredSpanIds ?? [],
      ancestorSpanIds: event.ancestorSpanIds ?? [],
      rawDigest: event.rawDigest,
      createdAt: now,
      createdBy: actor,
    })
    .onConflictDoNothing({ target: errorEvents.naturalKey })
    .returning({ id: errorEvents.id });
  if (inserted === undefined) return { status: 'duplicate' };

  const nested: TicketDeps = { db: tx, clock: deps.clock, ids: deps.ids, events: buffer, access: deps.access };
  const seen = traceId === null ? null : findSameFailure(event, reports, deps.fingerprint.normalizeMessage);
  const filed =
    seen === null || traceId === null
      ? null
      : await recordAnotherView(nested, tx, {
          projectId,
          traceId,
          eventId: inserted.id,
          hash,
          parts,
          report: event,
          earlier: seen,
          excerpt,
          title: systemTitle,
        });
  if (filed?.status === 'joined') return { status: 'accepted', triage: null };
  const home = await homeOf(tx, projectId, { hash, parts }, event);
  const backfillsTemplate = home.hash === hash && incoming.profile === 'redacted' && parts.messageTemplate !== '';
  const [fingerprint] = await tx
    .insert(fingerprints)
    .values({
      id: deps.ids.generate(),
      projectId,
      hash: home.hash,
      keyParts: parts,
      errorCode: event.errorCode,
      exceptionType: event.exceptionType,
      firstSeenAt: occurredAt,
      lastSeenAt: occurredAt,
      count: 1,
      environments: [environment],
      sampleTraceIds: event.traceId === null ? [] : [event.traceId],
      createdAt: now,
      createdBy: actor,
    })
    .onConflictDoUpdate({
      target: [fingerprints.projectId, fingerprints.hash],
      set: {
        count: sql`${fingerprints.count} + 1`,
        errorCode: sql`coalesce(${fingerprints.errorCode}, excluded.error_code)`,
        exceptionType: sql`coalesce(${fingerprints.exceptionType}, excluded.exception_type)`,
        firstSeenAt: sql`least(${fingerprints.firstSeenAt}, excluded.first_seen_at)`,
        lastSeenAt: sql`greatest(${fingerprints.lastSeenAt}, excluded.last_seen_at)`,
        environments: sql`case when cardinality(${fingerprints.environments}) >= ${MAX_ENVIRONMENTS} then ${fingerprints.environments} else (select coalesce(array_agg(distinct env order by env), '{}'::text[]) from unnest(${fingerprints.environments} || excluded.environments) as env) end`,
        sampleTraceIds: sql`case when cardinality(excluded.sample_trace_ids) = 0 or ${fingerprints.sampleTraceIds} @> excluded.sample_trace_ids or cardinality(${fingerprints.sampleTraceIds}) >= ${MAX_SAMPLE_TRACE_IDS} then ${fingerprints.sampleTraceIds} else ${fingerprints.sampleTraceIds} || excluded.sample_trace_ids end`,
        ...(backfillsTemplate
          ? {
              keyParts: sql`case when ${fingerprints.keyParts}->>'messageTemplate' = '' then excluded.key_parts else ${fingerprints.keyParts} end`,
            }
          : {}),
        updatedAt: now,
        updatedBy: actor,
      },
    })
    .returning({ id: fingerprints.id, muted: fingerprints.muted, count: fingerprints.count });
  if (fingerprint === undefined) throw new Error('fingerprint upsert returned no row');
  await tx
    .update(errorEvents)
    .set({ fingerprintId: fingerprint.id, reportHash: hash })
    .where(eq(errorEvents.id, inserted.id));

  const triage = await applyToTicket(
    {
      deps,
      nested,
      tx,
      errorSource,
      event,
      parts,
      fingerprintId: fingerprint.id,
      environment,
      occurredAt,
    },
    fingerprint.muted,
  );
  if (filed !== null && filed.stray !== null) {
    await takeOver(nested, tx, { projectId, into: fingerprint.id, stray: filed.stray, report: event, excerpt });
  }
  return { status: 'accepted', triage };
}

async function storeEvent(
  deps: IngestDeps,
  errorSource: ErrorSourceRow,
  incoming: IncomingEvent,
): Promise<{ stored: StoreOutcome; events: BufferedTicketEvents }> {
  return inRetriedTransaction(
    deps.db,
    async (tx) => {
      const events = bufferTicketEvents();
      return { stored: await storeInTx(tx, deps, errorSource, incoming, events), events };
    },
    deps.log,
  );
}

export async function findIngestErrorSource(
  db: DbExecutor,
  access: ProjectAccess,
  errorSourceKey: string,
  kinds: readonly SourceKind[],
): Promise<ErrorSourceRow | undefined> {
  const [found] = await db
    .select({
      id: errorSources.id,
      projectId: errorSources.projectId,
      key: errorSources.key,
      displayName: errorSources.displayName,
      kind: errorSources.kind,
      settings: errorSources.settings,
      environment: errorSources.environment,
      services: errorSources.services,
      enabled: errorSources.enabled,
      privacy: projects.privacy,
    })
    .from(errorSources)
    .innerJoin(projects, eq(projects.id, errorSources.projectId))
    .where(and(eq(errorSources.key, errorSourceKey), isNull(errorSources.deletedAt), visibleRecords(access)))
    .limit(1);
  if (found === undefined) return undefined;
  const { kind, settings, ...row } = found;
  const opened = openSource(kinds, { kind, settings });
  const traits = kinds.find((candidate) => candidate.kind === kind);
  const environmentByEvent = traits?.environmentByEvent ?? false;
  const pushed = traits?.sourceTokens === true && traits.protocol === 'http';
  return opened.status === 'ok'
    ? {
        ...row,
        environmentByEvent,
        pushed,
        broken: false,
        payload: opened.source.payload,
        environmentTag: opened.source.environmentTag,
      }
    : { ...row, environmentByEvent, pushed, broken: true, payload: null, environmentTag: null };
}

export async function ingestEvents(
  deps: IngestDeps,
  input: { errorSourceKey: string; events: readonly unknown[]; payload?: PayloadProfile | null },
): Promise<IngestResult> {
  const errorSource = await findIngestErrorSource(deps.db, deps.access, input.errorSourceKey, deps.sourceKinds);
  if (errorSource === undefined) return { status: 'error_source_not_found' };
  if (!errorSource.enabled) return { status: 'error_source_disabled' };
  if (errorSource.broken) return { status: 'error_source_broken' };
  if (errorSource.payload !== null && (input.payload ?? 'redacted') !== errorSource.payload) {
    return { status: 'payload_mismatch' };
  }
  const profile = errorSource.payload ?? 'redacted';
  const binding: StructuredBinding = { environmentTag: errorSource.environmentTag, services: errorSource.services };
  const ignoreList = await loadIgnoreRules(deps.db, errorSource.projectId);
  const dropped = new Map<string, number>();
  const rules = deps.redact.forProfile(errorSource.privacy);
  const slots: Slots = deps.slots ?? ((work) => work());
  const summary: IngestSummary = {
    accepted: 0,
    duplicates: 0,
    ignored: 0,
    failed: 0,
    rejected: [],
    results: [],
    needsTriage: [],
  };
  for (const [index, raw] of input.events.entries()) {
    if (index > 0) await nextTurn();
    const sanitized = sanitizeIncoming(deps, rules, profile, raw, binding);
    if (sanitized.status === 'invalid') {
      summary.rejected.push({ index, reason: 'invalid_event', issues: sanitized.issues });
      summary.results.push({ index, status: 'rejected' });
      continue;
    }
    const ignoredBy = ignoringRule(ignoreList, sanitized.incoming, errorSource);
    if (ignoredBy !== undefined) {
      dropped.set(ignoredBy.id, (dropped.get(ignoredBy.id) ?? 0) + 1);
      summary.ignored += 1;
      summary.results.push({ index, status: 'ignored' });
      continue;
    }
    const run = await slots(() => storeEvent(deps, errorSource, sanitized.incoming)).catch((error: unknown) => {
      if (error instanceof NewTicketLimitReached) return error;
      return notStored(deps, errorSource.key, index, error);
    });
    const outcome = run instanceof NewTicketLimitReached || !('stored' in run) ? run : run.stored;
    if (outcome instanceof NewTicketLimitReached) {
      reportTicketLimit(deps, errorSource);
      summary.retryAfterSeconds = outcome.retryAfterSeconds;
      summary.results.push({ index, status: 'limited' });
      continue;
    }
    if (outcome.status === 'unstorable') {
      const issues = [{ path: ['event'], code: 'cannot_be_stored' }];
      summary.rejected.push({ index, reason: 'unstorable_event', issues });
      summary.results.push({ index, status: 'rejected' });
      continue;
    }
    if (outcome.status === 'failed') {
      summary.failed += 1;
      summary.results.push({ index, status: 'failed' });
      continue;
    }
    if ('events' in run) await run.events.flushTo(deps.events);
    if (outcome.status === 'duplicate') {
      summary.duplicates += 1;
      summary.results.push({ index, status: 'duplicate' });
      continue;
    }
    summary.accepted += 1;
    summary.results.push({ index, status: 'accepted' });
    if (outcome.triage !== null) summary.needsTriage.push(outcome.triage);
  }
  if (summary.ignored > 0) {
    const source = { id: errorSource.id, count: summary.ignored, reason: 'ignore_rule' as const };
    await countIgnored(deps, { rules: dropped, source });
  }
  return { status: 'ok', ...summary };
}

export async function countIgnored(
  deps: Pick<IngestDeps, 'db' | 'clock' | 'ignoreTally' | 'log'>,
  ignored: Ignored,
): Promise<void> {
  const tally = deps.ignoreTally ?? createIgnoreTally(0);
  try {
    await tally.add(deps.db, ignored, deps.clock.nowDate());
  } catch (error) {
    deps.log?.error('desk ingest could not count what it ignored', {
      'error.source': 'ingest.store',
      'exception.type': errorName(error),
    });
  }
}
