import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { type LessonFeedback, type LessonVerdict, lessons } from '@desk/database/schemas/lessons.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { type TicketSeverity, type TriageConfidence, tickets } from '@desk/database/schemas/tickets.ts';
import { triageRuns } from '@desk/database/schemas/triage-runs.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { onlyMatch, type RefLookup } from '@desk/domain/errors.ts';
import { privacyOfTicket } from '@desk/domain/privacy.ts';
import { productArea } from '@desk/domain/product-area.ts';
import { type ProjectAccess, visibleRecords, visibleTickets } from '@desk/domain/project-access.ts';
import { areaLabelsOfTicket, MAX_PROJECTS } from '@desk/domain/projects.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import { TICKET_KEY_PATTERN, ticketKeyCondition } from '@desk/domain/ticket-key.ts';
import { allowErrorCode, allowValue, allowValues } from '@desk/utilities/allowlist-formats.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { FreeTextRule } from '@desk/utilities/free-text-gate.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import type { ProfileRules, RedactUtility } from '@desk/utilities/redact.ts';
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';

export const LESSON_ACTOR = 'system';
export const MAX_PROMPT_LESSONS = 5;
const MAX_LESSON_PATHS = 200;
const MAX_EVIDENCE_EVENTS = 50;
const MAX_NOTE = 1_000;

export type LessonDeps = { db: DbExecutor; clock: DateUtility; ids: IdUtility; access: ProjectAccess };

export type LessonPrediction = {
  fingerprintRef: string;
  service: string | null;
  operation: string | null;
  errorCode: string | null;
  exceptionType: string | null;
  component: string | null;
  framePaths: string[];
  predictedArea: string | null;
  predictedSeverity: TicketSeverity | null;
  predictedConfidence: TriageConfidence | null;
};

export type LessonFix = { prNumber: number; prTitle: string | null; mergedSha: string | null; paths: string[] };

export type LessonInput = {
  ticketId: string;
  closedAt: Date;
  triageRunId: string | null;
  prediction: LessonPrediction;
  verifiedPaths?: readonly string[];
  fix: LessonFix | null;
};

const FEEDBACK_VERDICT: Record<LessonFeedback, LessonVerdict> = {
  correct: 'confirmed',
  partly: 'partial',
  wrong: 'missed',
};

export function feedbackVerdict(feedback: LessonFeedback): LessonVerdict {
  return FEEDBACK_VERDICT[feedback];
}

function parentDir(path: string): string {
  const at = path.lastIndexOf('/');
  return at <= 0 ? '' : path.slice(0, at);
}

function evidencePaths(paths: readonly string[]): string[] {
  return [...new Set(paths.map((path) => path.trim()).filter((path) => path !== ''))];
}

export function computeVerdict(predictedPaths: readonly string[], fix: Pick<LessonFix, 'paths'> | null): LessonVerdict {
  if (fix === null) return 'no_fix_pr';
  const fixed = new Set(evidencePaths(fix.paths));
  if (fixed.size === 0) return 'no_fix_pr';
  const predicted = evidencePaths(predictedPaths);
  if (predicted.length === 0) return 'no_prediction';
  if (predicted.some((path) => fixed.has(path))) return 'confirmed';
  const fixedDirs = new Set([...fixed].map(parentDir).filter((dir) => dir !== ''));
  if (predicted.some((path) => fixedDirs.has(parentDir(path)))) return 'partial';
  return 'missed';
}

const C3_ID = /(?:^|[^a-z0-9-])(c3-\d{1,5})(?![\d])/;

export function componentId(text: string | null): string | null {
  if (text === null) return null;
  return allowValue('component', C3_ID.exec(text)?.[1] ?? null);
}

export type ClosedErrorTicket = { ticketId: string; ticketKey: string; closedAt: Date };

export async function ticketsToHarvest(db: DbExecutor, access: ProjectAccess): Promise<ClosedErrorTicket[]> {
  const rows = await db
    .select({ ticketId: tickets.id, ticketKey: tickets.key, closedAt: tickets.closedAt })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .leftJoin(lessons, eq(lessons.ticketId, tickets.id))
    .where(
      and(
        eq(tickets.source, 'error'),
        eq(workflowStatuses.category, 'done'),
        isNull(tickets.deletedAt),
        visibleTickets(access),
        isNull(tickets.canonicalTicketId),
        isNotNull(tickets.fingerprintId),
        isNotNull(tickets.closedAt),
        or(isNull(lessons.id), isNotNull(lessons.deletedAt), ne(lessons.closedAt, tickets.closedAt)),
      ),
    )
    .orderBy(asc(tickets.closedAt), asc(tickets.createdAt), asc(tickets.id));
  return rows.flatMap((row) => (row.closedAt === null ? [] : [{ ...row, closedAt: row.closedAt }]));
}

