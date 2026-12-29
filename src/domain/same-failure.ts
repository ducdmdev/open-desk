import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { fingerprintAliases } from '@desk/database/schemas/fingerprint-aliases.ts';
import { type ErrorEventKind, type FingerprintKeyParts, fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { attachTicket, CANONICAL_FIELD } from '@desk/domain/canonical-tickets.ts';
import { actorLabel, type DeskTx, SYSTEM_JOB_ACTOR, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { updateFields } from '@desk/domain/tickets.ts';
import { lockWorkflowShared } from '@desk/domain/workflow.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { RedactedFrame } from '@desk/utilities/redact.ts';
import { textDigest } from '@desk/utilities/storable-text.ts';
import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, ne, notInArray, or, sql } from 'drizzle-orm';

const TRACE_LOCK = 'desk.trace';
const SERVICE_LOCK = 'desk.service';
const FAILURE_LOCK = 'desk.failure';
const WINDOW_MS = 10 * 60_000;
const MAX_REPORTS = 500;
const MIN_SHARED_TEXT = 12;
const COMPARED_TEXT = 500;
const MAX_GROUPED = 10;
const MAX_MEMBERS = 200;

export const SAME_FAILURE_REASON = 'same-failure: one trace, one exception';

export type FailureReport = {
  kind: ErrorEventKind;
  operation: string | null;
  errorCode: string | null;
  exceptionType: string | null;
  message: string;
  frames: RedactedFrame[];
  spanId: string | null;
  coveredSpanIds?: string[];
  ancestorSpanIds?: string[];
};

export type Normalize = (message: string) => string;

type StoredReport = FailureReport & {
  id: string;
  fingerprintId: string | null;
  reportHash: string | null;
  counted: boolean;
};

type Match = StoredReport & { fingerprintId: string };

export type SameFailure = { matches: Match[]; reports: StoredReport[]; framed: boolean };

type Naming = Pick<FailureReport, 'errorCode' | 'exceptionType'>;
type Names = { codes: string[]; types: string[] };

function isNamed(report: Naming): boolean {
  return report.exceptionType !== null || report.errorCode !== null;
}

function isSilent(report: FailureReport): boolean {
  return report.kind === 'span' && !isNamed(report) && report.message === '';
}

function differ(left: string | null, right: string | null): boolean {
  return left !== null && right !== null && left !== right;
}

function sameName(left: Naming, right: Naming): boolean {
  return (
    (left.exceptionType !== null && left.exceptionType === right.exceptionType) ||
    (left.errorCode !== null && left.errorCode === right.errorCode)
  );
}

function namesOf(items: readonly Naming[]): Names {
  return {
    codes: items.flatMap((item) => item.errorCode ?? []),
    types: items.flatMap((item) => item.exceptionType ?? []),
  };
}

function isNameless(names: Names): boolean {
  return names.codes.length === 0 && names.types.length === 0;
}

function shares(left: readonly string[], right: readonly string[]): boolean {
  return left.some((name) => right.includes(name));
}

function clashes(left: readonly string[], right: readonly string[]): boolean {
  return left.length > 0 && right.length > 0 && !shares(left, right);
}

function namesFit(left: Names, right: Names): boolean {
  if (isNameless(left) || isNameless(right)) return true;
  if (clashes(left.codes, right.codes) || clashes(left.types, right.types)) return false;
  return shares(left.codes, right.codes) || shares(left.types, right.types);
}

function sameText(left: string, right: string): boolean {
  return left !== '' && left === right;
}

function containedText(left: string, right: string): boolean {
  const [shorter, longer] = left.length <= right.length ? [left, right] : [right, left];
  return shorter.length >= MIN_SHARED_TEXT && longer.includes(shorter.slice(0, COMPARED_TEXT));
}

function sameFrames(left: FailureReport, right: FailureReport): boolean {
  return (
    left.frames.length > 0 &&
    left.frames.length === right.frames.length &&
    left.frames.every((frame, index) => {
      const other = right.frames[index];
      return (
        other !== undefined &&
        frame.file === other.file &&
        frame.line === other.line &&
        frame.function === other.function
      );
    })
  );
}

function covered(report: FailureReport): string[] {
  const own = report.coveredSpanIds ?? [];
  return report.spanId === null ? own : [report.spanId, ...own];
}

function sameSpan(left: FailureReport, right: FailureReport): boolean {
  const own = new Set(covered(left));
  return covered(right).some((id) => own.has(id));
}

type Links = Map<string, (readonly string[])[]>;

function link(links: Links, from: readonly string[], to: readonly string[]): void {
  if (to.length === 0) return;
  for (const id of from) {
    const known = links.get(id);
    if (known === undefined) links.set(id, [to]);
    else known.push(to);
  }
}

function reachable(start: readonly string[], links: Links): Set<string> {
  const found = new Set<string>();
  const followed = new Set<readonly string[]>();
  const queue = [...start];
  for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
    for (const list of links.get(next) ?? []) {
      if (followed.has(list)) continue;
      followed.add(list);
      for (const id of list) {
        if (found.has(id)) continue;
        found.add(id);
        queue.push(id);
      }
    }
  }
  return found;
}

