import type { RepoRef } from '@desk/domain/repo-routing.ts';

export function backportSearchQuery(repo: RepoRef, prNumber: number): string {
  return `repo:${repo.owner}/${repo.name} is:pr is:merged in:body "Backport of #${prNumber}"`;
}

export function bodyCarriesBackport(body: string | null, prNumber: number): boolean {
  return new RegExp(`^Backport of #${prNumber}(?!\\d)`, 'm').test(body ?? '');
}

export function bodyCarriesAnyBackport(body: string | null): boolean {
  return /^Backport of #\d/m.test(body ?? '');
}
