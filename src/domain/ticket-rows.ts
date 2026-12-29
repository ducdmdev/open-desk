import { projects } from '@desk/database/schemas/projects.ts';
import { type HistoryActorKind, type JsonValue, ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { visibleTickets } from '@desk/domain/project-access.ts';
import { loadRowPulls, type PullEvidenceView } from '@desk/domain/pull-evidence.ts';
import { loadQuestionFacts, type QuestionRowFacts } from '@desk/domain/questions.ts';
import type { TicketDeps } from '@desk/domain/ticket-context.ts';
import { headlineOf, type TitleBy, titleByOf } from '@desk/domain/ticket-headline.ts';
import { type LifecycleSummary, lifecycleSummaries } from '@desk/domain/ticket-lifecycle.ts';
import { type ListFacts, loadListFacts } from '@desk/domain/ticket-list-facts.ts';
import { type ClosedBy, closingChanges, type TicketView } from '@desk/domain/tickets.ts';
import { and, eq, inArray, sql } from 'drizzle-orm';

export type TitleFacts = { headline: string; titleBy: TitleBy; githubCreatedAt: string | null };

export type RowFacts = TitleFacts &
  Partial<ListFacts> &
  Partial<QuestionRowFacts> & {
    statusSince: string | undefined;
    pullRequest: PullEvidenceView | null;
    untoldPull?: true;
    closedBy?: ClosedBy;
    lifecycle: LifecycleSummary | null;
  };

type RowDeps = Pick<TicketDeps, 'db' | 'clock' | 'access'>;

type Subject = Pick<TicketView, 'id' | 'title' | 'source' | 'evidence'>;

const TITLE_WRITER = sql<HistoryActorKind | null>`(
  select ${ticketHistory.actorKind} from ${ticketHistory}
  where ${ticketHistory.ticketId} = ${tickets.id} and ${ticketHistory.field} in ('title', 'created')
  order by ${ticketHistory.field} = 'title' desc, ${ticketHistory.createdAt} desc, ${ticketHistory.id} desc
  limit 1
)`;

const FIRST_TITLE = sql<JsonValue>`(
  select ${ticketHistory.fromValue} from ${ticketHistory}
  where ${ticketHistory.ticketId} = ${tickets.id} and ${ticketHistory.field} = 'title'
  order by ${ticketHistory.createdAt}, ${ticketHistory.id}
  limit 1
)`;

export async function loadTitleFacts(deps: RowDeps, subjects: readonly Subject[]): Promise<Map<string, TitleFacts>> {
  if (subjects.length === 0) return new Map();
  const rows = await deps.db
    .select({
      id: tickets.id,
      githubCreatedAt: tickets.githubCreatedAt,
      privacy: projects.privacy,
      writer: TITLE_WRITER,
      firstTitle: FIRST_TITLE,
    })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(
      and(
        inArray(
          tickets.id,
          subjects.map((subject) => subject.id),
        ),
        visibleTickets(deps.access),
      ),
    );
  const columns = new Map(rows.map((row) => [row.id, row]));
  return new Map(
    subjects.flatMap((subject) => {
      const row = columns.get(subject.id);
      if (row === undefined) return [];
      const writer = row.firstTitle === subject.title ? undefined : (row.writer ?? undefined);
      const titleBy = titleByOf(writer, subject.source);
      const facts: TitleFacts = {
        headline: headlineOf({ ...subject, titleBy, privacy: row.privacy }),
        titleBy,
        githubCreatedAt: row.githubCreatedAt === null ? null : deps.clock.fromDate(row.githubCreatedAt).toString(),
      };
      return [[subject.id, facts] as const];
    }),
  );
}

async function statusSinceOf(deps: RowDeps, ticketIds: readonly string[]): Promise<Map<string, string>> {
  const rows = await deps.db
    .select({ id: tickets.id, since: tickets.statusSince })
    .from(tickets)
    .where(and(inArray(tickets.id, [...ticketIds]), visibleTickets(deps.access)));
  return new Map(rows.map((row) => [row.id, deps.clock.fromDate(row.since).toString()]));
}

export async function loadRowFacts(
  deps: RowDeps,
  views: readonly TicketView[],
  readerId: string,
): Promise<Map<string, RowFacts>> {
  const ids = views.map((view) => view.id);
  const [titles, since, facts, pullOf, closers, summaries, questions] = await Promise.all([
    loadTitleFacts(deps, views),
    statusSinceOf(deps, ids),
    loadListFacts(deps, views),
    loadRowPulls(deps, ids),
    closingChanges(deps.db, views),
    lifecycleSummaries(deps, ids),
    loadQuestionFacts(deps, ids, readerId),
  ]);
  return new Map(
    views.flatMap((view) => {
      const title = titles.get(view.id);
      if (title === undefined) return [];
      const closedBy = closers.get(view.id);
      const row: RowFacts = {
        ...title,
        statusSince: since.get(view.id),
        ...facts.get(view.id),
        ...questions.get(view.id),
        ...pullOf(view.id),
        ...(closedBy === undefined ? {} : { closedBy }),
        lifecycle: summaries.get(view.id) ?? null,
      };
      return [[view.id, row] as const];
    }),
  );
}