type InOneLine = (earlier: FailureReport) => boolean;

function lineOf(report: FailureReport, earlier: readonly FailureReport[]): InOneLine {
  const above: Links = new Map();
  const below: Links = new Map();
  for (const item of [report, ...earlier]) {
    const own = covered(item);
    link(above, own, item.ancestorSpanIds ?? []);
    link(below, item.ancestorSpanIds ?? [], own);
  }
  const higher = reachable(covered(report), above);
  const lower = reachable(covered(report), below);
  return (item) => covered(item).some((id) => higher.has(id) || lower.has(id));
}

function textOrFramesAgree(report: FailureReport, earlier: FailureReport, template: Normalize): boolean {
  if (sameText(report.message, earlier.message)) return true;
  if (!sameName(report, earlier)) return false;
  if (report.message !== '' && template(report.message) === template(earlier.message)) return true;
  const wordless = report.message === '' && earlier.message === '';
  const unframed = report.frames.length === 0 || earlier.frames.length === 0;
  return sameFrames(report, earlier) || (wordless && unframed);
}

type Among = { inOneLine: InOneLine; template: Normalize };

function sameFailure(report: FailureReport, earlier: FailureReport, among: Among): boolean {
  if (differ(report.exceptionType, earlier.exceptionType) || differ(report.errorCode, earlier.errorCode)) return false;
  if (report.kind === 'log' && earlier.kind === 'log') {
    return sameName(report, earlier) && sameFrames(report, earlier);
  }
  const wrapped = containedText(report.message, earlier.message);
  if (report.kind === 'span' && earlier.kind === 'span') {
    if (!among.inOneLine(earlier)) return false;
    if (!isNamed(report) && isNamed(earlier)) return true;
    return wrapped || textOrFramesAgree(report, earlier, among.template);
  }
  if (isSilent(report)) return isNamed(earlier) && sameSpan(report, earlier);
  if (wrapped && (sameName(report, earlier) || sameSpan(report, earlier))) return true;
  return textOrFramesAgree(report, earlier, among.template);
}

