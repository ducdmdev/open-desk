import type { RepoIssues } from '@desk/database/schemas/projects.ts';
import { oneSpaced } from '@desk/utilities/spaces.ts';

export type RepoRef = { owner: string; name: string };

export type RepoSetting = { repo: string; issues: RepoIssues };

export type IssueTaker = { key: string; repos: readonly RepoSetting[]; issueLabels: readonly string[] };

const REPO_PART = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;

export function parseRepoSlug(value: string): RepoRef | null {
  const parts = value.split('/');
  const [owner, name] = parts;
  if (parts.length !== 2 || owner === undefined || name === undefined) return null;
  for (const part of parts) {
    if (!REPO_PART.test(part) || part.includes('..')) return null;
  }
  return { owner, name };
}

export function repoSlug(repo: RepoRef): string {
  return `${repo.owner}/${repo.name}`;
}

export function sameRepo(a: string | null, b: string | null): boolean {
  return a !== null && b !== null && a.toLowerCase() === b.toLowerCase();
}

export function issuesOf(repos: readonly RepoSetting[], repo: string): RepoIssues | null {
  return repos.find((held) => sameRepo(held.repo, repo))?.issues ?? null;
}

export function issueLabelOf(value: string): string {
  return oneSpaced(value).toLowerCase();
}

export function projectOfIssue<T extends IssueTaker>(
  candidates: readonly T[],
  issue: { repo: string; labels: readonly string[] },
): T | null {
  const labels = new Set(issue.labels.map(issueLabelOf));
  const taking = candidates.filter((candidate) => (issuesOf(candidate.repos, issue.repo) ?? 'off') !== 'off');
  const [labelled] = taking
    .filter((candidate) => candidate.issueLabels.some((label) => labels.has(label)))
    .sort((left, right) => (left.key < right.key ? -1 : 1));
  return labelled ?? taking.find((candidate) => issuesOf(candidate.repos, issue.repo) === 'all') ?? null;
}
