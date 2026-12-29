import { applyEnvironments, checkEnvironmentReferences } from '@desk/domain/project-file-environments.ts';
import { applyIgnore } from '@desk/domain/project-file-ignore.ts';
import {
  type ApplyDeps,
  type ApplyOptions,
  createPlan,
  type FileChange,
  type Plan,
} from '@desk/domain/project-file-plan.ts';
import { applyProject, dropRepos, issueHints } from '@desk/domain/project-file-project.ts';
import { type CleanFile, type FileProblem, readProjectFile } from '@desk/domain/project-file-read.ts';
import { applySources, sourcesWithoutToken } from '@desk/domain/project-file-sources.ts';
import { lockProjectsExclusive } from '@desk/domain/projects.ts';
import { lockRulesShared } from '@desk/domain/release-tracking.ts';
import { inRetriedTransaction } from '@desk/domain/retried-transaction.ts';
import { actorLabel, bufferTicketEvents, type DeskTx } from '@desk/domain/ticket-context.ts';
import { lockWorkflowExclusive } from '@desk/domain/workflow.ts';
import type { PrivacyProfile } from '@desk/utilities/redact.ts';

export type ApplyStatus = 'refused' | 'unchanged' | 'planned' | 'applied';

export type ApplyReport = {
  status: ApplyStatus;
  project: string | null;
  changes: FileChange[];
  kept: string[];
  warnings: string[];
  problems: FileProblem[];
};

type Outcome = { report: ApplyReport; privacyChange: { from: PrivacyProfile; to: PrivacyProfile } | null };

class RolledBack extends Error {
  readonly outcome: Outcome;

  constructor(outcome: Outcome) {
    super('the project file was not written');
    this.outcome = outcome;
  }
}

function refused(project: string | null, problems: readonly FileProblem[]): ApplyReport {
  const distinct = new Map(problems.map((problem) => [`${problem.path}|${problem.message}`, problem]));
  const ordered = [...distinct.values()].sort((left, right) => (left.line ?? 0) - (right.line ?? 0));
  return { status: 'refused', project, changes: [], kept: [], warnings: [], problems: ordered };
}

function reportOf(plan: Plan, project: string): ApplyReport {
  const { changes, kept, warnings, problems, options } = plan;
  if (problems.length > 0) return refused(project, problems);
  const wrote: ApplyStatus = options.dryRun ? 'planned' : 'applied';
  const status = changes.length === 0 ? 'unchanged' : wrote;
  return { status, project, changes, kept, warnings, problems };
}

async function run(plan: Plan, tx: DeskTx, file: CleanFile): Promise<Outcome> {
  if (file.environments !== null) {
    await lockWorkflowExclusive(tx);
    await lockRulesShared(tx);
  }
  await lockProjectsExclusive(tx);
  const step = await applyProject(plan, file.project);
  if (step !== null) {
    if (file.environments !== null) await applyEnvironments(plan, step.record, file.environments);
    else await checkEnvironmentReferences(plan, step.record, file.brokenEnvironments);
    await dropRepos(plan, step.record.key, step.reposToDrop);
    if (file.sources !== null) await applySources(plan, step.record, file.sources);
    if (file.ignore !== null) await applyIgnore(plan, step.record, file.ignore);
    plan.warnings.push(...(await sourcesWithoutToken(plan, step.record)));
    plan.warnings.push(...(await issueHints(plan, step.record.key)));
  }
  const privacyChange =
    step === null || step.privacyFrom === null ? null : { from: step.privacyFrom, to: step.record.privacy };
  return { report: reportOf(plan, file.project.key), privacyChange };
}

export async function applyProjectFile(deps: ApplyDeps, text: string, options: ApplyOptions): Promise<ApplyReport> {
  const read = readProjectFile(deps, text);
  if (read.status === 'unreadable') return refused(null, read.problems);
  const spoiled = read.problems.length > 0;
  const chosen: ApplyOptions = spoiled ? { ...options, prune: false, dryRun: true } : options;
  let events = bufferTicketEvents();
  const work = async (tx: DeskTx): Promise<Outcome> => {
    events = bufferTicketEvents();
    const plan = createPlan({ ...deps, db: tx, events }, chosen, read.locate, read.problems);
    const outcome = await run(plan, tx, read.file);
    if (chosen.dryRun || outcome.report.status === 'refused') throw new RolledBack(outcome);
    return outcome;
  };
  let outcome: Outcome;
  try {
    outcome = await inRetriedTransaction(deps.db, work, deps.log);
  } catch (error) {
    if (!(error instanceof RolledBack)) throw error;
    return error.outcome.report;
  }
  await events.flushTo(deps.events);
  const { report, privacyChange } = outcome;
  const actor = actorLabel(options.actor);
  if (report.status === 'applied') {
    deps.log?.info('desk project file applied', {
      project: report.project,
      actor,
      via: 'project file',
      changes: report.changes.length,
    });
  }
  if (privacyChange !== null) {
    deps.log?.info('desk project privacy profile changed', { project: report.project, ...privacyChange, actor });
  }
  return report;
}