export async function lockTrace(tx: DeskTx, projectId: string, traceId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${TRACE_LOCK}), hashtext(${`${projectId}:${traceId}`}))`);
}

export async function lockService(
  tx: DeskTx,
  input: { projectId: string; service: string; alone: boolean },
): Promise<void> {
  const lock = input.alone ? sql`pg_advisory_xact_lock` : sql`pg_advisory_xact_lock_shared`;
  const key = `${input.projectId}:${input.service}`;
  await tx.execute(sql`select ${lock}(hashtext(${SERVICE_LOCK}), hashtext(${key}))`);
}

export async function lockTicketsInReach(
  tx: DeskTx,
  input: { projectId: string; hash: string; reports: readonly StoredReport[] },
): Promise<void> {
  const { projectId, reports } = input;
  const hashes = [...new Set([input.hash, ...reports.flatMap((report) => report.reportHash ?? [])])];
  const aliased = tx
    .select({ fingerprintId: fingerprintAliases.fingerprintId })
    .from(fingerprintAliases)
    .where(and(eq(fingerprintAliases.projectId, projectId), inArray(fingerprintAliases.hash, hashes)));
  const named = tx
    .select({ fingerprintId: fingerprints.id })
    .from(fingerprints)
    .where(
      and(
        eq(fingerprints.projectId, projectId),
        inArray(fingerprints.hash, [...hashes, ...hashes.map(sharedTextHash)]),
      ),
    );
  const roots = tx
    .select({ id: sql<string>`coalesce(${tickets.canonicalTicketId}, ${tickets.id})` })
    .from(tickets)
    .where(
      or(
        inArray(tickets.fingerprintId, [...new Set(reports.flatMap((report) => report.fingerprintId ?? []))]),
        inArray(tickets.fingerprintId, aliased),
        inArray(tickets.fingerprintId, named),
      ),
    );
  await tx
    .select({ id: tickets.id })
    .from(tickets)
    .where(or(inArray(tickets.id, roots), inArray(tickets.canonicalTicketId, roots)))
    .orderBy(asc(tickets.id))
    .for('no key update');
}

type Occurrence = { projectId: string; traceId: string; service: string; occurredAt: Date; eventId: string };

export async function reportsOfTrace(tx: DeskTx, clock: DateUtility, at: Occurrence): Promise<StoredReport[]> {
  const centre = clock.fromDate(at.occurredAt);
  const from = clock.toDate(centre.subtract({ milliseconds: WINDOW_MS }));
  const to = clock.toDate(centre.add({ milliseconds: WINDOW_MS }));
  return tx
    .select({
      id: errorEvents.id,
      kind: errorEvents.kind,
      operation: errorEvents.operation,
      errorCode: errorEvents.errorCode,
      exceptionType: errorEvents.exceptionType,
      message: errorEvents.messageRedacted,
      frames: errorEvents.frames,
      spanId: errorEvents.spanId,
      coveredSpanIds: errorEvents.coveredSpanIds,
      ancestorSpanIds: errorEvents.ancestorSpanIds,
      fingerprintId: errorEvents.fingerprintId,
      reportHash: errorEvents.reportHash,
      counted: errorEvents.counted,
    })
    .from(errorEvents)
    .innerJoin(errorSources, eq(errorSources.id, errorEvents.errorSourceId))
    .where(
      and(
        eq(errorEvents.traceId, at.traceId),
        eq(errorEvents.service, at.service),
        eq(errorSources.projectId, at.projectId),
        ne(errorEvents.id, at.eventId),
        isNull(errorEvents.deletedAt),
        gte(errorEvents.occurredAt, from),
        lte(errorEvents.occurredAt, to),
      ),
    )
    .orderBy(asc(errorEvents.createdAt), asc(errorEvents.id))
    .limit(MAX_REPORTS);
}

export function findSameFailure(
  report: FailureReport,
  earlier: StoredReport[],
  normalize: Normalize,
): SameFailure | null {
  const templates = new Map<string, string>();
  const template = (message: string): string => {
    const known = templates.get(message);
    if (known !== undefined) return known;
    const made = normalize(message);
    templates.set(message, made);
    return made;
  };
  const signature = (item: FailureReport) =>
    JSON.stringify([item.kind, item.operation, item.errorCode, item.exceptionType, template(item.message)]);
  const counts = new Map<string, number>();
  for (const item of earlier) counts.set(signature(item), (counts.get(signature(item)) ?? 0) + 1);
  const own = signature(report);
  const before = counts.get(own) ?? 0;
  const framed = earlier.some((item) => item.frames.length > 0);
  const among = { inOneLine: lineOf(report, earlier), template };
  const matches = earlier.flatMap((item) => {
    const theirs = signature(item);
    const unpaired = theirs !== own && (counts.get(theirs) ?? 0) > before;
    const { fingerprintId } = item;
    return fingerprintId !== null && unpaired && sameFailure(report, item, among) ? [{ ...item, fingerprintId }] : [];
  });
  return matches.length === 0 ? null : { matches, reports: earlier, framed };
}

async function openTicketOf(tx: DeskTx, fingerprintId: string) {
  const [row] = await tx
    .select({
      id: tickets.id,
      key: tickets.key,
      title: tickets.title,
      evidence: tickets.evidence,
      createdAt: tickets.createdAt,
      closedAt: tickets.closedAt,
      canonicalTicketId: tickets.canonicalTicketId,
    })
    .from(tickets)
    .where(and(eq(tickets.fingerprintId, fingerprintId), isNull(tickets.deletedAt)))
    .limit(1);
  return row;
}

type Group = { root: string; members: string[]; names: Names };

async function groupOf(tx: DeskTx, fingerprintId: string): Promise<Group> {
  const ticket = await openTicketOf(tx, fingerprintId);
  const rootTicket = ticket?.canonicalTicketId ?? ticket?.id;
  const linked =
    rootTicket === undefined
      ? []
      : await tx
          .select({ ticketId: tickets.id, fingerprintId: tickets.fingerprintId })
          .from(tickets)
          .where(
            and(or(eq(tickets.id, rootTicket), eq(tickets.canonicalTicketId, rootTicket)), isNull(tickets.deletedAt)),
          )
          .limit(MAX_MEMBERS);
  const root = linked.find((row) => row.ticketId === rootTicket)?.fingerprintId ?? fingerprintId;
  const members = [...new Set([fingerprintId, ...linked.flatMap((row) => row.fingerprintId ?? [])])];
  const held = await tx
    .select({ errorCode: fingerprints.errorCode, exceptionType: fingerprints.exceptionType })
    .from(fingerprints)
    .where(inArray(fingerprints.id, members));
  return { root, members, names: namesOf(held) };
}

export type Home = { hash: string; fingerprintId: string | null };

type Print = { hash: string; parts: FingerprintKeyParts };

async function isUsedElsewhere(tx: DeskTx, projectId: string, parts: FingerprintKeyParts, members: string[]) {
  if (parts.messageTemplate === '') return false;
  const [other] = await tx
    .select({ id: fingerprints.id })
    .from(fingerprints)
    .where(
      and(
        eq(fingerprints.projectId, projectId),
        sql`${fingerprints.keyParts}->>'service' = ${parts.service}`,
        sql`${fingerprints.keyParts}->>'messageTemplate' = ${parts.messageTemplate}`,
        or(isNotNull(fingerprints.errorCode), isNotNull(fingerprints.exceptionType)),
        notInArray(fingerprints.id, members),
      ),
    )
    .limit(1);
  return other !== undefined;
}

async function aliasedHome(tx: DeskTx, projectId: string, print: Print, report: Naming): Promise<Home | string> {
  const at = and(eq(fingerprintAliases.projectId, projectId), eq(fingerprintAliases.hash, print.hash));
  const [alias] = await tx
    .select({ fingerprintId: fingerprintAliases.fingerprintId })
    .from(fingerprintAliases)
    .where(at);
  if (alias === undefined) return print.hash;
  const target = alias.fingerprintId;
  if (target === null) return sharedTextHash(print.hash);
  const group = await groupOf(tx, target);
  if (!namesFit(namesOf([report]), group.names)) return print.hash;
  if (!isNamed(report) && (await isUsedElsewhere(tx, projectId, print.parts, group.members))) {
    await tx.update(fingerprintAliases).set({ fingerprintId: null }).where(at);
    return sharedTextHash(print.hash);
  }
  const [held] = await tx.select({ hash: fingerprints.hash }).from(fingerprints).where(eq(fingerprints.id, target));
  return held === undefined ? print.hash : { hash: held.hash, fingerprintId: target };
}

async function lockFailure(tx: DeskTx, projectId: string, hash: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${FAILURE_LOCK}), hashtext(${`${projectId}:${hash}`}))`);
}