function framePathsOf(events: readonly { frames: readonly { file: string; foreign?: true }[] }[]): string[] {
  const paths = new Set<string>();
  for (const frame of events.flatMap((event) => event.frames).filter((candidate) => candidate.foreign !== true)) {
    const path = allowValue('repoPath', frame.file);
    if (path !== null) paths.add(path);
  }
  return [...paths].slice(0, MAX_LESSON_PATHS);
}

export async function predictionFor(
  db: DbExecutor,
  ticketId: string,
): Promise<{ prediction: LessonPrediction; triageRunId: string | null } | null> {
  const [row] = await db
    .select({
      component: tickets.component,
      severity: tickets.severity,
      confidence: tickets.confidence,
      labels: tickets.labels,
      fingerprintId: fingerprints.id,
      hash: fingerprints.hash,
      keyParts: fingerprints.keyParts,
    })
    .from(tickets)
    .innerJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId))
    .where(eq(tickets.id, ticketId))
    .limit(1);
  if (row === undefined) return null;
  const events = await db
    .select({
      errorCode: errorEvents.errorCode,
      exceptionType: errorEvents.exceptionType,
      frames: errorEvents.frames,
    })
    .from(errorEvents)
    .where(and(eq(errorEvents.fingerprintId, row.fingerprintId), isNull(errorEvents.deletedAt)))
    .orderBy(desc(errorEvents.occurredAt), desc(errorEvents.id))
    .limit(MAX_EVIDENCE_EVENTS);
  const [run] = await db
    .select({ id: triageRuns.id })
    .from(triageRuns)
    .where(and(eq(triageRuns.ticketId, ticketId), eq(triageRuns.status, 'succeeded')))
    .orderBy(desc(triageRuns.startedAt), desc(triageRuns.id))
    .limit(1);
  const areaLabels = await areaLabelsOfTicket(db, ticketId);
  const area = row.labels.find((label) => areaLabels.some((allowed) => allowed.toLowerCase() === label.toLowerCase()));
  const service = allowValue('service', row.keyParts.service);
  return {
    triageRunId: run?.id ?? null,
    prediction: {
      fingerprintRef: `ed-${row.hash.slice(0, 16)}`,
      service,
      operation: allowValue('operation', row.keyParts.operation),
      errorCode: allowErrorCode(service, events[0]?.errorCode),
      exceptionType: allowValue('exceptionType', events[0]?.exceptionType),
      component: componentId(row.component),
      framePaths: framePathsOf(events),
      predictedArea: allowValue('label', area === undefined ? null : area.toLowerCase()),
      predictedSeverity: row.severity,
      predictedConfidence: row.confidence,
    },
  };
}

export type UpsertedLesson = { id: string; verdict: LessonVerdict; computedVerdict: LessonVerdict };

export async function dropGroupedLessons(deps: LessonDeps): Promise<number> {
  const now = deps.clock.nowDate();
  const gone = deps.db
    .select({ id: tickets.id })
    .from(tickets)
    .where(and(or(isNotNull(tickets.canonicalTicketId), isNotNull(tickets.deletedAt)), visibleTickets(deps.access)));
  const dropped = await deps.db
    .update(lessons)
    .set({ deletedAt: now, deletedBy: LESSON_ACTOR, updatedAt: now, updatedBy: LESSON_ACTOR })
    .where(and(inArray(lessons.ticketId, gone), isNull(lessons.deletedAt)))
    .returning({ id: lessons.id });
  return dropped.length;
}

