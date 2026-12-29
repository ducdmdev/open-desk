import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { type FingerprintKeyParts, fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { triageRuns } from '@desk/database/schemas/triage-runs.ts';
import {
  type WorkflowCategory,
  type WorkflowLifecycleRole,
  workflowStatuses,
} from '@desk/database/schemas/workflow-statuses.ts';
import { type ProjectAccess, visibleRecords, visibleTickets } from '@desk/domain/project-access.ts';
import { MAX_PROJECTS } from '@desk/domain/projects.ts';
import { openSource, type SourceKind } from '@desk/domain/source-kinds.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import {
  canonicalTicketKey,
  TICKET_KEY_ANY_CASE_BODY,
  TICKET_KEY_PATTERN,
  ticketKeyCondition,
  upperCaseTicketKey,
} from '@desk/domain/ticket-key.ts';
import { type TextSearch, textSearch } from '@desk/domain/ticket-search.ts';
import { isResolved, RESOLVED_LIFECYCLE_ROLES } from '@desk/domain/workflow.ts';
import { allowErrorCode, allowValue, factTitle } from '@desk/utilities/allowlist-formats.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { type PrivacyProfile, redactRules } from '@desk/utilities/redact.ts';
import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, max, not, or, type SQL, sql } from 'drizzle-orm';

export const FINGERPRINT_REF_PATTERN = /^ed-[0-9a-f]{16}$/;
export const ERROR_REF_PATTERN = new RegExp(`^(?:${TICKET_KEY_ANY_CASE_BODY}|ed-[0-9a-f]{16})$`);
export const MAX_ERROR_PAGE = 100;
export const MAX_OCCURRENCE_PAGE = 100;
const MAX_EVIDENCE_TRACE_IDS = 20;

export type ErrorReadDeps = { db: DbExecutor; clock: DateUtility; access: ProjectAccess };
export type ErrorSourceReadDeps = ErrorReadDeps & { sourceKinds: readonly SourceKind[] };
export type ErrorState = 'open' | 'closed';
export type ErrorRef = { ticketId: string; ticketKey: string; fingerprintId: string };

export type RefMiss = { kind: 'not_found' } | { kind: 'ambiguous'; keys: string[] };
export type RefLookup<T> = { kind: 'found'; value: T } | RefMiss;

const NOT_FOUND: RefMiss = { kind: 'not_found' };

export function onlyMatch<T>(rows: readonly T[], keyOf: (row: T) => string): RefLookup<T> {
  const [first] = rows;
  if (first === undefined) return NOT_FOUND;
  return rows.length === 1 ? { kind: 'found', value: first } : { kind: 'ambiguous', keys: rows.map(keyOf) };
}

export type ErrorFacts = {
  service: string | null;
  kind: FingerprintKeyParts['kind'];
  operation: string | null;
  errorCode: string | null;
  exceptionType: string | null;
};

export type EnvironmentSeen = { name: string; lastSeenAt: string | null };

export type ErrorRow = {
  key: string;
  project: string;
  fingerprintRef: string;
  title: string;
  facts: ErrorFacts;
  environments: string[];
  environmentLastSeen: EnvironmentSeen[];
  count: number;
  firstSeen: string;
  lastSeen: string;
  state: ErrorState;
  muted: boolean;
};

export type ErrorSearch = {
  project?: string;
  environment?: string;
  service?: string;
  state: ErrorState | 'all';
  text?: string;
  githubVisible?: boolean;
  since?: Date;
  limit: number;
};

const REF = sql`'ed-' || left(${fingerprints.hash}, 16)`;

function resolvedStatus(): SQL {
  return sql`(${eq(workflowStatuses.category, 'done')} or ${and(
    isNotNull(workflowStatuses.lifecycleRole),
    inArray(workflowStatuses.lifecycleRole, [...RESOLVED_LIFECYCLE_ROLES]),
  )})`;
}

export function fingerprintRef(hash: string): string {
  return `ed-${hash.slice(0, 16)}`;
}