export async function homeOf(tx: DeskTx, projectId: string, print: Print, report: Naming): Promise<Home> {
  if (isNamed(report)) await lockFailure(tx, projectId, print.hash);
  const home = await aliasedHome(tx, projectId, print, report);
  if (typeof home !== 'string') return home;
  const [found] = await tx
    .select({ id: fingerprints.id })
    .from(fingerprints)
    .where(and(eq(fingerprints.projectId, projectId), eq(fingerprints.hash, home)));
  return { hash: home, fingerprintId: found?.id ?? null };
}

async function wasEverGrouped(tx: DeskTx, ticketId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: ticketHistory.id })
    .from(ticketHistory)
    .where(and(eq(ticketHistory.ticketId, ticketId), eq(ticketHistory.field, CANONICAL_FIELD)))
    .limit(1);
  return row !== undefined;
}

type Alias = { projectId: string; hash: string; fingerprintId: string | null };

function aliasRow(nested: TicketDeps, input: Alias) {
  return {
    id: nested.ids.generate(),
    ...input,
    createdAt: nested.clock.nowDate(),
    createdBy: actorLabel(SYSTEM_JOB_ACTOR),
  };
}

async function rememberAlias(nested: TicketDeps, tx: DeskTx, input: Alias): Promise<void> {
  await tx
    .insert(fingerprintAliases)
    .values(aliasRow(nested, input))
    .onConflictDoNothing({ target: [fingerprintAliases.projectId, fingerprintAliases.hash] });
}

