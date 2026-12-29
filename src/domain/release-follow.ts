import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { type FollowedMove, followedEnvironmentsComment, followedProjectComment } from '@desk/domain/desk-comments.ts';
import { environmentCoverage, loadCoverage } from '@desk/domain/fix-coverage.ts';
import { isStricter } from '@desk/domain/moved-text.ts';
import { notifyInvolved } from '@desk/domain/notifications.ts';
import { type ProjectAccess, SYSTEM_ACCESS, visibleTickets } from '@desk/domain/project-access.ts';
import { findProjectById, findProjectByKey, loadProjectRecords } from '@desk/domain/projects.ts';
import { listReleaseEnvironments, type ReleaseEnvironmentView } from '@desk/domain/release-environments.ts';
import { columnTargetOf, completeEnvironments, RELEASE_COMPLETED_FIELD } from '@desk/domain/release-rollout.ts';
import {
  loadTrackingRules,
  releaseTrackingOf,
  subjectOf,
  type TrackingRule,
  type TrackingSubject,
} from '@desk/domain/release-tracking.ts';
import { sameRepo } from '@desk/domain/repo-routing.ts';
import {
  buildTicketHistoryRow,
  type DeskTx,
  type StatusChangedEvent,
  SYSTEM_JOB_ACTOR,
  type TicketActor,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import { liveFixes, type TicketFixView } from '@desk/domain/ticket-fixes.ts';
import { headlineOf } from '@desk/domain/ticket-headline.ts';
import { TICKET_KEY_PATTERN, ticketKeyCondition } from '@desk/domain/ticket-key.ts';
import { loadTitleFacts } from '@desk/domain/ticket-rows.ts';
import { moveTicketInTx } from '@desk/domain/tickets.ts';
import {
  doneStatusOf,
  hasResolvedRole,
  lifecycleOf,
  loadWorkflow,
  lockWorkflowShared,
  RESOLVED_LIFECYCLE_ROLES,
  type WorkflowStatusView,
  type WorkflowView,
} from '@desk/domain/workflow.ts';
import type { PrivacyProfile } from '@desk/utilities/redact.ts';
import { and, asc, eq, inArray, isNull } from 'drizzle-orm';

type FollowDeps = Pick<TicketDeps, 'clock' | 'ids' | 'access'>;

export type HeldTicket = TrackingSubject & { id: string; key: string; statusId: string; projectId: string };

type Waiting = { fixes: TicketFixView[]; fixed: ReadonlySet<string> };

export type StandingReason = FollowedMove['reason'];

export type Standing = {
  to: WorkflowStatusView;
  reason: StandingReason;
  recorded: ReleaseEnvironmentView[];
};

async function waitingOf(
  tx: DeskTx,
  ticket: HeldTicket,
  workflow: WorkflowView,
  rules: readonly TrackingRule[],
): Promise<Waiting | null> {
  const current = workflow.statuses.find((status) => status.id === ticket.statusId);
  if (current === undefined || !hasResolvedRole(current)) return null;
  if (!releaseTrackingOf(subjectOf(ticket), rules).tracked) return null;
  const fixes = (await liveFixes(tx, ticket.id)).filter((fix) => fix.excludedAt === null);
  return fixes.length === 0 ? null : { fixes, fixed: await completeEnvironments(tx, ticket.id) };
}

function deploys(waiting: Waiting, environments: readonly ReleaseEnvironmentView[]): boolean {
  return environments.some((environment) => waiting.fixes.some((fix) => sameRepo(fix.repo, environment.repo)));
}

function standingIn(
  waiting: Waiting,
  workflow: WorkflowView,
  environments: readonly ReleaseEnvironmentView[],
  deployers: readonly ReleaseEnvironmentView[],
): Standing | null {
  if (!deploys(waiting, deployers)) {
    const done = doneStatusOf(workflow.statuses);
    return done === null ? null : { to: done, reason: 'none_deploys', recorded: [] };
  }
  const lifecycle = lifecycleOf(workflow, environments);
  const to = columnTargetOf(lifecycle, environments, waiting.fixed)?.status ?? lifecycle.fixMerged;
  if (to === null) return null;
  const recorded = environments.filter((environment) => environment.enabled && waiting.fixed.has(environment.id));
  return { to, reason: recorded.length === 0 ? 'not_recorded' : 'recorded', recorded };
}

function mergedAtOf(fixes: readonly TicketFixView[], now: Date): Date {
  const [newest] = fixes.flatMap((fix) => fix.mergedAt ?? []).sort((left, right) => right.getTime() - left.getTime());
  return newest !== undefined && newest < now ? newest : now;
}

type Following = {
  ticket: HeldTicket;
  waiting: Waiting;
  standing: Standing;
  comment: string;
  causedBy: TicketActor;
  told?: Set<string> | undefined;
};

async function move(tx: DeskTx, deps: FollowDeps, input: Following): Promise<StatusChangedEvent> {
  const { ticket, waiting, standing } = input;
  const moved = await moveTicketInTx(tx, deps, {
    key: ticket.key,
    to: standing.to.key,
    force: true,
    comment: input.comment,
    actor: SYSTEM_JOB_ACTOR,
  });
  if (moved.status !== 'moved') throw new Error(`moving ${ticket.key} after its environments was ${moved.status}`);
  const now = deps.clock.nowDate();
  if (standing.reason === 'none_deploys') {
    await tx
      .update(tickets)
      .set({ closedAt: mergedAtOf(waiting.fixes, now) })
      .where(eq(tickets.id, ticket.id));
  }
  const closing = standing.recorded.find((environment) => environment.isClosing);
  if (closing !== undefined) {
    const coverage = (await loadCoverage(tx, [ticket.id], 'history')).get(ticket.id);
    const version = coverage === undefined ? null : environmentCoverage(coverage, closing.id).version;
    await tx.insert(ticketHistory).values(
      buildTicketHistoryRow(deps, {
        ticketId: ticket.id,
        actor: SYSTEM_JOB_ACTOR,
        change: { field: RELEASE_COMPLETED_FIELD, from: null, to: { environment: closing.key, version } },
        now,
      }),
    );
  }
  await notifyInvolved(
    { db: tx, clock: deps.clock, ids: deps.ids },
    {
      ticketId: ticket.id,
      actor: input.causedBy,
      events: [{ kind: 'moved', statusName: standing.to.name }],
      now,
      once: input.told,
    },
  );
  return moved.event;
}

export const HELD_COLUMNS = {
  id: tickets.id,
  key: tickets.key,
  statusId: tickets.statusId,
  projectId: tickets.projectId,
  releaseTracking: tickets.releaseTracking,
  labels: tickets.labels,
  githubLabels: tickets.githubLabels,
  source: tickets.source,
  type: tickets.type,
  githubRepo: tickets.githubRepo,
};

function environmentsOf(tx: DeskTx, deps: Pick<TicketDeps, 'clock' | 'access'>, projectId: string) {
  return listReleaseEnvironments({ db: tx, clock: deps.clock, access: deps.access }, projectId);
}

async function projectNameOf(tx: DeskTx, access: ProjectAccess, projectId: string): Promise<string> {
  const project = (await loadProjectRecords(tx, access)).find((record) => record.id === projectId);
  if (project === undefined) throw new Error(`no project ${projectId}`);
  return project.name;
}

export type FollowContext = {
  workflow: WorkflowView;
  rules: readonly TrackingRule[];
  environments: readonly ReleaseEnvironmentView[];
};

export async function loadFollowContext(
  tx: DeskTx,
  deps: Pick<TicketDeps, 'clock' | 'access'>,
  projectId: string,
): Promise<FollowContext> {
  return {
    workflow: await loadWorkflow(tx),
    rules: await loadTrackingRules(tx),
    environments: await environmentsOf(tx, deps, projectId),
  };
}

export async function followingIn(
  tx: DeskTx,
  context: FollowContext,
  ticket: HeldTicket,
): Promise<{ waiting: Waiting; standing: Standing } | null> {
  const { workflow, rules, environments } = context;
  const waiting = await waitingOf(tx, ticket, workflow, rules);
  if (waiting === null) return null;
  const standing = standingIn(waiting, workflow, environments, switchedOn(environments));
  return standing === null || standing.to.id === ticket.statusId ? null : { waiting, standing };
}

export async function followProjectInTx(
  tx: DeskTx,
  deps: FollowDeps,
  input: { ticketId: string; actor: TicketActor; told?: Set<string> | undefined },
): Promise<StatusChangedEvent | null> {
  const [ticket] = await tx
    .select(HELD_COLUMNS)
    .from(tickets)
    .where(and(eq(tickets.id, input.ticketId), isNull(tickets.deletedAt), visibleTickets(deps.access)));
  if (ticket === undefined) return null;
  const following = await followingIn(tx, await loadFollowContext(tx, deps, ticket.projectId), ticket);
  if (following === null) return null;
  const { waiting, standing } = following;
  const comment = followedProjectComment({
    status: standing.to.name,
    project: await projectNameOf(tx, deps.access, ticket.projectId),
    reason: standing.reason,
    recorded: standing.recorded.map((environment) => environment.name),
  });
  return move(tx, deps, { ticket, waiting, standing, comment, causedBy: input.actor, told: input.told });
}

function switchedOn(environments: readonly ReleaseEnvironmentView[]): ReleaseEnvironmentView[] {
  return environments.filter((environment) => environment.enabled);
}

function strands(waiting: Waiting, after: Standing, before: readonly ReleaseEnvironmentView[]): boolean {
  if (after.reason === 'none_deploys') return deploys(waiting, before);
  const closedBefore = before.some((environment) => environment.isClosing && waiting.fixed.has(environment.id));
  return !closedBefore && after.recorded.some((environment) => environment.isClosing);
}

async function actorOfUser(tx: DeskTx, userId: string): Promise<TicketActor> {
  const [user] = await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).limit(1);
  return user === undefined ? SYSTEM_JOB_ACTOR : { kind: 'user', userId: user.id, via: 'ui', canForce: false };
}

