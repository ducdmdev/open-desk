import type { OverviewProject, ProjectOverview } from '@web/api.ts';
import { notRead } from '@web/environments-model.ts';
import { shownHealth, sourceHealthSentence, sourceTone } from '@web/error-sources-model.ts';
import { readingOf } from '@web/repositories-model.ts';
import { count, list, number, versionSaid } from '@web/say.ts';
import type { ProjectPageSlug } from '@web/settings-pages-model.ts';

const LONGEST_SENTENCE = 9;

export type Fault = { id: string; name: string; why: string; page: ProjectPageSlug; link?: string | undefined };

type Source = OverviewProject['sources'][number];

function closed(sentence: string): string {
  return /[.?]$/.test(sentence) ? sentence : `${sentence}.`;
}

function sourceFaults(project: OverviewProject, now: string): Fault[] {
  return project.sources.flatMap((source): Fault[] => {
    const tone = sourceTone(shownHealth(source));
    if (tone !== 'warning' && tone !== 'problem') return [];
    const why = closed(sourceHealthSentence(source, source, now));
    return [{ id: `source:${source.key}`, name: source.displayName, why, page: 'sources' }];
  });
}

function repositoryFaults(project: OverviewProject, now: string): Fault[] {
  return project.repoStates.flatMap((state): Fault[] => {
    const { tone, text: why, link } = readingOf(state, now);
    if (tone !== 'bad') return [];
    const id = `repository:${state.repo}`;
    return [{ id, name: state.repo, why, page: 'repositories', link: link ?? undefined }];
  });
}

function environmentFaults(project: OverviewProject): Fault[] {
  return (project.environments ?? []).flatMap((environment): Fault[] => {
    if (!environment.enabled || !environment.pollError) return [];
    const why = notRead(environment.pollError, environment.pollMissing ?? null, '');
    return [{ id: `environment:${environment.key}`, name: environment.name, why, page: 'environments' }];
  });
}

export function faultsOf(project: OverviewProject, now: string): Fault[] {
  return [...sourceFaults(project, now), ...repositoryFaults(project, now), ...environmentFaults(project)];
}

type Group = { holds: (source: Source) => boolean; one: string; many: string };

const waiting = (source: Source) => shownHealth(source) === 'waiting';

const works = (source: Source) => shownHealth(source) === 'healthy';

const GROUPS: readonly Group[] = [
  { holds: works, one: 'works', many: 'work' },
  { holds: (source) => source.health === 'off', one: 'is off', many: 'are off' },
  {
    holds: (source) => waiting(source) && !source.pulls && !source.heartbeat,
    one: 'waits for its first error',
    many: 'wait for their first error',
  },
  {
    holds: (source) => waiting(source) && source.pulls,
    one: 'waits for its first read',
    many: 'wait for their first read',
  },
  {
    holds: (source) => waiting(source) && source.heartbeat,
    one: 'waits for its collector',
    many: 'wait for their collector',
  },
  { holds: (source) => shownHealth(source) === 'unknown', one: 'is not checked yet', many: 'are not checked yet' },
];

function allWork(total: number): string {
  if (total === 1) return 'Its error source works.';
  return total === 2 ? 'Both error sources work.' : `All ${number(total)} error sources work.`;
}

export function workingSummary(sources: readonly Source[]): string | null {
  if (sources.length === 0) return null;
  if (sources.every(works)) return allWork(sources.length);
  const held = GROUPS.map((group) => ({ group, total: sources.filter(group.holds).length })).filter(
    ({ total }) => total > 0,
  );
  const parts = held.map(({ group, total }, place) => {
    const verb = total === 1 ? group.one : group.many;
    return place === 0 ? `${count(total, 'error source')} ${verb}` : `${number(total)} ${verb}`;
  });
  return parts.length === 0 ? null : `${parts.join('. ')}.`;
}

export function everySourceWorks({ sources }: OverviewProject): boolean {
  return sources.every(works);
}

export function closingLine(project: OverviewProject, githubApp: boolean): string | null {
  const { environments } = project;
  if (environments == null) return null;
  if (environments.length === 0) return 'No environments';
  const closing = environments.find((environment) => environment.closing);
  if (closing === undefined) return null;
  if (!closing.enabled) return `${closing.name} paused`;
  if (closing.pollError) return null;
  if (closing.version) return `${closing.name} ${versionSaid(closing.version)}`;
  return githubApp ? `${closing.name} not read yet` : null;
}

function allFine(project: OverviewProject, githubApp: boolean, now: string): boolean {
  return (
    faultsOf(project, now).length === 0 &&
    project.sources.length > 0 &&
    project.sources.every(works) &&
    !(project.environments ?? []).some((environment) => environment.enabled && !environment.version) &&
    (githubApp || project.repositories === 0)
  );
}

function needALook(names: readonly string[]): string[] {
  if (names.length === 0) return [];
  const need = names.length === 1 ? 'needs' : 'need';
  const named = `${list(names)} ${need} a look.`;
  if (named.split(' ').length <= LONGEST_SENTENCE) return [named];
  return [`${count(names.length, 'project')} ${need} a look.`];
}

export function projectsSaid({ projects, githubApp }: ProjectOverview, now: string) {
  if (projects.length === 0) return { say: 'No project yet.', warnings: [] };
  const fine = projects.every((project) => allFine(project, githubApp, now));
  const failing = projects.filter((project) => faultsOf(project, now).length > 0);
  const unread = !githubApp && projects.some((project) => project.repositories > 0);
  return {
    say: `${count(projects.length, 'project')}.${fine ? ' Everything works.' : ''}`,
    warnings: [
      ...needALook(failing.map((project) => project.name)),
      ...(unread ? ['This desk reads nothing from GitHub.'] : []),
    ],
  };
}