async function bindText(nested: TicketDeps, tx: DeskTx, input: Alias): Promise<string | null> {
  const [muted] = await tx
    .select({ id: fingerprints.id })
    .from(fingerprints)
    .where(
      and(eq(fingerprints.projectId, input.projectId), eq(fingerprints.hash, input.hash), eq(fingerprints.muted, true)),
    )
    .limit(1);
  if (muted !== undefined) return input.fingerprintId;
  const fingerprintId = input.fingerprintId === null ? null : (await groupOf(tx, input.fingerprintId)).root;
  const [row] = await tx
    .insert(fingerprintAliases)
    .values(aliasRow(nested, { ...input, fingerprintId }))
    .onConflictDoUpdate({
      target: [fingerprintAliases.projectId, fingerprintAliases.hash],
      set: {
        fingerprintId: sql`case when ${fingerprintAliases.fingerprintId} = excluded.fingerprint_id then excluded.fingerprint_id end`,
      },
    })
    .returning({ fingerprintId: fingerprintAliases.fingerprintId });
  return row?.fingerprintId ?? null;
}

async function isSharedText(tx: DeskTx, projectId: string, hashes: string[]): Promise<boolean> {
  if (hashes.length === 0) return false;
  const [row] = await tx
    .select({ id: fingerprintAliases.id })
    .from(fingerprintAliases)
    .where(
      and(
        eq(fingerprintAliases.projectId, projectId),
        inArray(fingerprintAliases.hash, hashes),
        isNull(fingerprintAliases.fingerprintId),
      ),
    )
    .limit(1);
  return row !== undefined;
}

type Excerpt = (of: Pick<FailureReport, 'message' | 'frames'>) => string;
type TitleParts = Pick<FingerprintKeyParts, 'service' | 'operation' | 'codeOrType' | 'messageTemplate'>;

export type AnotherView = {
  projectId: string;
  traceId: string;
  eventId: string;
  hash: string;
  parts: FingerprintKeyParts;
  report: FailureReport;
  earlier: SameFailure;
  excerpt: Excerpt;
  title: (parts: TitleParts) => string;
};

export type Stray = { fingerprintId: string; traceId: string; reports: StoredReport[] };

export type Filed = { status: 'joined' } | { status: 'separate'; stray: Stray | null };

function countedOf(stray: Stray): number {
  return stray.reports.filter((report) => report.counted).length;
}

function textsOf(stray: Stray): string[] {
  return [...new Set(stray.reports.flatMap((report) => report.reportHash ?? []))];
}

function sharedTextHash(hash: string): string {
  return textDigest(`several|${hash}`);
}

type Addition = {
  fingerprintId: string;
  report: FailureReport;
  framed: boolean;
  message: string;
  excerpt: Excerpt;
};

async function completeEvidence(nested: TicketDeps, tx: DeskTx, addition: Addition): Promise<void> {
  const { report, framed, message, excerpt } = addition;
  const ticket = await openTicketOf(tx, addition.fingerprintId);
  const evidence = ticket?.evidence;
  if (ticket === undefined || evidence === null || evidence === undefined) return;
  const exceptionType = evidence.exceptionType ?? report.exceptionType;
  const errorCode = evidence.errorCode ?? report.errorCode;
  const addsFrames = !framed && report.frames.length > 0;
  const unchanged = !addsFrames && exceptionType === evidence.exceptionType && errorCode === evidence.errorCode;
  if (unchanged) return;
  const text = addsFrames ? excerpt({ message: message || report.message, frames: report.frames }) : evidence.excerpt;
  await updateFields(nested, {
    key: ticket.key,
    patch: { evidence: { ...evidence, exceptionType, errorCode, excerpt: text } },
    actor: SYSTEM_JOB_ACTOR,
  });
}

async function join(tx: DeskTx, view: AnotherView, fingerprintId: string, lone?: StoredReport): Promise<void> {
  const { report } = view;
  const takesCount = lone?.counted === true;
  if (takesCount) await tx.update(errorEvents).set({ counted: false }).where(eq(errorEvents.id, lone.id));
  await tx
    .update(errorEvents)
    .set({ fingerprintId, reportHash: view.hash, counted: takesCount })
    .where(eq(errorEvents.id, view.eventId));
  const missing = [
    ...(report.errorCode === null ? [] : [isNull(fingerprints.errorCode)]),
    ...(report.exceptionType === null ? [] : [isNull(fingerprints.exceptionType)]),
  ];
  if (missing.length === 0) return;
  await tx
    .update(fingerprints)
    .set({
      errorCode: sql`coalesce(${fingerprints.errorCode}, ${report.errorCode})`,
      exceptionType: sql`coalesce(${fingerprints.exceptionType}, ${report.exceptionType})`,
    })
    .where(and(eq(fingerprints.id, fingerprintId), or(...missing)));
}