export type Stranded = { ticket: HeldTicket; waiting: Waiting; standing: Standing };

export async function strandedByInTx(
  tx: DeskTx,
  deps: FollowDeps,
  input: { projectId: string; before: readonly ReleaseEnvironmentView[] },
): Promise<Stranded[]> {
  const workflow = await loadWorkflow(tx);
  const resolved = tx
    .select({ id: workflowStatuses.id })
    .from(workflowStatuses)
    .where(
      and(isNull(workflowStatuses.deletedAt), inArray(workflowStatuses.lifecycleRole, [...RESOLVED_LIFECYCLE_ROLES])),
    );
  const held = await tx
    .select(HELD_COLUMNS)
    .from(tickets)
    .where(
      and(
        eq(tickets.projectId, input.projectId),
        isNull(tickets.deletedAt),
        inArray(tickets.statusId, resolved),
        visibleTickets(deps.access),
      ),
    )
    .orderBy(asc(tickets.id))
    .for('no key update');
  if (held.length === 0) return [];
  const rules = await loadTrackingRules(tx);
  const after = await environmentsOf(tx, deps, input.projectId);
  const stranded: Stranded[] = [];
  for (const ticket of held) {
    const waiting = await waitingOf(tx, ticket, workflow, rules);
    if (waiting === null) continue;
    const standing = standingIn(waiting, workflow, after, after);
    if (standing === null || standing.to.id === ticket.statusId) continue;
    if (strands(waiting, standing, input.before)) stranded.push({ ticket, waiting, standing });
  }
  return stranded;
}

