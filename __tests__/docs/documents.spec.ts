import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ATTACHMENT_MCP_TOOL_NAMES } from '@desk/mcp/attachment-tools.ts';
import { TELEMETRY_MCP_TOOL_NAMES } from '@desk/mcp/telemetry-tools.ts';
import { DESK_MCP_TOOL_NAMES } from '@desk/mcp/tools.ts';
import { WORK_MCP_TOOL_NAMES } from '@desk/mcp/work-tools.ts';
import { describe, test } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

function filesUnder(folder: string, endings: readonly string[]): string[] {
  return readdirSync(join(ROOT, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = `${folder}/${entry.name}`;
    if (entry.isDirectory()) return filesUnder(path, endings);
    return endings.some((ending) => entry.name.endsWith(ending)) ? [path] : [];
  });
}

const PLANNING = ['docs/roadmap.md', 'docs/design.md'];
const GUIDES = [
  'README.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'CODE_OF_CONDUCT.md',
  ...filesUnder('docs', ['.md']),
].filter((path) => !PLANNING.includes(path));
const LINKED = [...GUIDES, ...PLANNING, 'CLAUDE.md'];

const FENCE = /^ *```[^\n]*\n[\s\S]*?^ *```/gmu;

const prose = (document: string): string => read(document).replaceAll(FENCE, '');

function code(document: string): string[] {
  const inline = prose(document).match(/`[^`\n]+`/gu) ?? [];
  return [...(read(document).match(FENCE) ?? []), ...inline.map((span) => span.slice(1, -1))];
}

function anchors(path: string): Set<string> {
  const seen = new Map<string, number>();
  return new Set(
    [...prose(path).matchAll(/^#{1,6} +(.+)$/gmu)].map((found) => {
      const slug = (found[1] ?? '')
        .toLowerCase()
        .replaceAll(/[^\p{L}\p{N} _-]/gu, '')
        .replaceAll(' ', '-');
      const earlier = seen.get(slug) ?? 0;
      seen.set(slug, earlier + 1);
      return earlier === 0 ? slug : `${slug}-${earlier}`;
    }),
  );
}

function brokenLinks(document: string): string[] {
  return [...prose(document).matchAll(/\]\(([^)\s]+)\)/gu)].flatMap((found) => {
    const link = found[1] ?? '';
    if (/^(https?|mailto):/u.test(link)) return [];
    const [file = '', anchor] = link.split('#');
    const target = file === '' ? document : relative(ROOT, join(ROOT, dirname(document), file));
    if (!existsSync(join(ROOT, target))) return [`${document}: ${link} (no file)`];
    if (anchor === undefined || anchors(target).has(anchor)) return [];
    return [`${document}: ${link} (no heading)`];
  });
}

const FOLDERS = /^(src|web|docs|deploy|scripts|examples|__tests__)\/[\w./-]*$/u;
const MADE_WHILE_RUNNING = ['deploy/.env', 'deploy/collector.env', 'deploy/backups/'];

function missingFiles(document: string): string[] {
  return [...prose(document).matchAll(/`([^`\n]+)`/gu)]
    .map((found) => found[1] ?? '')
    .filter((name) => FOLDERS.test(name) && !MADE_WHILE_RUNNING.includes(name))
    .filter((name) => !existsSync(join(ROOT, name)))
    .map((name) => `${document}: ${name}`);
}

const Taskfile = z.object({ tasks: z.record(z.string(), z.unknown()) });

const EXAMPLE_ENV_FILES = [
  '.env.example',
  '.env.collector.example',
  'deploy/.env.example',
  'deploy/collector.env.example',
];
const SET_BY_THE_IMAGE_OR_THE_RUNTIME = ['DESK_MIGRATIONS_DIR', 'NODE_ENV'];

