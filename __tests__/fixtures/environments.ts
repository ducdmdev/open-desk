import { projects } from '@desk/database/schemas/projects.ts';
import {
  projectEnvironments,
  type ReleaseEnvironmentInput,
  type ReleaseEnvironmentView,
  type ReplaceReleaseEnvironmentsResult,
  replaceReleaseEnvironments,
} from '@desk/domain/release-environments.ts';
import { createTicketEvents, type DbExecutor, type TicketEvents } from '@desk/domain/ticket-context.ts';
import type { WorkflowDeps } from '@desk/domain/workflow.ts';
import { eq } from 'drizzle-orm';

export async function holdRepos(
  db: DbExecutor,
  repos: readonly string[],
  project: { key?: string; name?: string } = {},
): Promise<void> {
  const key = project.key ?? 'DESK';
  const [row] = await db.select({ repos: projects.repos }).from(projects).where(eq(projects.key, key));
  if (row === undefined) throw new Error(`no project ${key}`);
  await db
    .update(projects)
    .set({
      repos: [...new Set([...row.repos, ...repos])],
      ...(project.name === undefined ? {} : { name: project.name }),
    })
    .where(eq(projects.key, key));
}

export function inputOf(view: ReleaseEnvironmentView): ReleaseEnvironmentInput {
  return {
    key: view.key,
    name: view.name,
    versionUrl: view.versionUrl,
    versionField: view.versionField,
    repo: view.repo,
    isClosing: view.isClosing,
    statusKey: view.statusKey,
    graceMs: view.graceMs,
    pollIntervalMs: view.pollIntervalMs,
    enabled: view.enabled,
  };
}

export async function saveEnvironments(
  deps: WorkflowDeps & { events?: TicketEvents | undefined },
  environments: readonly ReleaseEnvironmentInput[],
  options: { project?: string; actor?: string; closeTickets?: boolean } = {},
): Promise<ReplaceReleaseEnvironmentsResult> {
  const project = options.project ?? 'DESK';
  const current = await projectEnvironments(deps, project);
  if (current === null) return { status: 'project_not_found' };
  const events = deps.events ?? createTicketEvents({ onListenerError: () => undefined });
  return replaceReleaseEnvironments(
    { ...deps, events },
    {
      project,
      revision: current.revision,
      environments,
      actor: options.actor ?? 'test-admin',
      closeTickets: options.closeTickets ?? false,
    },
  );
}
