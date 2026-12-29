import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { closedTicketsNote, ENVIRONMENT_MESSAGES, heldMessage } from '@desk/domain/project-file-messages.ts';
import { added, changed, type Plan, removed, stays } from '@desk/domain/project-file-plan.ts';
import { type FileEntry, minutesToMs } from '@desk/domain/project-file-read.ts';
import { type FileEnvironment, PROJECT_FILE_DEFAULTS } from '@desk/domain/project-file-schema.ts';
import type { ProjectRecord } from '@desk/domain/projects.ts';
import {
  environmentProblems,
  listReleaseEnvironments,
  type ReleaseEnvironmentInput,
  replaceReleaseEnvironments,
} from '@desk/domain/release-environments.ts';
import { environmentRepoInput } from '@desk/domain/release-environments-input.ts';
import { sameRepo } from '@desk/domain/repo-routing.ts';
import { actorLabel } from '@desk/domain/ticket-context.ts';
import { oneSpaced } from '@desk/utilities/spaces.ts';
import type { DocumentPath } from '@desk/utilities/yaml-document.ts';
import { asc, isNull } from 'drizzle-orm';

type Status = { key: string; name: string; role: string | null };

type Wanted = { at: number; input: ReleaseEnvironmentInput };

const SHOWN_AS = {
  name: 'name',
  statusKey: 'status',
  versionUrl: 'version.url',
  versionField: 'version.field',
  pollIntervalMs: 'version.everyMinutes',
  graceMs: 'version.graceMinutes',
  repo: 'repository',
  isClosing: 'closing',
  enabled: 'enabled',
} as const;

const FIELDS = [
  'name',
  'statusKey',
  'versionUrl',
  'versionField',
  'pollIntervalMs',
  'graceMs',
  'repo',
  'isClosing',
  'enabled',
] as const;

const PROBLEM_PATHS: Record<string, DocumentPath> = {
  invalid_key: ['key'],
  duplicate_key: ['key'],
  invalid_url: ['version', 'url'],
  enabled_without_url: ['enabled'],
  invalid_repo: ['repository'],
  invalid_grace: ['version', 'graceMinutes'],
  invalid_interval: ['version', 'everyMinutes'],
  closing_count: ['closing'],
  closing_has_status: ['status'],
};

async function statusesOf(plan: Plan): Promise<Status[]> {
  return plan.deps.db
    .select({ key: workflowStatuses.key, name: workflowStatuses.name, role: workflowStatuses.lifecycleRole })
    .from(workflowStatuses)
    .where(isNull(workflowStatuses.deletedAt))
    .orderBy(asc(workflowStatuses.position));
}

function statusKey(plan: Plan, statuses: readonly Status[], at: number, given: string): string | null {
  const wanted = oneSpaced(given).toLowerCase();
  const found =
    statuses.find((status) => status.key === wanted) ??
    statuses.find((status) => oneSpaced(status.name).toLowerCase() === wanted);
  if (found?.role === 'deployed') return found.key;
  const deployed = statuses.filter((status) => status.role === 'deployed').map((status) => status.name);
  const choices = deployed.length === 0 ? 'this desk has none' : `choose one of ${deployed.join(', ')}`;
  const why =
    found === undefined
      ? `this desk has no status ${JSON.stringify(given)}`
      : `${found.name} does not mean Deployed, so tickets cannot move to it`;
  plan.refuse(['environments', at, 'status'], `${why}; ${choices}`);
  return null;
}

function inputOf(environment: ReleaseEnvironmentInput): ReleaseEnvironmentInput {
  const { key, name, versionUrl, versionField, repo, isClosing, statusKey, graceMs, pollIntervalMs, enabled } =
    environment;
  return { key, name, versionUrl, versionField, repo, isClosing, statusKey, graceMs, pollIntervalMs, enabled };
}

