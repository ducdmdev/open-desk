import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { visibleRecords, visibleTickets } from '@desk/domain/project-access.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import type { TicketRelations } from '@desk/domain/ticket-relations.ts';
import { loadTitleFacts } from '@desk/domain/ticket-rows.ts';
import { shownHistory, titleWithoutIssueNumber } from '@desk/domain/tickets.ts';
import { and, asc, count, eq, inArray, isNull, sql } from 'drizzle-orm';

export type ErrorPlace = { service: string; operation: string | null };

export type PeerErrors = { key: string; count: number; lastSeenAt: string; muted: boolean };

export type LockedOut = { id: string; name: string };

export type PeerHeadline = { key: string; headline: string };

export type TicketPageFacts = {
  errorPlace?: ErrorPlace;
  historyTotal: number;
  peerErrors: PeerErrors[];
  peerHeadlines: PeerHeadline[];
  lockedOut: LockedOut[];
  projectLabels: string[];
};

const MAX_PROJECT_LABELS = 200;

type PageDeps = Pick<TicketDeps, 'db' | 'clock' | 'access'>;

type Subject = {
  id: string;
  fingerprintId: string | null;
  project: { key: string };
  assignees: readonly { id: string }[];
  relations: TicketRelations;
};

async function errorPlaceOf(deps: PageDeps, fingerprintId: string | null): Promise<ErrorPlace | null> {
  if (fingerprintId === null) return null;
  const [row] = await deps.db
    .select({ parts: fingerprints.keyParts })
    .from(fingerprints)
    .where(and(eq(fingerprints.id, fingerprintId), visibleRecords(deps.access, fingerprints)))
    .limit(1);
  return row === undefined ? null : { service: row.parts.service, operation: row.parts.operation };
}

async function historyTotalOf(deps: PageDeps, ticketId: string): Promise<number> {
  const [row] = await deps.db
    .select({ n: count() })
    .from(ticketHistory)
    .where(and(eq(ticketHistory.ticketId, ticketId), shownHistory(deps.db, deps.access)));
  return row?.n ?? 0;
}

function peerKeys({ parent, subTickets, blockedBy, blocks }: TicketRelations): string[] {
  const peers = [...(parent === null ? [] : [parent]), ...subTickets, ...blockedBy, ...blocks];
  return [...new Set(peers.map((peer) => peer.key))];
}

async function peerErrorsOf(deps: PageDeps, keys: readonly string[]): Promise<PeerErrors[]> {
  if (keys.length === 0) return [];
  const rows = await deps.db
    .select({
      key: tickets.key,
      count: fingerprints.count,
      lastSeenAt: fingerprints.lastSeenAt,
      muted: fingerprints.muted,
    })
    .from(tickets)
    .innerJoin(fingerprints, and(eq(fingerprints.id, tickets.fingerprintId), visibleRecords(deps.access, fingerprints)))
    .where(and(inArray(tickets.key, [...keys]), isNull(tickets.deletedAt), visibleTickets(deps.access)))
    .orderBy(asc(tickets.createdAt), asc(tickets.id));
  return rows.map((row) => ({ ...row, lastSeenAt: deps.clock.fromDate(row.lastSeenAt).toString() }));
}

async function lockedOutOf(deps: PageDeps, ids: readonly string[]): Promise<LockedOut[]> {
  if (ids.length === 0) return [];
  const rows = await deps.db
    .select({ id: users.id, handle: users.handle, displayName: users.displayName })
    .from(users)
    .where(and(inArray(users.id, [...ids]), eq(users.disabled, true)))
    .orderBy(asc(users.handle));
  return rows.map(({ id, handle, displayName }) => ({ id, name: displayName?.trim() || handle }));
}

async function labelsOfProject(deps: PageDeps, projectKey: string): Promise<string[]> {
  const rows = await deps.db
    .selectDistinct({ label: sql<string>`unnest(${tickets.labels})` })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(and(eq(projects.key, projectKey), isNull(tickets.deletedAt), visibleTickets(deps.access)))
    .orderBy(sql`1`)
    .limit(MAX_PROJECT_LABELS);
  return rows.map((row) => row.label);
}

async function peerHeadlinesOf(
  deps: PageDeps,
  keys: readonly string[],
  githubVisible: boolean,
): Promise<PeerHeadline[]> {
  if (keys.length === 0) return [];
  const rows = await deps.db
    .select({
      id: tickets.id,
      key: tickets.key,
      title: tickets.title,
      source: tickets.source,
      evidence: tickets.evidence,
    })
    .from(tickets)
    .where(and(inArray(tickets.key, [...keys]), isNull(tickets.deletedAt), visibleTickets(deps.access)))
    .orderBy(asc(tickets.createdAt), asc(tickets.id));
  const titles = await loadTitleFacts(deps, rows);
  return rows.flatMap((row) => {
    const headline = titles.get(row.id)?.headline ?? row.title;
    if (headline === row.title) return [];
    return [{ key: row.key, headline: githubVisible ? headline : titleWithoutIssueNumber(headline) }];
  });
}

export async function loadTicketPageFacts(
  deps: PageDeps,
  subject: Subject,
  { grouped, githubVisible }: { grouped: readonly string[]; githubVisible: boolean },
): Promise<TicketPageFacts> {
  const peers = peerKeys(subject.relations);
  const [errorPlace, historyTotal, peerErrors, peerHeadlines, lockedOut, projectLabels] = await Promise.all([
    errorPlaceOf(deps, subject.fingerprintId),
    historyTotalOf(deps, subject.id),
    peerErrorsOf(deps, peers),
    peerHeadlinesOf(deps, [...new Set([...peers, ...grouped])], githubVisible),
    lockedOutOf(
      deps,
      subject.assignees.map((assignee) => assignee.id),
    ),
    labelsOfProject(deps, subject.project.key),
  ]);
  const place = errorPlace === null ? {} : { errorPlace };
  return { ...place, historyTotal, peerErrors, peerHeadlines, lockedOut, projectLabels };
}
