import { isAbsolute, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { migrateDeskDatabase } from '@desk/database/migrate.ts';
import { seedDefaultProject, seedWorkflow } from '@desk/database/seed.ts';
import { applyBootstrapAdminFromEnv, findAdmin } from '@desk/domain/auth.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { type ApplyReport, applyProjectFile } from '@desk/domain/project-file-apply.ts';
import { exportProjectFile } from '@desk/domain/project-file-export.ts';
import type { ApplyDeps } from '@desk/domain/project-file-plan.ts';
import { MAX_PROJECT_FILE_BYTES } from '@desk/domain/project-file-schema.ts';
import { createTicketEvents, type TicketActor } from '@desk/domain/ticket-context.ts';
import { deskDatabaseUrl, deskDb } from '@desk/resources/drizzle.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { idUtility } from '@desk/utilities/id.ts';
import { LOG_SERVICE_NAME, type LogUtility } from '@desk/utilities/log.ts';
import { randomUtility } from '@desk/utilities/random.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { z } from 'zod';

export type ProjectCliIo = {
  out(line: string): void;
  err(line: string): void;
  read(path: string): Promise<string>;
};

export type ProjectCliDeps = Omit<ApplyDeps, 'access' | 'events'>;

const USAGE = [
  'usage: task project:apply -- <file | -> [--dry-run] [--prune] [--weaken-privacy] [--as <login>] [--json]',
  '       task project:export -- <KEY>',
].join('\n');

const OPTIONS = {
  'dry-run': { type: 'boolean' },
  prune: { type: 'boolean' },
  'weaken-privacy': { type: 'boolean' },
  as: { type: 'string' },
  json: { type: 'boolean' },
} as const;

const EXIT = { done: 0, refused: 1, changesFound: 2 } as const;

function count(number: number, word: string): string {
  return `${number} ${word}${number === 1 ? '' : 's'}`;
}

function placeOf(problem: ApplyReport['problems'][number]): string {
  const line = problem.line === null ? '' : `line ${problem.line}`;
  return [problem.path, line].filter((part) => part !== '').join(', ');
}

export function reportLines(report: ApplyReport, context: { dryRun: boolean; actor: string }): string[] {
  if (report.status === 'refused') {
    return [
      ...report.problems.map((problem) => [placeOf(problem), problem.message].filter((part) => part !== '').join(': ')),
      `Refused, nothing was written: ${count(report.problems.length, 'mistake')}.`,
    ];
  }
  const tally = (sign: string) => report.changes.filter((change) => change.sign === sign).length;
  const summary = `${tally('+')} added, ${tally('~')} changed, ${tally('-')} removed`;
  const done = context.dryRun
    ? `Dry run: nothing was written. It would be: ${summary}.`
    : `Applied by ${context.actor} via project file: ${summary}.`;
  const section = (title: string, lines: readonly string[]) =>
    lines.length === 0 ? [] : ['', title, ...lines.map((line) => `  ${line}`)];
  return [
    ...report.changes.map((change) => `${change.sign} ${change.text}`),
    ...section('Stays, though the file does not name it (--prune removes it):', report.kept),
    ...section('Notes:', report.warnings),
    '',
    ...(report.status === 'unchanged'
      ? ['Nothing to change: the desk already matches the file.']
      : [
          done,
          'What the file leaves out has the default of Settings where something is new, and stays as it is where it exists.',
        ]),
  ];
}

function usage(io: ProjectCliIo, problem: string): number {
  io.err(`error: ${problem}`);
  io.err(USAGE);
  return EXIT.refused;
}

function readArgs(argv: readonly string[]) {
  return parseArgs({ args: [...argv], options: OPTIONS, strict: true, allowPositionals: true });
}

async function apply(deps: ProjectCliDeps, args: ReturnType<typeof readArgs>, io: ProjectCliIo): Promise<number> {
  const [, path, ...more] = args.positionals;
  if (path === undefined || more.length > 0) return usage(io, 'name one file, or - for standard input');
  const login = args.values.as ?? null;
  const admin = await findAdmin(deps.db, login);
  if (admin === null) {
    io.err(
      login === null
        ? 'error: the desk has no admin yet; set DESK_BOOTSTRAP_ADMIN_LOGIN and start it, or sign in once'
        : `error: ${login} is not an active admin of this desk`,
    );
    return EXIT.refused;
  }
  let text: string;
  try {
    text = await io.read(path);
  } catch {
    io.err(`error: cannot read ${path}`);
    return EXIT.refused;
  }
  const actor: TicketActor = { kind: 'user', userId: admin.id, via: 'api', canForce: true };
  const dryRun = args.values['dry-run'] === true;
  const report = await applyProjectFile(
    { ...deps, access: SYSTEM_ACCESS, events: createTicketEvents({ onListenerError: () => undefined }) },
    text,
    {
      actor,
      dryRun,
      prune: args.values.prune === true,
      weakenPrivacy: args.values['weaken-privacy'] === true,
    },
  );
  if (args.values.json === true) io.out(JSON.stringify({ ...report, dryRun, actor: admin.handle }));
  else for (const line of reportLines(report, { dryRun, actor: admin.handle })) io.out(line);
  if (report.status === 'refused') return EXIT.refused;
  return report.status === 'planned' ? EXIT.changesFound : EXIT.done;
}

async function exportFile(deps: ProjectCliDeps, args: ReturnType<typeof readArgs>, io: ProjectCliIo): Promise<number> {
  const [, key, ...more] = args.positionals;
  if (key === undefined || more.length > 0) return usage(io, 'name one project key');
  const result = await exportProjectFile({ ...deps, access: SYSTEM_ACCESS }, key);
  if (result.status !== 'ok') {
    io.err(`error: this desk has no project ${key}`);
    return EXIT.refused;
  }
  io.out(result.text.replace(/\n$/, ''));
  return EXIT.done;
}

export async function runProjectCli(deps: ProjectCliDeps, argv: readonly string[], io: ProjectCliIo): Promise<number> {
  let args: ReturnType<typeof readArgs>;
  try {
    args = readArgs(argv);
  } catch (error) {
    return usage(io, error instanceof Error ? error.message : 'invalid arguments');
  }
  const [command] = args.positionals;
  if (command === 'apply') return apply(deps, args, io);
  if (command === 'export') return exportFile(deps, args, io);
  return usage(io, 'say apply or export');
}

const CliEnv = z.object({
  DESK_DATABASE_URL: z.string().nonempty(),
  DESK_BOOTSTRAP_ADMIN_LOGIN: z.string().nullish(),
  DESK_CWD: z.string().nullish(),
});

const stderrLog: LogUtility = {
  info: (msg, attributes) => {
    process.stderr.write(`${JSON.stringify({ level: 'info', service: LOG_SERVICE_NAME, msg, ...attributes })}\n`);
  },
  warn: (msg, attributes) => {
    process.stderr.write(`${JSON.stringify({ level: 'warn', service: LOG_SERVICE_NAME, msg, ...attributes })}\n`);
  },
  error: (msg, attributes) => {
    process.stderr.write(`${JSON.stringify({ level: 'error', service: LOG_SERVICE_NAME, msg, ...attributes })}\n`);
  },
};

async function readInput(path: string, cwd: string | null): Promise<string> {
  if (path === '-') return Bun.stdin.text();
  const file = Bun.file(cwd === null || isAbsolute(path) ? path : resolve(cwd, path));
  if (file.size > MAX_PROJECT_FILE_BYTES) return 'x'.repeat(MAX_PROJECT_FILE_BYTES + 1);
  return file.text();
}

async function main(): Promise<number> {
  const env = CliEnv.safeParse(process.env);
  if (!env.success) {
    console.error('error: DESK_DATABASE_URL is required');
    return EXIT.refused;
  }
  const { DESK_DATABASE_URL, DESK_BOOTSTRAP_ADMIN_LOGIN, DESK_CWD } = env.data;
  await migrateDeskDatabase(DESK_DATABASE_URL);
  const scope = createScope({ presets: [preset(deskDatabaseUrl, DESK_DATABASE_URL)] });
  try {
    const [db, clock, ids, random, redact] = await Promise.all([
      scope.resolve(deskDb),
      scope.resolve(dateUtility),
      scope.resolve(idUtility),
      scope.resolve(randomUtility),
      scope.resolve(redactUtility),
    ]);
    const seed = { ids, now: clock.nowDate(), actor: 'system' };
    await seedWorkflow(db, seed);
    await seedDefaultProject(db, seed);
    await applyBootstrapAdminFromEnv({ db, clock, ids, random }, DESK_BOOTSTRAP_ADMIN_LOGIN?.trim() || null);
    return await runProjectCli(
      { db, clock, ids, redact, sourceKinds: SOURCE_KINDS, log: stderrLog },
      process.argv.slice(2),
      {
        out: (line) => process.stdout.write(`${line}\n`),
        err: (line) => process.stderr.write(`${line}\n`),
        read: (path) => readInput(path, DESK_CWD ?? null),
      },
    );
  } finally {
    await scope.dispose();
  }
}

if (import.meta.main) process.exit(await main());
