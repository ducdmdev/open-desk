import { rm, writeFile } from 'node:fs/promises';
import { generateFakeGithubAppKey } from '@scripts/fake-github-api.ts';
import { z } from 'zod';

export const DEV_GITHUB_APP_FILE = '.github-app.local';

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

const Env = z.object({
  NODE_ENV: z.string().nullish(),
  GITHUB_API_BASE_URL: z.string().nullish(),
  GITHUB_APP_ID: z.string().nullish(),
  GITHUB_APP_PRIVATE_KEY: z.string().nullish(),
});

function unset(value: string | null | undefined): boolean {
  return value === null || value === undefined || value.trim() === '';
}

function isLoopback(url: string | null | undefined): boolean {
  return typeof url === 'string' && URL.canParse(url) && LOOPBACK_HOSTS.has(new URL(url).hostname);
}

export function devGithubApp(input: Record<string, string | undefined>): string | null {
  const env = Env.parse(input);
  if (env.NODE_ENV === 'production' || !isLoopback(env.GITHUB_API_BASE_URL)) return null;
  if (!unset(env.GITHUB_APP_ID) || !unset(env.GITHUB_APP_PRIVATE_KEY)) return null;
  const key = generateFakeGithubAppKey().privateKeyPem.trim().replaceAll('\n', '\\n');
  return `GITHUB_APP_ID=1\nGITHUB_APP_PRIVATE_KEY="${key}"\n`;
}

if (import.meta.main) {
  const content = devGithubApp(process.env);
  await rm(DEV_GITHUB_APP_FILE, { force: true });
  if (content !== null) {
    await writeFile(DEV_GITHUB_APP_FILE, content, { mode: 0o600 });
    console.log(`GitHub App on with a throwaway key for the fake GitHub API (${DEV_GITHUB_APP_FILE}, not tracked)`);
  }
}
