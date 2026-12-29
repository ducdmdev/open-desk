import { spawn } from 'node:child_process';
import { projects } from '@desk/database/schemas/projects.ts';
import { type ProjectCliDeps, runProjectCli } from '@scripts/project.ts';
import { type FileDesk, withFileDesk } from '@tests/fixtures/project-file.ts';
import { createTestDatabase, insertUser } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, test } from 'vitest';

const FILE = 'version: 1\nproject:\n  key: SHOP\n  name: Online shop\n';
const ROOT = new URL('../..', import.meta.url).pathname;

type Run = { code: number; out: string; err: string };

async function cli(desk: FileDesk, argv: string[], files: Record<string, string> = {}): Promise<Run> {
  const out: string[] = [];
  const err: string[] = [];
  const { db, clock, ids, redact, sourceKinds, log } = desk.deps;
  const deps: ProjectCliDeps = { db, clock, ids, redact, sourceKinds, log };
  const code = await runProjectCli(deps, argv, {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    read: async (path) => {
      const text = files[path];
      if (text === undefined) throw new Error('no such file');
      return text;
    },
  });
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('task project:apply and project:export', () => {
  test.concurrent('exit 2 for changes in a dry run, 0 when done or nothing to do', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      const files = { 'shop.yaml': FILE };
      const planned = await cli(desk, ['apply', 'shop.yaml', '--dry-run'], files);
      expect(planned.code).toBe(2);
      expect(planned.out).toBe(
        [
          '+ project SHOP "Online shop", privacy standard',
          '',
          'Dry run: nothing was written. It would be: 1 added, 0 changed, 0 removed.',
          'What the file leaves out has the default of Settings where something is new, and stays as it is where it exists.',
        ].join('\n'),
      );
      const applied = await cli(desk, ['apply', 'shop.yaml'], files);
      expect(applied.code).toBe(0);
      expect(applied.out).toContain('Applied by alice via project file: 1 added, 0 changed, 0 removed.');
      for (const argv of [
        ['apply', 'shop.yaml'],
        ['apply', 'shop.yaml', '--dry-run'],
      ]) {
        const again = await cli(desk, argv, files);
        expect(again.code).toBe(0);
        expect(again.out).toContain('Nothing to change: the desk already matches the file.');
      }
    });
  });

  test.concurrent('exit 1 for a refusal, with the place of each mistake', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      const run = await cli(desk, ['apply', 'shop.yaml'], {
        'shop.yaml': 'version: 1\nproject:\n  key: SHOP\n  nmae: Shop\n',
      });
      expect(run.code).toBe(1);
      expect(run.out).toBe(
        [
          'project.name, line 2: is needed for a new project',
          'project.nmae, line 4: unknown key `nmae`: did you mean `name`?',
          'Refused, nothing was written: 2 mistakes.',
        ].join('\n'),
      );
    });
  });

  test.concurrent('--json says the same to a program', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      const planned = await cli(desk, ['apply', '-', '--dry-run', '--json'], { '-': FILE });
      expect(planned.code).toBe(2);
      expect(JSON.parse(planned.out)).toEqual({
        status: 'planned',
        project: 'SHOP',
        changes: [{ sign: '+', text: 'project SHOP "Online shop", privacy standard' }],
        kept: [],
        warnings: [],
        problems: [],
        dryRun: true,
        actor: 'alice',
      });
      const refused = await cli(desk, ['apply', '-', '--json'], { '-': 'version: 2\n' });
      expect(refused.code).toBe(1);
      expect(JSON.parse(refused.out)).toMatchObject({ status: 'refused', changes: [], dryRun: false });
    });
  });

  test.concurrent('--as names an admin of the desk, and the change is recorded under them', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      await insertUser(desk.auth, { login: 'bob', role: 'member' });
      await insertUser(desk.auth, { login: 'gone', role: 'admin', disabled: true });
      const carol = await insertUser(desk.auth, { login: 'carol', role: 'admin' });
      for (const login of ['bob', 'gone', 'nobody']) {
        const run = await cli(desk, ['apply', '-', '--as', login], { '-': FILE });
        expect(run).toEqual({ code: 1, out: '', err: `error: ${login} is not an active admin of this desk` });
      }
      const run = await cli(desk, ['apply', '-', '--as', 'carol'], { '-': FILE });
      expect(run.out).toContain('Applied by carol via project file');
      const [row] = await desk.db.select().from(projects).where(eq(projects.key, 'SHOP'));
      expect(row?.createdBy).toContain(carol);
    });
  });

  test.concurrent('export prints a file that changes nothing', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      await cli(desk, ['apply', '-'], { '-': FILE });
      const exported = await cli(desk, ['export', 'SHOP']);
      expect(exported.code).toBe(0);
      expect(exported.out).toContain('key: SHOP');
      expect((await cli(desk, ['apply', '-', '--dry-run'], { '-': exported.out })).code).toBe(0);
      expect(await cli(desk, ['export', 'NOPE'])).toEqual({
        code: 1,
        out: '',
        err: 'error: this desk has no project NOPE',
      });
    });
  });

  test.concurrent('a command that cannot be read is told how it is written', async ({ expect }) => {
    await withFileDesk(async (desk) => {
      const cases = [
        [[], 'error: say apply or export'],
        [['apply'], 'error: name one file, or - for standard input'],
        [['apply', 'a.yaml', 'b.yaml'], 'error: name one file, or - for standard input'],
        [['export'], 'error: name one project key'],
        [['apply', 'a.yaml', '--force'], "error: Unknown option '--force'"],
        [['apply', 'missing.yaml'], 'error: cannot read missing.yaml'],
      ] as const;
      for (const [argv, message] of cases) {
        const run = await cli(desk, [...argv]);
        expect(run.code).toBe(1);
        expect(run.err).toContain(message);
      }
    });
  });
});

