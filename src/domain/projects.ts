import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { PROJECTS_LOCK, projects } from '@desk/database/schemas/projects.ts';
import { releaseEnvironments } from '@desk/database/schemas/release-environments.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { SEEDED_PROJECT_KEY } from '@desk/database/seed.ts';
import { DailyUsdInput } from '@desk/domain/agent-settings.ts';
import { reposTakingMore, restartIssueIntake } from '@desk/domain/issue-intake.ts';
import { type LastSave, lastSaveNamed } from '@desk/domain/person-name.ts';
import { canSee, type ProjectAccess, SYSTEM_ACCESS, visibleProjects } from '@desk/domain/project-access.ts';
import { freeProjectKey } from '@desk/domain/project-key.ts';
import { cleanPullsOfRepo } from '@desk/domain/pull-text.ts';
import {
  issueLabelOf,
  issuesOf,
  parseRepoSlug,
  projectOfIssue,
  type RepoSetting,
  sameRepo,
} from '@desk/domain/repo-routing.ts';
import {
  actorLabel,
  type DbExecutor,
  type DeskTx,
  type TicketActor,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import { formatTicketKey, PROJECT_KEY_BODY } from '@desk/domain/ticket-key.ts';
import { allowValue, LONG_DIGIT_RUN } from '@desk/utilities/allowlist-formats.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import { hidesLess, type PrivacyProfile, redactRules } from '@desk/utilities/redact.ts';
import { oneSpaced } from '@desk/utilities/spaces.ts';
import { and, asc, count, desc, eq, isNull, sql } from 'drizzle-orm';

export const PROJECT_KEY_PATTERN = new RegExp(`^${PROJECT_KEY_BODY}$`);
export const MAX_PROJECTS = 50;
export const MAX_PROJECT_NAME_LENGTH = 64;
export const MAX_PROJECT_DESCRIPTION_LENGTH = 1_000;
export const MAX_PROJECT_WORK_RULES_LENGTH = 4_000;
export const MAX_PROJECT_REFS = 100;
export const MAX_PROJECT_AREA_LABELS = 30;
export const MAX_PROJECT_ISSUE_LABELS = 30;
export const MAX_ISSUE_LABEL_LENGTH = 50;
export const PROJECT_HISTORY_FIELD = 'project';

const CONTROL_CHARACTER = /\p{Cc}/u;
const LAYOUT_CHARACTERS = /[\n\r\t]/g;

export type ProjectSettings = {
  name: string;
  description: string | null;
  isDefault: boolean;
  repos: RepoSetting[];
  areaLabels: string[];
  issueLabels: string[];
  workRules: string | null;
  privacy: PrivacyProfile;
  agentEnabled: boolean;
  agentDailyUsdCap: number | null;
};

export type ProjectView = ProjectSettings & { key: string; revision: number };

export type ProjectRecord = ProjectView & { id: string };

export type RepoInput = string | RepoSetting;

export type ProjectChanges = {
  name?: string | undefined;
  description?: string | null | undefined;
  isDefault?: boolean | undefined;
  repos?: readonly RepoInput[] | undefined;
  areaLabels?: readonly string[] | undefined;
  issueLabels?: readonly string[] | undefined;
  workRules?: string | null | undefined;
  privacy?: PrivacyProfile | undefined;
  agentEnabled?: boolean | undefined;
  agentDailyUsdCap?: number | null | undefined;
};

export type ProjectCreateInput = ProjectChanges & { key: string; name: string; replaceStart?: boolean | undefined };

export type ProjectUpdateInput = ProjectChanges & {
  key: string;
  revision: number;
  weakenPrivacy?: boolean | undefined;
};

export type ProjectRemoveInput = { key: string; revision: number };

export type ProjectProblemField =
  | 'projects'
  | 'key'
  | 'name'
  | 'description'
  | 'repos'
  | 'areaLabels'
  | 'issueLabels'
  | 'agentDailyUsdCap';

export type ProjectProblem = {
  field: ProjectProblemField | 'workRules';
  code: 'invalid' | 'too_many' | 'twice';
};

export type ProjectConflict = { value: string; key: string };

export type ProjectConflictStatus =
  | 'key_taken'
  | 'name_taken'
  | 'repo_issues_taken'
  | 'label_in_other_project'
  | 'repo_in_use';

type ProjectCollision = { status: ProjectConflictStatus; conflicts: ProjectConflict[] };

export type ProjectRefusal = { status: 'invalid_project'; problems: ProjectProblem[] } | ProjectCollision;

export type CreateProjectResult =
  | { status: 'created'; project: ProjectView }
  | ProjectRefusal
  | { status: 'default_project' };

export type ProjectStale =
  | { status: 'project_not_found' }
  | ({ status: 'project_changed'; project: ProjectView } & LastSave)
  | { status: 'default_project' };

export type PrivacyRefusal = { status: 'privacy_weaker'; from: PrivacyProfile; to: PrivacyProfile };

export type UpdateProjectResult =
  | { status: 'updated'; project: ProjectView }
  | ProjectRefusal
  | ProjectStale
  | PrivacyRefusal;

export type RemoveProjectResult =
  | { status: 'removed'; key: string }
  | ProjectStale
  | { status: 'project_in_use'; tickets: number }
  | { status: 'project_has_error_sources'; errorSources: string[] };

export type ProjectDeps = Pick<TicketDeps, 'db' | 'clock' | 'ids' | 'access'>;

export type ProjectUpdateDeps = ProjectDeps & { log: LogUtility | undefined };

export type ProjectSubject = { githubRepo: string | null; labels?: readonly string[] | undefined };

type NormalizedChanges = Omit<ProjectChanges, 'repos'> & { repos?: RepoSetting[] };

type Normalized = { changes: NormalizedChanges; problems: ProjectProblem[] };

export async function lockProjectsExclusive(tx: DeskTx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${PROJECTS_LOCK}))`);
}

export async function lockProjectsShared(tx: DeskTx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock_shared(hashtext(${PROJECTS_LOCK}))`);
}

function distinctSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function lowerRepo(value: string): string | null {
  const repo = value.trim().toLowerCase();
  return parseRepoSlug(repo) === null ? null : repo;
}

function areaLabel(value: string): string | null {
  return allowValue('label', oneSpaced(value));
}

function issueLabel(value: string): string | null {
  const label = issueLabelOf(value);
  const fits =
    label !== '' &&
    [...label].length <= MAX_ISSUE_LABEL_LENGTH &&
    !label.includes(',') &&
    !CONTROL_CHARACTER.test(label) &&
    !LONG_DIGIT_RUN.test(label);
  return fits ? label : null;
}

function problem(field: ProjectProblem['field'], code: ProjectProblem['code']): ProjectProblem {
  return { field, code };
}

function textProblem(field: 'name' | 'description' | 'workRules', value: string, limit: number): ProjectProblem | null {
  const checked = field === 'name' ? value : value.replace(LAYOUT_CHARACTERS, ' ');
  return value.length > limit || CONTROL_CHARACTER.test(checked) ? problem(field, 'invalid') : null;
}

function optionalText(
  field: 'description' | 'workRules',
  value: string | null,
  limit: number,
  problems: ProjectProblem[],
): string | null {
  const text = value?.trim() ?? '';
  if (text === '') return null;
  const failed = textProblem(field, text, limit);
  if (failed !== null) problems.push(failed);
  return text;
}

function repoSetting(value: RepoInput): RepoSetting | null {
  const given: RepoSetting = typeof value === 'string' ? { repo: value, issues: 'all' } : value;
  const repo = lowerRepo(given.repo);
  return repo === null ? null : { repo, issues: given.issues };
}

