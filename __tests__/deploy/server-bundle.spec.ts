import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';

const ROOT = new URL('../..', import.meta.url).pathname;

describe('the server bundle of the image', () => {
  test('holds the production build of its libraries', { timeout: 60_000 }, () => {
    const dockerfile = readFileSync(`${ROOT}deploy/Dockerfile`, 'utf8');
    const settings = /^\s*((?:[A-Z_]+=\S+\s+)*)bun build "\$\{pair%:\*\}\.ts"/m.exec(dockerfile)?.[1];
    expect(settings).toBeDefined();
    const env = Object.fromEntries(
      (settings ?? '')
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map((part) => part.split('=')),
    );

    const built = spawnSync('bun', ['build', 'src/main.ts', '--target=bun'], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? '', ...env },
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });

    expect(built.status).toBe(0);
    expect(built.stdout).toContain('node_modules/lit-element/lit-element.js');
    expect(built.stdout.match(/Lit is in dev mode/g)).toBeNull();
  });
});
