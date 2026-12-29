import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, sep } from 'node:path';

export type LayerViolation = { file: string; line: number; message: string };

const SERVER_LAYERS = [
  'http',
  'mcp',
  'scan',
  'agent',
  'github',
  'domain',
  'resources',
  'database',
  'utilities',
] as const;

type Layer = (typeof SERVER_LAYERS)[number] | 'main' | 'config' | 'web';

const ADAPTER_IMPORTS: readonly Layer[] = ['domain', 'resources', 'utilities', 'database'];

const ALLOWED: Record<Layer, readonly Layer[]> = {
  main: [...SERVER_LAYERS, 'config', 'web'],
  config: [],
  http: ADAPTER_IMPORTS,
  mcp: ADAPTER_IMPORTS,
  scan: ADAPTER_IMPORTS,
  agent: ADAPTER_IMPORTS,
  github: ADAPTER_IMPORTS,
  domain: ['utilities', 'database'],
  resources: ['utilities', 'config', 'database'],
  database: [],
  utilities: [],
  web: [],
};

const MAIN_MODULES: readonly string[] = [
  'src/main',
  'src/collector-main',
  'src/collector-config',
  'src/web-main',
  'src/web-config',
];

const ALIASES: readonly (readonly [alias: string, folder: string])[] = [
  ['@desk/', 'src/'],
  ['@web/', 'web/src/'],
];

const IMPORT =
  /\bimport(?:\s+type)?\s+(?:[^"';]+?\s+from\s+)?["']([^"']+)["']|\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s+from\s+["']([^"']+)["']|\bimport\s*\(\s*["'`]([^"'`$]+)["'`]/g;

function layerOf(path: string): Layer | null {
  if (path.startsWith('web/')) return 'web';
  const module = path.replace(/\.[cm]?tsx?$/, '');
  if (MAIN_MODULES.includes(module)) return 'main';
  if (module === 'src/config') return 'config';
  return SERVER_LAYERS.find((layer) => path.startsWith(`src/${layer}/`)) ?? null;
}

function targetOf(specifier: string, file: string): string | null {
  const alias = ALIASES.find(([prefix]) => specifier.startsWith(prefix));
  if (alias !== undefined) return `${alias[1]}${specifier.slice(alias[0].length)}`;
  return specifier.startsWith('.') ? posix.join(posix.dirname(file), specifier) : null;
}

export function findLayerViolations(file: string, content: string): LayerViolation[] {
  const from = layerOf(file);
  if (from === null) return [{ file, line: 1, message: 'belongs to no layer' }];
  return [...content.matchAll(IMPORT)].flatMap((match) => {
    const specifier = match[1] ?? match[2] ?? match[3] ?? '';
    const target = targetOf(specifier, file);
    if (target === null || !/^(?:src|web)\//.test(target)) return [];
    const to = layerOf(target);
    if (to === from || (to !== null && ALLOWED[from].includes(to))) return [];
    const line = content.slice(0, match.index).split('\n').length;
    return [{ file, line, message: `${from} may not import ${to ?? 'a file of no layer'} (${specifier})` }];
  });
}

function sourceFiles(root: string): string[] {
  return ['src', 'web'].flatMap((folder) =>
    readdirSync(join(root, folder), { recursive: true, encoding: 'utf8' })
      .map((file) => `${folder}/${file.split(sep).join('/')}`)
      .filter((file) => /\.[cm]?tsx?$/.test(file) && !/(?:^|\/)(?:node_modules|dist)\//.test(file)),
  );
}

if (import.meta.main) {
  const root = process.argv[2] ?? '.';
  const violations = sourceFiles(root).flatMap((file) =>
    findLayerViolations(file, readFileSync(join(root, file), 'utf8')),
  );
  for (const { file, line, message } of violations) process.stdout.write(`${file}:${line}: ${message}\n`);
  if (violations.length > 0) {
    process.stderr.write(`layer check failed: ${violations.length} violations\n`);
    process.exit(1);
  }
  process.stdout.write('layer check passed\n');
}