async function groupTickets(
  nested: TicketDeps,
  tx: DeskTx,
  input: { projectId: string; left: string; right: string },
): Promise<string | null> {
  const { projectId, left, right } = input;
  const one = await openTicketOf(tx, left);
  const other = await openTicketOf(tx, right);
  if (one === undefined || other === undefined) return null;
  if (!namesFit((await groupOf(tx, left)).names, (await groupOf(tx, right)).names)) return null;
  const leftIsOlder = one.createdAt <= other.createdAt;
  const [older, newer] = leftIsOlder ? [one, other] : [other, one];
  if (newer.closedAt !== null || newer.canonicalTicketId !== null || (await wasEverGrouped(tx, newer.id))) return null;
  const attached = await attachTicket(
    { db: tx, clock: nested.clock, ids: nested.ids, access: nested.access },
    { ticketId: newer.id, canonicalTicketId: older.id, reason: SAME_FAILURE_REASON, actor: SYSTEM_JOB_ACTOR },
  );
  if (attached.status !== 'attached') return null;
  const [canonical, child] = leftIsOlder ? [left, right] : [right, left];
  await tx
    .update(fingerprintAliases)
    .set({ fingerprintId: canonical })
    .where(eq(fingerprintAliases.fingerprintId, child));
  const [held] = await tx.select({ hash: fingerprints.hash }).from(fingerprints).where(eq(fingerprints.id, child));
  if (held !== undefined) await rememberAlias(nested, tx, { projectId, hash: held.hash, fingerprintId: canonical });
  return canonical;
}

async function viewOf(nested: TicketDeps, tx: DeskTx, view: AnotherView, match: Match): Promise<Filed> {
  const { projectId, hash, report, earlier, excerpt } = view;
  const [own] = await tx
    .select({ id: fingerprints.id })
    .from(fingerprints)
    .where(and(eq(fingerprints.projectId, projectId), eq(fingerprints.hash, hash)))
    .limit(1);
  const others = earlier.matches
    .filter((item) => item.fingerprintId !== match.fingerprintId && sameName(report, item))
    .map((item) => item.fingerprintId);
  const separate = own !== undefined && sameName(report, match) ? [own.id] : [];
  let target = match.fingerprintId;
  for (const other of new Set([...separate, ...[...new Set(others)].slice(0, MAX_GROUPED)])) {
    if (other === target) continue;
    target = (await groupTickets(nested, tx, { projectId, left: other, right: target })) ?? target;
  }
  if (own === undefined) await rememberAlias(nested, tx, { projectId, hash, fingerprintId: target });
  if (match.kind === 'log' && !isNamed(match) && match.reportHash !== null) {
    await bindText(nested, tx, { projectId, hash: match.reportHash, fingerprintId: target });
  }
  await join(tx, view, target, isNamed(match) ? undefined : match);
  await completeEvidence(nested, tx, {
    fingerprintId: target,
    report,
    framed: earlier.framed,
    message: match.message,
    excerpt,
  });
  return { status: 'joined' };
}

function ownSpanFirst<T extends FailureReport>(report: FailureReport, items: readonly T[]): T[] {
  return [...items].sort((left, right) => Number(sameSpan(report, right)) - Number(sameSpan(report, left)));
}

function freeFirst(report: FailureReport, items: readonly Match[]): Match[] {
  return ownSpanFirst(report, items).sort((left, right) => Number(right.counted) - Number(left.counted));
}

async function joinNameless(nested: TicketDeps, tx: DeskTx, view: AnotherView): Promise<Filed> {
  const { projectId, hash, report, earlier, excerpt } = view;
  const named = ownSpanFirst(report, earlier.matches.filter(isNamed));
  const chosen = named[0] ?? ownSpanFirst(report, earlier.matches)[0];
  if (chosen === undefined) return { status: 'separate', stray: null };
  const target = chosen.fingerprintId;
  if (report.kind === 'log') {
    for (const fingerprintId of new Set(named.map((item) => item.fingerprintId))) {
      if ((await bindText(nested, tx, { projectId, hash, fingerprintId })) === null) break;
    }
  }
  await join(tx, view, target);
  await completeEvidence(nested, tx, {
    fingerprintId: target,
    report,
    framed: earlier.framed,
    message: chosen.message,
    excerpt,
  });
  return { status: 'joined' };
}