export async function upsertLesson(deps: LessonDeps, input: LessonInput): Promise<UpsertedLesson> {
  const now = deps.clock.nowDate();
  const { prediction, fix } = input;
  const computed = computeVerdict(prediction.framePaths, fix);
  const values = {
    closedAt: input.closedAt,
    fingerprintRef: prediction.fingerprintRef,
    service: prediction.service,
    operation: prediction.operation,
    errorCode: prediction.errorCode,
    exceptionType: prediction.exceptionType,
    component: prediction.component,
    productArea: productArea(prediction.service, prediction.operation),
    triageRunId: input.triageRunId,
    predictedPaths: allowValues('repoPath', input.verifiedPaths ?? prediction.framePaths).slice(0, MAX_LESSON_PATHS),
    predictedArea: prediction.predictedArea,
    predictedSeverity: prediction.predictedSeverity,
    predictedConfidence: prediction.predictedConfidence,
    fixPrNumber: fix?.prNumber ?? null,
    fixPrTitle: fix?.prTitle ?? null,
    fixMergedSha: allowValue('sha', fix?.mergedSha ?? null),
    fixPaths: fix === null ? [] : allowValues('repoPath', fix.paths).slice(0, MAX_LESSON_PATHS),
    computedVerdict: computed,
  };
  const [row] = await deps.db
    .insert(lessons)
    .values({
      id: deps.ids.generate(),
      ticketId: input.ticketId,
      ...values,
      verdict: computed,
      createdAt: now,
      createdBy: LESSON_ACTOR,
    })
    .onConflictDoUpdate({
      target: lessons.ticketId,
      set: {
        ...values,
        verdict: sql`CASE WHEN ${lessons.humanVerdict} IS NULL THEN excluded.computed_verdict ELSE ${lessons.verdict} END`,
        deletedAt: null,
        deletedBy: null,
        updatedAt: now,
        updatedBy: LESSON_ACTOR,
      },
    })
    .returning({ id: lessons.id, verdict: lessons.verdict, computedVerdict: lessons.computedVerdict });
  if (row === undefined) throw new Error('lesson upsert returned no row');
  return row;
}

const FINGERPRINT_REF = /^ed-[0-9a-f]{16}$/;

async function requestedTicket(
  db: DbExecutor,
  key: string,
  access: ProjectAccess,
): Promise<RefLookup<{ id: string; key: string; canonicalTicketId: string | null }>> {
  const columns = { id: tickets.id, key: tickets.key, canonicalTicketId: tickets.canonicalTicketId };
  if (TICKET_KEY_PATTERN.test(key)) {
    const [row] = await db
      .select(columns)
      .from(tickets)
      .where(and(ticketKeyCondition(key), visibleTickets(access)))
      .limit(1);
    return onlyMatch(row === undefined ? [] : [row], (match) => match.key);
  }
  if (!FINGERPRINT_REF.test(key)) return { kind: 'not_found' };
  const rows = await db
    .select(columns)
    .from(tickets)
    .innerJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId))
    .where(
      and(
        sql`left(${fingerprints.hash}, 16) = ${key.slice(3)}`,
        isNull(tickets.deletedAt),
        isNull(fingerprints.deletedAt),
        visibleTickets(access),
        visibleRecords(access, fingerprints),
      ),
    )
    .orderBy(asc(tickets.createdAt), asc(tickets.key))
    .limit(MAX_PROJECTS);
  return onlyMatch(rows, (match) => match.key);
}

async function findLesson(db: DbExecutor, key: string, access: ProjectAccess) {
  const requested = await requestedTicket(db, key, access);
  if (requested.kind !== 'found') return requested;
  const ticket = requested.value;
  const root = ticket.canonicalTicketId ?? ticket.id;
  const members = db
    .select({ id: tickets.id })
    .from(tickets)
    .where(and(eq(tickets.canonicalTicketId, root), isNull(tickets.deletedAt)));
  const [row] = await db
    .select({ id: lessons.id, ticketId: lessons.ticketId, ticketKey: tickets.key })
    .from(lessons)
    .innerJoin(tickets, eq(tickets.id, lessons.ticketId))
    .where(
      and(
        isNull(lessons.deletedAt),
        or(eq(lessons.ticketId, root), inArray(lessons.ticketId, members)),
        visibleTickets(access),
      ),
    )
    .orderBy(desc(sql`(${lessons.ticketId} = ${root})`), desc(lessons.closedAt))
    .limit(1);
  return row === undefined
    ? { kind: 'not_found' as const }
    : { kind: 'found' as const, value: { ...row, requestedTicketId: ticket.id } };
}

async function evidenceTexts(db: DbExecutor, ticketId: string | null): Promise<string[]> {
  if (ticketId === null) return [];
  const [ticket] = await db
    .select({ fingerprintId: tickets.fingerprintId })
    .from(tickets)
    .where(eq(tickets.id, ticketId))
    .limit(1);
  const fingerprintId = ticket?.fingerprintId ?? null;
  if (fingerprintId === null) return [];
  const [fingerprint] = await db
    .select({ keyParts: fingerprints.keyParts })
    .from(fingerprints)
    .where(eq(fingerprints.id, fingerprintId))
    .limit(1);
  const events = await db
    .select({ message: errorEvents.messageRedacted })
    .from(errorEvents)
    .where(and(eq(errorEvents.fingerprintId, fingerprintId), isNull(errorEvents.deletedAt)))
    .orderBy(desc(errorEvents.occurredAt))
    .limit(MAX_EVIDENCE_EVENTS);
  return [fingerprint?.keyParts.messageTemplate ?? '', ...events.map((event) => event.message)];
}