function storedFacts(row: RawRow): ErrorFacts {
  const { keyParts: parts, evidence } = row;
  return {
    service: parts.service,
    kind: parts.kind,
    operation: parts.operation,
    errorCode: evidence?.errorCode ?? row.errorCode,
    exceptionType: evidence?.exceptionType ?? row.exceptionType,
  };
}

function knownFacts(stored: ErrorFacts): ErrorFacts {
  return {
    service: allowValue('service', stored.service),
    kind: stored.kind,
    operation: allowValue('operation', stored.operation),
    errorCode: allowErrorCode(stored.service, stored.errorCode),
    exceptionType: allowValue('exceptionType', stored.exceptionType),
  };
}

function described(row: RawRow): Pick<ErrorRow, 'title' | 'facts'> {
  const stored = storedFacts(row);
  if (redactRules.forProfile(row.privacy).namesAsStored) return { title: row.title, facts: stored };
  const facts = knownFacts(stored);
  return { title: factTitle({ ...facts, service: facts.service ?? 'unknown-service' }), facts };
}

type SourceRow = { kind: string; settings: unknown };

function traceLink(deps: ErrorSourceReadDeps, source: SourceRow | undefined, traceId: string): string | null {
  if (source === undefined) return null;
  const opened = openSource(deps.sourceKinds, source);
  const base = opened.status === 'ok' ? opened.source.traceViewerUrl : null;
  return base === null ? null : `${base.replace(/\/+$/, '')}/trace/${encodeURIComponent(traceId)}`;
}

const rowColumns = {
  ticketId: tickets.id,
  fingerprintId: fingerprints.id,
  key: tickets.key,
  project: projects.key,
  category: workflowStatuses.category,
  lifecycleRole: workflowStatuses.lifecycleRole,
  hash: fingerprints.hash,
  keyParts: fingerprints.keyParts,
  environments: fingerprints.environments,
  count: fingerprints.count,
  firstSeenAt: fingerprints.firstSeenAt,
  lastSeenAt: fingerprints.lastSeenAt,
  muted: fingerprints.muted,
  privacy: projects.privacy,
  title: tickets.title,
  evidence: tickets.evidence,
  errorCode: fingerprints.errorCode,
  exceptionType: fingerprints.exceptionType,
};

type RawRow = {
  key: string;
  project: string;
  fingerprintId: string;
  category: WorkflowCategory;
  lifecycleRole: WorkflowLifecycleRole | null;
  hash: string;
  keyParts: FingerprintKeyParts;
  environments: string[];
  count: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
  muted: boolean;
  privacy: PrivacyProfile;
  title: string;
  evidence: (typeof tickets.$inferSelect)['evidence'];
  errorCode: string | null;
  exceptionType: string | null;
};

function visibleErrors(access: ProjectAccess): SQL | undefined {
  return and(visibleTickets(access), visibleRecords(access, fingerprints));
}

function errorRows(db: DbExecutor) {
  return db
    .select(rowColumns)
    .from(tickets)
    .innerJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId))
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .$dynamic();
}

type EnvironmentActivity = ReadonlyMap<string, ReadonlyMap<string, Date>>;

async function environmentActivity(
  db: DbExecutor,
  fingerprintIds: readonly string[],
  access: ProjectAccess,
): Promise<EnvironmentActivity> {
  const activity = new Map<string, Map<string, Date>>();
  if (fingerprintIds.length === 0) return activity;
  const rows = await db
    .select({
      fingerprintId: errorEvents.fingerprintId,
      environment: errorSources.environment,
      lastSeenAt: max(errorEvents.occurredAt),
    })
    .from(errorEvents)
    .innerJoin(errorSources, eq(errorSources.id, errorEvents.errorSourceId))
    .where(
      and(
        inArray(errorEvents.fingerprintId, [...fingerprintIds]),
        isNull(errorEvents.deletedAt),
        visibleRecords(access),
      ),
    )
    .groupBy(errorEvents.fingerprintId, errorSources.environment);
  for (const row of rows) {
    if (row.fingerprintId === null || row.lastSeenAt === null) continue;
    const seen = activity.get(row.fingerprintId) ?? new Map<string, Date>();
    seen.set(row.environment, row.lastSeenAt);
    activity.set(row.fingerprintId, seen);
  }
  return activity;
}

