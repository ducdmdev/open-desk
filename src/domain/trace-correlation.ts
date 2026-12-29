import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { type ErrorEventKind, fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { attachTicket, type CanonicalDeps } from '@desk/domain/canonical-tickets.ts';
import { type ProjectAccess, visibleTickets } from '@desk/domain/project-access.ts';
import { type DbExecutor, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';

export const TRACE_CORRELATION = {
  windowMs: 24 * 60 * 60_000,
  sample: 200,
  minShared: 2,
  minRatio: 0.8,
  maxCandidates: 10,
  maxPairs: 2_000,
  coincidenceMs: 250,
  maxTimeCandidates: 20,
} as const;

export type CorrelationMethod = 'trace' | 'time';

export type TraceMatch = {
  ticketId: string;
  key: string;
  kind: ErrorEventKind;
  shared: number;
  ratio: number;
  method: CorrelationMethod;
};

export type TraceCorrelation = {
  attachedTo: string | null;
  absorbed: string[];
};

const NONE: TraceCorrelation = { attachedTo: null, absorbed: [] };

type Own = {
  ticketId: string;
  projectId: string;
  fingerprintProjectId: string;
  fingerprintId: string;
  kind: ErrorEventKind;
  service: string;
  traceErrorSources: Map<string, Set<string>>;
};

async function loadOwn(deps: CanonicalDeps, ticketId: string, since: Date): Promise<Own | null> {
  const [ticket] = await deps.db
    .select({
      projectId: tickets.projectId,
      fingerprintProjectId: fingerprints.projectId,
      fingerprintId: tickets.fingerprintId,
      canonicalTicketId: tickets.canonicalTicketId,
      keyParts: fingerprints.keyParts,
    })
    .from(tickets)
    .innerJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId))
    .where(and(eq(tickets.id, ticketId), isNull(tickets.deletedAt), visibleTickets(deps.access)))
    .limit(1);
  if (ticket === undefined || ticket.fingerprintId === null || ticket.canonicalTicketId !== null) return null;
  const rows = await deps.db
    .select({ traceId: errorEvents.traceId, errorSourceId: errorEvents.errorSourceId })
    .from(errorEvents)
    .where(
      and(
        eq(errorEvents.fingerprintId, ticket.fingerprintId),
        isNull(errorEvents.deletedAt),
        isNotNull(errorEvents.traceId),
        gte(errorEvents.occurredAt, since),
      ),
    )
    .orderBy(desc(errorEvents.occurredAt))
    .limit(TRACE_CORRELATION.sample);
  const traceErrorSources = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.traceId === null) continue;
    const errorSources = traceErrorSources.get(row.traceId) ?? new Set<string>();
    errorSources.add(row.errorSourceId);
    traceErrorSources.set(row.traceId, errorSources);
  }
  return {
    ticketId,
    projectId: ticket.projectId,
    fingerprintProjectId: ticket.fingerprintProjectId,
    fingerprintId: ticket.fingerprintId,
    kind: ticket.keyParts.kind,
    service: ticket.keyParts.service,
    traceErrorSources,
  };
}

async function sharedTraces(deps: CanonicalDeps, own: Own, since: Date): Promise<Map<string, number>> {
  const rows = await deps.db
    .select({
      fingerprintId: errorEvents.fingerprintId,
      traceId: errorEvents.traceId,
      errorSourceId: errorEvents.errorSourceId,
    })
    .from(errorEvents)
    .innerJoin(fingerprints, eq(fingerprints.id, errorEvents.fingerprintId))
    .where(
      and(
        eq(fingerprints.projectId, own.fingerprintProjectId),
        inArray(errorEvents.traceId, [...own.traceErrorSources.keys()]),
        ne(errorEvents.fingerprintId, own.fingerprintId),
        isNull(errorEvents.deletedAt),
        gte(errorEvents.occurredAt, since),
      ),
    )
    .limit(TRACE_CORRELATION.maxPairs);
  const perFingerprint = new Map<string, Set<string>>();
  for (const row of rows) {
    if (row.fingerprintId === null || row.traceId === null) continue;
    if (own.traceErrorSources.get(row.traceId)?.has(row.errorSourceId) !== true) continue;
    const traces = perFingerprint.get(row.fingerprintId) ?? new Set<string>();
    traces.add(row.traceId);
    perFingerprint.set(row.fingerprintId, traces);
  }
  return new Map([...perFingerprint].map(([fingerprintId, traces]) => [fingerprintId, traces.size]));
}

