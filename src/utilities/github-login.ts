const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

export const GITHUB_LOGIN_PATTERN = GITHUB_LOGIN.source;

export function validGithubLogin(value: string | null | undefined): string | null {
  return value != null && GITHUB_LOGIN.test(value) ? value : null;
}

const BOT_SUFFIX = '[bot]';

export function githubActorLogin(value: string | null | undefined): string | null {
  if (value == null) return null;
  const name = value.endsWith(BOT_SUFFIX) ? value.slice(0, -BOT_SUFFIX.length) : value;
  return validGithubLogin(name) === null ? null : value;
}