function toRow(deps: ErrorReadDeps, row: RawRow, activity: EnvironmentActivity): ErrorRow {
  const iso = (value: Date): string => deps.clock.fromDate(value).toString();
  const seen = activity.get(row.fingerprintId);
  return {
    key: row.key,
    project: row.project,
    fingerprintRef: fingerprintRef(row.hash),
    ...described(row),
    environments: row.environments,
    environmentLastSeen: row.environments.map((name) => {
      const lastSeenAt = seen?.get(name);
      return { name, lastSeenAt: lastSeenAt === undefined ? null : iso(lastSeenAt) };
    }),
    count: row.count,
    firstSeen: iso(row.firstSeenAt),
    lastSeen: iso(row.lastSeenAt),
    state: isResolved(row) ? 'closed' : 'open',
    muted: row.muted,
  };
}

function refFilter(ref: string): SQL | null {
  const key = upperCaseTicketKey(ref);
  if (TICKET_KEY_PATTERN.test(key)) return ticketKeyCondition(key);
  if (FINGERPRINT_REF_PATTERN.test(ref)) return sql`left(${fingerprints.hash}, 16) = ${ref.slice(3)}`;
  return null;
}

async function findRow(deps: ErrorReadDeps, ref: string): Promise<RefLookup<RawRow & { ticketId: string }>> {
  const filter = refFilter(ref);
  if (filter === null) return NOT_FOUND;
  const rows = await errorRows(deps.db)
    .where(and(filter, isNull(tickets.deletedAt), isNull(fingerprints.deletedAt), visibleErrors(deps.access)))
    .orderBy(asc(tickets.createdAt), asc(tickets.key))
    .limit(MAX_PROJECTS);
  return onlyMatch(rows, (row) => row.key);
}

export async function resolveErrorRef(deps: ErrorReadDeps, ref: string): Promise<RefLookup<ErrorRef>> {
  const filter = refFilter(ref);
  if (filter === null) return NOT_FOUND;
  const rows = await deps.db
    .select({ ticketId: tickets.id, ticketKey: tickets.key, fingerprintId: fingerprints.id })
    .from(tickets)
    .innerJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId))
    .where(and(filter, isNull(tickets.deletedAt), isNull(fingerprints.deletedAt), visibleErrors(deps.access)))
    .orderBy(asc(tickets.createdAt), asc(tickets.key))
    .limit(MAX_PROJECTS);
  return onlyMatch(rows, (row) => row.ticketKey);
}

export async function ticketKeyForRef(deps: ErrorReadDeps, ref: string): Promise<RefLookup<string>> {
  const canonical = canonicalTicketKey(upperCaseTicketKey(ref));
  if (canonical !== null) return { kind: 'found', value: canonical };
  const resolved = await resolveErrorRef(deps, ref);
  return resolved.kind === 'found' ? { kind: 'found', value: resolved.value.ticketKey } : resolved;
}

async function sourcesOfEnvironment(deps: ErrorSourceReadDeps, wanted: string): Promise<string[]> {
  const rows = await deps.db
    .select({
      id: errorSources.id,
      environment: errorSources.environment,
      kind: errorSources.kind,
      settings: errorSources.settings,
    })
    .from(errorSources)
    .where(visibleRecords(deps.access));
  const named = rows.filter((row) => {
    if (row.environment.toLowerCase() === wanted) return true;
    const opened = openSource(deps.sourceKinds, row);
    return opened.status === 'ok' && opened.source.environmentTag?.toLowerCase() === wanted;
  });
  return named.map((row) => row.id);
}