async function distinctTraces(deps: CanonicalDeps, fingerprintId: string, since: Date): Promise<number> {
  const [row] = await deps.db
    .select({ total: sql<number>`count(distinct ${errorEvents.traceId})`.mapWith(Number) })
    .from(errorEvents)
    .where(
      and(
        eq(errorEvents.fingerprintId, fingerprintId),
        isNull(errorEvents.deletedAt),
        isNotNull(errorEvents.traceId),
        gte(errorEvents.occurredAt, since),
      ),
    );
  return row?.total ?? 0;
}

async function traceMatches(deps: CanonicalDeps, own: Own, since: Date): Promise<TraceMatch[]> {
  const shared = await sharedTraces(deps, own, since);
  const strong = [...shared]
    .filter(([, count]) => count >= TRACE_CORRELATION.minShared)
    .sort((a, b) => b[1] - a[1])
    .slice(0, TRACE_CORRELATION.maxCandidates);
  if (strong.length === 0) return [];
  const candidates = await deps.db
    .select({
      id: tickets.id,
      key: tickets.key,
      fingerprintId: tickets.fingerprintId,
      keyParts: fingerprints.keyParts,
    })
    .from(tickets)
    .innerJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId))
    .where(
      and(
        inArray(
          tickets.fingerprintId,
          strong.map(([fingerprintId]) => fingerprintId),
        ),
        isNull(tickets.deletedAt),
        isNull(tickets.canonicalTicketId),
        isNull(tickets.closedAt),
        eq(tickets.projectId, own.projectId),
        eq(fingerprints.projectId, own.fingerprintProjectId),
      ),
    );
  const matches: TraceMatch[] = [];
  for (const candidate of candidates) {
    if (candidate.fingerprintId === null) continue;
    if (candidate.keyParts.kind === own.kind || candidate.keyParts.service !== own.service) continue;
    const count = shared.get(candidate.fingerprintId) ?? 0;
    const total = await distinctTraces(deps, candidate.fingerprintId, since);
    const denominator = Math.min(own.traceErrorSources.size, total);
    const ratio = denominator === 0 ? 0 : count / denominator;
    if (ratio < TRACE_CORRELATION.minRatio) continue;
    matches.push({
      ticketId: candidate.id,
      key: candidate.key,
      kind: candidate.keyParts.kind,
      shared: count,
      ratio,
      method: 'trace',
    });
  }
  return matches;
}

type Stamp = { at: number; errorSourceId: string };

function coincidences(left: Stamp[], right: Stamp[]): number {
  const errorSources = new Set(left.map((stamp) => stamp.errorSourceId));
  let matched = 0;
  for (const errorSourceId of errorSources) {
    const a = left.filter((stamp) => stamp.errorSourceId === errorSourceId).sort((x, y) => x.at - y.at);
    const b = right.filter((stamp) => stamp.errorSourceId === errorSourceId).sort((x, y) => x.at - y.at);
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      const x = a[i];
      const y = b[j];
      if (x === undefined || y === undefined) break;
      if (Math.abs(x.at - y.at) <= TRACE_CORRELATION.coincidenceMs) {
        matched += 1;
        i += 1;
        j += 1;
      } else if (x.at < y.at) i += 1;
      else j += 1;
    }
  }
  return matched;
}

