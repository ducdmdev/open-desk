import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findColorViolations, RAW_COLOR_EXCEPTIONS, unusedExceptions } from '@scripts/lint/colors.ts';
import { describe, expect, test } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../scripts/lint/colors.ts', import.meta.url));

const messages = (file: string, content: string): string[] =>
  findColorViolations(file, content).map((violation) => violation.message);

describe('colour check', () => {
  test.concurrent.each([
    ["const a = '#3b6fd4';", 'a raw colour: #3b6fd4'],
    ['<p className="bg-[#fff]" />', 'a raw colour: #fff'],
    ['color: rgb(0 0 0 / 0.5);', 'a raw colour: rgb('],
    ['background: oklch(0.5 0.1 255);', 'a raw colour: oklch('],
    ['border-color: light-dark(gray, silver);', 'a raw colour: light-dark('],
    ["style={{ color: 'white' }}", "a named colour: color: 'white"],
    ['<p className="bg-gray-200" />', 'a palette class: bg-gray-200'],
    ['<p className="hover:text-white" />', 'a palette class: text-white'],
    ['<p className="border-l-red-500/40" />', 'a palette class: border-l-red-500/40'],
    ['<p className="text-muted-foreground" />', 'an old token name: text-muted-foreground'],
    ['<p className="bg-accent" />', 'an old token name: bg-accent'],
    ['<p className="focus:ring-ring" />', 'an old token name: ring-ring'],
    ['outline-color: var(--primary);', 'an old token name: var(--primary)'],
    ['<p className="rounded-lg" />', 'a size that is not on the scale: rounded-lg'],
    ['<p className="text-3xl tracking-tight" />', 'a size that is not on the scale: text-3xl'],
    ['<p className="text-base tracking-tight" />', 'a size that is not on the scale: tracking-tight'],
  ])('refuses %j', (content, message) => {
    expect(messages('web/src/components/x.tsx', content)).toContain(message);
  });

  test.concurrent.each([
    '<p className="bg-surface text-ink-quiet border-line" />',
    '<p className="bg-accent-solid text-accent-on" />',
    'background: light-dark(var(--status-light), var(--status-dark));',
    'color: var(--accent-ink);',
    `const anchor = \`#\${id}\`;`,
    '<a href="#type">&#39;</a>',
    "const label = 'the red team';",
    '<p className="rounded-surface text-md shadow-float" />',
    '<p className="rounded-sheet text-base text-xl text-2xl text-say shadow-lift" />',
    '<p className="bg-deep text-deep-on decoration-deep-word" />',
  ])('accepts %j', (content) => {
    expect(messages('web/src/components/x.tsx', content)).toEqual([]);
  });

  test.concurrent('leaves the token folder alone and lets an exception hold raw colours, not old names', () => {
    expect(messages('web/src/theme/tokens.css', '--surface: oklch(1 0 0);')).toEqual([]);
    expect(messages('web/public/favicon.svg', '<rect fill="#0b7285"/>')).toEqual([]);
    expect(messages('web/public/favicon.svg', '<rect class="bg-primary"/>')).toEqual(['an old token name: bg-primary']);
    expect(Object.values(RAW_COLOR_EXCEPTIONS).every((reason) => reason.length > 20)).toBe(true);
  });

  test.concurrent('reports an exception that holds no raw colour any more', () => {
    const files = new Map(Object.keys(RAW_COLOR_EXCEPTIONS).map((file) => [file, '#0b7285']));
    expect(unusedExceptions(files)).toEqual([]);
    files.set('web/index.html', '<html></html>');
    expect(unusedExceptions(files)).toEqual(['web/index.html']);
  });

  test.concurrent('fails with file and line on a project with a raw colour', async () => {
    const root = await mkdtemp(join(tmpdir(), 'desk-colors-'));
    try {
      await mkdir(join(root, 'src'), { recursive: true });
      await mkdir(join(root, 'web/src'), { recursive: true });
      await mkdir(join(root, 'web/public'), { recursive: true });
      for (const file of ['web/index.html', ...Object.keys(RAW_COLOR_EXCEPTIONS)]) {
        await mkdir(join(root, file, '..'), { recursive: true });
        await writeFile(join(root, file), '#0b7285\n');
      }
      const run = () => spawnSync('bun', [SCRIPT, root], { encoding: 'utf8' });

      const clean = run();
      await writeFile(join(root, 'web/src/a.tsx'), "export const a = 1;\nexport const b = 'text-white';\n");
      const failed = run();

      expect([clean.status, clean.stdout]).toEqual([0, 'colour check passed\n']);
      expect([failed.status, failed.stdout]).toEqual([1, 'web/src/a.tsx:2: a palette class: text-white\n']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
