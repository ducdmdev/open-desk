import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { ticketLinks } from '@desk/database/schemas/ticket-links.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import type { SystemExclusionReason } from '@desk/domain/fix-requirements.ts';
import { type ProjectAccess, visibleTickets } from '@desk/domain/project-access.ts';
import { loadTrackingRules, trackedCondition } from '@desk/domain/release-tracking.ts';
import { inRepos, turnPerRepo } from '@desk/domain/repo-queries.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import { and, eq, gte, inArray, isNotNull, isNull, notExists, notInArray, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

export type LinkedPullCandidate = { ticketId: string; repo: string; prNumber: number };

export type LinkedPullVerdict =
  | { status: 'required'; prNumber: number; mergeSha: string; mergedAt: Date | null }
  | {
      status: 'excluded';
      reason: SystemExclusionReason;
      prNumber: number;
      mergeSha: string | null;
      mergedAt: Date | null;
    }
  | { status: 'pending' }
  | { status: 'rate_limited'; retryAfterMs: number }
  | { status: 'http_error'; code: number | null };

export type LinkedPullClassifier = (input: { repo: string; prNumber: number }) => Promise<LinkedPullVerdict>;

const primaryFix = alias(ticketFixes, 'primary_fix');
const knownFix = alias(ticketFixes, 'known_fix');

export async function listLinkedPullCandidates(
  db: DbExecutor,
  access: ProjectAccess,
  input: { projectId?: string | undefined; closedSince: Date; limit: number; repos?: readonly string[] | undefined },
): Promise<LinkedPullCandidate[]> {
  const order = sql`${tickets.createdAt}, ${ticketLinks.ticketId}, ${ticketLinks.number}`;
  const suffix = sql`lower('/' || ${primaryFix.repo} || '/pull/' || ${ticketLinks.number}::text)`;
  const rules = await loadTrackingRules(db);
  const rows = await db
    .select({ ticketId: ticketLinks.ticketId, repo: primaryFix.repo, prNumber: ticketLinks.number })
    .from(ticketLinks)
    .innerJoin(tickets, eq(tickets.id, ticketLinks.ticketId))
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .innerJoin(
      primaryFix,
      and(
        eq(primaryFix.ticketId, ticketLinks.ticketId),
        isNull(primaryFix.deletedAt),
        isNull(primaryFix.supersededAt),
        notInArray(primaryFix.source, ['backport', 'pr_link']),
      ),
    )
    .where(
      and(
        eq(ticketLinks.kind, 'pr'),
        eq(ticketLinks.state, 'merged'),
        isNull(ticketLinks.deletedAt),
        isNotNull(ticketLinks.number),
        isNull(tickets.deletedAt),
        visibleTickets(access),
        input.projectId === undefined ? undefined : eq(tickets.projectId, input.projectId),
        input.repos === undefined ? undefined : inRepos(primaryFix.repo, input.repos),
        isNull(workflowStatuses.deletedAt),
        trackedCondition(rules),
        or(
          inArray(workflowStatuses.lifecycleRole, ['fix_merged', 'deployed']),
          and(
            eq(workflowStatuses.category, 'done'),
            isNotNull(tickets.closedAt),
            gte(tickets.closedAt, input.closedSince),
          ),
        ),
        sql`right(lower(${ticketLinks.url}), length(${suffix})) = ${suffix}`,
        notExists(
          db
            .select({ one: sql`1` })
            .from(knownFix)
            .where(
              and(
                eq(knownFix.ticketId, ticketLinks.ticketId),
                sql`lower(${knownFix.repo}) = lower(${primaryFix.repo})`,
                eq(knownFix.prNumber, ticketLinks.number),
              ),
            ),
        ),
      ),
    )
    .groupBy(ticketLinks.ticketId, primaryFix.repo, ticketLinks.number, tickets.createdAt)
    .orderBy(turnPerRepo(primaryFix.repo, order), order)
    .limit(input.limit);
  return rows.flatMap((row) => (row.prNumber === null ? [] : [{ ...row, prNumber: row.prNumber }]));
}