function repoList(submitted: readonly RepoInput[], problems: ProjectProblem[]): RepoSetting[] {
  const parsed = submitted.map(repoSetting);
  const held = new Map<string, RepoSetting>();
  let twice = false;
  for (const setting of parsed) {
    if (setting === null) continue;
    const earlier = held.get(setting.repo);
    if (earlier !== undefined && earlier.issues !== setting.issues) twice = true;
    held.set(setting.repo, setting);
  }
  if (submitted.length > MAX_PROJECT_REFS) problems.push(problem('repos', 'too_many'));
  else if (parsed.includes(null)) problems.push(problem('repos', 'invalid'));
  else if (twice) problems.push(problem('repos', 'twice'));
  return [...held.values()].sort((left, right) => (left.repo < right.repo ? -1 : 1));
}

function listOf(
  field: 'areaLabels' | 'issueLabels',
  submitted: readonly string[],
  parse: (value: string) => string | null,
  limit: number,
  problems: ProjectProblem[],
): string[] {
  const parsed = submitted.map(parse);
  if (submitted.length > limit) problems.push(problem(field, 'too_many'));
  else if (parsed.some((value) => value === null)) problems.push(problem(field, 'invalid'));
  return distinctSorted(parsed.flatMap((value) => (value === null ? [] : [value])));
}

export function normalizeProject(input: ProjectChanges): Normalized {
  const problems: ProjectProblem[] = [];
  const changes: NormalizedChanges = {};
  if (input.name !== undefined) {
    const given = input.name.trim();
    const name = oneSpaced(given);
    const unreadable = name === '' || CONTROL_CHARACTER.test(given);
    const failed = unreadable ? problem('name', 'invalid') : textProblem('name', name, MAX_PROJECT_NAME_LENGTH);
    if (failed !== null) problems.push(failed);
    changes.name = name;
  }
  if (input.description !== undefined) {
    changes.description = optionalText('description', input.description, MAX_PROJECT_DESCRIPTION_LENGTH, problems);
  }
  if (input.isDefault !== undefined) changes.isDefault = input.isDefault;
  if (input.repos !== undefined) changes.repos = repoList(input.repos, problems);
  if (input.issueLabels !== undefined) {
    changes.issueLabels = listOf('issueLabels', input.issueLabels, issueLabel, MAX_PROJECT_ISSUE_LABELS, problems);
  }
  if (input.areaLabels !== undefined) {
    changes.areaLabels = listOf('areaLabels', input.areaLabels, areaLabel, MAX_PROJECT_AREA_LABELS, problems);
  }
  if (input.workRules !== undefined) {
    changes.workRules = optionalText('workRules', input.workRules, MAX_PROJECT_WORK_RULES_LENGTH, problems);
  }
  if (input.privacy !== undefined) changes.privacy = input.privacy;
  if (input.agentEnabled !== undefined) changes.agentEnabled = input.agentEnabled;
  if (input.agentDailyUsdCap !== undefined) changes.agentDailyUsdCap = dailyCap(input.agentDailyUsdCap, problems);
  return { changes, problems };
}

function dailyCap(value: number | null, problems: ProjectProblem[]): number | null {
  if (value === null) return null;
  if (!DailyUsdInput.safeParse(value).success) problems.push(problem('agentDailyUsdCap', 'invalid'));
  return Math.round(value * 1_000_000) / 1_000_000;
}

function merged(current: ProjectSettings, changes: NormalizedChanges): ProjectSettings {
  return {
    name: changes.name ?? current.name,
    description: changes.description === undefined ? current.description : changes.description,
    isDefault: changes.isDefault ?? current.isDefault,
    repos: [...(changes.repos ?? current.repos)],
    areaLabels: [...(changes.areaLabels ?? current.areaLabels)],
    issueLabels: [...(changes.issueLabels ?? current.issueLabels)],
    workRules: changes.workRules === undefined ? current.workRules : changes.workRules,
    privacy: changes.privacy ?? current.privacy,
    agentEnabled: changes.agentEnabled ?? current.agentEnabled,
    agentDailyUsdCap: changes.agentDailyUsdCap === undefined ? current.agentDailyUsdCap : changes.agentDailyUsdCap,
  };
}

