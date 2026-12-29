import { type RepoRef, repoSlug } from '@desk/domain/repo-routing.ts';
import type { BodySearchHit, IssueBodySearch } from '@desk/domain/ticket-context.ts';
import { searchParts, withoutQuotes } from '@desk/domain/ticket-search.ts';
import {
  type GithubAppTransports,
  type GithubIssueReferencePage,
  type GithubResult,
  MAX_SEARCH_TERMS,
  searchPhrase,
} from '@desk/resources/github-app-transport.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { LogUtility } from '@desk/utilities/log.ts';
import type { PrivacyProfile, RedactUtility } from '@desk/utilities/redact.ts';

const MAX_REPOS = 4;
const DEADLINE_MS = 5_000;

export type IssueBodySearchDeps = {
  transports: GithubAppTransports | null;
  listRepos: () => Promise<RepoRef[]>;
  clock: DateUtility;
  redact: Pick<RedactUtility, 'forProfile'>;
  privacyOf: (repo: RepoRef) => Promise<PrivacyProfile | null>;
  log: LogUtility;
  deadline?: ((ms: number) => AbortSignal) | undefined;
};

function hasLetter(word: string): boolean {
  return /\p{L}/u.test(word);
}

function searchTerms(text: string): { terms: string[]; cut: boolean } {
  const parts = searchParts(text)
    .map((part) => part.normalize('NFC'))
    .sort((left, right) => Number(hasLetter(right)) - Number(hasLetter(left)));
  return { terms: parts.slice(0, MAX_SEARCH_TERMS), cut: parts.length > MAX_SEARCH_TERMS };
}

async function gateAccepts(
  deps: Pick<IssueBodySearchDeps, 'redact' | 'privacyOf'>,
  repo: RepoRef,
  said: readonly string[],
): Promise<boolean> {
  try {
    const rules = deps.redact.forProfile(await deps.privacyOf(repo));
    return said.every((text) => rules.gate(text).ok);
  } catch {
    return false;
  }
}

export function createIssueBodySearch(deps: IssueBodySearchDeps): IssueBodySearch {
  const deadline = deps.deadline ?? ((ms: number) => AbortSignal.timeout(ms));
  const warnedUntilMs = new Map<string, number>();

  const warnRateLimit = (repo: RepoRef, retryAfterMs: number): void => {
    const owner = repo.owner.toLowerCase();
    if (deps.clock.nowMs() < (warnedUntilMs.get(owner) ?? 0)) return;
    warnedUntilMs.set(owner, deps.clock.nowMs() + retryAfterMs);
    deps.log.warn('desk body search is rate limited', { repo: repoSlug(repo), code: 'rate_limited' });
  };

  return {
    search: async ({ text, repos }) => {
      const { transports } = deps;
      if (transports === null) return { coverage: 'unavailable', hits: [] };
      const phrase = searchPhrase(withoutQuotes(text));
      if (phrase === null) return { coverage: 'skipped', hits: [] };
      const { terms, cut } = searchTerms(text);
      const wanted = new Set(repos.map((repo) => repo.toLowerCase()));
      const listed = (await deps.listRepos()).filter((repo) => wanted.has(repoSlug(repo).toLowerCase()));
      const accepted = await Promise.all(listed.map((repo) => gateAccepts(deps, repo, [phrase, ...terms])));
      const eligible = listed.filter((_repo, index) => accepted[index] === true);
      if (listed.length > 0 && eligible.length === 0) return { coverage: 'skipped', hits: [] };
      const paused = eligible.filter((repo) => transports.paused(repo));
      const open = eligible.filter((repo) => !paused.includes(repo));
      const searched = open.slice(0, MAX_REPOS);
      let limited = paused.some((repo) => transports.statusOf(repo).state === 'rate_limited');
      let failed = paused.some((repo) => transports.statusOf(repo).state !== 'rate_limited');

      const signal = deadline(DEADLINE_MS);
      const hits: BodySearchHit[] = [];
      let answered = 0;
      let partial = cut || open.length > searched.length || eligible.length < listed.length;
      for (const repo of searched) {
        if (signal.aborted) {
          failed = true;
          break;
        }
        let result: GithubResult<GithubIssueReferencePage>;
        try {
          result = await transports.searchIssueReferences({ repo, terms, signal });
        } catch {
          result = { status: 'http_error', code: null };
        }
        if (result.status === 'rate_limited') {
          limited = true;
          warnRateLimit(repo, result.retryAfterMs);
          continue;
        }
        if (result.status === 'http_error') {
          failed = true;
          deps.log.warn('desk body search could not read a repository', {
            repo: repoSlug(repo),
            code: result.code === null ? 'http_network' : `http_${result.code}`,
          });
          continue;
        }
        answered += 1;
        hits.push(...result.data.references);
        if (!result.data.complete) partial = true;
      }
      if (limited) return { coverage: 'rate_limited', hits };
      if (failed && answered === 0) return { coverage: 'unavailable', hits };
      return { coverage: failed || partial ? 'partial' : 'complete', hits };
    },
  };
}
