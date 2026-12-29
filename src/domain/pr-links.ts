import type { PullIssueRef, PullTicketRef } from '@desk/database/schemas/pull-evidence.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { ticketLinks } from '@desk/database/schemas/ticket-links.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { lockWithCanonicals } from '@desk/domain/canonical-tickets.ts';
import { fixMergedPullComment, mergedWithoutFixComment, pullOpenComment } from '@desk/domain/desk-comments.ts';
import { type ProjectAccess, visibleTickets } from '@desk/domain/project-access.ts';
import { ownProjectLabel } from '@desk/domain/projects.ts';
import {
  findStoredPull,
  keepLinkedPull,
  PR_LINK_STATE_FIELD,
  type RecordPullInput,
  recordPull,
  unionIssueRefs,
} from '@desk/domain/pull-evidence.ts';
import { loadTicketVerdict, lockRulesShared } from '@desk/domain/release-tracking.ts';
import { inRetriedTransaction } from '@desk/domain/retried-transaction.ts';
import { stillCounts } from '@desk/domain/take-back.ts';
import {
  actorLabel,
  buildTicketHistoryRow,
  createTicketEvents,
  type DbExecutor,
  type DeskTx,
  GITHUB_MIRROR_ACTOR,
  SYSTEM_JOB_ACTOR,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import { recordFixes } from '@desk/domain/ticket-fixes.ts';
import { lifecycleForRepo } from '@desk/domain/ticket-lifecycle.ts';
import { moveTicket } from '@desk/domain/tickets.ts';
import {
  doneStatusOf,
  isResolved,
  lifecycleOf,
  loadWorkflow,
  lockWorkflowShared,
  type WorkflowStatusView,
  type WorkflowView,
} from '@desk/domain/workflow.ts';
import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';

export const MIRROR_LINK_AUTHOR = actorLabel(GITHUB_MIRROR_ACTOR);

export type PullLinkState = 'draft' | 'open' | 'merged' | 'closed' | 'unlinked';

export type PullLinkDeps = Pick<TicketDeps, 'db' | 'clock' | 'ids' | 'access'>;

export type PullMerge = { mergeSha: string | null; mergedAt: Date | null };

export type PullLinkInput = {
  repo: string;
  number: number;
  url: string;
  state: Exclude<PullLinkState, 'unlinked'>;
  headSha: string;
  targets: readonly PullIssueRef[];
  ticketRefs: readonly PullTicketRef[];
  merge: PullMerge | null;
  title?: string | undefined;
  authorLogin?: string | null | undefined;
};

export type PullLinkResult = { linked: number; restated: number; unlinked: number; moved: number; merged: number };

type HeldTicket = { id: string; key: string; statusId: string; projectId: string; fixing: boolean };

type ExistingLink = { id: string; ticketId: string; state: string | null; createdBy: string };

function lowered(value: string): string {
  return value.toLowerCase();
}

const HELD_COLUMNS = {
  id: tickets.id,
  key: tickets.key,
  statusId: tickets.statusId,
  projectId: tickets.projectId,
};

async function ticketsOfIssues(
  tx: DbExecutor,
  access: ProjectAccess,
  targets: readonly PullIssueRef[],
): Promise<HeldTicket[]> {
  if (targets.length === 0) return [];
  return tx
    .select(HELD_COLUMNS)
    .from(tickets)
    .where(
      and(
        isNull(tickets.deletedAt),
        isNull(tickets.canonicalTicketId),
        visibleTickets(access),
        or(
          ...targets.map((target) =>
            and(
              sql`lower(${tickets.githubRepo}) = ${lowered(target.repo)}`,
              eq(tickets.githubIssueNumber, target.number),
            ),
          ),
        ),
      ),
    )
    .orderBy(asc(tickets.id))
    .then((rows) => rows.map((row) => ({ ...row, fixing: false })));
}

async function ticketsOfKeys(
  tx: DbExecutor,
  access: ProjectAccess,
  refs: readonly PullTicketRef[],
): Promise<HeldTicket[]> {
  if (refs.length === 0) return [];
  const fixingKeys = new Set(refs.filter((ref) => ref.fixing).map((ref) => ref.key));
  const rows = await tx
    .select(HELD_COLUMNS)
    .from(tickets)
    .where(
      and(
        isNull(tickets.deletedAt),
        visibleTickets(access),
        inArray(
          tickets.key,
          refs.map((ref) => ref.key),
        ),
      ),
    )
    .orderBy(asc(tickets.id));
  return rows.map((row) => ({ ...row, fixing: fixingKeys.has(row.key) }));
}

function mergeHeld(...lists: readonly (readonly HeldTicket[])[]): HeldTicket[] {
  const found = new Map<string, HeldTicket>();
  for (const ticket of lists.flat()) {
    const known = found.get(ticket.id);
    found.set(ticket.id, known === undefined ? ticket : { ...known, fixing: known.fixing || ticket.fixing });
  }
  return [...found.values()].sort((left, right) => left.id.localeCompare(right.id));
}

async function asTheyStand(tx: DbExecutor, locked: readonly HeldTicket[]): Promise<HeldTicket[]> {
  if (locked.length === 0) return [];
  const rows = await tx
    .select(HELD_COLUMNS)
    .from(tickets)
    .where(
      inArray(
        tickets.id,
        locked.map((ticket) => ticket.id),
      ),
    );
  const read = new Map(rows.map((row) => [row.id, row]));
  return locked.map((ticket) => ({ ...ticket, ...read.get(ticket.id) }));
}

async function ticketIdsOfIssues(
  tx: DbExecutor,
  access: ProjectAccess,
  refs: readonly PullIssueRef[],
): Promise<Set<string>> {
  return new Set((await ticketsOfIssues(tx, access, refs)).map((ticket) => ticket.id));
}

const OPEN_LINK_STATES: readonly string[] = ['draft', 'open'];

async function hasOtherOpenPull(tx: DbExecutor, ticketId: string, url: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: ticketLinks.id })
    .from(ticketLinks)
    .where(
      and(
        eq(ticketLinks.ticketId, ticketId),
        eq(ticketLinks.kind, 'pr'),
        inArray(ticketLinks.state, [...OPEN_LINK_STATES]),
        isNull(ticketLinks.deletedAt),
        sql`lower(${ticketLinks.url}) <> ${lowered(url)}`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

function statusBeforeReview(workflow: WorkflowView, inReview: WorkflowStatusView): WorkflowStatusView | undefined {
  return workflow.statuses
    .filter((status) => status.position < inReview.position && !isResolved(status))
    .reduce<WorkflowStatusView | undefined>(
      (best, status) => (best === undefined || status.position > best.position ? status : best),
      undefined,
    );
}

async function statusReviewWasEnteredFrom(
  tx: DbExecutor,
  ticketId: string,
  workflow: WorkflowView,
  inReview: WorkflowStatusView,
): Promise<WorkflowStatusView | undefined> {
  const [entry] = await tx
    .select({ from: ticketHistory.fromValue })
    .from(ticketHistory)
    .where(
      and(
        eq(ticketHistory.ticketId, ticketId),
        eq(ticketHistory.field, 'status'),
        sql`${ticketHistory.toValue} = to_jsonb(${inReview.key}::text)`,
        stillCounts(tx),
      ),
    )
    .orderBy(desc(ticketHistory.createdAt), desc(ticketHistory.id))
    .limit(1);
  if (entry === undefined) return undefined;
  return workflow.statuses.find(
    (status) => status.key === entry.from && status.position < inReview.position && !isResolved(status),
  );
}

async function linksOfPull(tx: DbExecutor, access: ProjectAccess, url: string): Promise<ExistingLink[]> {
  return tx
    .select({
      id: ticketLinks.id,
      ticketId: ticketLinks.ticketId,
      state: ticketLinks.state,
      createdBy: ticketLinks.createdBy,
    })
    .from(ticketLinks)
    .innerJoin(tickets, eq(tickets.id, ticketLinks.ticketId))
    .where(
      and(
        eq(ticketLinks.kind, 'pr'),
        sql`lower(${ticketLinks.url}) = ${lowered(url)}`,
        isNull(ticketLinks.deletedAt),
        isNull(tickets.deletedAt),
        visibleTickets(access),
      ),
    );
}

function stateHistory(url: string, from: string | null, to: string) {
  return {
    field: PR_LINK_STATE_FIELD,
    from: from === null ? null : { url, state: from },
    to: { url, state: to },
  };
}

async function lockPull(tx: DeskTx, repo: string, number: number): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`desk.pr-links:${lowered(repo)}#${number}`}))`);
  await lockWorkflowShared(tx);
}

async function settleMergedPull(
  tx: DeskTx,
  deps: PullLinkDeps,
  context: { nested: TicketDeps; workflow: WorkflowView },
  input: Omit<PullLinkInput, 'headSha'>,
  ticket: HeldTicket,
): Promise<boolean> {
  const current = context.workflow.statuses.find((status) => status.id === ticket.statusId);
  if (current === undefined || current.category === 'done' || current.lifecycleRole === 'deployed') return false;
  await lockRulesShared(tx);
  const verdict = await loadTicketVerdict(tx, ticket.id);
  const lifecycle = await lifecycleForRepo(
    { db: tx, clock: deps.clock, access: deps.access },
    { ticketId: ticket.id, repo: input.repo, tracked: verdict === null || verdict.tracked },
  );
  const comment = fixMergedPullComment(await ownProjectLabel(tx, ticket.projectId, input.repo), input.number);
  if (lifecycle.fixMerged !== null) {
    const recorded = await recordFixes(
      { db: tx, clock: deps.clock, ids: deps.ids },
      {
        ticketId: ticket.id,
        repo: input.repo,
        fixes: [
          {
            prNumber: input.number,
            mergeSha: input.merge?.mergeSha ?? null,
            mergedAt: input.merge?.mergedAt ?? null,
            source: 'pr_link',
            backportOfPr: null,
          },
        ],
        actor: SYSTEM_JOB_ACTOR,
      },
    );
    if (recorded.status !== 'recorded' || recorded.added.length === 0 || isResolved(current)) return false;
    const moved = await moveTicket(context.nested, {
      key: ticket.key,
      to: lifecycle.fixMerged.key,
      force: true,
      comment,
      actor: SYSTEM_JOB_ACTOR,
    });
    return moved.status === 'moved';
  }
  if (isResolved(current)) return false;
  const done = lifecycle.done ?? doneStatusOf(context.workflow.statuses);
  if (done === null) return false;
  const moved = await moveTicket(context.nested, {
    key: ticket.key,
    to: done.key,
    force: true,
    comment,
    actor: SYSTEM_JOB_ACTOR,
  });
  if (moved.status !== 'moved') return false;
  const now = deps.clock.nowDate();
  const mergedAt = input.merge?.mergedAt ?? now;
  await tx
    .update(tickets)
    .set({ closedAt: mergedAt.getTime() > now.getTime() ? now : mergedAt })
    .where(eq(tickets.id, ticket.id));
  return true;
}

async function applyLinks(
  tx: DeskTx,
  deps: PullLinkDeps,
  input: Omit<PullLinkInput, 'headSha'>,
  closing: readonly PullIssueRef[],
  tally: PullLinkResult,
): Promise<void> {
  const found = mergeHeld(
    await ticketsOfIssues(tx, deps.access, input.targets),
    await ticketsOfKeys(tx, deps.access, input.ticketRefs),
  );
  const existing = await linksOfPull(tx, deps.access, input.url);
  if (found.length === 0 && existing.length === 0) return;
  await lockRulesShared(tx);
  await lockWithCanonicals(tx, [...found.map((ticket) => ticket.id), ...existing.map((link) => link.ticketId)]);
  const held = await asTheyStand(tx, found);
  const now = deps.clock.nowDate();
  const by = MIRROR_LINK_AUTHOR;
  const workflow = await loadWorkflow(tx);
  const inReview = lifecycleOf(workflow, []).inReview;
  const nested: TicketDeps = {
    db: tx,
    clock: deps.clock,
    ids: deps.ids,
    events: createTicketEvents({ onListenerError: () => undefined }),
    access: deps.access,
  };
  const heldIds = new Set(held.map((ticket) => ticket.id));
  const closingIds = await ticketIdsOfIssues(tx, deps.access, closing);
  for (const ticket of held) {
    const link = existing.find((candidate) => candidate.ticketId === ticket.id);
    if (link === undefined) {
      await tx.insert(ticketLinks).values({
        id: deps.ids.generate(),
        ticketId: ticket.id,
        kind: 'pr',
        url: input.url,
        number: input.number,
        state: input.state,
        createdAt: now,
        createdBy: by,
      });
      await tx.insert(ticketHistory).values(
        buildTicketHistoryRow(deps, {
          ticketId: ticket.id,
          actor: GITHUB_MIRROR_ACTOR,
          change: { field: 'link', from: null, to: { kind: 'pr', url: input.url, state: input.state } },
          now,
        }),
      );
      tally.linked += 1;
    } else if (link.state !== input.state) {
      await tx
        .update(ticketLinks)
        .set({ state: input.state, updatedAt: now, updatedBy: by })
        .where(eq(ticketLinks.id, link.id));
      await tx.insert(ticketHistory).values(
        buildTicketHistoryRow(deps, {
          ticketId: ticket.id,
          actor: GITHUB_MIRROR_ACTOR,
          change: stateHistory(input.url, link.state, input.state),
          now,
        }),
      );
      tally.restated += 1;
    } else {
      continue;
    }
    await tx.update(tickets).set({ updatedAt: now, updatedBy: by }).where(eq(tickets.id, ticket.id));
    const becameOpen = input.state === 'open' && link?.state !== 'open';
    const current = workflow.statuses.find((status) => status.id === ticket.statusId);
    const forward =
      inReview !== null && current !== undefined && !isResolved(current) && current.position < inReview.position;
    if (becameOpen && forward) {
      const moved = await moveTicket(nested, {
        key: ticket.key,
        to: inReview.key,
        force: true,
        comment: pullOpenComment(await ownProjectLabel(tx, ticket.projectId, input.repo), input.number),
        actor: SYSTEM_JOB_ACTOR,
      });
      if (moved.status === 'moved') tally.moved += 1;
    }
    if (input.state === 'merged' && ticket.fixing) {
      if (await settleMergedPull(tx, deps, { nested, workflow }, input, ticket)) tally.merged += 1;
    }
    const mergedWithoutFix = input.state === 'merged' && !ticket.fixing && !closingIds.has(ticket.id);
    if (!mergedWithoutFix || inReview === null || current?.id !== inReview.id) continue;
    if (await hasOtherOpenPull(tx, ticket.id, input.url)) continue;
    const back =
      (await statusReviewWasEnteredFrom(tx, ticket.id, workflow, inReview)) ?? statusBeforeReview(workflow, inReview);
    if (back === undefined) continue;
    const returned = await moveTicket(nested, {
      key: ticket.key,
      to: back.key,
      force: true,
      comment: mergedWithoutFixComment(
        await ownProjectLabel(tx, ticket.projectId, input.repo),
        input.number,
        back.name,
      ),
      actor: SYSTEM_JOB_ACTOR,
    });
    if (returned.status === 'moved') tally.moved += 1;
  }
  for (const link of existing) {
    if (heldIds.has(link.ticketId) || link.createdBy !== by || link.state === 'unlinked') continue;
    await tx
      .update(ticketLinks)
      .set({ state: 'unlinked', updatedAt: now, updatedBy: by })
      .where(eq(ticketLinks.id, link.id));
    await tx.insert(ticketHistory).values(
      buildTicketHistoryRow(deps, {
        ticketId: link.ticketId,
        actor: GITHUB_MIRROR_ACTOR,
        change: stateHistory(input.url, link.state, 'unlinked'),
        now,
      }),
    );
    await tx.update(tickets).set({ updatedAt: now, updatedBy: by }).where(eq(tickets.id, link.ticketId));
    tally.unlinked += 1;
  }
}

export async function linkPull(deps: PullLinkDeps, input: PullLinkInput): Promise<PullLinkResult> {
  return inRetriedTransaction(deps.db, async (tx) => {
    const tally: PullLinkResult = { linked: 0, restated: 0, unlinked: 0, moved: 0, merged: 0 };
    await lockPull(tx, input.repo, input.number);
    const read: RecordPullInput = {
      repo: input.repo,
      number: input.number,
      url: input.url,
      state: input.state,
      headSha: input.headSha,
      referenced: input.targets,
      referencedTickets: input.ticketRefs,
      title: input.title,
      authorLogin: input.authorLogin,
    };
    const closing = await recordPull(tx, deps, read);
    await applyLinks(tx, deps, { ...input, targets: unionIssueRefs(input.targets, closing) }, closing, tally);
    await keepLinkedPull(tx, deps, read);
    return tally;
  });
}

export async function relinkPull(deps: PullLinkDeps, input: { repo: string; number: number }): Promise<PullLinkResult> {
  return inRetriedTransaction(deps.db, async (tx) => {
    const tally: PullLinkResult = { linked: 0, restated: 0, unlinked: 0, moved: 0, merged: 0 };
    await lockPull(tx, input.repo, input.number);
    const stored = await findStoredPull(tx, input.repo, input.number);
    if (stored === null || (stored.state !== 'draft' && stored.state !== 'open')) return tally;
    await applyLinks(
      tx,
      deps,
      {
        repo: input.repo,
        number: input.number,
        url: stored.url,
        state: stored.state,
        targets: unionIssueRefs(stored.referencedIssues, stored.closingIssues),
        ticketRefs: stored.referencedTickets,
        merge: null,
      },
      stored.closingIssues,
      tally,
    );
    return tally;
  });
}