function settingsOf(source: ProjectSettings): ProjectSettings {
  return {
    name: source.name,
    description: source.description,
    isDefault: source.isDefault,
    repos: source.repos,
    areaLabels: source.areaLabels,
    issueLabels: source.issueLabels,
    workRules: source.workRules,
    privacy: source.privacy,
    agentEnabled: source.agentEnabled,
    agentDailyUsdCap: source.agentDailyUsdCap,
  };
}

function viewOf(record: ProjectRecord): ProjectView {
  return { key: record.key, ...settingsOf(record), revision: record.revision };
}

function recordOf(row: typeof projects.$inferSelect): ProjectRecord {
  const repos = row.repos.map((repo): RepoSetting => ({ repo, issues: row.repoIssues[repo] ?? 'all' }));
  return { id: row.id, key: row.key, ...settingsOf({ ...row, repos }), revision: row.revision };
}

function columnsOf(settings: ProjectSettings) {
  return {
    ...settings,
    repos: settings.repos.map((setting) => setting.repo),
    repoIssues: Object.fromEntries(
      settings.repos.flatMap((setting) => (setting.issues === 'all' ? [] : [[setting.repo, setting.issues]])),
    ),
  };
}

export async function loadProjectRecords(db: DbExecutor, access: ProjectAccess): Promise<ProjectRecord[]> {
  const rows = await db
    .select()
    .from(projects)
    .where(and(isNull(projects.deletedAt), visibleProjects(access)))
    .orderBy(desc(projects.isDefault), asc(sql`lower(${projects.name})`), asc(projects.key));
  return rows.map(recordOf);
}

function distinctRepos(records: readonly ProjectRecord[], wanted: (setting: RepoSetting) => boolean): string[] {
  return [...new Set(records.flatMap((record) => record.repos.filter(wanted).map((setting) => setting.repo)))];
}

export async function listProjectRepos(db: DbExecutor, access: ProjectAccess): Promise<string[]> {
  return distinctRepos(await loadProjectRecords(db, access), () => true);
}

export async function listIssueRepos(db: DbExecutor, access: ProjectAccess): Promise<string[]> {
  return distinctRepos(await loadProjectRecords(db, access), (setting) => setting.issues !== 'off');
}

export async function listReposWithoutIssues(db: DbExecutor, access: ProjectAccess): Promise<string[]> {
  const records = await loadProjectRecords(db, access);
  const taken = new Set(distinctRepos(records, (setting) => setting.issues !== 'off'));
  return distinctRepos(records, () => true).filter((repo) => !taken.has(repo));
}

export type RepoVisibility = (repo: string) => boolean;

export async function repoVisibility(db: DbExecutor, access: ProjectAccess): Promise<RepoVisibility> {
  if (access.kind === 'all') return () => true;
  const held = new Set((await listProjectRepos(db, access)).map((repo) => repo.toLowerCase()));
  return (repo) => held.has(repo.toLowerCase());
}

export async function listProjects(deps: Pick<TicketDeps, 'db' | 'access'>): Promise<ProjectView[]> {
  return (await loadProjectRecords(deps.db, deps.access)).map(viewOf);
}

export async function getProject(deps: Pick<TicketDeps, 'db' | 'access'>, key: string): Promise<ProjectView | null> {
  const found = (await loadProjectRecords(deps.db, deps.access)).find((record) => record.key === key);
  return found === undefined ? null : viewOf(found);
}

function holdsRepo(project: Pick<ProjectView, 'repos'>, repo: string): boolean {
  return project.repos.some((held) => sameRepo(held.repo, repo));
}

export function projectFor<T extends ProjectView>(candidates: readonly T[], subject: ProjectSubject): T | null {
  const { githubRepo, labels = [] } = subject;
  const byIssue = githubRepo === null ? null : projectOfIssue(candidates, { repo: githubRepo, labels });
  return byIssue ?? candidates.find((candidate) => candidate.isDefault) ?? null;
}

export async function findProjectByKey(tx: DeskTx, key: string, access: ProjectAccess): Promise<ProjectRecord | null> {
  await lockProjectsShared(tx);
  return (await loadProjectRecords(tx, access)).find((record) => record.key === key) ?? null;
}

