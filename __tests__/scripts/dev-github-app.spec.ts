import { createPrivateKey } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { DEV_GITHUB_APP_FILE, devGithubApp } from '@scripts/dev-github-app.ts';
import { describe, expect, test } from 'vitest';

const FAKE_API = { GITHUB_API_BASE_URL: 'http://127.0.0.1:3597', GITHUB_APP_ID: '', GITHUB_APP_PRIVATE_KEY: '' };

describe('the GitHub App of task dev', () => {
  test.concurrent('gets a throwaway key the server can sign with when .env names no app', () => {
    const content = devGithubApp(FAKE_API) ?? '';

    const [id, key] = content.split('\n');
    expect(id).toBe('GITHUB_APP_ID=1');
    const pem = /^GITHUB_APP_PRIVATE_KEY="(.+)"$/.exec(key ?? '')?.[1] ?? '';
    expect(createPrivateKey(pem.replaceAll('\\n', '\n')).asymmetricKeyType).toBe('rsa');
  });

  test.concurrent.each([
    ['.env names an app', { GITHUB_APP_ID: '123' }],
    ['.env holds a key', { GITHUB_APP_PRIVATE_KEY: 'pem' }],
    ['GitHub is the real one', { GITHUB_API_BASE_URL: 'https://api.github.com' }],
    ['no GitHub API address is set', { GITHUB_API_BASE_URL: '' }],
    ['the run is a production one', { NODE_ENV: 'production' }],
  ])('writes nothing when %s', (_case, override) => {
    expect(devGithubApp({ ...FAKE_API, ...override })).toBeNull();
  });

  test.concurrent('keeps the key in a file git ignores, which only the two processes that need it read', async () => {
    const ignored = await readFile('.gitignore', 'utf8');
    const taskfile = await readFile('Taskfile.yml', 'utf8');

    expect(DEV_GITHUB_APP_FILE.endsWith('.local')).toBe(true);
    expect(ignored.split('\n')).toContain('*.local');
    expect(taskfile.split(`dotenv: ["${DEV_GITHUB_APP_FILE}", ".env"]`)).toHaveLength(3);
  });
});
