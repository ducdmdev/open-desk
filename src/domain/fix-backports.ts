import { ticketFixCoverage } from '@desk/database/schemas/ticket-fix-coverage.ts';
import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { type ProjectAccess, visibleTickets } from '@desk/domain/project-access.ts';
import { loadTrackingRules, trackedCondition } from '@desk/domain/release-tracking.ts';
import { inRepos, turnPerRepo } from '@desk/domain/repo-queries.ts';
import { actorLabel, type DbExecutor, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { and, eq, inArray, isNull, lte, ne, or, sql } from 'drizzle-orm';

export type BackportCandidate = { fixId: string; ticketId: string; repo: string; prNumber: number };

export async function listBackportCandidates(
  db: DbExecutor,
  access: ProjectAccess,
  input: { projectId?: string | undefined; checkedBefore: Date; limit: number; repos?: readonly string[] | undefined },
): Promise<BackportCandidate[]> {
  const rules = await loadTrackingRules(db);
  const order = sql`${ticketFixes.backportsCheckedAt} asc nulls first, ${tickets.createdAt}, ${tickets.id}, ${ticketFixes.prNumber}`;
  return db
    .select({
      fixId: ticketFixes.id,
      ticketId: ticketFixes.ticketId,
      repo: ticketFixes.repo,
      prNumber: ticketFixes.prNumber,
    })
    .from(ticketFixes)
    .innerJoin(tickets, eq(tickets.id, ticketFixes.ticketId))
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(
      and(
        isNull(ticketFixes.deletedAt),
        isNull(ticketFixes.supersededAt),
        ne(ticketFixes.source, 'backport'),
        isNull(tickets.deletedAt),
        visibleTickets(access),
        input.projectId === undefined ? undefined : eq(tickets.projectId, input.projectId),
        input.repos === undefined ? undefined : inRepos(ticketFixes.repo, input.repos),
        isNull(workflowStatuses.deletedAt),
        trackedCondition(rules),
        inArray(workflowStatuses.lifecycleRole, ['fix_merged', 'deployed']),
        or(isNull(ticketFixes.backportsCheckedAt), lte(ticketFixes.backportsCheckedAt, input.checkedBefore)),
      ),
    )
    .orderBy(turnPerRepo(ticketFixes.repo, order), order)
    .limit(input.limit);
}

export async function knownPullNumbers(
  db: DbExecutor,
  input: { ticketId: string; repo: string; fixId: string },
): Promise<number[]> {
  const rows = await db
    .select({ prNumber: ticketFixes.prNumber })
    .from(ticketFixes)
    .where(
      and(
        eq(ticketFixes.ticketId, input.ticketId),
        eq(ticketFixes.repo, input.repo),
        or(
          ne(ticketFixes.source, 'backport'),
          inArray(
            ticketFixes.id,
            db
              .select({ id: ticketFixCoverage.fixId })
              .from(ticketFixCoverage)
              .where(and(eq(ticketFixCoverage.coversFixId, input.fixId), isNull(ticketFixCoverage.deletedAt))),
          ),
        ),
      ),
    );
  return rows.map((row) => row.prNumber);
}

export async function markBackportsChecked(deps: { db: DbExecutor; clock: DateUtility }, fixId: string): Promise<void> {
  const now = deps.clock.nowDate();
  await deps.db
    .update(ticketFixes)
    .set({ backportsCheckedAt: now, updatedAt: now, updatedBy: actorLabel(SYSTEM_JOB_ACTOR) })
    .where(eq(ticketFixes.id, fixId));
}