export async function closeStrandedInTx(
  tx: DeskTx,
  deps: FollowDeps,
  input: { projectId: string; stranded: readonly Stranded[]; changedBy: string },
): Promise<StatusChangedEvent[]> {
  if (input.stranded.length === 0) return [];
  const project = await projectNameOf(tx, deps.access, input.projectId);
  const causedBy = await actorOfUser(tx, input.changedBy);
  const events: StatusChangedEvent[] = [];
  for (const { ticket, waiting, standing } of input.stranded) {
    const comment = followedEnvironmentsComment({
      status: standing.to.name,
      project,
      reason: standing.reason,
      recorded: standing.recorded.map((environment) => environment.name),
    });
    events.push(await move(tx, deps, { ticket, waiting, standing, comment, causedBy }));
  }
  return events;
}

export type ProjectMove = {
  to: { key: string; name: string };
  reason: StandingReason;
  recorded: string[];
};

export type ProjectMovePreview =
  | { status: 'ok'; move: ProjectMove | null; stricter: boolean; retitled: boolean }
  | { status: 'not_found' }
  | { status: 'unknown_project' };

async function retitles(
  tx: DeskTx,
  deps: Pick<TicketDeps, 'clock' | 'access'>,
  input: { ticketId: string; privacy: PrivacyProfile },
): Promise<boolean> {
  const [row] = await tx
    .select({ id: tickets.id, title: tickets.title, source: tickets.source, evidence: tickets.evidence })
    .from(tickets)
    .where(and(eq(tickets.id, input.ticketId), visibleTickets(deps.access)));
  if (row === undefined) return false;
  const facts = (await loadTitleFacts({ db: tx, clock: deps.clock, access: deps.access }, [row])).get(row.id);
  if (facts === undefined) return false;
  return headlineOf({ ...row, titleBy: facts.titleBy, privacy: input.privacy }) !== facts.headline;
}

export async function previewProjectMove(
  deps: Pick<TicketDeps, 'db' | 'clock' | 'access'>,
  input: { key: string; project: string },
): Promise<ProjectMovePreview> {
  if (!TICKET_KEY_PATTERN.test(input.key)) return { status: 'not_found' };
  return deps.db.transaction(async (tx): Promise<ProjectMovePreview> => {
    await lockWorkflowShared(tx);
    const target = await findProjectByKey(tx, input.project, deps.access);
    const [ticket] = await tx
      .select(HELD_COLUMNS)
      .from(tickets)
      .where(and(ticketKeyCondition(input.key), isNull(tickets.deletedAt), visibleTickets(deps.access)))
      .limit(1);
    if (ticket === undefined) return { status: 'not_found' };
    if (target === null) return { status: 'unknown_project' };
    if (target.id === ticket.projectId) return { status: 'ok', move: null, stricter: false, retitled: false };
    const source = await findProjectById(tx, ticket.projectId, SYSTEM_ACCESS);
    const stricter = source !== null && isStricter(target.privacy, source.privacy);
    const retitled = stricter && (await retitles(tx, deps, { ticketId: ticket.id, privacy: target.privacy }));
    const following = await followingIn(tx, await loadFollowContext(tx, deps, target.id), ticket);
    if (following === null) return { status: 'ok', move: null, stricter, retitled };
    const { standing } = following;
    return {
      status: 'ok',
      stricter,
      retitled,
      move: {
        to: { key: standing.to.key, name: standing.to.name },
        reason: standing.reason,
        recorded: standing.recorded.map((environment) => environment.name),
      },
    };
  });
}