export type FeedbackResult =
  | { status: 'recorded'; ticketKey: string; verdict: LessonVerdict; computedVerdict: LessonVerdict }
  | { status: 'not_found' }
  | { status: 'ambiguous'; keys: string[] }
  | { status: 'text_refused'; rule: FreeTextRule };

async function noteRules(
  deps: LessonDeps & { redact: Pick<RedactUtility, 'strictest' | 'strictestOf'> },
  ticketIds: readonly string[],
): Promise<ProfileRules> {
  const profiles = await Promise.all(ticketIds.map((id) => privacyOfTicket(deps.db, deps.access, { id })));
  const known = profiles.flatMap((profile) => (profile === null ? [] : [profile]));
  return known.length === 0 || known.length < profiles.length ? deps.redact.strictest : deps.redact.strictestOf(known);
}

export async function recordFeedback(
  deps: LessonDeps & { redact: Pick<RedactUtility, 'strictest' | 'strictestOf'> },
  input: { key: string; verdict: LessonFeedback; note: string | null; actorUserId: string },
): Promise<FeedbackResult> {
  const note = input.note === null || input.note.trim() === '' ? null : input.note.trim();
  if (note !== null && note.length > MAX_NOTE) return { status: 'text_refused', rule: 'too_long' };
  const found = await findLesson(deps.db, input.key, deps.access);
  const rules = await noteRules(
    deps,
    found.kind === 'found' ? [found.value.ticketId, found.value.requestedTicketId] : [],
  );
  if (note !== null) {
    const early = rules.gate(note, [], { strict: true });
    if (!early.ok) return { status: 'text_refused', rule: early.rule };
  }
  if (found.kind === 'ambiguous') return { status: 'ambiguous', keys: found.keys };
  if (found.kind === 'not_found') return { status: 'not_found' };
  const lesson = found.value;
  if (note !== null) {
    const evidence = [
      ...(await evidenceTexts(deps.db, lesson.ticketId)),
      ...(lesson.requestedTicketId === lesson.ticketId ? [] : await evidenceTexts(deps.db, lesson.requestedTicketId)),
    ];
    const verdict = rules.gate(note, evidence, { strict: true });
    if (!verdict.ok) return { status: 'text_refused', rule: verdict.rule };
  }
  const now = deps.clock.nowDate();
  const verdict = feedbackVerdict(input.verdict);
  const [row] = await deps.db
    .update(lessons)
    .set({
      humanVerdict: input.verdict,
      humanNote: note,
      humanBy: input.actorUserId,
      humanAt: now,
      verdict,
      updatedAt: now,
      updatedBy: input.actorUserId,
    })
    .where(eq(lessons.id, lesson.id))
    .returning({ computedVerdict: lessons.computedVerdict });
  return {
    status: 'recorded',
    ticketKey: lesson.ticketKey,
    verdict,
    computedVerdict: row?.computedVerdict ?? verdict,
  };
}

export type LessonQuery = {
  projectId: string;
  errorCode: string | null;
  operation: string | null;
  productArea: string | null;
  paths: readonly string[];
};

export type RelevantLesson = {
  ticketKey: string;
  verdict: LessonVerdict;
  errorCode: string | null;
  operation: string | null;
  productArea: string | null;
  fixPrNumber: number | null;
  fixPrTitle: string | null;
  fixPaths: string[];
  note: string | null;
};

