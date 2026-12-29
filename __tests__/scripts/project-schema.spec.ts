import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { DOCS_FILE, fileFields, projectJsonSchema, SCHEMA_FILE, withTables } from '@scripts/project-schema.ts';
import { exampleFile, withFileDesk } from '@tests/fixtures/project-file.ts';
import { describe, test } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';

const read = (path: string): string => readFileSync(join(import.meta.dirname, '../..', path), 'utf8');

type Shape = { properties?: Record<string, Shape> | null | undefined; items?: Shape | null | undefined };

const ShapeSchema: z.ZodType<Shape> = z.lazy(() =>
  z.object({
    properties: z.record(z.string(), ShapeSchema).nullish(),
    items: ShapeSchema.nullish(),
  }),
);

function unknownKeys(value: unknown, shape: Shape, path: string): string[] {
  if (Array.isArray(value)) return value.flatMap((item) => unknownKeys(item, shape.items ?? {}, `${path}[]`));
  if (value === null || typeof value !== 'object' || shape.properties == null) return [];
  const { properties } = shape;
  return Object.entries(value).flatMap(([key, item]) => {
    const child = properties[key];
    return child === undefined ? [`${path}.${key}`] : unknownKeys(item, child, `${path}.${key}`);
  });
}

function sectionOf(document: string, heading: string): string {
  const start = document.indexOf(heading);
  const rest = document.slice(start + heading.length);
  return start === -1 ? '' : rest.slice(0, rest.search(/\n##/));
}

describe('docs/project-file.md and the JSON schema', () => {
  test.concurrent('the schema file is the one the code makes', ({ expect }) => {
    expect(read(SCHEMA_FILE)).toBe(projectJsonSchema(SOURCE_KINDS));
  });

  test.concurrent('the field tables are the ones the code makes', ({ expect }) => {
    const document = read(DOCS_FILE);
    expect(document).toBe(withTables(document));
    for (const { path } of fileFields()) expect(document).toContain(`| \`${path}\` |`);
  });

  test.concurrent('every field says what it is, its default, its limit and an example', ({ expect }) => {
    for (const { path, schema } of fileFields()) {
      expect({ path, description: schema.description }).toEqual({ path, description: expect.any(String) });
      expect({ path, fallback: schema['x-default'] }).toEqual({ path, fallback: expect.any(String) });
      expect({ path, limit: schema['x-limit'] }).toEqual({ path, limit: expect.any(String) });
      expect({ path, examples: schema.examples }).toEqual({ path, examples: [expect.anything()] });
    }
  });

  test.concurrent('every settings field of every kind has a row, and no row is left over', ({ expect }) => {
    const document = read(DOCS_FILE);
    for (const kind of SOURCE_KINDS) {
      const section = sectionOf(document, `### \`${kind.kind}\`:`);
      const rows = [...section.matchAll(/^\| `([^`]+)` \|/gm)].map((row) => row[1]);
      expect({ kind: kind.kind, rows: rows.sort() }).toEqual({
        kind: kind.kind,
        rows: kind.fields.map((field) => field.name).sort(),
      });
    }
  });

  test.concurrent.for(['minimal.yaml', 'full.yaml', 'dev.yaml', 'monorepo-shop.yaml', 'monorepo-kiosk.yaml'])(
    'the JSON schema knows every key of %s',
    (name, { expect }) => {
      const shape = ShapeSchema.parse(JSON.parse(read(SCHEMA_FILE)));
      const value: unknown = parse(exampleFile(name));
      const source = shape.properties?.sources?.items ?? {};
      const withoutSettings = unknownKeys(value, shape, '').filter((path) => !path.includes('.settings.'));
      expect(withoutSettings).toEqual([]);
      expect(Object.keys(source.properties ?? {})).toContain('settings');
    },
  );

  test.concurrent('the files the document shows can be applied', async ({ expect }) => {
    const shown = [...read(DOCS_FILE).matchAll(/```yaml\n([\s\S]*?)```/g)].map((block) => block[1] ?? '');
    expect(shown.length).toBeGreaterThan(0);
    await withFileDesk(async (desk) => {
      for (const text of shown) expect((await desk.apply(text, { dryRun: true })).status).toBe('planned');
    });
  });
});
