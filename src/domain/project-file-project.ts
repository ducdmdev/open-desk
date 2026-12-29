import { projectMessage } from '@desk/domain/project-file-messages.ts';
import { added, changed, type Plan, removed, stays } from '@desk/domain/project-file-plan.ts';
import { type FileProjectSection, repoInputOf } from '@desk/domain/project-file-schema.ts';
import { countMatching } from '@desk/domain/project-move.ts';
import {
  createProject,
  loadProjectRecords,
  normalizeProject,
  type PrivacyRefusal,
  type ProjectChanges,
  type ProjectCreateInput,
  type ProjectRecord,
  type ProjectRefusal,
  type ProjectStale,
  updateProject,
} from '@desk/domain/projects.ts';
import type { RepoSetting } from '@desk/domain/repo-routing.ts';
import { hidesLess, type PrivacyProfile } from '@desk/utilities/redact.ts';

const HIDES: Record<PrivacyProfile, string> = {
  off: 'hides secrets only, no personal data',
  standard: 'hides e-mail addresses, phone numbers, IBANs, card numbers and secrets',
  'healthcare-de': 'applies the strict rules for German patient data',
};

type Refusal = ProjectRefusal | ProjectStale | PrivacyRefusal | { status: 'default_project' };

export function changesOf(section: FileProjectSection) {
  const { name, description, privacy, repositories, areaLabels, issueLabels, workRules, agent } = section;
  return normalizeProject({
    name,
    description,
    isDefault: section.default,
    repos: repositories?.map(repoInputOf),
    areaLabels,
    issueLabels,
    workRules,
    privacy,
    agentEnabled: agent?.enabled,
    agentDailyUsdCap: agent?.dailyLimitUsd,
  }).changes;
}

function refuseProject(plan: Plan, refusal: Refusal): void {
  switch (refusal.status) {
    case 'invalid_project':
      for (const problem of refusal.problems) plan.refuse(['project'], projectMessage(problem));
      return;
    case 'key_taken':
      plan.refuse(['project', 'key'], 'this key belonged to a removed project; a key is never free again');
      return;
    case 'name_taken':
      plan.refuse(
        ['project', 'name'],
        `project ${refusal.conflicts.map((c) => c.key).join(', ')} already has this name. The key of a project never changes: a file with another key makes a new project`,
      );
      return;
    case 'repo_issues_taken':
      for (const conflict of refusal.conflicts)
        plan.refuse(
          ['project', 'repositories'],
          `project ${conflict.key} takes all issues of ${conflict.value}; write { name: ${conflict.value}, issues: labelled } or off`,
        );
      return;
    case 'label_in_other_project':
      for (const conflict of refusal.conflicts)
        plan.refuse(
          ['project', 'issueLabels'],
          `the issue label ${conflict.value} already belongs to project ${conflict.key}`,
        );
      return;
    case 'repo_in_use':
      for (const conflict of refusal.conflicts)
        plan.refuse(['project', 'repositories'], `${conflict.value} is still used by environment ${conflict.key}`);
      return;
    case 'default_project':
      plan.refuse(
        ['project', 'default'],
        'one project is always the default: mark another project as default instead of switching this one off',
      );
      return;
    case 'project_not_found':
    case 'project_changed':
    case 'privacy_weaker':
      throw new Error(`the project answered ${refusal.status} under the projects lock`);
    default:
      refusal satisfies never;
  }
}

async function recordOf(plan: Plan, key: string): Promise<ProjectRecord | null> {
  return (await loadProjectRecords(plan.deps.db, plan.deps.access)).find((record) => record.key === key) ?? null;
}

function withoutCollisions<T extends ProjectChanges>(input: T, refusal: Refusal, fallback: string): T | null {
  if (refusal.status === 'name_taken') return { ...input, name: fallback };
  if (refusal.status !== 'repo_issues_taken' && refusal.status !== 'label_in_other_project') return null;
  const held = new Set(refusal.conflicts.map((conflict) => conflict.value));
  if (refusal.status === 'label_in_other_project') {
    return { ...input, issueLabels: input.issueLabels?.filter((label) => !held.has(label)) };
  }
  return {
    ...input,
    repos: input.repos?.filter((entry) => !held.has(typeof entry === 'string' ? entry : entry.repo)),
  };
}

