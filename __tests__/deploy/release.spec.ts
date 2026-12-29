import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';

const Package = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+$/) });

const versionOf = async (path: string) => Package.parse(JSON.parse(await readFile(path, 'utf8'))).version;

async function start(
  args: readonly string[],
  docker: string | null,
): Promise<{ status: number | null; output: string }> {
  const bin = await mkdtemp(join(tmpdir(), 'desk-npx-'));
  try {
    if (docker !== null) {
      await writeFile(join(bin, 'docker'), `#!/bin/sh\n${docker}\n`);
      await chmod(join(bin, 'docker'), 0o755);
    }
    const run = spawnSync(process.execPath, ['npm/open-desk.mjs', ...args], { env: { PATH: bin }, encoding: 'utf8' });
    return { status: run.status, output: `${run.stdout}${run.stderr}` };
  } finally {
    await rm(bin, { recursive: true, force: true });
  }
}

describe('one release', () => {
  test.concurrent(
    'has the same number in the server, the npm package and what an installation pulls',
    async ({ expect }) => {
      const version = await versionOf('package.json');
      const compose = `${await readFile('deploy/compose.yml', 'utf8')}${await readFile('deploy/compose.collector.yml', 'utf8')}`;
      const own = [...compose.matchAll(/image: (ghcr\.io\/ducdmdev\/\S+)/gu)].map((match) => match[1] ?? '');

      expect(await versionOf('npm/package.json')).toBe(version);
      expect(own.length).toBe(5);
      expect(own.filter((image) => !image.endsWith(`:\${DESK_VERSION:-${version}}`))).toEqual([]);
    },
  );

  test.concurrent('publishes an image for everything an installation and the demo pull', async ({ expect }) => {
    const workflow = await readFile('.github/workflows/release.yml', 'utf8');
    const dockerfile = await readFile('deploy/Dockerfile', 'utf8');
    const published = /image: \[([^\]]+)\]/u.exec(workflow)?.[1]?.split(', ') ?? [];

    expect(published).toEqual(['server', 'web', 'entry', 'demo']);
    expect(published.filter((target) => !new RegExp(`^FROM .+ AS ${target}$`, 'mu').test(dockerfile))).toEqual([]);
  });
});

const ReleaseConfig = z.object({
  'release-type': z.literal('node'),
  'include-component-in-tag': z.literal(false),
  packages: z.object({
    '.': z.object({
      'extra-files': z.array(
        z.object({ type: z.enum(['json', 'generic']), path: z.string(), jsonpath: z.string().nullish() }),
      ),
    }),
  }),
});

const Manifest = z.object({ '.': z.string().nullish() }).strict();

