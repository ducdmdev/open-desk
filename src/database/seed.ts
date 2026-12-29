import { and, count, eq, isNull, sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { PROJECTS_LOCK, projects } from './schemas/projects.ts';
import { releaseEnvironments } from './schemas/release-environments.ts';
import {
  type BoardVisibility,
  type WorkflowCategory,
  type WorkflowLifecycleRole,
  workflowStatuses,
} from './schemas/workflow-statuses.ts';
import { workflowTransitions } from './schemas/workflow-transitions.ts';

export type SeedDeps = {
  ids: { generate(): string };
  now: Date;
  actor: string;
};

type DefaultReleaseEnvironment = {
  key: string;
  name: string;
  isClosing: boolean;
  status: string | null;
};

export const SEEDED_PROJECT_KEY = 'DESK';

const DEFAULT_VERSION_FIELD = 'appVersion';
const DEFAULT_GRACE_MS = 600_000;
const DEFAULT_POLL_INTERVAL_MS = 300_000;

const DEFAULT_RELEASE_ENVIRONMENTS: readonly DefaultReleaseEnvironment[] = [
  { key: 'dev', name: 'Dev', isClosing: false, status: 'ready-on-dev' },
  { key: 'staging', name: 'Staging', isClosing: false, status: 'ready-on-staging' },
  { key: 'production', name: 'Production', isClosing: true, status: null },
];

type DefaultStatus = {
  key: string;
  name: string;
  category: WorkflowCategory;
  color: string;
  isInitial: boolean;
  isTerminal: boolean;
  lifecycleRole: WorkflowLifecycleRole | null;
  boardVisibility?: BoardVisibility;
};

const DEFAULT_WORKFLOW_STATUSES: readonly DefaultStatus[] = [
  {
    key: 'backlog',
    name: 'Backlog',
    category: 'open',
    color: '#64748b',
    isInitial: true,
    isTerminal: false,
    lifecycleRole: null,
  },
  {
    key: 'ready',
    name: 'To do',
    category: 'open',
    color: '#0ea5e9',
    isInitial: false,
    isTerminal: false,
    lifecycleRole: null,
  },
  {
    key: 'in-progress',
    name: 'In progress',
    category: 'active',
    color: '#6366f1',
    isInitial: false,
    isTerminal: false,
    lifecycleRole: null,
  },
  {
    key: 'in-review',
    name: 'In review',
    category: 'active',
    color: '#14b8a6',
    isInitial: false,
    isTerminal: false,
    lifecycleRole: 'in_review',
  },
  {
    key: 'fix-merged',
    name: 'Fix merged',
    category: 'active',
    color: '#8b5cf6',
    isInitial: false,
    isTerminal: false,
    lifecycleRole: 'fix_merged',
  },
  {
    key: 'ready-on-dev',
    name: 'Ready on dev',
    category: 'active',
    color: '#a855f7',
    isInitial: false,
    isTerminal: false,
    lifecycleRole: 'deployed',
  },
  {
    key: 'ready-on-staging',
    name: 'Ready on staging',
    category: 'active',
    color: '#f59e0b',
    isInitial: false,
    isTerminal: false,
    lifecycleRole: 'deployed',
  },
  {
    key: 'closed',
    name: 'Closed',
    category: 'done',
    color: '#16a34a',
    isInitial: false,
    isTerminal: true,
    lifecycleRole: null,
  },
  {
    key: 'archived',
    name: 'Archived',
    category: 'done',
    color: '#94a3b8',
    isInitial: false,
    isTerminal: true,
    lifecycleRole: null,
    boardVisibility: 'archive',
  },
];

type DefaultTransition = { from: string; to: string; name: string };

const DEFAULT_WORKFLOW_TRANSITIONS: readonly DefaultTransition[] = [
  { from: 'backlog', to: 'ready', name: 'To do' },
  { from: 'ready', to: 'in-progress', name: 'Start' },
  { from: 'in-progress', to: 'in-review', name: 'In review' },
  { from: 'in-review', to: 'fix-merged', name: 'Fix merged' },
  { from: 'in-progress', to: 'fix-merged', name: 'Fix merged' },
  { from: 'fix-merged', to: 'ready-on-dev', name: 'Ready on dev' },
  { from: 'ready-on-dev', to: 'ready-on-staging', name: 'Ready on staging' },
  { from: 'ready-on-staging', to: 'closed', name: 'Close' },
  { from: 'ready', to: 'backlog', name: 'Back to backlog' },
  { from: 'in-progress', to: 'ready', name: 'Back to To do' },
  { from: 'in-review', to: 'in-progress', name: 'Back to in progress' },
  { from: 'fix-merged', to: 'in-review', name: 'Back to in review' },
  { from: 'fix-merged', to: 'in-progress', name: 'Back to in progress' },
  { from: 'ready-on-dev', to: 'fix-merged', name: 'Back to fix merged' },
  { from: 'ready-on-staging', to: 'ready-on-dev', name: 'Back to ready on dev' },
  { from: 'backlog', to: 'closed', name: 'Close' },
  { from: 'ready', to: 'closed', name: 'Close' },
  { from: 'in-progress', to: 'closed', name: 'Close' },
  { from: 'in-review', to: 'closed', name: 'Close' },
  { from: 'fix-merged', to: 'closed', name: 'Close' },
  { from: 'ready-on-dev', to: 'closed', name: 'Close' },
  { from: 'closed', to: 'backlog', name: 'Reopen' },
  { from: 'closed', to: 'archived', name: 'Archive' },
  { from: 'archived', to: 'closed', name: 'Back to closed' },
];

const WORKFLOW_SEED_LOCK = 'desk.seed.workflow';

export async function seedWorkflow<TSchema extends Record<string, unknown>>(
  db: PostgresJsDatabase<TSchema>,
  deps: SeedDeps,
): Promise<{ statuses: number; transitions: number }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${WORKFLOW_SEED_LOCK}))`);
    const [existing] = await tx.select({ n: count() }).from(workflowStatuses);
    if ((existing?.n ?? 0) > 0) return { statuses: 0, transitions: 0 };

    const audit = { createdAt: deps.now, createdBy: deps.actor };
    const statusRows = DEFAULT_WORKFLOW_STATUSES.map((status, position) => ({
      id: deps.ids.generate(),
      ...status,
      position,
      ...audit,
    }));
    await tx.insert(workflowStatuses).values(statusRows);

    const idOf = new Map(statusRows.map((row) => [row.key, row.id]));
    const statusId = (key: string): string => {
      const id = idOf.get(key);
      if (id === undefined) throw new Error(`default transition names unknown status ${key}`);
      return id;
    };
    const transitionRows = DEFAULT_WORKFLOW_TRANSITIONS.map((transition) => ({
      id: deps.ids.generate(),
      fromStatusId: statusId(transition.from),
      toStatusId: statusId(transition.to),
      name: transition.name,
      ...audit,
    }));
    await tx.insert(workflowTransitions).values(transitionRows);

    return { statuses: statusRows.length, transitions: transitionRows.length };
  });
}

export async function seedDefaultProject<TSchema extends Record<string, unknown>>(
  db: PostgresJsDatabase<TSchema>,
  deps: SeedDeps,
): Promise<{ projects: number; environments: number }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${PROJECTS_LOCK}))`);
    const [existing] = await tx.select({ n: count() }).from(projects);
    if ((existing?.n ?? 0) > 0) return { projects: 0, environments: 0 };
    const audit = { createdAt: deps.now, createdBy: deps.actor };
    const projectId = deps.ids.generate();
    await tx
      .insert(projects)
      .values({ id: projectId, key: SEEDED_PROJECT_KEY, name: 'Default', isDefault: true, ...audit });

    const deployed = await tx
      .select({ id: workflowStatuses.id, key: workflowStatuses.key })
      .from(workflowStatuses)
      .where(and(eq(workflowStatuses.lifecycleRole, 'deployed'), isNull(workflowStatuses.deletedAt)));
    const deployedIdOf = new Map(deployed.map((row) => [row.key, row.id]));
    const environmentRows = DEFAULT_RELEASE_ENVIRONMENTS.map(({ status, ...environment }, position) => ({
      id: deps.ids.generate(),
      projectId,
      ...environment,
      statusId: status === null ? null : (deployedIdOf.get(status) ?? null),
      position,
      versionUrl: null,
      versionField: DEFAULT_VERSION_FIELD,
      repo: '',
      graceMs: DEFAULT_GRACE_MS,
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
      enabled: false,
      ...audit,
    }));
    await tx.insert(releaseEnvironments).values(environmentRows);
    return { projects: 1, environments: environmentRows.length };
  });
}