function repoText({ repo, issues }: RepoSetting): string {
  return issues === 'all' ? `repository ${repo}` : `repository ${repo} (issues: ${issues})`;
}

async function create(plan: Plan, section: FileProjectSection): Promise<ProjectRecord | null> {
  const changes = changesOf(section);
  if (section.name === undefined) plan.refuse(['project', 'name'], 'is needed for a new project');
  let input: ProjectCreateInput = { ...changes, key: section.key, name: changes.name ?? section.key };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await createProject(plan.deps, input, plan.options.actor);
    if (result.status === 'created') break;
    refuseProject(plan, result);
    const retry = withoutCollisions(input, result, `${section.key} (file)`);
    if (retry === null) return null;
    input = retry;
  }
  const record = await recordOf(plan, section.key);
  if (record === null) return null;
  added(plan, `project ${record.key} ${JSON.stringify(record.name)}, privacy ${record.privacy}`);
  for (const setting of record.repos) added(plan, repoText(setting));
  for (const label of record.issueLabels) added(plan, `issue label ${label}`);
  for (const label of record.areaLabels) added(plan, `area label ${label}`);
  if (record.description !== null) added(plan, 'project description');
  if (record.workRules !== null) added(plan, 'project work rules');
  return record;
}

const SHOWN_FIELDS = [
  ['name', 'name'],
  ['description', 'description'],
  ['isDefault', 'default'],
  ['privacy', 'privacy'],
  ['workRules', 'workRules'],
  ['agentEnabled', 'agent.enabled'],
  ['agentDailyUsdCap', 'agent.dailyLimitUsd'],
] as const;

function listChanges(
  plan: Plan,
  what: string,
  current: readonly string[],
  wanted: readonly string[],
): { union: string[]; extras: string[] } {
  const extras = current.filter((value) => !wanted.includes(value));
  if (!plan.options.prune) for (const extra of extras) stays(plan, `${what} ${extra}`);
  for (const value of wanted) if (!current.includes(value)) added(plan, `${what} ${value}`);
  return { union: [...new Set([...current, ...wanted])].sort(), extras };
}

function repoChanges(
  plan: Plan,
  current: readonly RepoSetting[],
  wanted: readonly RepoSetting[],
): { union: RepoSetting[]; extras: string[] } {
  const extras = current.filter(({ repo }) => !wanted.some((setting) => setting.repo === repo));
  if (!plan.options.prune) for (const extra of extras) stays(plan, repoText(extra));
  for (const setting of wanted) {
    const known = current.find(({ repo }) => repo === setting.repo);
    if (known === undefined) added(plan, repoText(setting));
    else if (known.issues !== setting.issues) {
      changed(plan, `repository ${setting.repo} issues`, known.issues, setting.issues);
    }
  }
  return { union: [...wanted, ...extras], extras: extras.map((setting) => setting.repo) };
}

function sameRepos(left: readonly RepoSetting[], right: readonly RepoSetting[]): boolean {
  const text = (list: readonly RepoSetting[]) => list.map(repoText).sort().join('\n');
  return text(left) === text(right);
}

function privacyRefused(plan: Plan, current: PrivacyProfile, wanted: PrivacyProfile): boolean {
  if (!hidesLess(wanted, current)) return false;
  const why = `${wanted} is weaker than ${current}: it ${HIDES[wanted]}, while ${current} ${HIDES[current]}. It applies to new data only`;
  if (plan.options.weakenPrivacy) {
    plan.warnings.push(`privacy: ${why}`);
    return false;
  }
  plan.refuse(['project', 'privacy'], `${why}. Add --weaken-privacy to change it`);
  return true;
}

export type ProjectStep = { record: ProjectRecord; reposToDrop: string[]; privacyFrom: PrivacyProfile | null };

