import { parseRepoSlug } from '@desk/domain/repo-routing.ts';

const PULL_NUMBER = /^[1-9]\d{0,8}$/;

export type GithubPull = { owner: string; repo: string; number: number; url: string };

export function parseGithubPullUrl(input: string): GithubPull | null {
  const parsed = URL.canParse(input) ? new URL(input) : null;
  if (parsed === null) return null;
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com') return null;
  if (parsed.port !== '' || parsed.username !== '' || parsed.password !== '') return null;
  const [, owner, repo, segment, digits] = parsed.pathname.split('/');
  if (owner === undefined || repo === undefined || segment !== 'pull' || digits === undefined) return null;
  if (parseRepoSlug(`${owner}/${repo}`) === null || !PULL_NUMBER.test(digits)) return null;
  return { owner, repo, number: Number(digits), url: `https://github.com/${owner}/${repo}/pull/${digits}` };
}
