import type { DeskDb } from '@desk/database/schema.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { listIssueRepos, listProjectRepos } from '@desk/domain/projects.ts';
import { parseRepoSlug, type RepoRef } from '@desk/domain/repo-routing.ts';
import type { GithubAppTransport, GithubAppTransports } from '@desk/resources/github-app-transport.ts';

export type RepoPurpose = 'issues';

export type GithubRepos = {
  list(purpose?: RepoPurpose): Promise<RepoRef[]>;
  paused(repo: RepoRef): boolean;
  transport(repo: RepoRef): GithubAppTransport;
};

export function projectGithubRepos(db: DeskDb, transports: GithubAppTransports): GithubRepos {
  return {
    list: async (purpose) => {
      const listed = purpose === 'issues' ? listIssueRepos : listProjectRepos;
      return (await listed(db, SYSTEM_ACCESS)).flatMap((slug) => parseRepoSlug(slug) ?? []);
    },
    paused: (repo) => transports.paused(repo),
    transport: (repo) => transports.forRepo(repo),
  };
}

export async function readableRepos(repos: GithubRepos, purpose?: RepoPurpose): Promise<RepoRef[]> {
  return (await repos.list(purpose)).filter((repo) => !repos.paused(repo));
}
