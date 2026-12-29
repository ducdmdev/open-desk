import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { z } from 'zod';

const REPOSITORY = fileURLToPath(new URL('../../', import.meta.url));
const AST_GREP = join(REPOSITORY, 'node_modules/.bin/ast-grep');
const PUMPED_LINT = join(REPOSITORY, 'scripts/lint/pumped-lint.ts');

type Sample = readonly [rule: string, file: string, code: string];

const PARENT_IMPORT = "import { a } from '../a.ts';";
const COMMENT = 'const a = 1; // why';
const ENUM = 'export const enum Color { Red }';
const BARREL = "export * from './a.ts';";

const REFUSED: readonly Sample[] = [
  ['typescript-no-comments', 'src/domain/comment.ts', COMMENT],
  ['typescript-no-comments-tsx', 'web/src/comment.tsx', 'export const a = <p>{/* why */}</p>;'],
  ['typescript-no-escape-hatch-cast', 'src/domain/cast.ts', 'const a = value as unknown as string;'],
  ['typescript-no-escape-hatch-cast-tsx', 'web/src/cast.tsx', 'const a = <p>{value as any}</p>;'],
  ['typescript-no-enum', 'src/domain/enum.ts', ENUM],
  ['typescript-no-enum-tsx', 'web/src/enum.tsx', ENUM],
  ['typescript-no-parent-import', 'src/domain/parent.ts', PARENT_IMPORT],
  ['typescript-no-parent-import', 'src/domain/parent-export.ts', "export { a } from '../a.ts';"],
  ['typescript-no-parent-import', 'src/domain/parent-dynamic.ts', "const a = await import('../a.ts');"],
  ['typescript-no-parent-import-tsx', 'web/src/parent.tsx', PARENT_IMPORT],
  ['typescript-no-barrel-export', 'src/domain/barrel.ts', BARREL],
  ['typescript-no-barrel-export-tsx', 'web/src/barrel.tsx', BARREL],
  ['datetime-no-date-now', 'src/domain/now.ts', 'const a = Date.now();'],
  ['datetime-no-date-now-tsx', 'web/src/now.tsx', 'const a = Date.now();'],
  ['datetime-no-new-date', 'scripts/date.ts', 'const a = new Date();'],
  ['datetime-no-new-date-tsx', 'web/src/date.tsx', 'const a = new Date(0);'],
  ['datetime-no-zod-date', 'src/domain/zod-date.ts', 'const a = z.coerce.date();'],
  ['id-no-bare-uuid-import', 'src/domain/uuid.ts', "import { v4 } from 'uuid';"],
  ['id-no-bare-uuid-import-tsx', 'web/src/uuid.tsx', "import { v7 } from 'uuid';"],
  ['id-no-crypto-random-uuid', 'src/domain/random-uuid.ts', 'const a = crypto.randomUUID();'],
  ['id-no-crypto-random-uuid-tsx', 'web/src/random-uuid.tsx', 'const a = crypto.randomUUID();'],
  ['id-no-math-random', 'src/domain/random.ts', 'const a = Math.random();'],
  ['id-no-math-random-tsx', 'web/src/random.tsx', 'const a = Math.random();'],
  ['schema-validation-no-zod-min-1', 'src/domain/min.ts', 'const a = z.string().trim().min(1);'],
  ['schema-validation-no-zod-optional', 'src/domain/optional.ts', 'const a = z.string().max(3).optional();'],
  ['schema-validation-id-needs-constraint', 'src/domain/id.ts', 'const a = z.object({ ticketId: z.string() });'],
  ['schema-validation-no-zod-string-email', 'src/domain/email.ts', 'const a = z.string().email();'],
  ['schema-validation-no-zod-string-url', 'src/domain/url.ts', 'const a = z.string().url();'],
  ['security-no-zod-default-in-config', 'src/config.ts', "const a = z.string().default('x');"],
  ['security-no-zod-default-in-config', 'src/web-config.ts', "const a = z.string().default('x');"],
  ['security-no-zod-default-in-config', 'src/resources/store.ts', "const a = z.string().default('x');"],
  ['utility-no-browser-globals', 'src/utilities/browser.ts', 'const a = window.location;'],
  ['utility-no-fetch', 'src/utilities/network.ts', 'const a = fetch(url);'],
  ['utility-no-process-env', 'src/utilities/environment.ts', 'const a = process.env.HOME;'],
  ['utility-testing-no-direct-factory', '__tests__/utilities/factory.ts', 'const a = dateUtility.factory(ctx);'],
  ['utility-testing-no-patch-globals', '__tests__/utilities/clock.spec.ts', 'vi.useFakeTimers();'],
  ['deps-no-manual-scope-resolve', 'src/domain/resolve.ts', 'const a = await ctx.scope.resolve(deskDb);'],
];

const ALLOWED: readonly (readonly [file: string, code: string])[] = [
  ['src/domain/directive.ts', '// @ts-expect-error\nconst a: number = text;'],
  ['src/domain/ignored.ts', '// biome-ignore lint/suspicious/noExplicitAny: the library types it so\nconst a = 1;'],
  ['src/utilities/date.ts', 'const a = new Date(Date.now());'],
  ['src/utilities/id.ts', "import { v7 } from 'uuid';\nconst a = crypto.randomUUID();"],
  ['__tests__/domain/clock.spec.ts', "const a = new Date(Date.now() + Math.random());\nawait import('@desk/a.ts');"],
  ['src/domain/database-default.ts', "const a = text('state').default('open');"],
  ['src/main.ts', 'const a = await scope.resolve(deskDb);'],
  ['src/domain/safe.ts', 'const a = z.object({ id: z.string().nonempty(), name: z.string().nullish() });'],
  ['src/domain/plain-string.ts', "const a = 'from ../somewhere';"],
];

