import { join } from 'node:path';
import { projectFileJsonSchema } from '@desk/domain/project-file-schema.ts';
import type { SourceField, SourceKind } from '@desk/domain/source-kinds.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import type { z } from 'zod';

export const SCHEMA_FILE = 'docs/project-file.schema.json';
export const DOCS_FILE = 'docs/project-file.md';
export const TABLES_START = '<!-- fields:start -->';
export const TABLES_END = '<!-- fields:end -->';

type Schema = z.core.JSONSchema.BaseSchema;

type Settings = { type: ('object' | 'null')[]; additionalProperties: false; properties: Record<string, Schema> };

function settingSchema(field: SourceField): Schema {
  return {
    description: [field.label, field.hint].filter((part) => part !== undefined).join('. '),
    ...(field.placeholder === undefined ? {} : { examples: [field.placeholder] }),
    ...(field.choices === undefined ? {} : { enum: [...field.choices.map((choice) => choice.value), null] }),
  };
}

function settingsSchema(fields: readonly SourceField[]): Schema {
  const root: Settings = { type: ['object', 'null'], additionalProperties: false, properties: {} };
  const nested = new Map<string, Settings>();
  for (const field of fields) {
    const [first = '', second] = field.name.split('.');
    if (second === undefined) {
      root.properties[first] = settingSchema(field);
      continue;
    }
    const held: Settings = nested.get(first) ?? {
      type: ['object', 'null'],
      additionalProperties: false,
      properties: {},
    };
    held.properties[second] = settingSchema(field);
    nested.set(first, held);
    root.properties[first] = held;
  }
  return root;
}

export function projectJsonSchema(kinds: readonly SourceKind[]): string {
  const schema = projectFileJsonSchema((node) => {
    const properties = node.properties ?? {};
    if ('kind' in properties && 'settings' in properties) {
      const kind = properties.kind;
      if (typeof kind === 'object') kind.enum = kinds.map((candidate) => candidate.kind);
      node.allOf = kinds.map((candidate) => ({
        if: { required: ['kind'], properties: { kind: { const: candidate.kind } } },
        // biome-ignore lint/suspicious/noThenProperty: JSON Schema names this keyword
        then: { properties: { settings: settingsSchema(candidate.fields) } },
      }));
    }
    if ('message' in properties && 'reason' in properties) {
      node.oneOf = ['service', 'operation', 'message', 'environment'].map((field) => ({ required: [field] }));
    }
  });
  return `${JSON.stringify({ title: 'Project file', ...schema }, null, 2)}\n`;
}

function typeOf(schema: Schema): string {
  if (schema.anyOf !== undefined) {
    return schema.anyOf.flatMap((option) => (typeof option === 'object' ? [typeOf(option)] : [])).join(' or ');
  }
  if (schema.const !== undefined) return 'number';
  if (schema.enum !== undefined) return 'string';
  if (schema.type === 'array') {
    const items = typeof schema.items === 'object' && !Array.isArray(schema.items) ? schema.items : {};
    return `list of ${typeOf(items)}s`;
  }
  if (schema.type === 'object') return 'block';
  return [schema.type].flat().join(' or ');
}

function cell(value: unknown): string {
  return String(value).replaceAll('|', '\\|').replaceAll('\n', ' ');
}

type Row = { path: string; schema: Schema };

function childrenOf(schema: Schema, path: string): Row[] {
  if (schema.type === 'array') {
    const items = typeof schema.items === 'object' && !Array.isArray(schema.items) ? schema.items : {};
    return childrenOf(items, `${path}[]`);
  }
  return Object.entries(schema.properties ?? {}).flatMap(([key, child]) => {
    if (typeof child !== 'object') return [];
    const at = path === '' ? key : `${path}.${key}`;
    return [{ path: at, schema: child }, ...childrenOf(child, at)];
  });
}

export function fileFields(): Row[] {
  return childrenOf(projectFileJsonSchema(), '');
}

function example(schema: Schema): string {
  const [first] = Array.isArray(schema.examples) ? schema.examples : [];
  return `\`${cell(JSON.stringify(first))}\``;
}

function meta(schema: Schema, name: 'x-default' | 'x-limit'): string {
  return cell(schema[name] ?? '');
}

function table(rows: readonly Row[]): string[] {
  return [
    '| Field | What it is | Type | Default | Limit | Example |',
    '|---|---|---|---|---|---|',
    ...rows.map(
      ({ path, schema }) =>
        `| \`${path}\` | ${cell(schema.description ?? '')} | ${typeOf(schema)} | ${meta(schema, 'x-default')} | ${meta(schema, 'x-limit')} | ${example(schema)} |`,
    ),
  ];
}

const SECTIONS = [
  { title: 'The file', root: null },
  { title: '`project`', root: 'project' },
  { title: '`environments`', root: 'environments' },
  { title: '`sources`', root: 'sources' },
  { title: '`ignore`', root: 'ignore' },
] as const;

export function fieldTables(): string {
  const rows = fileFields();
  return SECTIONS.flatMap(({ title, root }) => {
    const own = rows.filter(({ path }) =>
      root === null ? !/[.[]/.test(path) : path.startsWith(`${root}.`) || path.startsWith(`${root}[]`),
    );
    return [`### ${title}`, '', ...table(own), ''];
  }).join('\n');
}

export function withTables(document: string): string {
  const start = document.indexOf(TABLES_START);
  const end = document.indexOf(TABLES_END);
  if (start === -1 || end === -1) throw new Error(`${DOCS_FILE} has no markers for the field tables`);
  return `${document.slice(0, start + TABLES_START.length)}\n\n${fieldTables()}\n${document.slice(end)}`;
}

if (import.meta.main) {
  const root = join(import.meta.dirname, '..');
  const docs = Bun.file(join(root, DOCS_FILE));
  await Bun.write(join(root, SCHEMA_FILE), projectJsonSchema(SOURCE_KINDS));
  await Bun.write(docs, withTables(await docs.text()));
}
