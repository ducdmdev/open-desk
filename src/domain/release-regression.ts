import { releaseEnvironments } from '@desk/database/schemas/release-environments.ts';
import { ticketEnvironmentStates } from '@desk/database/schemas/ticket-environment-states.ts';
import { environmentCoverage, loadCoverage } from '@desk/domain/fix-coverage.ts';
import { canSee, type ProjectAccess } from '@desk/domain/project-access.ts';
import { projectIdOfTicket } from '@desk/domain/projects.ts';
import { environmentOfSource, listReleaseEnvironments } from '@desk/domain/release-environments.ts';
import { loadTicketVerdict } from '@desk/domain/release-tracking.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import { lifecycleConfigured } from '@desk/domain/ticket-lifecycle.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { and, eq, isNull } from 'drizzle-orm';

export type ReleaseJudgement =
  | { kind: 'not_applicable' }
  | {
      kind: 'occurrence';
      reason:
        | 'unmapped_environment'
        | 'not_fixed_there'
        | 'fix_not_running_there'
        | 'partly_fixed_there'
        | 'version_unconfirmed'
        | 'within_grace';
    }
  | { kind: 'regression'; version: string; prNumber: number };

const NOT_APPLICABLE: ReleaseJudgement = { kind: 'not_applicable' };

const UNCONFIRMED_POLL_ERRORS: ReadonlySet<string> = new Set(['backend_differs']);

async function deployedOnlyElsewhere(db: DbExecutor, ticketId: string, projectId: string): Promise<boolean> {
  const rows = await db
    .selectDistinct({ projectId: releaseEnvironments.projectId })
    .from(ticketEnvironmentStates)
    .innerJoin(releaseEnvironments, eq(releaseEnvironments.id, ticketEnvironmentStates.releaseEnvironmentId))
    .where(and(eq(ticketEnvironmentStates.ticketId, ticketId), isNull(ticketEnvironmentStates.deletedAt)));
  return rows.length > 0 && !rows.some((row) => row.projectId === projectId);
}

export async function judgeRelease(
  deps: { db: DbExecutor; clock: DateUtility; access: ProjectAccess },
  input: { ticketId: string; projectId: string; environment: string; occurredAt: Date },
): Promise<ReleaseJudgement> {
  const { db } = deps;
  const coverage = (await loadCoverage(db, [input.ticketId], 'current')).get(input.ticketId);
  if (coverage === undefined) return NOT_APPLICABLE;
  const verdict = await loadTicketVerdict(db, input.ticketId);
  if (verdict !== null && !verdict.tracked) return NOT_APPLICABLE;
  if (!(await lifecycleConfigured(db))) return NOT_APPLICABLE;
  const projectId = await projectIdOfTicket(db, input.ticketId);
  if (projectId !== input.projectId || !canSee(deps.access, projectId)) return NOT_APPLICABLE;
  const environments = await listReleaseEnvironments(deps, projectId);
  if (!environments.some((candidate) => candidate.enabled)) return NOT_APPLICABLE;
  if (await deployedOnlyElsewhere(db, input.ticketId, projectId)) return NOT_APPLICABLE;
  const environment = environmentOfSource(environments, input.environment);
  if (environment === null) return { kind: 'occurrence', reason: 'unmapped_environment' };
  const reached = environmentCoverage(coverage, environment.id);
  if (reached.covered === 0) {
    return { kind: 'occurrence', reason: reached.lapsed === null ? 'not_fixed_there' : 'fix_not_running_there' };
  }
  if (!reached.complete || reached.completedAt === null || reached.version === null || reached.prNumber === null) {
    return { kind: 'occurrence', reason: 'partly_fixed_there' };
  }
  if (environment.lastPollError !== null && UNCONFIRMED_POLL_ERRORS.has(environment.lastPollError)) {
    return { kind: 'occurrence', reason: 'version_unconfirmed' };
  }
  if (input.occurredAt.getTime() <= reached.completedAt.getTime() + environment.graceMs) {
    return { kind: 'occurrence', reason: 'within_grace' };
  }
  return { kind: 'regression', version: reached.version, prNumber: reached.prNumber };
}