async function loadStamps(
  deps: CanonicalDeps,
  fingerprintId: string,
  kind: ErrorEventKind,
  range: { from: Date; to: Date | null },
): Promise<Stamp[]> {
  const rows = await deps.db
    .select({ occurredAt: errorEvents.occurredAt, errorSourceId: errorEvents.errorSourceId })
    .from(errorEvents)
    .where(
      and(
        eq(errorEvents.fingerprintId, fingerprintId),
        isNull(errorEvents.deletedAt),
        kind === 'log' ? isNull(errorEvents.traceId) : undefined,
        gte(errorEvents.occurredAt, range.from),
        range.to === null ? undefined : lte(errorEvents.occurredAt, range.to),
      ),
    )
    .orderBy(desc(errorEvents.occurredAt))
    .limit(TRACE_CORRELATION.sample);
  return rows.map((row) => ({ at: row.occurredAt.getTime(), errorSourceId: row.errorSourceId }));
}

function dateAt(deps: CanonicalDeps, epochMs: number): Date {
  return deps.clock.toDate(deps.clock.fromEpochNs(BigInt(epochMs) * 1_000_000n));
}

async function timeMatches(deps: CanonicalDeps, own: Own, since: Date, reverse: boolean): Promise<TraceMatch[]> {
  const mine = await loadStamps(deps, own.fingerprintId, own.kind, { from: since, to: null });
  if (mine.length < TRACE_CORRELATION.minShared) return [];
  const first = Math.min(...mine.map((stamp) => stamp.at));
  const last = Math.max(...mine.map((stamp) => stamp.at));
  const range = {
    from: dateAt(deps, first - TRACE_CORRELATION.coincidenceMs),
    to: dateAt(deps, last + TRACE_CORRELATION.coincidenceMs),
  };
  const candidates = await deps.db
    .select({
      id: tickets.id,
      key: tickets.key,
      fingerprintId: tickets.fingerprintId,
      keyParts: fingerprints.keyParts,
    })
    .from(tickets)
    .innerJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId))
    .where(
      and(
        isNull(tickets.deletedAt),
        isNull(tickets.canonicalTicketId),
        isNull(tickets.closedAt),
        ne(tickets.fingerprintId, own.fingerprintId),
        eq(tickets.projectId, own.projectId),
        eq(fingerprints.projectId, own.fingerprintProjectId),
        gte(fingerprints.lastSeenAt, since),
        sql`${fingerprints.keyParts}->>'service' = ${own.service}`,
        sql`${fingerprints.keyParts}->>'kind' <> ${own.kind}`,
      ),
    )
    .orderBy(desc(fingerprints.lastSeenAt), asc(tickets.id))
    .limit(TRACE_CORRELATION.maxTimeCandidates);
  const matches: TraceMatch[] = [];
  for (const candidate of candidates) {
    if (candidate.fingerprintId === null) continue;
    const logSide = own.kind === 'log' ? own.fingerprintId : candidate.fingerprintId;
    if ((await distinctTraces(deps, logSide, since)) >= TRACE_CORRELATION.minShared) continue;
    const theirs = await loadStamps(deps, candidate.fingerprintId, candidate.keyParts.kind, range);
    const shared = coincidences(mine, theirs);
    const denominator = Math.min(mine.length, theirs.length);
    const ratio = denominator === 0 ? 0 : shared / denominator;
    if (shared < TRACE_CORRELATION.minShared || ratio < TRACE_CORRELATION.minRatio) continue;
    matches.push({
      ticketId: candidate.id,
      key: candidate.key,
      kind: candidate.keyParts.kind,
      shared,
      ratio,
      method: 'time',
    });
  }
  matches.sort((a, b) => b.shared - a.shared || a.ticketId.localeCompare(b.ticketId));
  if (own.kind === 'log') {
    const [top, runnerUp] = matches;
    return top !== undefined && runnerUp?.shared === top.shared ? [] : matches.slice(0, 1);
  }
  if (reverse) return matches;
  const agreed: TraceMatch[] = [];
  for (const match of matches) {
    const logTicket = await loadOwn(deps, match.ticketId, since);
    if (logTicket === null) continue;
    const best = await timeMatches(deps, logTicket, since, true);
    if (best[0]?.ticketId === own.ticketId) agreed.push(match);
  }
  return agreed;
}

