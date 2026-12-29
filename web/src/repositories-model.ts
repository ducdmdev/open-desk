import type {
  ApiError,
  ProjectProblem,
  ProjectView,
  RepoIssues,
  RepoSetting,
  RepoStatus,
  TrackedEnvironment,
} from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import {
  BAD_ISSUE_LABEL,
  describeProjectError,
  ISSUE_LABEL_LIMITS,
  PROJECT_LIMITS,
  REPOSITORY_FORM,
  REPOSITORY_TWICE,
  TOO_MANY_ISSUE_LABELS,
  TOO_MANY_REPOSITORIES,
  takenLabel,
} from '@web/projects-model.ts';
import { ago, clock, count, list, number, partOf, type Shares } from '@web/say.ts';
import { isRepoSlug } from '@web/settings-model.ts';
import { oneSpaced } from '@web/text-match.ts';

export const ISSUE_CHOICES: Record<RepoIssues, { name: string; rest: string; hint: string }> = {
  all: { name: 'Every issue', rest: 'becomes a ticket.', hint: 'Unless a label sends it to another project.' },
  labelled: { name: 'Issues with a label', rest: 'become tickets.', hint: 'You name the labels below.' },
  off: { name: 'No issue', rest: 'becomes a ticket.', hint: 'Pull requests and fixes still work.' },
};

export const ISSUE_ORDER: readonly RepoIssues[] = ['all', 'labelled', 'off'];

const CHOSEN: Partial<Record<RepoIssues, string>> = { all: 'is chosen.', labelled: 'are chosen.' };

export function issuesRest(issues: RepoIssues, read: boolean): string {
  return (read ? undefined : CHOSEN[issues]) ?? ISSUE_CHOICES[issues].rest;
}

const CONTROL_CHARACTER = /\p{Cc}/u;
const LONG_DIGIT_RUN = /\d{6}/;
const LABELS_SHOWN = 3;

type Named = Pick<ProjectView, 'key' | 'name' | 'repos' | 'issueLabels'>;

type Held = Pick<ProjectView, 'key' | 'repos'>;

export function either(labels: readonly string[]): string {
  const shown =
    labels.length > LABELS_SHOWN + 1
      ? [...labels.slice(0, LABELS_SHOWN), `${number(labels.length - LABELS_SHOWN)} more`]
      : labels;
  return list(shown, 'or');
}

function reads(issues: RepoIssues | undefined): boolean {
  return issues !== undefined && issues !== 'off';
}

function takesFrom({ repos, issueLabels }: Pick<Named, 'repos' | 'issueLabels'>, repo: string): boolean {
  const issues = repos.find((setting) => setting.repo === repo)?.issues;
  return issues === 'all' || (issues === 'labelled' && issueLabels.length > 0);
}

function othersOf<T extends Held>(projects: readonly T[], own: string, repo: string) {
  return projects
    .filter((project) => project.key !== own)
    .flatMap((project) =>
      project.repos.filter((setting) => setting.repo === repo).map(({ issues }) => ({ project, issues })),
    )
    .sort((left, right) => (left.project.key < right.project.key ? -1 : 1));
}

export function takenBy(projects: readonly Named[], own: string, repo: string): string | null {
  return othersOf(projects, own, repo).find((use) => use.issues === 'all')?.project.name ?? null;
}

export function everyIssueSentence(name: string, takesNoneHere: boolean): string {
  return `${name} takes every ${takesNoneHere ? 'issue' : 'other issue'}.`;
}

export function takenSentence(name: string, takesNoneHere: boolean, read: boolean): string {
  return read ? everyIssueSentence(name, takesNoneHere) : `${name} uses it too.`;
}

export function sharedSentence(projects: readonly Named[], own: Named, repo: string, read = true): string | null {
  const none = !takesFrom(own, repo);
  const said = othersOf(projects, own.key, repo).map(({ project, issues }) => {
    if (read && issues === 'all') return everyIssueSentence(project.name, none);
    if (!read || issues === 'off' || project.issueLabels.length === 0) return `${project.name} uses it too.`;
    return `Issues with ${either(project.issueLabels)} go to ${project.name}.`;
  });
  return said.length === 0 ? null : said.join(' ');
}

export function stopsReading(
  projects: readonly Named[],
  own: Held,
  next: readonly RepoSetting[],
  repo: string,
): boolean {
  const was = reads(own.repos.find((setting) => setting.repo === repo)?.issues);
  const stays = reads(next.find((setting) => setting.repo === repo)?.issues);
  return was && !stays && !othersOf(projects, own.key, repo).some((use) => reads(use.issues));
}

export function stopsTaking(
  projects: readonly Named[],
  own: Named,
  next: readonly RepoSetting[],
  repo: string,
): boolean {
  if (!takesFrom(own, repo) || takesFrom({ ...own, repos: [...next] }, repo)) return false;
  return !othersOf(projects, own.key, repo).some((use) => takesFrom(use.project, repo));
}

