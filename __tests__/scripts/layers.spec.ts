import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findLayerViolations } from '@scripts/lint/layers.ts';
import { describe, expect, test } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../scripts/lint/layers.ts', import.meta.url));

const messages = (file: string, content: string): string[] =>
  findLayerViolations(file, content).map((violation) => `${violation.line}: ${violation.message}`);

const importing = (specifier: string): string => `import { a } from '${specifier}';`;

const ADAPTERS = ['http', 'mcp', 'scan', 'agent', 'github'];

describe('layer check', () => {
  test.concurrent.each(ADAPTERS)('%s imports domain, resources, utilities, database and itself', (layer) => {
    const own = `@desk/${layer}/other.ts`;
    for (const target of ['@desk/domain/a.ts', '@desk/resources/a.ts', '@desk/utilities/a.ts', '@desk/database/a.ts']) {
      expect(messages(`src/${layer}/x.ts`, importing(target)), target).toEqual([]);
    }
    expect(messages(`src/${layer}/x.ts`, importing(own))).toEqual([]);
  });

  test.concurrent.each(ADAPTERS)('%s imports no other adapter, no config and no entry point', (layer) => {
    const others = ADAPTERS.filter((other) => other !== layer).map((other) => `@desk/${other}/a.ts`);
    for (const target of [...others, '@desk/config.ts', '@desk/main.ts']) {
      expect(messages(`src/${layer}/x.ts`, importing(target)), target).toHaveLength(1);
    }
  });

  test.concurrent.each([
    ['src/domain/x.ts', '@desk/utilities/date.ts'],
    ['src/domain/x.ts', '@desk/database/schema.ts'],
    ['src/resources/x.ts', '@desk/config.ts'],
    ['src/resources/x.ts', '@desk/database/schema.ts'],
    ['src/database/schemas/x.ts', './projects.ts'],
    ['src/main.ts', '@desk/http/app.ts'],
    ['src/web-main.ts', '@desk/web-config.ts'],
    ['src/collector-config.ts', '@desk/config.ts'],
    ['web/src/routes/x.tsx', '@web/format.ts'],
    ['web/src/x.ts', 'react'],
  ])('%s may import %s', (file, specifier) => {
    expect(messages(file, importing(specifier))).toEqual([]);
  });

  test.concurrent.each([
    ['src/domain/x.ts', '@desk/http/app.ts', 'domain may not import http'],
    ['src/domain/x.ts', '@desk/resources/a.ts', 'domain may not import resources'],
    ['src/resources/x.ts', '@desk/domain/a.ts', 'resources may not import domain'],
    ['src/database/x.ts', '@desk/utilities/date.ts', 'database may not import utilities'],
    ['src/utilities/x.ts', '@desk/database/schema.ts', 'utilities may not import database'],
    ['src/config.ts', '@desk/domain/a.ts', 'config may not import domain'],
    ['src/domain/x.ts', '../http/app.ts', 'domain may not import http'],
    ['src/domain/x.ts', '@web/api.ts', 'domain may not import web'],
    ['web/src/x.ts', '@desk/database/schemas/projects.ts', 'web may not import database'],
    ['web/src/x.ts', '../../src/config.ts', 'web may not import config'],
    ['web/__tests__/x.tsx', '@desk/main.ts', 'web may not import main'],
    ['src/http/x.ts', '@desk/later/a.ts', 'http may not import a file of no layer'],
  ])('%s may not import %s', (file, specifier, refusal) => {
    expect(messages(file, importing(specifier))).toEqual([`1: ${refusal} (${specifier})`]);
  });

  test.concurrent.each([
    "import type { A } from '@desk/http/app.ts';",
    "import {\n  a,\n  b,\n} from '@desk/http/app.ts';",
    "import '@desk/http/app.ts';",
    "export { a } from '@desk/http/app.ts';",
    "export type { A } from '@desk/http/app.ts';",
    "const a = await import('@desk/http/app.ts');",
  ])('reads %j as an import', (statement) => {
    expect(findLayerViolations('src/domain/x.ts', `\n${statement}`)).toMatchObject([
      { line: 2, message: 'domain may not import http (@desk/http/app.ts)' },
    ]);
  });

  test.concurrent('a source file of no layer is reported', () => {
    expect(messages('src/later/x.ts', 'export const a = 1;')).toEqual(['1: belongs to no layer']);
  });

  test.concurrent('fails with file and line on a project that breaks a layer', async () => {
    const root = await mkdtemp(join(tmpdir(), 'desk-layers-'));
    try {
      await mkdir(join(root, 'src/domain'), { recursive: true });
      await mkdir(join(root, 'web/src'), { recursive: true });
      await writeFile(join(root, 'web/src/a.tsx'), 'export const a = 1;\n');
      const run = () => spawnSync('bun', [SCRIPT, root], { encoding: 'utf8' });

      const clean = run();
      await writeFile(join(root, 'src/domain/a.ts'), `export const a = 1;\n${importing('@desk/mcp/server.ts')}\n`);
      const failed = run();

      expect([clean.status, clean.stdout]).toEqual([0, 'layer check passed\n']);
      expect([failed.status, failed.stdout]).toEqual([
        1,
        'src/domain/a.ts:2: domain may not import mcp (@desk/mcp/server.ts)\n',
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
