export type ScopeProject = { key: string; name: string };

type Scope = { key: string | null; unknown: string | null };

export const ALL_PROJECTS_PARAM = 'all';

export const FILTER_PROJECTS_FROM = 8;

const ALL: Scope = { key: null, unknown: null };

export function resolveScope(
  param: string | null,
  remembered: string | null,
  projects: readonly ScopeProject[],
): Scope {
  const wanted = param ?? remembered;
  if (wanted === null || wanted === '' || wanted.toLowerCase() === ALL_PROJECTS_PARAM) return ALL;
  const found = projects.find((project) => project.key.toLowerCase() === wanted.toLowerCase());
  return found === undefined ? { key: null, unknown: wanted } : { key: found.key, unknown: null };
}

export function unvalidatedScope(param: string | null, remembered: string | null): string | null {
  const wanted = param ?? remembered;
  return wanted === null || wanted === '' || wanted.toLowerCase() === ALL_PROJECTS_PARAM ? null : wanted;
}

export function addressProject(param: string | null, scope: Scope, projectCount: number): string | null {
  if (projectCount > 1) return scope.key ?? ALL_PROJECTS_PARAM;
  return scope.unknown === null ? param : null;
}

export function withProjectParam(search: string, project: string | null): string {
  const params = new URLSearchParams(search);
  if (project === null) params.delete('project');
  else params.set('project', project);
  const written = params.toString();
  return written === '' ? '' : `?${written}`;
}

export function scopedPath(page: '/today' | '/board' | '/archive', project: string | null): string {
  return `${page}${withProjectParam('', project)}`;
}

export function sortedProjects<Project extends ScopeProject>(projects: readonly Project[]): Project[] {
  return [...projects].sort((left, right) => left.name.localeCompare(right.name));
}

export function matchingProjects<Project extends ScopeProject>(
  projects: readonly Project[],
  filter: string,
): Project[] {
  const term = filter.trim().toLowerCase();
  return sortedProjects(projects).filter(
    (project) => project.name.toLowerCase().includes(term) || project.key.toLowerCase().includes(term),
  );
}

export function unknownProjectNotice(key: string): string {
  return `You can see no project ${key}.`;
}