const exampleKeys = (): string[] =>
  EXAMPLE_ENV_FILES.flatMap((file) =>
    [...read(file).matchAll(/^(?:# )?([A-Z][A-Z0-9_]+)=/gmu)].map((found) => found[1] ?? ''),
  );

const CONFIG_FILES = ['src/config.ts', 'src/collector-config.ts', 'src/web-config.ts'];
const DEPLOY_READERS = [
  'deploy/compose.yml',
  'deploy/compose.own-proxy.yml',
  'deploy/compose.collector.yml',
  'deploy/setup.sh',
  'scripts/check-deployment.ts',
];

function keysTheProcessesRead(): string[] {
  const fields = CONFIG_FILES.flatMap((file) => [
    ...read(file).matchAll(/^ +([A-Z][A-Z0-9]*_[A-Z0-9_]+):/gmu),
    ...read(file).matchAll(/_KEY = '([A-Z][A-Z0-9_]+)'/gu),
  ]);
  const direct = filesUnder('src', ['.ts']).flatMap((file) => [
    ...read(file).matchAll(/\benv(?:\.|\[')([A-Z][A-Z0-9]*_[A-Z0-9_]+)/gu),
  ]);
  return [...new Set([...fields, ...direct].map((found) => found[1] ?? ''))].filter(
    (key) => !SET_BY_THE_IMAGE_OR_THE_RUNTIME.includes(key),
  );
}

const flat = (text: string): string => text.replaceAll(/\s+/gu, ' ');

const uiText = (): string =>
  flat(
    [...filesUnder('web/src', ['.ts', '.tsx']), ...filesUnder('src/scan/adapters', ['.ts']), 'src/database/seed.ts']
      .map(read)
      .join('\n'),
  );

describe('the documents', () => {
  test.concurrent('every link and anchor between them leads somewhere', ({ expect }) => {
    expect(LINKED.flatMap(brokenLinks)).toEqual([]);
  });

  test.concurrent('every file they name exists', ({ expect }) => {
    expect([...GUIDES, 'CLAUDE.md'].flatMap(missingFiles)).toEqual([]);
  });

  test.concurrent('every guide is listed in the README', ({ expect }) => {
    const readme = read('README.md');
    const unlisted = [...GUIDES, ...PLANNING].filter(
      (path) => path !== 'README.md' && !readme.includes(`(${path})`) && !readme.includes(`(${path}#`),
    );
    expect(unlisted).toEqual([]);
  });

  test.concurrent('every task they name is in the Taskfile', ({ expect }) => {
    const tasks = Object.keys(Taskfile.parse(parse(read('Taskfile.yml'))).tasks);
    const unknown = [...GUIDES, 'CLAUDE.md'].flatMap((document) =>
      code(document)
        .flatMap((span) => [...span.matchAll(/(?:^|[\s(])task +([a-z][a-z0-9:-]*)/gmu)])
        .map((found) => found[1] ?? '')
        .filter((name) => !tasks.includes(name))
        .map((name) => `${document}: task ${name}`),
    );
    expect(unknown).toEqual([]);
  });

  test.concurrent('every key of the example settings is read somewhere', ({ expect }) => {
    const readers = [...filesUnder('src', ['.ts']), ...DEPLOY_READERS].map(read).join('\n');
    expect(exampleKeys().filter((key) => !new RegExp(`\\b${key}\\b`, 'u').test(readers))).toEqual([]);
  });

  test.concurrent('every setting a process reads is in an example file', ({ expect }) => {
    const listed = exampleKeys();
    const keys = keysTheProcessesRead();
    expect(keys.length).toBeGreaterThan(30);
    expect(keys.filter((key) => !listed.includes(key))).toEqual([]);
  });

  test.concurrent('every MCP tool is in the MCP guide', ({ expect }) => {
    const guide = read('docs/mcp.md');
    const tools = [
      ...DESK_MCP_TOOL_NAMES,
      ...WORK_MCP_TOOL_NAMES,
      ...ATTACHMENT_MCP_TOOL_NAMES,
      ...TELEMETRY_MCP_TOOL_NAMES,
    ];
    expect(tools.filter((tool) => !guide.includes(`\`${tool}\``))).toEqual([]);
  });

  test.concurrent('every word in bold is a word of the web UI', ({ expect }) => {
    const ui = uiText();
    const invented = GUIDES.flatMap((document) =>
      [...prose(document).matchAll(/\*\*([^*]+)\*\*/gu)]
        .map((found) => flat(found[1] ?? ''))
        .filter((words) => !ui.includes(words))
        .map((words) => `${document}: ${words}`),
    );
    expect(invented).toEqual([]);
  });

  test.concurrent('no picture of a guide is larger than 200 KB', ({ expect }) => {
    const large = filesUnder('docs/images', ['.png']).filter((path) => statSync(join(ROOT, path)).size > 200_000);
    expect(large).toEqual([]);
  });
});