export async function findProjectById(tx: DeskTx, id: string, access: ProjectAccess): Promise<ProjectRecord | null> {
  await lockProjectsShared(tx);
  return (await loadProjectRecords(tx, access)).find((record) => record.id === id) ?? null;
}

export async function findProjectFor(
  tx: DeskTx,
  subject: ProjectSubject,
  access: ProjectAccess,
): Promise<ProjectRecord | null> {
  await lockProjectsShared(tx);
  const found = projectFor(await loadProjectRecords(tx, SYSTEM_ACCESS), subject);
  if (found === null) throw new Error('the desk has no default project');
  return canSee(access, found.id) ? found : null;
}

export async function takeTicketNumber(tx: DeskTx, projectId: string): Promise<{ key: string; number: number }> {
  const [row] = await tx
    .update(projects)
    .set({ nextNumber: sql`${projects.nextNumber} + 1` })
    .where(eq(projects.id, projectId))
    .returning({ projectKey: projects.key, number: sql<number>`${projects.nextNumber} - 1` });
  if (row === undefined) throw new Error(`no project ${projectId}`);
  return { key: formatTicketKey(row.projectKey, row.number), number: row.number };
}

export async function suggestProjectKey(deps: Pick<TicketDeps, 'db' | 'access'>, name: string): Promise<string | null> {
  return freeProjectKey(name, await ticketPrefixes(deps.db));
}

export async function ticketPrefixes(db: DbExecutor): Promise<ReadonlySet<string>> {
  const rows = await db.select({ key: projects.key }).from(projects);
  return new Set(rows.map((row) => row.key));
}

export async function projectKeyOf(db: DbExecutor, projectId: string): Promise<string> {
  const [row] = await db.select({ key: projects.key }).from(projects).where(eq(projects.id, projectId)).limit(1);
  if (row === undefined) throw new Error(`no project ${projectId}`);
  return row.key;
}

export async function projectIdOfTicket(db: DbExecutor, ticketId: string): Promise<string> {
  const [row] = await db.select({ id: tickets.projectId }).from(tickets).where(eq(tickets.id, ticketId)).limit(1);
  if (row === undefined) throw new Error(`no ticket ${ticketId}`);
  return row.id;
}

export async function areaLabelsOfTicket(db: DbExecutor, ticketId: string): Promise<string[]> {
  const [row] = await db
    .select({ areaLabels: projects.areaLabels })
    .from(tickets)
    .innerJoin(projects, eq(projects.id, tickets.projectId))
    .where(eq(tickets.id, ticketId))
    .limit(1);
  return row?.areaLabels ?? [];
}

export async function isAgentEnabled(db: DbExecutor, access: ProjectAccess, projectId: string): Promise<boolean> {
  const [row] = await db
    .select({ enabled: projects.agentEnabled })
    .from(projects)
    .where(and(eq(projects.id, projectId), visibleProjects(access)))
    .limit(1);
  return row?.enabled === true;
}

export function projectLabel(candidates: readonly Pick<ProjectView, 'name' | 'repos'>[], repo: string): string {
  const holder = candidates.find((candidate) => holdsRepo(candidate, repo));
  if (holder !== undefined) return holder.name;
  return parseRepoSlug(repo)?.name ?? repo;
}

export async function ownProjectLabel(db: DbExecutor, projectId: string, repo: string): Promise<string> {
  const own: ProjectAccess = { kind: 'projects', projectIds: new Set([projectId]) };
  return projectLabel(await loadProjectRecords(db, own), repo);
}

function takesAll(project: Pick<ProjectView, 'repos'>): string[] {
  return project.repos.filter((setting) => setting.issues === 'all').map((setting) => setting.repo);
}

function heldElsewhere(
  others: readonly ProjectRecord[],
  values: readonly string[],
  pick: (project: ProjectRecord) => readonly string[],
): ProjectConflict[] {
  return values.flatMap((value) =>
    others.filter((other) => pick(other).includes(value)).map((other) => ({ value, key: other.key })),
  );
}

