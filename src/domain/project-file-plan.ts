import type { ProjectAccess } from '@desk/domain/project-access.ts';
import type { FileProblem, Locate } from '@desk/domain/project-file-read.ts';
import type { SourceKind } from '@desk/domain/source-kinds.ts';
import type { DbExecutor, TicketActor, TicketEvents } from '@desk/domain/ticket-context.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import type { RedactUtility } from '@desk/utilities/redact.ts';
import type { DocumentPath } from '@desk/utilities/yaml-document.ts';

export type ApplyDeps = {
  db: DbExecutor;
  clock: DateUtility;
  ids: IdUtility;
  events: TicketEvents;
  access: ProjectAccess;
  redact: Pick<RedactUtility, 'forProfile' | 'secretGate'>;
  sourceKinds: readonly SourceKind[];
  log?: LogUtility | undefined;
};

export type ApplyOptions = { actor: TicketActor; dryRun: boolean; prune: boolean; weakenPrivacy: boolean };

export type FileChange = { sign: '+' | '~' | '-'; text: string };

export type Plan = {
  deps: ApplyDeps;
  options: ApplyOptions;
  changes: FileChange[];
  kept: string[];
  warnings: string[];
  problems: FileProblem[];
  refuse(path: DocumentPath, message: string): void;
};

const SHOWN_LENGTH = 60;

export function createPlan(
  deps: ApplyDeps,
  options: ApplyOptions,
  locate: Locate,
  known: readonly FileProblem[],
): Plan {
  const problems: FileProblem[] = [...known];
  return {
    deps,
    options,
    changes: [],
    kept: [],
    warnings: [],
    problems,
    refuse: (path, message) => {
      const problem = locate(path, message);
      if (!known.some((earlier) => earlier.path === problem.path)) problems.push(problem);
    },
  };
}

export function shown(plan: Plan, value: unknown): string {
  if (value === null || value === undefined || value === '') return 'none';
  if (typeof value !== 'string') return Array.isArray(value) ? `[${value.join(', ')}]` : JSON.stringify(value);
  const verdict = plan.deps.redact.secretGate(value);
  if (!verdict.ok && verdict.rule === 'secret') return '(hidden)';
  const text = value.length > SHOWN_LENGTH ? `${value.slice(0, SHOWN_LENGTH)}…` : value;
  return JSON.stringify(text);
}

export function added(plan: Plan, text: string): void {
  plan.changes.push({ sign: '+', text });
}

export function removed(plan: Plan, text: string): void {
  plan.changes.push({ sign: '-', text });
}

export function changed(plan: Plan, what: string, from: unknown, to: unknown): void {
  plan.changes.push({ sign: '~', text: `${what}: ${shown(plan, from)} → ${shown(plan, to)}` });
}

export function stays(plan: Plan, what: string): void {
  plan.kept.push(what);
}