export function takesMore(from: RepoIssues, to: RepoIssues): boolean {
  return ISSUE_ORDER.indexOf(to) < ISSUE_ORDER.indexOf(from);
}

export function changedSentence(from: RepoIssues, to: RepoIssues, read = true): string {
  const more = read && takesMore(from, to) ? ' Open ones come in with the next read.' : '';
  return `${ISSUE_CHOICES[to].name} ${issuesRest(to, read)}${more}`;
}

export function stopReadingQuestion(): string {
  return 'No project you see takes these issues then. Their tickets no longer follow them.';
}

export function stopTakingQuestion(): string {
  return 'No project you see takes new issues then. Their tickets still follow them.';
}

export function removalQuestion(repo: string, lastTaker: boolean): string {
  return `Remove ${repo}? Its tickets stay${lastTaker ? ', but no longer follow their issue' : ''}.`;
}

export function runningSentence(repo: string, environments: readonly string[]): string {
  if (environments.length === 0) return `An environment runs ${repo}. Give it another repository first.`;
  const one = environments.length === 1;
  return `${list(environments)} ${one ? 'runs' : 'run'} ${repo}. Give ${one ? 'it' : 'them'} another repository first.`;
}

export function repoSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\/github\.com\//, '')
    .replace(/(\.git)?\/?$/, '');
}

export function repoRefusal(repos: readonly RepoSetting[], text: string): string | null {
  const repo = repoSlug(text);
  if (repos.length >= PROJECT_LIMITS.refs) return TOO_MANY_REPOSITORIES;
  if (!isRepoSlug(repo)) return REPOSITORY_FORM;
  return repos.some((setting) => setting.repo === repo) ? `${repo} is already here.` : null;
}

export function issueLabelsOf(text: string): string[] {
  const labels = text
    .split(',')
    .map((label) => oneSpaced(label).toLowerCase())
    .filter((label) => label !== '');
  return [...new Set(labels)].sort();
}

export function labelsRefusal(projects: readonly Named[], own: string, text: string): string | null {
  const labels = issueLabelsOf(text);
  if (labels.length > ISSUE_LABEL_LIMITS.labels) return TOO_MANY_ISSUE_LABELS;
  const fits = (label: string) =>
    [...label].length <= ISSUE_LABEL_LIMITS.length && !CONTROL_CHARACTER.test(label) && !LONG_DIGIT_RUN.test(label);
  if (!labels.every(fits)) return BAD_ISSUE_LABEL;
  for (const project of projects) {
    const taken = project.key === own ? undefined : project.issueLabels.find((label) => labels.includes(label));
    if (taken !== undefined) return takenLabel(taken, project.name);
  }
  return null;
}

type Reading = {
  tone: 'calm' | 'warn' | 'bad';
  text: string;
  advice: string | null;
  link: string | null;
  last: string | null;
};

const PERMISSION_NAMES = new Map([
  ['metadata', 'metadata'],
  ['issues', 'issues'],
  ['pull_requests', 'pull requests'],
  ['contents', 'contents'],
  ['checks', 'checks'],
  ['statuses', 'commit statuses'],
]);

type Explained = Pick<Reading, 'tone' | 'text' | 'advice'> & { warn?: string };

function missingRights(permissions: readonly string[], owner: string) {
  const names = permissions.map((permission) => PERMISSION_NAMES.get(permission) ?? permission);
  if (names.length === 1) {
    return {
      text: `The GitHub App may not read ${list(names)}.`,
      advice: `Give it that right, then accept it for ${owner}.`,
    };
  }
  return {
    text: `The GitHub App lacks ${number(names.length)} read rights.`,
    advice: `Give it ${list(names)}. Then accept them for ${owner}.`,
  };
}

function explained(status: RepoStatus, now: string): Explained {
  const owner = status.repo.split('/')[0] ?? status.repo;
  switch (status.state) {
    case 'connected': {
      const text = status.lastReadAt === null ? 'Connected' : `Read ${ago(status.lastReadAt, now)}`;
      return { tone: 'calm', text, advice: null };
    }
    case 'not_read_yet':
      return { tone: 'calm', text: 'Not read yet', advice: null };
    case 'app_not_installed':
      return {
        tone: 'bad',
        text: 'Not seen by the GitHub App.',
        warn: `The GitHub App does not see ${status.repo}.`,
        advice: 'Install it there, or add this repository to it.',
      };
    case 'permission_missing':
      return { tone: 'bad', ...missingRights(status.permissions, owner) };
    case 'rate_limited':
      return {
        tone: 'warn',
        text: `GitHub lets the desk wait until ${clock(status.until)}.`,
        advice: 'Then it reads on.',
      };
    case 'not_found':
      return {
        tone: 'bad',
        text: 'Not found on GitHub.',
        warn: `GitHub does not find ${status.repo}.`,
        advice: 'Check the name and what the app reads.',
      };
    default:
      return status satisfies never;
  }
}

