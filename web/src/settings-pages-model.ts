import { decoded } from '@web/address.ts';

export type SettingsLink = { to: string; label: string };

const PROJECT_PAGES = [
  { slug: '', label: 'General' },
  { slug: 'sources', label: 'Error sources' },
  { slug: 'repositories', label: 'Repositories' },
  { slug: 'environments', label: 'Environments' },
  { slug: 'privacy', label: 'Privacy' },
  { slug: 'ignored', label: 'Ignore rules' },
  { slug: 'agent', label: 'AI agent' },
] as const;

export type ProjectPageSlug = (typeof PROJECT_PAGES)[number]['slug'];

export const PROJECTS_PATH = '/settings/projects';
export const NEW_PROJECT_PATH = '/settings/projects/new';
export const DESK_SETTINGS_PATH = '/settings/desk';
export const WORKFLOW_PATH = '/settings/desk/workflow';
export const TRACKING_PATH = '/settings/desk/release-tracking';
export const DESK_AGENT_PATH = '/settings/desk/agent';
export const PEOPLE_PATH = '/settings/people';
export const CLIENTS_PATH = '/connect';

export const DESK_LINKS: readonly SettingsLink[] = [
  { to: PROJECTS_PATH, label: 'Projects' },
  { to: DESK_SETTINGS_PATH, label: 'Name and accent' },
  { to: WORKFLOW_PATH, label: 'Workflow' },
  { to: TRACKING_PATH, label: 'Release tracking' },
  { to: DESK_AGENT_PATH, label: 'Model and limit' },
  { to: PEOPLE_PATH, label: 'People' },
  { to: CLIENTS_PATH, label: 'Your AI clients' },
];

export function projectSettingsPath(project: string, page: ProjectPageSlug = ''): string {
  const base = `${PROJECTS_PATH}/${encodeURIComponent(project)}`;
  return page === '' ? base : `${base}/${page}`;
}

export function projectLinks(project: string): SettingsLink[] {
  return PROJECT_PAGES.map((page) => ({ to: projectSettingsPath(project, page.slug), label: page.label }));
}

type SettingsProject = { key: string; rest: string };

export function settingsProjectOf(pathname: string): SettingsProject | null {
  const found = /^\/settings\/projects\/([^/]+)(\/[^/]*)?\/?$/.exec(pathname);
  const key = found?.[1];
  if (key === undefined || key === 'new') return null;
  return { key: decoded(key), rest: found?.[2] ?? '' };
}

const DESK_HASHES = new Map<string, string>([
  ['#projects', PROJECTS_PATH],
  ['#new-project', NEW_PROJECT_PATH],
  ['#installation', DESK_SETTINGS_PATH],
  ['#workflow', WORKFLOW_PATH],
  ['#release-tracking', TRACKING_PATH],
  ['#ai-agent', DESK_AGENT_PATH],
  ['#people', PEOPLE_PATH],
]);

const PROJECT_HASHES = new Map<string, ProjectPageSlug>([
  ['#error-sources', 'sources'],
  ['#release-environments', 'environments'],
]);

const ONE_PROJECT = '#project-';

export function needsProject(hash: string): boolean {
  return PROJECT_HASHES.has(hash);
}

export function pageNameOf(pathname: string): string {
  if (pathname === NEW_PROJECT_PATH) return 'New project';
  const addressed = settingsProjectOf(pathname);
  if (addressed !== null) {
    const slug = addressed.rest.replaceAll('/', '');
    return PROJECT_PAGES.find((page) => page.slug === slug)?.label ?? 'Settings';
  }
  return DESK_LINKS.find((link) => link.to === pathname)?.label ?? 'Settings';
}

export function settingsStart(hash: string, chosen: string | null, fallback: string | null): string {
  if (hash === '') return chosen === null ? PROJECTS_PATH : projectSettingsPath(chosen);
  return legacySettingsPath(hash, chosen ?? fallback);
}

export function legacySettingsPath(hash: string, project: string | null): string {
  if (hash.startsWith(ONE_PROJECT)) return projectSettingsPath(decoded(hash.slice(ONE_PROJECT.length)));
  const page = PROJECT_HASHES.get(hash);
  if (page !== undefined) return project === null ? PROJECTS_PATH : projectSettingsPath(project, page);
  return DESK_HASHES.get(hash) ?? PROJECTS_PATH;
}
