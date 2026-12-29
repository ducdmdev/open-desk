import { loadCollectorConfig } from '@desk/collector-config.ts';
import { readDeskConfig, stillPlaceholder, unsetWhenEmpty } from '@desk/config.ts';
import { GITHUB_LOGIN_PATTERN } from '@desk/domain/auth.ts';

type Env = Record<string, string | undefined>;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const STORE_REFUSES = ', or the file store refuses it';
const MIN_SECRETS = [
  { key: 'DESK_SESSION_SECRET', length: 32, why: '' },
  { key: 'DESK_STORE_ROOT_PASSWORD', length: 8, why: STORE_REFUSES },
  { key: 'DESK_S3_SECRET_KEY', length: 8, why: STORE_REFUSES },
] as const;

const unset = (env: Env, key: string): boolean => unsetWhenEmpty(env[key]) === undefined;

function addressIssues(env: Env): string[] {
  const address = env.DESK_PUBLIC_URL ?? '';
  if (!URL.canParse(address)) return [];
  const url = new URL(address);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return ['DESK_PUBLIC_URL must start with https://, or with http:// for a trial on localhost'];
  }
  if (address !== url.origin) {
    return ['DESK_PUBLIC_URL must be written in small letters, without a path, a trailing slash or a default port'];
  }
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(url.hostname)) {
    return ['DESK_PUBLIC_URL uses plain http, which is only for a trial on localhost; use https for this host'];
  }
  if (env.DESK_OWN_PROXY === 'true') return [];
  const secure = url.protocol === 'https:';
  const portKey = secure ? 'DESK_HTTPS_PORT' : 'DESK_HTTP_PORT';
  const defaultPort = secure ? '443' : '80';
  const published = env[portKey] || defaultPort;
  const named = url.port || defaultPort;
  return named === published ? [] : [`DESK_PUBLIC_URL and ${portKey} must name the same port`];
}

function configIssues(env: Env): string[] {
  const read = readDeskConfig(env);
  if (read.status === 'ok') return [];
  const copied = env.DESK_GITHUB_ALLOWED_LOGINS === env.DESK_BOOTSTRAP_ADMIN_LOGIN;
  return read.issues.filter((issue) => !(copied && issue === stillPlaceholder('DESK_GITHUB_ALLOWED_LOGINS')));
}

export function serverIssues(env: Env): string[] {
  const issues = configIssues(env);
  const named = (key: string): boolean => issues.some((issue) => issue.startsWith(`${key} `));
  for (const key of ['DESK_BOOTSTRAP_ADMIN_LOGIN', 'DESK_DB_PASSWORD', ...MIN_SECRETS.map((secret) => secret.key)]) {
    if (unset(env, key) && !named(key)) issues.push(`${key} is not set`);
  }
  const login = env.DESK_BOOTSTRAP_ADMIN_LOGIN?.trim() ?? '';
  if (login !== '' && !named('DESK_BOOTSTRAP_ADMIN_LOGIN') && !GITHUB_LOGIN_PATTERN.test(login)) {
    issues.push('DESK_BOOTSTRAP_ADMIN_LOGIN is not a GitHub login');
  }
  for (const { key, length, why } of MIN_SECRETS) {
    const given = env[key]?.length ?? 0;
    if (given > 0 && given < length && !named(key)) issues.push(`${key} must have at least ${length} characters${why}`);
  }
  return [...issues, ...(named('DESK_PUBLIC_URL') ? [] : addressIssues(env))];
}

export function collectorIssues(env: Env): string[] {
  const loaded = loadCollectorConfig(env);
  if (loaded.status === 'ok') return [];
  return loaded.issues.map(({ key, code }) => {
    if (code === 'missing') return `${key} is not set`;
    if (code === 'placeholder') return stillPlaceholder(key);
    return `${key} is not valid (${code})`;
  });
}

export function refusalText(issues: readonly string[], file: string): string {
  return [
    'The desk does not start because of these settings:',
    ...issues.map((issue) => `  ${issue}.`),
    `Change ${file} and start again.`,
  ].join('\n');
}

if (import.meta.main) {
  const collector = process.argv[2] === 'collector';
  const issues = collector ? collectorIssues(process.env) : serverIssues(process.env);
  if (issues.length > 0) {
    console.error(refusalText(issues, collector ? 'deploy/collector.env' : 'deploy/.env'));
    process.exit(1);
  }
  console.log('settings ok');
}