async function seenInEnvironment(
  deps: ErrorSourceReadDeps,
  environment: string,
  since: Date | undefined,
): Promise<SQL> {
  const wanted = environment.toLowerCase();
  const sourceIds = await sourcesOfEnvironment(deps, wanted);
  const usable = and(isNull(errorEvents.deletedAt), visibleRecords(deps.access));
  const named = or(inArray(errorSources.id, sourceIds), sql`lower(${errorEvents.environment}) = ${wanted}`);
  const occurrence = sql`exists (select 1 from ${errorEvents} inner join ${errorSources} on ${errorSources.id} = ${errorEvents.errorSourceId} where ${errorEvents.fingerprintId} = ${fingerprints.id} and ${usable} and ${named}${since === undefined ? sql`` : sql` and ${gte(errorEvents.occurredAt, since)}`})`;
  if (since !== undefined) return occurrence;
  return sql`(exists (select 1 from unnest(${fingerprints.environments}) as env(name) where lower(env.name) = ${wanted}) or ${occurrence})`;
}

type ErrorFilter = Omit<ErrorSearch, 'state' | 'limit'>;
type Matching = { filters: (SQL | undefined)[]; search: TextSearch | null };

async function matchingErrors(deps: ErrorSourceReadDeps, search: ErrorFilter): Promise<Matching> {
  const filters: (SQL | undefined)[] = [
    isNull(tickets.deletedAt),
    isNull(fingerprints.deletedAt),
    visibleErrors(deps.access),
  ];
  if (search.project !== undefined) filters.push(eq(projects.key, search.project));
  if (search.environment !== undefined) {
    filters.push(await seenInEnvironment(deps, search.environment, search.since));
  } else if (search.since !== undefined) filters.push(gte(fingerprints.lastSeenAt, search.since));
  if (search.service !== undefined) filters.push(sql`${fingerprints.keyParts}->>'service' = ${search.service}`);
  const text = search.text?.trim() ?? '';
  const words =
    text === ''
      ? null
      : await textSearch(deps.db, text, {
          title: sql`${tickets.title}`,
          githubVisible: search.githubVisible === true,
          ref: REF,
        });
  return { filters: [...filters, words?.matches], search: words };
}

function inState(state: ErrorState | 'all'): SQL | undefined {
  if (state === 'open') return not(resolvedStatus());
  return state === 'closed' ? resolvedStatus() : undefined;
}

const NEWEST_FIRST = [desc(fingerprints.lastSeenAt), desc(tickets.createdAt), desc(tickets.id)];

async function listedRows(db: DbExecutor, search: TextSearch | null, where: SQL | undefined, limit: number) {
  if (search === null) {
    return errorRows(db)
      .where(where)
      .orderBy(...NEWEST_FIRST)
      .limit(limit);
  }
  return errorRows(db)
    .innerJoinLateral(search.join, sql`true`)
    .where(where)
    .orderBy(asc(search.rank), ...NEWEST_FIRST)
    .limit(limit);
}

export async function searchErrors(deps: ErrorSourceReadDeps, search: ErrorSearch): Promise<ErrorRow[]> {
  const { filters, search: words } = await matchingErrors(deps, search);
  const limit = Math.min(search.limit, MAX_ERROR_PAGE);
  const rows = await listedRows(deps.db, words, and(...filters, inState(search.state)), limit);
  const activity = await environmentActivity(
    deps.db,
    rows.map((row) => row.fingerprintId),
    deps.access,
  );
  return rows.map((row) => toRow(deps, row, activity));
}

export async function countClosedErrors(deps: ErrorSourceReadDeps, search: ErrorFilter): Promise<number> {
  const { filters, search: words } = await matchingErrors(deps, search);
  const where = and(...filters, resolvedStatus());
  const counting = deps.db
    .select({ n: count() })
    .from(tickets)
    .innerJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId))
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .$dynamic();
  const searched = words === null ? counting : counting.innerJoinLateral(words.join, sql`true`);
  const [counted] = await searched.where(where);
  return counted?.n ?? 0;
}

export type ErrorDetail = ErrorRow & {
  status: { key: string; name: string };
  regressedAt: string | null;
  closedAt: string | null;
  triage: {
    summary: string | null;
    suspectedRootCause: string | null;
    component: string | null;
    severity: string | null;
    confidence: string | null;
    reproduction: string | null;
    suggestedFix: string | null;
    expectedResult: string | null;
    model: string | null;
  };
  lastRun: { status: string; trigger: string; model: string; startedAt: string; finishedAt: string | null } | null;
};