function start(argv: string[], env: Record<string, string>, stdin: string): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn('bun', ['run', './scripts/project.ts', ...argv], {
      cwd: ROOT,
      env: { PATH: process.env.PATH ?? '', ...env },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      err += String(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, out, err }));
    child.stdin.end(stdin);
  });
}

describe('the command itself', () => {
  test.concurrent(
    'prepares an empty database like the server does, and reads standard input or a file from where it was called',
    { timeout: 90_000 },
    async ({ expect }) => {
      const database = await createTestDatabase('empty');
      try {
        const env = { DESK_DATABASE_URL: database.url, DESK_BOOTSTRAP_ADMIN_LOGIN: 'owner' };
        const planned = await start(['apply', '-', '--dry-run'], env, FILE);
        expect(planned).toMatchObject({ code: 2 });
        expect(planned.out).toContain('+ project SHOP "Online shop"');
        const applied = await start(['apply', '-'], env, FILE);
        expect(applied.code).toBe(0);
        expect(applied.out).toContain('Applied by owner via project file');
        expect(applied.err).toContain('desk project file applied');
        const renamed = await start(['apply', '-', '--json'], env, FILE.replace('Online shop', 'Shop'));
        expect(JSON.parse(renamed.out)).toMatchObject({ status: 'applied', actor: 'owner' });
        expect(renamed.err).toContain('desk project file applied');
        await start(['apply', '-'], env, FILE);
        const exported = await start(['export', 'SHOP'], env, '');
        expect(exported.code).toBe(0);
        expect(exported.out).toContain('name: Online shop');
        const fromFile = await start(
          ['apply', 'minimal.yaml', '--dry-run'],
          { ...env, DESK_CWD: `${ROOT}examples` },
          '',
        );
        expect(fromFile.code).toBe(2);
        const unset = await start(['apply', '-'], {}, FILE);
        expect(unset).toMatchObject({ code: 1, err: 'error: DESK_DATABASE_URL is required\n' });
      } finally {
        await database.dispose();
      }
    },
  );
});