function shownConflicts(
  refusal: ProjectCollision,
  others: readonly ProjectRecord[],
  access: ProjectAccess,
): ProjectCollision {
  const shown = new Set(others.filter((other) => canSee(access, other.id)).map((other) => other.key));
  return { status: refusal.status, conflicts: refusal.conflicts.filter((conflict) => shown.has(conflict.key)) };
}

function collision(others: readonly ProjectRecord[], next: ProjectSettings): ProjectCollision | null {
  const spelled = (value: string) => oneSpaced(value).toLowerCase();
  const sameName = others.filter((other) => spelled(other.name) === spelled(next.name));
  if (sameName.length > 0) {
    return { status: 'name_taken', conflicts: sameName.map((other) => ({ value: next.name, key: other.key })) };
  }
  const repos = heldElsewhere(others, takesAll(next), takesAll);
  if (repos.length > 0) return { status: 'repo_issues_taken', conflicts: repos };
  const labels = heldElsewhere(others, next.issueLabels, (other) => other.issueLabels);
  return labels.length > 0 ? { status: 'label_in_other_project', conflicts: labels } : null;
}

async function environmentsUsing(tx: DeskTx, projectId: string, repos: readonly string[]): Promise<ProjectConflict[]> {
  if (repos.length === 0) return [];
  const rows = await tx
    .select({ key: releaseEnvironments.key, repo: releaseEnvironments.repo })
    .from(releaseEnvironments)
    .where(and(eq(releaseEnvironments.projectId, projectId), isNull(releaseEnvironments.deletedAt)))
    .orderBy(asc(releaseEnvironments.position), asc(releaseEnvironments.key));
  return repos.flatMap((value) =>
    rows.filter((row) => sameRepo(row.repo, value)).map((row) => ({ value, key: row.key })),
  );
}