export async function findTraceMatches(
  deps: CanonicalDeps,
  ticketId: string,
): Promise<{ own: ErrorEventKind; matches: TraceMatch[] } | null> {
  const since = deps.clock.toDate(deps.clock.now().subtract({ milliseconds: TRACE_CORRELATION.windowMs }));
  const own = await loadOwn(deps, ticketId, since);
  if (own === null) return null;
  const traced = own.traceErrorSources.size >= TRACE_CORRELATION.minShared;
  const byTrace = traced ? await traceMatches(deps, own, since) : [];
  const byTime = traced && own.kind === 'log' ? [] : await timeMatches(deps, own, since, false);
  const taken = new Set(byTrace.map((match) => match.ticketId));
  const matches = [...byTrace, ...byTime.filter((match) => !taken.has(match.ticketId))];
  matches.sort((a, b) => b.shared - a.shared || a.ticketId.localeCompare(b.ticketId));
  return { own: own.kind, matches };
}

function reasonFor(match: TraceMatch): string {
  const overlap = `${Math.round(match.ratio * 100)}% overlap`;
  if (match.method === 'time') {
    return `time-correlation: ${match.shared} events within ${TRACE_CORRELATION.coincidenceMs} ms, ${overlap}`;
  }
  return `trace-correlation: ${match.shared} shared traces, ${overlap}`;
}

export async function applyTraceCorrelation(deps: CanonicalDeps, ticketId: string): Promise<TraceCorrelation> {
  const found = await findTraceMatches(deps, ticketId);
  if (found === null || found.matches.length === 0) return NONE;
  if (found.own === 'log') {
    const canonical = found.matches.find((match) => match.kind === 'span');
    if (canonical === undefined) return NONE;
    const result = await attachTicket(deps, {
      ticketId,
      canonicalTicketId: canonical.ticketId,
      reason: reasonFor(canonical),
      actor: SYSTEM_JOB_ACTOR,
    });
    return result.status === 'attached' || result.status === 'unchanged'
      ? { attachedTo: canonical.ticketId, absorbed: [] }
      : NONE;
  }
  const absorbed: string[] = [];
  for (const match of found.matches) {
    if (match.kind !== 'log') continue;
    const result = await attachTicket(deps, {
      ticketId: match.ticketId,
      canonicalTicketId: ticketId,
      reason: reasonFor(match),
      actor: SYSTEM_JOB_ACTOR,
    });
    if (result.status === 'attached' || result.status === 'unchanged') absorbed.push(match.ticketId);
  }
  return { attachedTo: null, absorbed };
}

export type CorrelationCandidate = { ticketId: string };

export async function listCorrelationCandidates(
  db: DbExecutor,
  access: ProjectAccess,
  input: { activeSince: Date; checkedBefore: Date; limit: number },
): Promise<CorrelationCandidate[]> {
  return db
    .select({ ticketId: tickets.id })
    .from(tickets)
    .innerJoin(fingerprints, eq(fingerprints.id, tickets.fingerprintId))
    .where(
      and(
        isNull(tickets.deletedAt),
        isNull(tickets.closedAt),
        isNull(tickets.canonicalTicketId),
        eq(tickets.source, 'error'),
        visibleTickets(access),
        gte(fingerprints.lastSeenAt, input.activeSince),
        or(isNull(tickets.correlationCheckedAt), lt(tickets.correlationCheckedAt, input.checkedBefore)),
      ),
    )
    .orderBy(sql`${tickets.correlationCheckedAt} asc nulls first`, asc(tickets.createdAt), asc(tickets.id))
    .limit(input.limit);
}

export async function markCorrelationChecked(
  deps: { db: DbExecutor; clock: DateUtility; access: ProjectAccess },
  input: { ticketId: string },
): Promise<void> {
  await deps.db
    .update(tickets)
    .set({ correlationCheckedAt: deps.clock.nowDate() })
    .where(and(eq(tickets.id, input.ticketId), visibleTickets(deps.access)));
}