export function readingOf(status: RepoStatus, now: string): Reading {
  const { tone, text, advice } = explained(status, now);
  const calm = tone === 'calm';
  return {
    tone,
    text,
    advice,
    link: calm || status.state === 'rate_limited' ? null : status.installUrl,
    last: calm || status.lastReadAt === null ? null : `Last read ${ago(status.lastReadAt, now)}`,
  };
}

function warningOf(status: RepoStatus, now: string): string {
  const { warn, text } = explained(status, now);
  return warn ?? text;
}

const NO_APP = {
  say: 'This desk reads nothing from GitHub.',
  sub: 'No issue becomes a ticket. No pull request or release moves a ticket. Whoever runs the desk sets up a GitHub App.',
};

type RepositoriesSaid = { say: string; sub: string | null; warn: string | null };

export const UNREADABLE: Shares = {
  one: 'cannot be read',
  many: 'cannot be read',
  both: 'Neither can be read',
  all: 'None can be read',
};

const ALL_READ = new Map([
  [1, 'it'],
  [2, 'both'],
]);

function readingSentence(readings: readonly { state: RepoStatus['state']; reading: Reading }[]): string | null {
  const total = readings.length;
  const bad = readings.filter(({ reading }) => reading.tone === 'bad').length;
  if (bad > 0) return partOf(bad, total, UNREADABLE);
  if (readings.some(({ state }) => state === 'rate_limited')) return 'GitHub lets the desk wait.';
  if (readings.some(({ state }) => state === 'not_read_yet')) return null;
  return `The desk reads ${ALL_READ.get(total) ?? 'all'}.`;
}

export function statusOfRepo(states: readonly RepoStatus[] | null, repo: string): RepoStatus | undefined {
  if (states === null) return undefined;
  const known = states.find((status) => status.repo === repo);
  return known ?? { repo, state: 'not_read_yet', lastReadAt: null, installUrl: null };
}

export function repositoriesSaid(
  repos: readonly RepoSetting[],
  states: readonly RepoStatus[] | null,
  now: string,
): RepositoriesSaid {
  if (states === null) return { say: NO_APP.say, sub: NO_APP.sub, warn: null };
  if (repos.length === 0) {
    return { say: 'This project has no repository.', sub: 'So no pull request moves its tickets.', warn: null };
  }
  const readings = repos.flatMap(({ repo }) => {
    const status = statusOfRepo(states, repo);
    return status === undefined ? [] : [{ status, state: status.state, reading: readingOf(status, now) }];
  });
  const [worst] = readings.filter(({ reading }) => reading.tone === 'bad');
  return {
    say: [`${count(readings.length, 'repository', 'repositories')}.`, readingSentence(readings)]
      .filter((sentence) => sentence !== null)
      .join(' '),
    sub: null,
    warn: worst === undefined ? null : warningOf(worst.status, now),
  };
}

type RepositoryField = 'repo' | 'labels';

export type RepositoryRefusal = { field: RepositoryField | null; message: string };

type Environment = Pick<TrackedEnvironment, 'key' | 'name'>;

function problemRefusal({ field, code }: ProjectProblem): RepositoryRefusal | null {
  if (field === 'repos') {
    const said = {
      invalid: REPOSITORY_FORM,
      twice: REPOSITORY_TWICE,
      too_many: TOO_MANY_REPOSITORIES,
    }[code];
    return said === undefined ? null : { field: 'repo', message: said };
  }
  if (field !== 'issueLabels') return null;
  return { field: 'labels', message: code === 'too_many' ? TOO_MANY_ISSUE_LABELS : BAD_ISSUE_LABEL };
}

export function repositoryRefusal(
  error: ApiError,
  projects: readonly Named[],
  environments: readonly Environment[],
): RepositoryRefusal {
  const nameOf = (key: string) => projects.find((project) => project.key === key)?.name ?? key;
  if (error.kind !== 'request_failed') return { field: null, message: describeApiError(error) };
  const conflicts = error.detail?.projectConflicts ?? [];
  const [first] = conflicts;
  if (error.code === 'repo_issues_taken' && first !== undefined) {
    return { field: 'repo', message: `${nameOf(first.key)} takes every issue of ${first.value}.` };
  }
  if (error.code === 'label_in_other_project' && first !== undefined) {
    return { field: 'labels', message: takenLabel(first.value, nameOf(first.key)) };
  }
  if (error.code === 'repo_in_use' && first !== undefined) {
    const running = conflicts
      .filter((conflict) => conflict.value === first.value)
      .map((conflict) => environments.find((environment) => environment.key === conflict.key)?.name ?? conflict.key);
    return { field: null, message: runningSentence(first.value, running) };
  }
  const problem = (error.detail?.projectProblems ?? []).map(problemRefusal).find((found) => found !== null);
  return problem ?? { field: null, message: describeProjectError(error, 'save').message };
}