export async function getErrorDetail(deps: ErrorReadDeps, ref: string): Promise<RefLookup<ErrorDetail>> {
  const found = await findRow(deps, ref);
  if (found.kind !== 'found') return found;
  const row = found.value;
  const iso = (value: Date | null): string | null => (value === null ? null : deps.clock.fromDate(value).toString());
  const [ticket] = await deps.db
    .select({
      statusKey: workflowStatuses.key,
      statusName: workflowStatuses.name,
      regressedAt: tickets.regressedAt,
      closedAt: tickets.closedAt,
      summary: tickets.summary,
      suspectedRootCause: tickets.suspectedRootCause,
      component: tickets.component,
      severity: tickets.severity,
      confidence: tickets.confidence,
      reproduction: tickets.reproduction,
      suggestedFix: tickets.suggestedFix,
      expectedResult: tickets.expectedResult,
      triageModel: tickets.triageModel,
    })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(eq(tickets.id, row.ticketId))
    .limit(1);
  if (ticket === undefined) return NOT_FOUND;
  const [run] = await deps.db
    .select({
      status: triageRuns.status,
      trigger: triageRuns.trigger,
      model: triageRuns.model,
      startedAt: triageRuns.startedAt,
      finishedAt: triageRuns.finishedAt,
    })
    .from(triageRuns)
    .where(and(eq(triageRuns.ticketId, row.ticketId), isNull(triageRuns.deletedAt)))
    .orderBy(desc(triageRuns.startedAt))
    .limit(1);
  const base = toRow(deps, row, await environmentActivity(deps.db, [row.fingerprintId], deps.access));
  const detail: ErrorDetail = {
    ...base,
    status: { key: ticket.statusKey, name: ticket.statusName },
    regressedAt: iso(ticket.regressedAt),
    closedAt: iso(ticket.closedAt),
    triage: {
      summary: ticket.summary,
      suspectedRootCause: ticket.suspectedRootCause,
      component: ticket.component,
      severity: ticket.severity,
      confidence: ticket.confidence,
      reproduction: ticket.reproduction,
      suggestedFix: ticket.suggestedFix,
      expectedResult: ticket.expectedResult,
      model: ticket.triageModel,
    },
    lastRun:
      run === undefined
        ? null
        : {
            status: run.status,
            trigger: run.trigger,
            model: run.model,
            startedAt: deps.clock.fromDate(run.startedAt).toString(),
            finishedAt: iso(run.finishedAt),
          },
  };
  return { kind: 'found', value: detail };
}

export type OccurrenceView = {
  occurredAt: string;
  errorSourceKey: string;
  environment: string | null;
  serviceVersion: string | null;
  level: string | null;
  kind: string;
  operation: string | null;
  errorCode: string | null;
  exceptionType: string | null;
  message: string | null;
  frames: { file: string; line: number | null; function: string | null; foreign?: true }[];
  traceId: string | null;
  spanId: string | null;
  traceUrl: string | null;
};

export async function listOccurrences(
  deps: ErrorSourceReadDeps,
  input: { ref: string; limit: number },
): Promise<RefLookup<{ ref: ErrorRef; occurrences: OccurrenceView[] }>> {
  const resolved = await resolveErrorRef(deps, input.ref);
  if (resolved.kind !== 'found') return resolved;
  const ref = resolved.value;
  const rows = await deps.db
    .select({
      occurredAt: errorEvents.occurredAt,
      errorSourceKey: errorSources.key,
      source: { kind: errorSources.kind, settings: errorSources.settings },
      environment: errorEvents.environment,
      serviceVersion: errorEvents.serviceVersion,
      level: errorEvents.level,
      kind: errorEvents.kind,
      operation: errorEvents.operation,
      errorCode: errorEvents.errorCode,
      exceptionType: errorEvents.exceptionType,
      message: errorEvents.messageRedacted,
      frames: errorEvents.frames,
      traceId: errorEvents.traceId,
      spanId: errorEvents.spanId,
    })
    .from(errorEvents)
    .innerJoin(errorSources, eq(errorSources.id, errorEvents.errorSourceId))
    .where(
      and(eq(errorEvents.fingerprintId, ref.fingerprintId), isNull(errorEvents.deletedAt), visibleRecords(deps.access)),
    )
    .orderBy(desc(errorEvents.occurredAt), desc(errorEvents.id))
    .limit(Math.min(input.limit, MAX_OCCURRENCE_PAGE));
  const occurrences = rows.map(({ source, ...row }) => ({
    ...row,
    message: row.message === '' ? null : row.message,
    occurredAt: deps.clock.fromDate(row.occurredAt).toString(),
    traceUrl: row.traceId === null ? null : traceLink(deps, source, row.traceId),
  }));
  return { kind: 'found', value: { ref, occurrences } };
}

