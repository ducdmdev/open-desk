import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { ticketRelations } from '@desk/database/schemas/ticket-relations.ts';
import { type TicketSeverity, tickets } from '@desk/database/schemas/tickets.ts';
import { type WorkflowCategory, workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { type ProjectAccess, visibleRecords, visibleTickets } from '@desk/domain/project-access.ts';
import type { DbExecutor, TicketDeps } from '@desk/domain/ticket-context.ts';
import { canonicalTicketKey, ticketKeyCondition, upperCaseTicketKey } from '@desk/domain/ticket-key.ts';
import { loadTitleFacts } from '@desk/domain/ticket-rows.ts';
import { type TextSearch, textSearch } from '@desk/domain/ticket-search.ts';
import { searchedTitle, titleWithoutIssueNumber } from '@desk/domain/tickets.ts';
import { and, asc, desc, eq, inArray, isNull, notInArray, type SQL, sql } from 'drizzle-orm';

export const LINK_KINDS = ['same', 'parent', 'blocked_by'] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

export const LINK_CANDIDATE_LIMIT = 30;
export const LINK_TEXT_MAX_LENGTH = 200;

export type LinkRefusal = 'self' | 'listed' | 'closed' | 'grouped' | 'part' | 'waits' | 'other_project' | 'no_error';

export type LinkCandidate = {
  key: string;
  title: string;
  headline: string;
  severity: TicketSeverity | null;
  project: { key: string; name: string };
  status: { key: string; name: string; category: WorkflowCategory; color: string };
  errors: { count: number; lastSeenAt: string } | null;
  refusal?: LinkRefusal;
};

export type LinkCandidatesResult = { status: 'found'; candidates: LinkCandidate[] } | { status: 'not_found' };

export type LinkCandidatesInput = { key: string; kind: LinkKind; text: string; githubVisible: boolean };

type SearchDeps = Pick<TicketDeps, 'db' | 'clock' | 'access'>;

type Subject = { id: string; projectId: string; source: string; canonicalTicketId: string | null };

async function dependentsOf(db: DbExecutor, kind: 'parent' | 'blocked_by', id: string): Promise<string[]> {
  const seen = new Set<string>([id]);
  let frontier = [id];
  while (frontier.length > 0) {
    const rows = await db
      .select({ id: ticketRelations.ticketId })
      .from(ticketRelations)
      .where(
        and(
          eq(ticketRelations.kind, kind),
          inArray(ticketRelations.relatedTicketId, frontier),
          isNull(ticketRelations.deletedAt),
        ),
      );
    frontier = rows.map((row) => row.id).filter((found) => !seen.has(found));
    for (const found of frontier) seen.add(found);
  }
  return [...seen];
}

async function targetsOf(db: DbExecutor, kind: 'parent' | 'blocked_by', id: string): Promise<string[]> {
  const rows = await db
    .select({ id: ticketRelations.relatedTicketId })
    .from(ticketRelations)
    .where(and(eq(ticketRelations.kind, kind), eq(ticketRelations.ticketId, id), isNull(ticketRelations.deletedAt)));
  return rows.map((row) => row.id);
}

async function allowed(db: DbExecutor, subject: Subject, kind: LinkKind): Promise<SQL | undefined | null> {
  if (kind === 'same') {
    if (subject.source !== 'error' || subject.canonicalTicketId !== null) return null;
    return and(
      eq(tickets.source, 'error'),
      eq(tickets.projectId, subject.projectId),
      isNull(tickets.canonicalTicketId),
      notInArray(tickets.id, [subject.id]),
    );
  }
  const excluded = [...(await dependentsOf(db, kind, subject.id)), ...(await targetsOf(db, kind, subject.id))];
  return and(
    notInArray(tickets.id, excluded),
    kind === 'blocked_by' ? sql`${workflowStatuses.category} <> 'done'` : undefined,
  );
}

function candidatesOf(tx: DbExecutor, access: ProjectAccess, search: TextSearch | null) {
  return tx
    .select({
      id: tickets.id,
      key: tickets.key,
      title: tickets.title,
      source: tickets.source,
      evidence: tickets.evidence,
      severity: tickets.severity,
      projectId: tickets.projectId,
      canonicalTicketId: tickets.canonicalTicketId,
      projectKey: projects.key,
      projectName: projects.name,
      statusKey: workflowStatuses.key,
      statusName: workflowStatuses.name,
      category: workflowStatuses.category,
      color: workflowStatuses.color,
      count: fingerprints.count,
      lastSeenAt: fingerprints.lastSeenAt,
    })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .leftJoin(fingerprints, and(eq(fingerprints.id, tickets.fingerprintId), visibleRecords(access, fingerprints)))
    .innerJoinLateral(search?.join ?? sql`(select) as ticket_text`, sql`true`)
    .$dynamic();
}

type Candidate = Awaited<ReturnType<typeof candidatesOf>>[number];

async function refusalOf(
  db: DbExecutor,
  subject: Subject,
  kind: LinkKind,
  candidate: Candidate,
): Promise<LinkRefusal | undefined> {
  if (candidate.id === subject.id) return 'self';
  if (kind === 'same') {
    if (candidate.canonicalTicketId === subject.id) return 'listed';
    if (candidate.canonicalTicketId !== null) return 'grouped';
    if (candidate.source !== 'error') return 'no_error';
    return candidate.projectId === subject.projectId ? undefined : 'other_project';
  }
  if ((await targetsOf(db, kind, subject.id)).includes(candidate.id)) return 'listed';
  if ((await dependentsOf(db, kind, subject.id)).includes(candidate.id)) return kind === 'parent' ? 'part' : 'waits';
  return kind === 'blocked_by' && candidate.category === 'done' ? 'closed' : undefined;
}

async function namedAsWritten(
  deps: SearchDeps,
  subject: Subject,
  input: LinkCandidatesInput,
  offered: readonly Candidate[],
): Promise<{ row: Candidate; refusal: LinkRefusal | undefined } | null> {
  const key = upperCaseTicketKey(input.text.trim());
  if (canonicalTicketKey(key) === null || offered.some((row) => row.key === key)) return null;
  const [row] = await candidatesOf(deps.db, deps.access, null).where(
    and(ticketKeyCondition(key), isNull(tickets.deletedAt), visibleTickets(deps.access)),
  );
  return row === undefined ? null : { row, refusal: await refusalOf(deps.db, subject, input.kind, row) };
}

export async function linkCandidates(deps: SearchDeps, input: LinkCandidatesInput): Promise<LinkCandidatesResult> {
  const [subject] = await deps.db
    .select({
      id: tickets.id,
      projectId: tickets.projectId,
      source: tickets.source,
      canonicalTicketId: tickets.canonicalTicketId,
    })
    .from(tickets)
    .where(and(ticketKeyCondition(input.key), isNull(tickets.deletedAt), visibleTickets(deps.access)))
    .limit(1);
  if (subject === undefined) return { status: 'not_found' };
  const open = await allowed(deps.db, subject, input.kind);
  if (open === null) return { status: 'found', candidates: [] };
  const { githubVisible } = input;
  const search = await textSearch(deps.db, input.text, { title: searchedTitle(githubVisible), githubVisible });
  const offered = await candidatesOf(deps.db, deps.access, search)
    .where(and(isNull(tickets.deletedAt), visibleTickets(deps.access), open, search?.matches))
    .orderBy(
      asc(sql`${workflowStatuses.category} = 'done'`),
      asc(tickets.severity),
      desc(sql`coalesce(${tickets.updatedAt}, ${tickets.createdAt})`),
      desc(tickets.id),
    )
    .limit(LINK_CANDIDATE_LIMIT);
  const named = await namedAsWritten(deps, subject, input, offered);
  const rows = named === null ? offered : [named.row, ...offered];
  const titles = await loadTitleFacts(deps, rows);
  return {
    status: 'found',
    candidates: rows.map((row) => {
      const headline = titles.get(row.id)?.headline ?? row.title;
      const shown = (text: string) => (input.githubVisible ? text : titleWithoutIssueNumber(text));
      return {
        key: row.key,
        title: shown(row.title),
        headline: shown(headline),
        severity: row.severity,
        project: { key: row.projectKey, name: row.projectName },
        status: { key: row.statusKey, name: row.statusName, category: row.category, color: row.color },
        errors:
          row.count === null || row.lastSeenAt === null
            ? null
            : { count: row.count, lastSeenAt: deps.clock.fromDate(row.lastSeenAt).toString() },
        ...(row.id === named?.row.id && named.refusal !== undefined ? { refusal: named.refusal } : {}),
      };
    }),
  };
}