async function takesNameOf(
  nested: TicketDeps,
  tx: DeskTx,
  view: AnotherView,
  stray: Stray,
  match: Match,
): Promise<boolean> {
  const { projectId, traceId, hash, report, parts } = view;
  const ticket = await openTicketOf(tx, stray.fingerprintId);
  if (ticket === undefined || ticket.closedAt !== null || ticket.canonicalTicketId !== null) return false;
  const [held] = await tx
    .select({ count: fingerprints.count, muted: fingerprints.muted, keyParts: fingerprints.keyParts })
    .from(fingerprints)
    .where(eq(fingerprints.id, stray.fingerprintId))
    .for('no key update');
  if (held === undefined || held.muted || held.count > countedOf(stray)) return false;
  if ((await wasEverGrouped(tx, ticket.id)) || (await isSharedText(tx, projectId, textsOf(stray)))) return false;
  await tx
    .update(fingerprints)
    .set({ keyParts: parts, errorCode: report.errorCode, exceptionType: report.exceptionType })
    .where(eq(fingerprints.id, stray.fingerprintId));
  const { evidence } = ticket;
  const excerpt =
    report.frames.length === 0
      ? evidence?.excerpt
      : view.excerpt({ message: match.message || report.message, frames: report.frames });
  const retitled = ticket.title === view.title(held.keyParts) ? { title: view.title(parts) } : {};
  const named =
    evidence === null || evidence === undefined
      ? {}
      : {
          evidence: {
            ...evidence,
            exceptionType: report.exceptionType,
            errorCode: report.errorCode,
            traceIds: [traceId],
            excerpt: excerpt ?? evidence.excerpt,
          },
        };
  await updateFields(nested, { key: ticket.key, patch: { ...retitled, ...named }, actor: SYSTEM_JOB_ACTOR });
  await rememberAlias(nested, tx, { projectId, hash, fingerprintId: stray.fingerprintId });
  for (const text of textsOf(stray)) {
    await bindText(nested, tx, { projectId, hash: text, fingerprintId: stray.fingerprintId });
  }
  await join(tx, view, stray.fingerprintId, match);
  return true;
}

async function isAtPlace(tx: DeskTx, fingerprintId: string, operation: string | null): Promise<boolean> {
  if (operation === null) return true;
  const [held] = await tx
    .select({ keyParts: fingerprints.keyParts })
    .from(fingerprints)
    .where(eq(fingerprints.id, fingerprintId));
  return held?.keyParts.operation === operation;
}

async function fileBesideLoneReport(
  nested: TicketDeps,
  tx: DeskTx,
  view: AnotherView,
  match: Match,
  group: Group,
): Promise<Filed> {
  const { projectId, traceId, hash, report, earlier, parts } = view;
  const home = await homeOf(tx, projectId, { hash, parts }, report);
  if (home.fingerprintId !== null && group.members.includes(home.fingerprintId)) {
    return viewOf(nested, tx, view, match);
  }
  const inTrace = earlier.reports.filter((item) => item.fingerprintId === match.fingerprintId && !isNamed(item));
  const nameless = isNameless(group.names);
  const stray = { fingerprintId: match.fingerprintId, traceId, reports: inTrace };
  if (home.fingerprintId === null) {
    if (nameless) {
      if (await takesNameOf(nested, tx, view, stray, match)) return { status: 'joined' };
    } else if (namesFit(namesOf([report]), group.names)) {
      if (await isAtPlace(tx, match.fingerprintId, parts.operation)) return viewOf(nested, tx, view, match);
    }
  }
  const views = nameless ? inTrace.filter((item) => !item.counted) : [];
  return { status: 'separate', stray: { ...stray, reports: [match, ...views] } };
}

function isClaimed(log: Match, reports: readonly StoredReport[], members: readonly string[]): boolean {
  return reports.some(
    (item) =>
      isNamed(item) && item.fingerprintId !== null && members.includes(item.fingerprintId) && sameSpan(item, log),
  );
}