export async function lastSaveOfProject(db: DbExecutor, clock: DateUtility, projectId: string): Promise<LastSave> {
  const [row] = await db
    .select({
      createdAt: projects.createdAt,
      createdBy: projects.createdBy,
      updatedAt: projects.updatedAt,
      updatedBy: projects.updatedBy,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .limit(1);
  return lastSaveNamed(db, clock, row);
}

async function changedSince(
  tx: DeskTx,
  deps: Pick<ProjectDeps, 'clock'>,
  current: ProjectRecord,
): Promise<Extract<ProjectStale, { status: 'project_changed' }>> {
  return {
    status: 'project_changed',
    project: viewOf(current),
    ...(await lastSaveOfProject(tx, deps.clock, current.id)),
  };
}

async function takeDefaultFrom(
  tx: DeskTx,
  holder: ProjectRecord | undefined,
  stamp: { updatedAt: Date; updatedBy: string },
): Promise<void> {
  if (holder === undefined) return;
  await tx
    .update(projects)
    .set({ isDefault: false, revision: holder.revision + 1, ...stamp })
    .where(eq(projects.id, holder.id));
}

async function cleanKeptPulls(tx: DeskTx, repos: readonly string[]): Promise<void> {
  if (repos.length === 0) return;
  const records = await loadProjectRecords(tx, SYSTEM_ACCESS);
  for (const repo of repos) {
    const listing = records.filter((record) => issuesOf(record.repos, repo) !== null);
    await cleanPullsOfRepo(tx, repo, redactRules.strictestOf(listing.map((record) => record.privacy)));
  }
}

async function retireProject(tx: DeskTx, project: ProjectRecord, stamp: { at: Date; by: string }): Promise<void> {
  const { at, by } = stamp;
  await tx
    .update(projects)
    .set({
      isDefault: false,
      deletedAt: at,
      deletedBy: by,
      revision: project.revision + 1,
      updatedAt: at,
      updatedBy: by,
    })
    .where(eq(projects.id, project.id));
  await tx
    .update(releaseEnvironments)
    .set({ deletedAt: at, deletedBy: by, updatedAt: at, updatedBy: by })
    .where(and(eq(releaseEnvironments.projectId, project.id), isNull(releaseEnvironments.deletedAt)));
}

async function untouchedStart(
  tx: DeskTx,
  access: ProjectAccess,
  live: readonly ProjectRecord[],
): Promise<ProjectRecord | undefined> {
  const [start, another] = live;
  if (start === undefined || another !== undefined || !canSee(access, start.id)) return undefined;
  if (start.key !== SEEDED_PROJECT_KEY || start.revision !== 1) return undefined;
  const [row] = await tx.select({ nextNumber: projects.nextNumber }).from(projects).where(eq(projects.id, start.id));
  const [ticket] = await tx.select({ id: tickets.id }).from(tickets).where(eq(tickets.projectId, start.id)).limit(1);
  const [source] = await tx
    .select({ id: errorSources.id })
    .from(errorSources)
    .where(and(eq(errorSources.projectId, start.id), isNull(errorSources.deletedAt)))
    .limit(1);
  return row?.nextNumber === 1 && ticket === undefined && source === undefined ? start : undefined;
}

export async function createProject(
  deps: ProjectDeps,
  input: ProjectCreateInput,
  actor: TicketActor,
): Promise<CreateProjectResult> {
  const { changes, problems } = normalizeProject(input);
  if (!PROJECT_KEY_PATTERN.test(input.key)) problems.unshift(problem('key', 'invalid'));
  if (problems.length > 0) return { status: 'invalid_project', problems };
  const requested = merged(
    {
      name: '',
      description: null,
      isDefault: false,
      repos: [],
      areaLabels: [],
      issueLabels: [],
      workRules: null,
      privacy: 'standard',
      agentEnabled: true,
      agentDailyUsdCap: null,
    },
    changes,
  );
  return deps.db.transaction(async (tx): Promise<CreateProjectResult> => {
    await lockProjectsExclusive(tx);
    const [used] = await tx
      .select({ id: projects.id, key: projects.key })
      .from(projects)
      .where(eq(projects.key, input.key))
      .limit(1);
    if (used !== undefined) {
      const conflicts = canSee(deps.access, used.id) ? [{ value: input.key, key: used.key }] : [];
      return { status: 'key_taken', conflicts };
    }
    const live = await loadProjectRecords(tx, SYSTEM_ACCESS);
    const replaced = input.replaceStart === true ? await untouchedStart(tx, deps.access, live) : undefined;
    const kept = live.filter((record) => record.id !== replaced?.id);
    if (kept.length >= MAX_PROJECTS) return { status: 'invalid_project', problems: [problem('projects', 'too_many')] };
    const refusal = collision(kept, requested);
    if (refusal !== null) return shownConflicts(refusal, kept, deps.access);
    const holder = kept.find((record) => record.isDefault);
    const isDefault = requested.isDefault || holder === undefined;
    if (isDefault && holder !== undefined && !canSee(deps.access, holder.id)) return { status: 'default_project' };
    const now = deps.clock.nowDate();
    const by = actorLabel(actor);
    if (replaced !== undefined) await retireProject(tx, replaced, { at: now, by });
    if (isDefault) await takeDefaultFrom(tx, holder, { updatedAt: now, updatedBy: by });
    const [row] = await tx
      .insert(projects)
      .values({
        id: deps.ids.generate(),
        key: input.key,
        ...columnsOf(requested),
        isDefault,
        createdAt: now,
        createdBy: by,
      })
      .returning();
    if (row === undefined) throw new Error('project insert returned no row');
    await restartIssueIntake(tx, deps, reposTakingMore(live, [...kept, requested]), by);
    await cleanKeptPulls(
      tx,
      requested.repos.map((setting) => setting.repo),
    );
    return { status: 'created', project: viewOf(recordOf(row)) };
  });
}

export async function updateProject(
  deps: ProjectUpdateDeps,
  input: ProjectUpdateInput,
  actor: TicketActor,
): Promise<UpdateProjectResult> {
  const { changes, problems } = normalizeProject(input);
  if (problems.length > 0) return { status: 'invalid_project', problems };
  let replaced: PrivacyProfile | null = null;
  const result = await deps.db.transaction(async (tx): Promise<UpdateProjectResult> => {
    await lockProjectsExclusive(tx);
    const live = await loadProjectRecords(tx, SYSTEM_ACCESS);
    const current = live.find((record) => record.key === input.key && canSee(deps.access, record.id));
    if (current === undefined) return { status: 'project_not_found' };
    if (current.revision !== input.revision) return changedSince(tx, deps, current);
    if (current.isDefault && changes.isDefault === false) return { status: 'default_project' };
    const next = merged(current, changes);
    const others = live.filter((record) => record.id !== current.id);
    const refusal = collision(others, next);
    if (refusal !== null) return shownConflicts(refusal, others, deps.access);
    const holder = others.find((record) => record.isDefault);
    if (next.isDefault && !current.isDefault && holder !== undefined && !canSee(deps.access, holder.id)) {
      return { status: 'default_project' };
    }
    const dropped = current.repos.map((setting) => setting.repo).filter((repo) => !holdsRepo(next, repo));
    const uses = await environmentsUsing(tx, current.id, dropped);
    if (uses.length > 0) return { status: 'repo_in_use', conflicts: uses };
    if (input.weakenPrivacy !== true && hidesLess(next.privacy, current.privacy)) {
      return { status: 'privacy_weaker', from: current.privacy, to: next.privacy };
    }
    if (JSON.stringify(settingsOf(current)) === JSON.stringify(next)) {
      return { status: 'updated', project: viewOf(current) };
    }
    const now = deps.clock.nowDate();
    const by = actorLabel(actor);
    if (next.isDefault && !current.isDefault) await takeDefaultFrom(tx, holder, { updatedAt: now, updatedBy: by });
    const [row] = await tx
      .update(projects)
      .set({ ...columnsOf(next), revision: current.revision + 1, updatedAt: now, updatedBy: by })
      .where(eq(projects.id, current.id))
      .returning();
    if (row === undefined) throw new Error('project update returned no row');
    await restartIssueIntake(tx, deps, reposTakingMore(live, [...others, next]), by);
    const stricter = hidesLess(current.privacy, next.privacy);
    const listed = next.repos.map((setting) => setting.repo);
    await cleanKeptPulls(
      tx,
      listed.filter((repo) => stricter || !holdsRepo(current, repo)),
    );
    if (next.privacy !== current.privacy) replaced = current.privacy;
    return { status: 'updated', project: viewOf(recordOf(row)) };
  });
  if (result.status === 'updated' && replaced !== null) {
    deps.log?.info('desk project privacy profile changed', {
      project: result.project.key,
      from: replaced,
      to: result.project.privacy,
      actor: actorLabel(actor),
    });
  }
  return result;
}

export async function removeProject(
  deps: Pick<TicketDeps, 'db' | 'clock' | 'access'>,
  input: ProjectRemoveInput,
  actor: TicketActor,
): Promise<RemoveProjectResult> {
  return deps.db.transaction(async (tx): Promise<RemoveProjectResult> => {
    await lockProjectsExclusive(tx);
    const current = (await loadProjectRecords(tx, deps.access)).find((record) => record.key === input.key);
    if (current === undefined) return { status: 'project_not_found' };
    if (current.revision !== input.revision) return changedSince(tx, deps, current);
    if (current.isDefault) return { status: 'default_project' };
    const [used] = await tx
      .select({ n: count() })
      .from(tickets)
      .where(and(eq(tickets.projectId, current.id), isNull(tickets.deletedAt)));
    const live = used?.n ?? 0;
    if (live > 0) return { status: 'project_in_use', tickets: live };
    const sources = await tx
      .select({ key: errorSources.key })
      .from(errorSources)
      .where(and(eq(errorSources.projectId, current.id), isNull(errorSources.deletedAt)))
      .orderBy(asc(errorSources.key));
    if (sources.length > 0) {
      return { status: 'project_has_error_sources', errorSources: sources.map((source) => source.key) };
    }
    await retireProject(tx, current, { at: deps.clock.nowDate(), by: actorLabel(actor) });
    return { status: 'removed', key: current.key };
  });
}