async function update(plan: Plan, section: FileProjectSection, current: ProjectRecord): Promise<ProjectStep> {
  const wanted = changesOf(section);
  if (wanted.privacy !== undefined && privacyRefused(plan, current.privacy, wanted.privacy)) delete wanted.privacy;
  const changes: ProjectChanges = {};
  for (const [field, label] of SHOWN_FIELDS) {
    const next = wanted[field];
    if (next === undefined || next === current[field]) continue;
    Object.assign(changes, { [field]: next });
    changed(plan, `project ${label}`, current[field], next);
  }
  let reposToDrop: string[] = [];
  if (wanted.repos !== undefined) {
    const { union, extras } = repoChanges(plan, current.repos, wanted.repos);
    if (!sameRepos(union, current.repos)) changes.repos = union;
    reposToDrop = plan.options.prune ? extras : [];
  }
  if (wanted.issueLabels !== undefined) {
    const { union, extras } = listChanges(plan, 'issue label', current.issueLabels, wanted.issueLabels);
    const next = plan.options.prune ? wanted.issueLabels : union;
    if (JSON.stringify(next) !== JSON.stringify(current.issueLabels)) changes.issueLabels = next;
    if (plan.options.prune) for (const label of extras) removed(plan, `issue label ${label}`);
  }
  if (wanted.areaLabels !== undefined) {
    const { union, extras } = listChanges(plan, 'area label', current.areaLabels, wanted.areaLabels);
    const next = plan.options.prune ? wanted.areaLabels : union;
    if (JSON.stringify(next) !== JSON.stringify(current.areaLabels)) changes.areaLabels = next;
    if (plan.options.prune) for (const label of extras) removed(plan, `area label ${label}`);
  }
  let input: ProjectChanges = changes;
  for (let attempt = 0; attempt < 3 && Object.keys(input).length > 0; attempt += 1) {
    const result = await updateProject(
      { ...plan.deps, log: undefined },
      { ...input, key: current.key, revision: current.revision, weakenPrivacy: plan.options.weakenPrivacy },
      plan.options.actor,
    );
    if (result.status === 'updated') break;
    refuseProject(plan, result);
    const retry = withoutCollisions(input, result, current.name);
    if (retry === null) break;
    input = retry;
  }
  const record = (await recordOf(plan, current.key)) ?? current;
  return { record, reposToDrop, privacyFrom: record.privacy === current.privacy ? null : current.privacy };
}

export async function applyProject(plan: Plan, section: FileProjectSection): Promise<ProjectStep | null> {
  const current = await recordOf(plan, section.key);
  if (current !== null) return update(plan, section, current);
  const record = await create(plan, section);
  return record === null ? null : { record, reposToDrop: [], privacyFrom: null };
}

export async function issueHints(plan: Plan, key: string): Promise<string[]> {
  const record = await recordOf(plan, key);
  if (record === null) return [];
  const hints: string[] = [];
  const labelled = record.repos.filter((setting) => setting.issues === 'labelled').map((setting) => setting.repo);
  if (labelled.length > 0 && record.issueLabels.length === 0) {
    hints.push(
      `issues: ${labelled.join(', ')} is taken as labelled and the project has no issue label, so no issue comes in`,
    );
  }
  const waiting = await countMatching(plan.deps.db, plan.deps.access, key);
  if (waiting > 0) {
    hints.push(
      `tickets: ${waiting} GitHub issue ticket(s) of other projects match this project. A project file moves no ticket: move them on its Repositories page, or with move_matching_tickets`,
    );
  }
  return hints;
}

export async function dropRepos(plan: Plan, key: string, drop: readonly string[]): Promise<void> {
  const current = drop.length === 0 ? null : await recordOf(plan, key);
  if (current === null) return;
  const result = await updateProject(
    { ...plan.deps, log: undefined },
    { key, revision: current.revision, repos: current.repos.filter((setting) => !drop.includes(setting.repo)) },
    plan.options.actor,
  );
  if (result.status !== 'updated') refuseProject(plan, result);
  else for (const repo of drop) removed(plan, `repository ${repo}`);
}