describe('release-please', () => {
  test.concurrent(
    'raises the version in every file that names the release, and in nothing else',
    async ({ expect }) => {
      const config = ReleaseConfig.parse(JSON.parse(await readFile('release-please-config.json', 'utf8')));
      const files = config.packages['.']['extra-files'];

      expect(files).toEqual([
        { type: 'json', path: 'npm/package.json', jsonpath: '$.version' },
        { type: 'generic', path: 'deploy/compose.yml' },
        { type: 'generic', path: 'deploy/compose.collector.yml' },
      ]);
      for (const { path } of files.filter((entry) => entry.type === 'generic')) {
        const marked = (await readFile(path, 'utf8')).split('\n').filter((line) => line.includes('x-release-please'));
        expect(marked.length).toBeGreaterThan(0);
        expect(
          marked.filter((line) => !/^\s+image: ghcr\.io\/ducdmdev\/\S+ # x-release-please-version$/u.test(line)),
        ).toEqual([]);
      }
    },
  );

  test.concurrent(
    'starts from the version the files name, or from nothing before the first release',
    async ({ expect }) => {
      const manifest = Manifest.parse(JSON.parse(await readFile('.release-please-manifest.json', 'utf8')));
      const config = z
        .object({ 'initial-version': z.string() })
        .parse(JSON.parse(await readFile('release-please-config.json', 'utf8')));

      expect(manifest['.'] ?? config['initial-version']).toBe(await versionOf('package.json'));
    },
  );

  test.concurrent('builds the images of a release in the run that made it', async ({ expect }) => {
    const workflow = await readFile('.github/workflows/release.yml', 'utf8');

    expect(workflow).not.toMatch(/^\s+tags:\s*\[/mu);
    expect(workflow).toMatch(/^ {2}push:\n {4}branches: \[main\]$/mu);
    expect(workflow).toContain("needs.please.outputs.created == 'true'");
  });
});

const Workflow = z.object({
  on: z.record(z.string(), z.unknown()),
  jobs: z.record(
    z.string(),
    z.object({
      uses: z.string().nullish(),
      steps: z.array(z.object({ run: z.string().nullish(), 'working-directory': z.string().nullish() })).nullish(),
    }),
  ),
});

const workflowOf = async (name: string) =>
  Workflow.parse(parse(await readFile(`.github/workflows/${name}.yml`, 'utf8')));

async function publish(onNpm: readonly string[]): Promise<{ status: number | null; output: string }> {
  const { jobs } = await workflowOf('release');
  const script = jobs.npm?.steps?.find((step) => step['working-directory'] === 'npm')?.run ?? 'exit 99';
  const bin = await mkdtemp(join(tmpdir(), 'desk-npm-'));
  try {
    const known = onNpm.map((name) => `[ "$2" = '${name}' ] && exit 0`).join('\n');
    const answer = `if [ "$1" = view ]; then\n${known}\nexit 1\nfi\necho "npm $*"`;
    await writeFile(join(bin, 'npm'), `#!/bin/sh\n${answer}\n`);
    await chmod(join(bin, 'npm'), 0o755);
    const run = spawnSync('sh', ['-e', '-c', script], {
      env: { PATH: `${bin}:/usr/bin:/bin`, NUMBER: '1.2.3' },
      encoding: 'utf8',
    });
    return { status: run.status, output: `${run.stdout}${run.stderr}` };
  } finally {
    await rm(bin, { recursive: true, force: true });
  }
}

describe('the workflows on GitHub', () => {
  test.concurrent('check a commit on main once, in the run that may release it', async ({ expect }) => {
    const [ci, release] = [await workflowOf('ci'), await workflowOf('release')];

    expect(Object.keys(ci.on)).toEqual(['pull_request', 'workflow_call', 'workflow_dispatch']);
    expect(Object.keys(release.on)).toContain('push');
    expect(Object.values(release.jobs).filter((job) => job.uses === './.github/workflows/ci.yml')).toHaveLength(1);
  });

  test.concurrent.for([
    ['a new number of a package that is there', ['open-desk'], 'npm publish --access public'],
    ['a number that is there', ['open-desk', 'open-desk@1.2.3'], 'open-desk 1.2.3 is on npm already'],
    ['a package that is not there', [], '::warning::open-desk is not on npm yet'],
  ] as const)('answer %s on npm', async ([, onNpm, sentence], { expect }) => {
    const { status, output } = await publish(onNpm);

    expect(status).toBe(0);
    expect(output).toContain(sentence);
    expect(output.trim().split('\n')).toHaveLength(1);
  });

  test.concurrent('publish to npm without a stored secret', async ({ expect }) => {
    const release = await readFile('.github/workflows/release.yml', 'utf8');

    expect(release).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN/u);
    expect(release).toMatch(/^ {2}npm:\n(?: {4}.*\n)*? {6}id-token: write$/mu);
  });
});

describe('npx open-desk', () => {
  test.concurrent('starts the demo of its own version, for this computer only', async ({ expect }) => {
    const { status, output } = await start(['--port', '8080'], 'echo "docker $*"');

    expect(status).toBe(0);
    expect(output).toContain(
      `docker run --rm --publish 127.0.0.1:8080:8080 --env DESK_DEMO_PORT=8080 ghcr.io/ducdmdev/open-desk-demo:${await versionOf('package.json')}`,
    );
  });

  test.concurrent.for([
    ['a machine without Docker', [], null, 'it is not installed'],
    ['Docker that does not answer', [], 'exit 1', 'does not answer'],
    ['a port that is none', ['--port', '99999'], 'exit 0', '--port must be a number'],
    ['an option it does not know', ['--prot', '80'], 'exit 0', 'usage: npx open-desk'],
  ] as const)('says what is wrong with %s', async ([, args, docker, sentence], { expect }) => {
    const { status, output } = await start(args, docker);

    expect(status).toBe(1);
    expect(output).toContain(sentence);
  });

  test.concurrent('passes on how the demo ended', async ({ expect }) => {
    expect((await start([], '[ "$1" = version ] || exit 7')).status).toBe(7);
  });
});