function wantedOf(
  plan: Plan,
  list: readonly FileEntry<FileEnvironment>[],
  current: readonly ReleaseEnvironmentInput[],
  statuses: readonly Status[],
): Wanted[] {
  const closingMarked = list.some(({ value }) => value.closing === true);
  let previousRepo = '';
  return list.map(({ at, value }) => {
    const before = current.find((environment) => environment.key === value.key);
    const name = value.name === undefined ? before?.name : oneSpaced(value.name);
    if (name === undefined) plan.refuse(['environments', at, 'name'], 'is needed for a new environment');
    const isClosing = value.closing ?? (closingMarked ? false : (before?.isClosing ?? false));
    const kept = isClosing ? null : (before?.statusKey ?? null);
    const given = typeof value.status === 'string' ? statusKey(plan, statuses, at, value.status) : null;
    const { url, field, graceMinutes, everyMinutes } = value.version ?? {};
    const repo = value.repository ?? before?.repo ?? previousRepo;
    previousRepo = repo;
    return {
      at,
      input: {
        key: value.key,
        name: name ?? value.key,
        versionUrl: url === undefined ? (before?.versionUrl ?? null) : url,
        versionField: field?.trim() ?? before?.versionField ?? PROJECT_FILE_DEFAULTS.versionField,
        repo,
        isClosing,
        statusKey: value.status === undefined ? kept : given,
        graceMs:
          graceMinutes === undefined
            ? (before?.graceMs ?? minutesToMs(PROJECT_FILE_DEFAULTS.graceMinutes))
            : minutesToMs(graceMinutes),
        pollIntervalMs:
          everyMinutes === undefined
            ? (before?.pollIntervalMs ?? minutesToMs(PROJECT_FILE_DEFAULTS.everyMinutes))
            : minutesToMs(everyMinutes),
        enabled: value.enabled ?? before?.enabled ?? false,
      },
    };
  });
}

function merged(
  wanted: readonly ReleaseEnvironmentInput[],
  current: readonly ReleaseEnvironmentInput[],
): ReleaseEnvironmentInput[] {
  const listed = new Set(wanted.map((environment) => environment.key));
  const after = new Map<string | null, ReleaseEnvironmentInput[]>();
  let anchor: string | null = null;
  for (const environment of current) {
    if (listed.has(environment.key)) anchor = environment.key;
    else after.set(anchor, [...(after.get(anchor) ?? []), environment]);
  }
  return [
    ...(after.get(null) ?? []),
    ...wanted.flatMap((environment) => [environment, ...(after.get(environment.key) ?? [])]),
  ];
}

function sameList(left: readonly ReleaseEnvironmentInput[], right: readonly ReleaseEnvironmentInput[]): boolean {
  return JSON.stringify(left.map(inputOf)) === JSON.stringify(right.map(inputOf));
}

function fieldShown(field: (typeof FIELDS)[number], value: unknown): unknown {
  if ((field === 'graceMs' || field === 'pollIntervalMs') && typeof value === 'number') return value / 60_000;
  return value;
}

function newDetails(environment: ReleaseEnvironmentInput, statuses: readonly Status[]): string {
  const status = statuses.find((candidate) => candidate.key === environment.statusKey);
  const details = [
    ...(environment.isClosing ? ['closing'] : []),
    ...(status === undefined ? [] : [`status ${status.name}`]),
    ...(environment.versionUrl === null ? [] : [`version address ${environment.versionUrl}`]),
  ];
  return details.length === 0 ? '' : ` (${details.join(', ')})`;
}

function describe(
  plan: Plan,
  current: readonly ReleaseEnvironmentInput[],
  next: readonly ReleaseEnvironmentInput[],
  statuses: readonly Status[],
) {
  for (const environment of next) {
    const before = current.find((candidate) => candidate.key === environment.key);
    if (before === undefined) {
      const name = JSON.stringify(environment.name);
      added(plan, `environment ${environment.key} ${name}${newDetails(environment, statuses)}`);
      continue;
    }
    for (const field of FIELDS) {
      if (before[field] === environment[field]) continue;
      const what = `environment ${environment.key} ${SHOWN_AS[field]}`;
      changed(plan, what, fieldShown(field, before[field]), fieldShown(field, environment[field]));
    }
  }
  for (const environment of current) {
    if (!next.some((candidate) => candidate.key === environment.key))
      removed(plan, `environment ${environment.key} ${JSON.stringify(environment.name)}`);
  }
  const keys = (list: readonly ReleaseEnvironmentInput[], other: readonly ReleaseEnvironmentInput[]) =>
    list.map((environment) => environment.key).filter((key) => other.some((candidate) => candidate.key === key));
  const before = keys(current, next).join(', ');
  const after = keys(next, current).join(', ');
  if (before !== after) changed(plan, 'environments order', before, after);
}