const HitSchema = z.object({ file: z.string(), ruleId: z.string().nonempty() });

async function write(root: string, file: string, content: string): Promise<void> {
  await mkdir(dirname(join(root, file)), { recursive: true });
  await writeFile(join(root, file), `${content}\n`);
}

describe('ast-grep rules', () => {
  let root = '';
  let hits: z.infer<typeof HitSchema>[] = [];

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'desk-rules-'));
    await cp(join(REPOSITORY, 'sgconfig.yml'), join(root, 'sgconfig.yml'));
    await cp(join(REPOSITORY, '.ast-grep'), join(root, '.ast-grep'), { recursive: true });
    for (const [, file, code] of REFUSED) await write(root, file, code);
    for (const [file, code] of ALLOWED) await write(root, file, code);
    const scan = spawnSync(AST_GREP, ['scan', '--json=stream'], { cwd: root, encoding: 'utf8' });
    hits = scan.stdout
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => HitSchema.parse(JSON.parse(line)));
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const rulesAt = (file: string): string[] => hits.filter((hit) => hit.file === file).map((hit) => hit.ruleId);

  test.each(REFUSED)('%s fires on %s', (rule, file) => {
    expect(rulesAt(file)).toContain(rule);
  });

  test.each(ALLOWED)('nothing fires on %s', (file) => {
    expect(rulesAt(file)).toEqual([]);
  });

  test('every rule has a sample that fires it', async () => {
    const folder = join(REPOSITORY, '.ast-grep/rules');
    const sources = await Promise.all((await readdir(folder)).map((file) => readFile(join(folder, file), 'utf8')));
    const declared = sources.flatMap((source) => [...source.matchAll(/^id: (\S+)$/gm)].map((match) => match[1]));

    expect([...new Set(REFUSED.map(([rule]) => rule))].sort()).toEqual(declared.sort());
  });
});

const EXAMPLE_LABEL = ['gol', 'den'].join('');
const DOM_MARKER = ['@vitest-environment', 'jsdom'].join(' ');
const TEST_BRANCH = ['process.env.NODE_ENV', "'test'"].join(' === ');

const PUMPED: readonly Sample[] = [
  ['pumped/no-module-mocks', '__tests__/mock.spec.ts', "vi.mock('@desk/domain/tickets.ts');"],
  ['pumped/no-module-mocks', 'web/__tests__/spy.browser.test.tsx', "vi.spyOn(console, 'log');"],
  ['pumped/no-jsdom-backend', '__tests__/dom.spec.ts', `// ${DOM_MARKER}`],
  ['pumped/no-test-only-branches', 'src/domain/branch.ts', `export const fast = ${TEST_BRANCH};`],
  [
    'pumped/no-definition-handle-suffix',
    'src/domain/suffix.ts',
    "import { atom } from '@pumped-fn/lite';\nexport const clockAtom = atom({ factory: () => 1 });",
  ],
  [
    'pumped/no-shared-scope-factory',
    'src/domain/factory.ts',
    "import { createScope } from '@pumped-fn/lite';\nfunction makeScope() {\n  return createScope();\n}",
  ],
  ['pumped/no-scope-argument', 'src/domain/argument.ts', 'export function read(scope: Lite.Scope) {}'],
  [
    'pumped/no-render-outside-browser-test',
    '__tests__/render.spec.tsx',
    "import { render } from '@testing-library/react';\nrender(<p />);",
  ],
  ['pumped/no-ambient-io-outside-boundary', 'src/domain/io.ts', 'export const read = () => fetch(url);'],
  [
    'pumped/no-react-use-scope',
    'src/domain/view.tsx',
    "import { useScope } from '@pumped-fn/lite-react';\nexport const View = () => useScope();",
  ],
  [
    'pumped/no-react-local-state',
    'src/domain/state.tsx',
    "import { useState } from 'react';\nexport const State = () => useState(0);",
  ],
  ['pumped/no-react-manual-execution-context', 'src/domain/context.tsx', 'export const close = () => ctx.close();'],
  ['pumped/no-internal-example-label', 'src/domain/label.ts', `export const label = '${EXAMPLE_LABEL}';`],
];

async function pumpedProject(samples: readonly Sample[]): Promise<{ status: number | null; output: string }> {
  const root = await mkdtemp(join(tmpdir(), 'desk-pumped-'));
  try {
    await write(root, 'package.json', '{}');
    for (const folder of ['src', '__tests__', 'web/__tests__']) await mkdir(join(root, folder), { recursive: true });
    for (const [, file, code] of samples) await write(root, file, code);
    const run = spawnSync('bun', [PUMPED_LINT, root], { encoding: 'utf8' });
    return { status: run.status, output: run.stdout };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe('pumped lint', () => {
  test.concurrent('every rule fires on its sample and fails the run', async () => {
    const run = await pumpedProject(PUMPED);

    expect(run.status).toBe(1);
    for (const [rule, file] of PUMPED) {
      expect(run.output, `${rule} on ${file}`).toMatch(new RegExp(`^${file}:\\d+:\\d+: ${rule} `, 'm'));
    }
  });

  test.concurrent('a clean project passes', async () => {
    const run = await pumpedProject([['', 'src/domain/clean.ts', 'export const a = 1;']]);

    expect([run.status, run.output]).toEqual([0, 'pumped lint passed: 2 files\n']);
  });
});