export async function relevantLessons(
  db: DbExecutor,
  access: ProjectAccess,
  query: LessonQuery,
): Promise<RelevantLesson[]> {
  const errorCode = allowValue('errorCode', query.errorCode);
  const operation = allowValue('operation', query.operation);
  const area = allowValue('productArea', query.productArea);
  const paths = allowValues('repoPath', query.paths);
  const wanted = sql`${sql.param(paths)}::text[]`;
  const matches = [
    ...(errorCode === null ? [] : [eq(lessons.errorCode, errorCode)]),
    ...(operation === null ? [] : [eq(lessons.operation, operation)]),
    ...(area === null ? [] : [eq(lessons.productArea, area)]),
    ...(paths.length === 0 ? [] : [sql`${lessons.fixPaths} && ${wanted}`, sql`${lessons.predictedPaths} && ${wanted}`]),
  ];
  if (matches.length === 0) return [];
  const terms = [
    ...(errorCode === null ? [] : [sql`(CASE WHEN ${lessons.errorCode} = ${errorCode} THEN 1000 ELSE 0 END)`]),
    ...(operation === null ? [] : [sql`(CASE WHEN ${lessons.operation} = ${operation} THEN 100 ELSE 0 END)`]),
    ...(area === null ? [] : [sql`(CASE WHEN ${lessons.productArea} = ${area} THEN 10 ELSE 0 END)`]),
    ...(paths.length === 0
      ? []
      : [
          sql`LEAST(9, cardinality(ARRAY(SELECT unnest(${lessons.fixPaths} || ${lessons.predictedPaths}) INTERSECT SELECT unnest(${wanted}))))`,
        ]),
  ];
  const score = sql.join(terms, sql` + `);
  const found = await db
    .select({ lesson: lessons, ticketKey: tickets.key })
    .from(lessons)
    .innerJoin(tickets, eq(tickets.id, lessons.ticketId))
    .where(
      and(isNull(lessons.deletedAt), eq(tickets.projectId, query.projectId), visibleTickets(access), or(...matches)),
    )
    .orderBy(desc(score), desc(lessons.closedAt), desc(tickets.createdAt), desc(tickets.id))
    .limit(MAX_PROMPT_LESSONS);
  return found.map(({ lesson: row, ticketKey }) => ({
    ticketKey,
    verdict: row.verdict,
    errorCode: row.errorCode,
    operation: row.operation,
    productArea: row.productArea,
    fixPrNumber: row.fixPrNumber,
    fixPrTitle: row.fixPrTitle,
    fixPaths: row.fixPaths,
    note: row.humanNote,
  }));
}

export type LessonCounts = {
  total: number;
  confirmed: number;
  partial: number;
  missed: number;
  noFixPr: number;
  noPrediction: number;
  accuracy: number | null;
};

export type LessonMonth = { month: string; project: string } & LessonCounts;

export type LessonStats = { months: LessonMonth[]; overall: LessonCounts };

function accuracy(confirmed: number, total: number, unjudged: number): number | null {
  const judged = total - unjudged;
  return judged <= 0 ? null : Math.round((confirmed / judged) * 1_000) / 1_000;
}

export async function lessonStats(
  db: DbExecutor,
  access: ProjectAccess,
  options: { months: number; project?: string | undefined },
): Promise<LessonStats> {
  const month = sql<string>`to_char(date_trunc('month', ${lessons.closedAt} AT TIME ZONE 'UTC'), 'YYYY-MM')`;
  const compared = sql`${lessons.computedVerdict} NOT IN ('no_fix_pr', 'no_prediction')`;
  const count = (verdict: LessonVerdict) =>
    sql<number>`count(*) FILTER (WHERE ${compared} AND ${lessons.verdict} = ${verdict})::int`;
  const uncompared = (verdict: 'no_fix_pr' | 'no_prediction') =>
    sql<number>`count(*) FILTER (WHERE ${lessons.computedVerdict} = ${verdict})::int`;
  const grouped = await db
    .select({
      month,
      project: projects.key,
      total: sql<number>`count(*)::int`,
      confirmed: count('confirmed'),
      partial: count('partial'),
      missed: count('missed'),
      noFixPr: uncompared('no_fix_pr'),
      noPrediction: uncompared('no_prediction'),
    })
    .from(lessons)
    .innerJoin(tickets, eq(tickets.id, lessons.ticketId))
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(
      and(
        isNull(lessons.deletedAt),
        visibleTickets(access),
        options.project === undefined ? undefined : eq(projects.key, options.project),
      ),
    )
    .groupBy(month, projects.key)
    .orderBy(desc(month), asc(projects.key));
  const recent = new Set([...new Set(grouped.map((row) => row.month))].slice(0, options.months));
  const rows = grouped.filter((row) => recent.has(row.month));
  const months = rows.map((row) => ({
    ...row,
    accuracy: accuracy(row.confirmed, row.total, row.noFixPr + row.noPrediction),
  }));
  const sum = (field: 'total' | 'confirmed' | 'partial' | 'missed' | 'noFixPr' | 'noPrediction') =>
    months.reduce((total, row) => total + row[field], 0);
  const overall = {
    total: sum('total'),
    confirmed: sum('confirmed'),
    partial: sum('partial'),
    missed: sum('missed'),
    noFixPr: sum('noFixPr'),
    noPrediction: sum('noPrediction'),
  };
  return {
    months,
    overall: {
      ...overall,
      accuracy: accuracy(overall.confirmed, overall.total, overall.noFixPr + overall.noPrediction),
    },
  };
}