function refuseList(
  plan: Plan,
  next: readonly ReleaseEnvironmentInput[],
  wanted: readonly Wanted[],
  repos: readonly string[],
): void {
  const place = (index: number, field: DocumentPath, message: string) => {
    const environment = next[index];
    const listed = wanted.find((candidate) => candidate.input.key === environment?.key);
    if (listed !== undefined) plan.refuse(['environments', listed.at, ...field], message);
    else plan.refuse(['environments'], `${environment?.key} (on the desk, not in the file): ${message}`);
  };
  for (const problem of environmentProblems(next)) {
    const unnamed = problem.reason === 'invalid_repo' && next[problem.index]?.repo === '';
    const message = unnamed
      ? 'An enabled environment needs a repository, written as owner/name.'
      : ENVIRONMENT_MESSAGES[problem.reason];
    place(problem.index, PROBLEM_PATHS[problem.reason] ?? [], message);
  }
  next.forEach((environment, index) => {
    if (environment.repo === '' || repos.some((repo) => sameRepo(repo, environment.repo))) return;
    place(index, ['repository'], `${environment.repo} is not one of the repositories of the project`);
  });
}

export async function checkEnvironmentReferences(
  plan: Plan,
  project: ProjectRecord,
  list: readonly FileEntry<FileEnvironment>[],
): Promise<void> {
  if (list.length === 0) return;
  const statuses = await statusesOf(plan);
  for (const { at, value } of list) {
    if (typeof value.status === 'string') statusKey(plan, statuses, at, value.status);
    const repo = value.repository;
    if (repo === undefined || !environmentRepoInput.safeParse(repo).success) continue;
    if (project.repos.some((known) => sameRepo(known.repo, repo))) continue;
    plan.refuse(['environments', at, 'repository'], `${repo} is not one of the repositories of the project`);
  }
}

export async function applyEnvironments(
  plan: Plan,
  project: ProjectRecord,
  list: readonly FileEntry<FileEnvironment>[],
): Promise<void> {
  const current = (await listReleaseEnvironments(plan.deps, project.id)).map(inputOf);
  const statuses = await statusesOf(plan);
  const refusedBefore = plan.problems.length;
  const wanted = wantedOf(plan, list, current, statuses);
  const listed = wanted.map((entry) => entry.input);
  const extras = current.filter((environment) => !listed.some((candidate) => candidate.key === environment.key));
  const next = plan.options.prune ? listed : merged(listed, current);
  if (!plan.options.prune) for (const extra of extras) stays(plan, `environment ${extra.key}`);
  const refusedEarlier = plan.problems.length;
  if (sameList(current, next) && refusedEarlier === refusedBefore) return;
  refuseList(
    plan,
    next,
    wanted,
    project.repos.map((setting) => setting.repo),
  );
  if (plan.problems.length > refusedBefore) return;
  const result = await replaceReleaseEnvironments(plan.deps, {
    project: project.key,
    revision: project.revision,
    environments: next,
    actor: actorLabel(plan.options.actor),
    closeTickets: true,
  });
  switch (result.status) {
    case 'ok':
      describe(plan, current, next, statuses);
      if (result.closed.count > 0) plan.warnings.push(closedTicketsNote(result.closed));
      for (const environment of next) {
        const isNew = !current.some((candidate) => candidate.key === environment.key);
        if (isNew && environment.versionUrl !== null && !environment.enabled)
          plan.warnings.push(
            `environment ${environment.key} has a version address but is not enabled: releases are not followed there (enabled: true)`,
          );
      }
      return;
    case 'environment_in_use':
      plan.refuse(['environments'], heldMessage(result.keys, result));
      return;
    case 'invalid':
      plan.refuse(['environments'], ENVIRONMENT_MESSAGES[result.reason]);
      return;
    case 'repo_not_in_project':
      plan.refuse(['environments'], `${result.repos.join(', ')} is not one of the repositories of the project`);
      return;
    case 'closes_tickets':
    case 'project_not_found':
    case 'project_changed':
      throw new Error(`release environments answered ${result.status} under the projects lock`);
    default:
      result satisfies never;
  }
}