async function fileBesideLentLog(tx: DeskTx, view: AnotherView, match: Match, group: Group): Promise<Filed> {
  const { projectId, traceId, hash, parts, report } = view;
  const home = await homeOf(tx, projectId, { hash, parts }, report);
  if (home.fingerprintId !== null && group.members.includes(home.fingerprintId)) {
    return { status: 'separate', stray: null };
  }
  return { status: 'separate', stray: { fingerprintId: match.fingerprintId, traceId, reports: [match] } };
}

async function fileNamed(nested: TicketDeps, tx: DeskTx, view: AnotherView): Promise<Filed> {
  const { report, earlier } = view;
  const own = namesOf([report]);
  for (const match of earlier.matches.filter(isNamed)) {
    if (namesFit(own, (await groupOf(tx, match.fingerprintId)).names)) return viewOf(nested, tx, view, match);
  }
  const unnamed = earlier.matches.filter((item) => !isNamed(item));
  for (const match of freeFirst(report, unnamed)) {
    if (!match.counted && !sameSpan(report, match)) continue;
    const group = await groupOf(tx, match.fingerprintId);
    if (match.counted) return fileBesideLoneReport(nested, tx, view, match, group);
    if (!namesFit(own, group.names)) continue;
    if (isClaimed(match, earlier.reports, group.members)) return viewOf(nested, tx, view, match);
    return fileBesideLentLog(tx, view, match, group);
  }
  return { status: 'separate', stray: null };
}

export async function recordAnotherView(nested: TicketDeps, tx: DeskTx, view: AnotherView): Promise<Filed> {
  if (isSilent(view.report)) return { status: 'joined' };
  await lockWorkflowShared(tx);
  return isNamed(view.report) ? fileNamed(nested, tx, view) : joinNameless(nested, tx, view);
}

async function retire(nested: TicketDeps, tx: DeskTx, input: { from: string; into: string }): Promise<void> {
  const ticket = await openTicketOf(tx, input.from);
  const target = await openTicketOf(tx, input.into);
  if (ticket === undefined || target === undefined) return;
  if (ticket.closedAt !== null || ticket.canonicalTicketId !== null || (await wasEverGrouped(tx, ticket.id))) return;
  const attached = await attachTicket(
    { db: tx, clock: nested.clock, ids: nested.ids, access: nested.access },
    {
      ticketId: ticket.id,
      canonicalTicketId: target.canonicalTicketId ?? target.id,
      reason: SAME_FAILURE_REASON,
      actor: SYSTEM_JOB_ACTOR,
    },
  );
  if (attached.status !== 'attached') return;
  await tx
    .update(fingerprintAliases)
    .set({ fingerprintId: input.into })
    .where(eq(fingerprintAliases.fingerprintId, input.from));
}

export type TakeOver = { projectId: string; into: string; stray: Stray; report: FailureReport; excerpt: Excerpt };

export async function takeOver(nested: TicketDeps, tx: DeskTx, input: TakeOver): Promise<void> {
  const { projectId, into, stray, report, excerpt } = input;
  const moved = countedOf(stray);
  const [held] = await tx
    .select({
      hash: fingerprints.hash,
      count: fingerprints.count,
      muted: fingerprints.muted,
      errorCode: fingerprints.errorCode,
      exceptionType: fingerprints.exceptionType,
    })
    .from(fingerprints)
    .where(eq(fingerprints.id, stray.fingerprintId))
    .for('no key update');
  await tx
    .update(errorEvents)
    .set({ fingerprintId: into, counted: false })
    .where(
      inArray(
        errorEvents.id,
        stray.reports.map((item) => item.id),
      ),
    );
  await tx
    .update(fingerprints)
    .set({
      count: sql`greatest(${fingerprints.count} - ${moved}, 0)`,
      ...(moved === 0 ? {} : { sampleTraceIds: sql`array_remove(${fingerprints.sampleTraceIds}, ${stray.traceId})` }),
    })
    .where(eq(fingerprints.id, stray.fingerprintId));
  const texts = textsOf(stray);
  for (const text of texts) await bindText(nested, tx, { projectId, hash: text, fingerprintId: into });
  const framed = stray.reports.find((item) => item.frames.length > 0);
  if (framed !== undefined) {
    await completeEvidence(nested, tx, {
      fingerprintId: into,
      report: framed,
      framed: report.frames.length > 0,
      message: report.message,
      excerpt,
    });
  }
  if (held === undefined || held.count > moved || held.muted || !isNameless(namesOf([held]))) return;
  if (texts.some((text) => sharedTextHash(text) === held.hash)) return;
  await retire(nested, tx, { from: stray.fingerprintId, into });
}