export type EvidenceView = {
  key: string;
  fingerprintRef: string;
  messageTemplate: string | null;
  excerpt: string | null;
  errorCode: string | null;
  exceptionType: string | null;
  frames: { file: string; line: number | null; function: string | null; foreign?: true }[];
  traces: { traceId: string; url: string | null }[];
};

export async function getEvidence(deps: ErrorSourceReadDeps, refText: string): Promise<RefLookup<EvidenceView>> {
  const resolved = await resolveErrorRef(deps, refText);
  if (resolved.kind !== 'found') return resolved;
  const ref = resolved.value;
  const [row] = await deps.db
    .select({
      evidence: tickets.evidence,
      hash: fingerprints.hash,
      keyParts: fingerprints.keyParts,
      sampleTraceIds: fingerprints.sampleTraceIds,
    })
    .from(tickets)
    .innerJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId))
    .where(eq(tickets.id, ref.ticketId))
    .limit(1);
  if (row === undefined) return NOT_FOUND;
  const traceIds = [...new Set([...(row.evidence?.traceIds ?? []), ...row.sampleTraceIds])].slice(
    0,
    MAX_EVIDENCE_TRACE_IDS,
  );
  const [latest] = await deps.db
    .select({ frames: errorEvents.frames, source: { kind: errorSources.kind, settings: errorSources.settings } })
    .from(errorEvents)
    .innerJoin(errorSources, eq(errorSources.id, errorEvents.errorSourceId))
    .where(
      and(eq(errorEvents.fingerprintId, ref.fingerprintId), isNull(errorEvents.deletedAt), visibleRecords(deps.access)),
    )
    .orderBy(
      desc(sql`jsonb_array_length(${errorEvents.frames}) > 0`),
      desc(errorEvents.occurredAt),
      desc(errorEvents.id),
    )
    .limit(1);
  const located =
    traceIds.length === 0
      ? []
      : await deps.db
          .selectDistinctOn([errorEvents.traceId], {
            traceId: errorEvents.traceId,
            source: { kind: errorSources.kind, settings: errorSources.settings },
          })
          .from(errorEvents)
          .innerJoin(errorSources, eq(errorSources.id, errorEvents.errorSourceId))
          .where(
            and(
              eq(errorEvents.fingerprintId, ref.fingerprintId),
              isNotNull(errorEvents.traceId),
              inArray(errorEvents.traceId, traceIds),
              visibleRecords(deps.access),
            ),
          )
          .orderBy(errorEvents.traceId, desc(errorEvents.occurredAt));
  const sourceOf = (traceId: string): SourceRow | undefined =>
    located.find((candidate) => candidate.traceId === traceId)?.source ?? latest?.source;
  const evidence: EvidenceView = {
    key: ref.ticketKey,
    fingerprintRef: fingerprintRef(row.hash),
    messageTemplate: row.keyParts.messageTemplate === '' ? null : row.keyParts.messageTemplate,
    excerpt: row.evidence === null || row.evidence.excerpt === '' ? null : row.evidence.excerpt,
    errorCode: row.evidence?.errorCode ?? null,
    exceptionType: row.evidence?.exceptionType ?? null,
    frames: latest?.frames ?? [],
    traces: traceIds.map((traceId) => ({ traceId, url: traceLink(deps, sourceOf(traceId), traceId) })),
  };
  return { kind: 'found', value: evidence };
}
