import { ticketFixCoverage } from '@desk/database/schemas/ticket-fix-coverage.ts';
import { type TicketFixSource, ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { ticketLinks } from '@desk/database/schemas/ticket-links.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { loadTicketVerdict, lockRulesShared } from '@desk/domain/release-tracking.ts';
import { wasTakenBack } from '@desk/domain/take-back.ts';
import {
  actorLabel,
  buildTicketHistoryRow,
  type DbExecutor,
  GITHUB_MIRROR_ACTOR,
  type StatusChangedEvent,
  type TicketActor,
} from '@desk/domain/ticket-context.ts';
import { isResolved, lifecycleOf, loadWorkflow, lockWorkflowShared } from '@desk/domain/workflow.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import { and, asc, eq, gte, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm';

export const FIXES_HISTORY_FIELD = 'fixes';
export const FIX_COVERAGE_HISTORY_FIELD = 'fix_coverage';
export const FIX_REQUIRED_HISTORY_FIELD = 'fix_required';
export const RELEASE_REGRESSION_HISTORY_FIELD = 'release_regression';
export const RESTORED_FIXES_REASON = 'move_taken_back';

export type FixDeps = { db: DbExecutor; clock: DateUtility; ids: IdUtility };

export type TicketFixView = {
  id: string;
  repo: string;
  prNumber: number;
  mergeSha: string | null;
  mergedAt: Date | null;
  source: TicketFixSource;
  backportOfFixId: string | null;
  excludedAt: Date | null;
  excludedBy: string | null;
  excludedReason: string | null;
};

export type FixInput = {
  prNumber: number;
  mergeSha: string | null;
  mergedAt: Date | null;
  source: TicketFixSource;
  backportOfPr: number | null;
  excludedReason?: string;
};

export type BackportPull = { prNumber: number; mergeSha: string | null; mergedAt: Date | null };

export type BackportSearch =
  | { status: 'ok'; data: BackportPull[] }
  | { status: 'rate_limited'; retryAfterMs: number }
  | { status: 'http_error'; code: number | null };

export type BackportFinder = (input: {
  repo: string;
  prNumber: number;
  excludedPulls: readonly number[];
}) => Promise<BackportSearch>;

export type SupersedeReason = 'reopened_on_github' | 'moved_back_on_board' | 'regression' | 'closed_not_shipped';

export function fixRef(fix: Pick<TicketFixView, 'repo' | 'prNumber'>): string {
  return `${fix.repo}#${fix.prNumber}`;
}

function toView(row: typeof ticketFixes.$inferSelect): TicketFixView {
  return {
    id: row.id,
    repo: row.repo,
    prNumber: row.prNumber,
    mergeSha: row.mergeSha,
    mergedAt: row.mergedAt,
    source: row.source,
    backportOfFixId: row.backportOfFixId,
    excludedAt: row.excludedAt,
    excludedBy: row.excludedBy,
    excludedReason: row.excludedReason,
  };
}

export function isRequiredFix(fix: Pick<TicketFixView, 'source' | 'excludedAt'>): boolean {
  return fix.source !== 'backport' && fix.excludedAt === null;
}

export function requiredFixes(fixes: readonly TicketFixView[]): TicketFixView[] {
  return fixes.filter(isRequiredFix);
}

async function lockTicketRow(db: DbExecutor, ticketId: string): Promise<void> {
  await db.select({ id: tickets.id }).from(tickets).where(eq(tickets.id, ticketId)).for('no key update');
}

export async function liveFixes(db: DbExecutor, ticketId: string): Promise<TicketFixView[]> {
  const rows = await db
    .select()
    .from(ticketFixes)
    .where(and(eq(ticketFixes.ticketId, ticketId), isNull(ticketFixes.deletedAt), isNull(ticketFixes.supersededAt)))
    .orderBy(asc(ticketFixes.createdAt), asc(ticketFixes.prNumber));
  return rows.map(toView);
}

export async function supersededPullNumbers(db: DbExecutor, ticketId: string, repo: string): Promise<number[]> {
  const rows = await db
    .select({ prNumber: ticketFixes.prNumber })
    .from(ticketFixes)
    .where(and(eq(ticketFixes.ticketId, ticketId), eq(ticketFixes.repo, repo), isNotNull(ticketFixes.supersededAt)));
  return rows.map((row) => row.prNumber);
}

export async function linkedPullUrls(db: DbExecutor, ticketId: string): Promise<string[]> {
  const rows = await db
    .select({ url: ticketLinks.url })
    .from(ticketLinks)
    .where(
      and(
        eq(ticketLinks.ticketId, ticketId),
        eq(ticketLinks.kind, 'pr'),
        isNull(ticketLinks.deletedAt),
        ne(ticketLinks.createdBy, actorLabel(GITHUB_MIRROR_ACTOR)),
      ),
    )
    .orderBy(asc(ticketLinks.createdAt), asc(ticketLinks.id));
  return rows.map((row) => row.url);
}

export type RecordFixesResult =
  | { status: 'recorded'; added: TicketFixView[]; linked: number }
  | { status: 'untracked' };

export async function recordFixes(
  deps: FixDeps,
  input: { ticketId: string; repo: string; fixes: readonly FixInput[]; actor: TicketActor },
): Promise<RecordFixesResult> {
  if (input.fixes.length === 0) return { status: 'recorded', added: [], linked: 0 };
  const by = actorLabel(input.actor);
  return deps.db.transaction(async (tx): Promise<RecordFixesResult> => {
    await lockRulesShared(tx);
    await lockTicketRow(tx, input.ticketId);
    const verdict = await loadTicketVerdict(tx, input.ticketId);
    if (verdict !== null && !verdict.tracked) return { status: 'untracked' };
    const before = await liveFixes(tx, input.ticketId);
    const now = deps.clock.nowDate();
    const ordered = [
      ...input.fixes.filter((fix) => fix.backportOfPr === null),
      ...input.fixes.filter((fix) => fix.backportOfPr !== null),
    ];
    const added: TicketFixView[] = [];
    const linked: { fix: string; covers: string }[] = [];
    for (const fix of ordered) {
      const [parent] =
        fix.backportOfPr === null
          ? []
          : await tx
              .select({ id: ticketFixes.id, prNumber: ticketFixes.prNumber })
              .from(ticketFixes)
              .where(
                and(
                  eq(ticketFixes.ticketId, input.ticketId),
                  eq(ticketFixes.repo, input.repo),
                  eq(ticketFixes.prNumber, fix.backportOfPr),
                ),
              )
              .limit(1);
      const excluded = fix.excludedReason !== undefined;
      const [row] = await tx
        .insert(ticketFixes)
        .values({
          id: deps.ids.generate(),
          ticketId: input.ticketId,
          repo: input.repo,
          prNumber: fix.prNumber,
          mergeSha: fix.mergeSha,
          mergedAt: fix.mergedAt,
          source: fix.source,
          backportOfFixId: parent?.id ?? null,
          backportsCheckedAt: fix.source === 'backport' || fix.source === 'pr_link' ? null : now,
          excludedAt: excluded ? now : null,
          excludedBy: excluded ? by : null,
          excludedReason: fix.excludedReason ?? null,
          createdAt: now,
          createdBy: by,
        })
        .onConflictDoNothing({ target: [ticketFixes.ticketId, ticketFixes.repo, ticketFixes.prNumber] })
        .returning();
      if (row !== undefined) added.push(toView(row));
      const [own] =
        row === undefined
          ? await tx
              .select({ id: ticketFixes.id, source: ticketFixes.source })
              .from(ticketFixes)
              .where(
                and(
                  eq(ticketFixes.ticketId, input.ticketId),
                  eq(ticketFixes.repo, input.repo),
                  eq(ticketFixes.prNumber, fix.prNumber),
                ),
              )
              .limit(1)
          : [{ id: row.id, source: row.source }];
      if (parent === undefined || own === undefined || own.source !== 'backport' || own.id === parent.id) continue;
      const [cover] = await tx
        .insert(ticketFixCoverage)
        .values({
          id: deps.ids.generate(),
          ticketId: input.ticketId,
          fixId: own.id,
          coversFixId: parent.id,
          createdAt: now,
          createdBy: by,
        })
        .onConflictDoNothing({ target: [ticketFixCoverage.fixId, ticketFixCoverage.coversFixId] })
        .returning({ id: ticketFixCoverage.id });
      if (cover !== undefined && row === undefined) {
        linked.push({
          fix: fixRef({ repo: input.repo, prNumber: fix.prNumber }),
          covers: fixRef({ repo: input.repo, prNumber: parent.prNumber }),
        });
      }
    }
    if (added.length > 0) {
      await tx.insert(ticketHistory).values(
        buildTicketHistoryRow(deps, {
          ticketId: input.ticketId,
          actor: input.actor,
          change: {
            field: FIXES_HISTORY_FIELD,
            from: { live: before.map(fixRef) },
            to: { live: [...before, ...added].map(fixRef) },
          },
          now,
        }),
      );
    }
    for (const fix of added.filter((candidate) => candidate.excludedAt !== null)) {
      await tx.insert(ticketHistory).values(
        buildTicketHistoryRow(deps, {
          ticketId: input.ticketId,
          actor: input.actor,
          change: {
            field: FIX_REQUIRED_HISTORY_FIELD,
            from: { fix: fixRef(fix), required: true },
            to: { fix: fixRef(fix), required: false, reason: fix.excludedReason },
          },
          now,
        }),
      );
    }
    for (const link of linked) {
      await tx.insert(ticketHistory).values(
        buildTicketHistoryRow(deps, {
          ticketId: input.ticketId,
          actor: input.actor,
          change: { field: FIX_COVERAGE_HISTORY_FIELD, from: null, to: link },
          now,
        }),
      );
    }
    return { status: 'recorded', added, linked: linked.length };
  });
}

export async function recordReleaseRegression(
  deps: FixDeps,
  input: {
    ticketId: string;
    environment: string;
    serviceVersion: string | null;
    fixVersion: string;
    prNumber: number;
    actor: TicketActor;
  },
): Promise<void> {
  await deps.db.insert(ticketHistory).values(
    buildTicketHistoryRow(deps, {
      ticketId: input.ticketId,
      actor: input.actor,
      change: {
        field: RELEASE_REGRESSION_HISTORY_FIELD,
        from: null,
        to: {
          environment: input.environment,
          serviceVersion: input.serviceVersion,
          fixVersion: input.fixVersion,
          prNumber: input.prNumber,
        },
      },
      now: deps.clock.nowDate(),
    }),
  );
}

export async function supersedeFixes(
  deps: FixDeps,
  input: { ticketId: string; actor: TicketActor; reason: SupersedeReason },
): Promise<{ superseded: TicketFixView[] }> {
  const by = actorLabel(input.actor);
  return deps.db.transaction(async (tx) => {
    await lockTicketRow(tx, input.ticketId);
    const live = await liveFixes(tx, input.ticketId);
    if (live.length === 0) return { superseded: [] };
    const now = deps.clock.nowDate();
    await tx
      .update(ticketFixes)
      .set({ supersededAt: now, supersededBy: by, updatedAt: now, updatedBy: by })
      .where(
        inArray(
          ticketFixes.id,
          live.map((fix) => fix.id),
        ),
      );
    await tx.insert(ticketHistory).values(
      buildTicketHistoryRow(deps, {
        ticketId: input.ticketId,
        actor: input.actor,
        change: {
          field: FIXES_HISTORY_FIELD,
          from: { live: live.map(fixRef) },
          to: { live: [], reason: input.reason },
        },
        now,
      }),
    );
    return { superseded: live };
  });
}

export async function restoreSupersededFixes(
  deps: FixDeps,
  input: { ticketId: string; actor: TicketActor; movedAt: Date; now: Date },
): Promise<void> {
  const { ticketId, actor, now } = input;
  if (actor.userId === null) return;
  const by = actorLabel(actor);
  const drops = await deps.db
    .select({ id: ticketHistory.id, at: ticketHistory.createdAt })
    .from(ticketHistory)
    .where(
      and(
        eq(ticketHistory.ticketId, ticketId),
        eq(ticketHistory.field, FIXES_HISTORY_FIELD),
        eq(ticketHistory.actorUserId, actor.userId),
        gte(ticketHistory.createdAt, input.movedAt),
        sql`${ticketHistory.toValue} ->> 'reason' = ${'moved_back_on_board' satisfies SupersedeReason}`,
      ),
    );
  for (const drop of drops) {
    const before = await liveFixes(deps.db, ticketId);
    const stillDropped = and(
      eq(ticketFixes.ticketId, ticketId),
      eq(ticketFixes.supersededAt, drop.at),
      eq(ticketFixes.supersededBy, by),
    );
    const restored = await deps.db
      .update(ticketFixes)
      .set({ supersededAt: null, supersededBy: null, updatedAt: now, updatedBy: by })
      .where(stillDropped)
      .returning({ id: ticketFixes.id });
    if (restored.length === 0) continue;
    const after = await liveFixes(deps.db, ticketId);
    await deps.db.insert(ticketHistory).values(
      buildTicketHistoryRow(deps, {
        ticketId,
        actor,
        change: {
          field: FIXES_HISTORY_FIELD,
          from: { live: before.map(fixRef) },
          to: { live: after.map(fixRef), reason: RESTORED_FIXES_REASON, undoes: drop.id },
        },
        now,
      }),
    );
  }
}

export type MoveBackResult =
  | { status: 'superseded'; superseded: number }
  | { status: 'ignored'; reason: 'not_human' | 'not_configured' | 'not_moved_back' | 'taken_back' };

export async function supersedeAfterMoveBack(deps: FixDeps, event: StatusChangedEvent): Promise<MoveBackResult> {
  if (event.actor.kind !== 'user') return { status: 'ignored', reason: 'not_human' };
  if (event.takenBack === true) return { status: 'ignored', reason: 'taken_back' };
  return deps.db.transaction(async (tx): Promise<MoveBackResult> => {
    await lockWorkflowShared(tx);
    const workflow = await loadWorkflow(tx);
    const lifecycle = lifecycleOf(workflow, []);
    if (lifecycle.fixMerged === null) return { status: 'ignored', reason: 'not_configured' };
    const from = workflow.statuses.find((status) => status.id === event.from.id);
    const to = workflow.statuses.find((status) => status.id === event.to.id);
    const leavesLifecycle = from !== undefined && isResolved(from);
    const reopenBoundary = (lifecycle.inReview ?? lifecycle.fixMerged).position;
    const landsBeforeFix = to !== undefined && to.category !== 'done' && to.position < reopenBoundary;
    if (!leavesLifecycle || !landsBeforeFix) return { status: 'ignored', reason: 'not_moved_back' };
    await lockTicketRow(tx, event.ticketId);
    const movedAt = deps.clock.toDate(deps.clock.parseIso(event.at));
    if (await wasTakenBack(tx, { ticketId: event.ticketId, at: movedAt })) {
      return { status: 'ignored', reason: 'taken_back' };
    }
    const { superseded } = await supersedeFixes(
      { ...deps, db: tx },
      { ticketId: event.ticketId, actor: event.actor, reason: 'moved_back_on_board' },
    );
    return { status: 'superseded', superseded: superseded.length };
  });
}
