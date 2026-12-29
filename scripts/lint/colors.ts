import { readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';

export type ColorViolation = { file: string; line: number; message: string };

export const TOKEN_FOLDER = 'web/src/theme/';

export const RAW_COLOR_EXCEPTIONS: Readonly<Record<string, string>> = {
  'src/http/routes/oauth.ts':
    'the server renders this sign-in page without the web bundle; a test holds its values to the neutral tokens',
  'web/index.html':
    'theme-color and the page without script cannot read a token; tests hold the values to the panel tokens',
  'web/public/favicon.svg': 'a file of its own that no style sheet reaches',
  'web/src/workflow-model.ts':
    'the colours a workflow status can be stored with; they are data and are shown through readableMark',
  'src/database/seed.ts': 'the colours of the seeded workflow statuses, the same data as above',
  'src/domain/installation.ts': 'the stored default accent; a test holds it to the default of the web theme',
};

const PROPERTIES = [
  'bg',
  'text',
  'border(?:-[trblxy])?',
  'ring(?:-offset)?',
  'fill',
  'stroke',
  'outline',
  'decoration',
  'divide',
  'placeholder',
  'caret',
  'accent',
  'from',
  'via',
  'to',
  'shadow',
].join('|');

const PALETTE = [
  'white',
  'black',
  'slate',
  'gray',
  'zinc',
  'neutral',
  'stone',
  'red',
  'orange',
  'amber',
  'yellow',
  'lime',
  'green',
  'emerald',
  'teal',
  'cyan',
  'sky',
  'blue',
  'indigo',
  'violet',
  'purple',
  'fuchsia',
  'pink',
  'rose',
].join('|');

const OLD_NAMES = [
  'background',
  'foreground',
  'card',
  'popover',
  'panel',
  'primary',
  'secondary',
  'muted',
  'destructive',
  'mint',
  'input',
  'ring',
  'focus-ring',
].join('|');

const CLASS_END = String.raw`(?![\w-])`;
const CLASS_START = String.raw`(?<![\w-])`;

const RAW_COLOR: readonly (readonly [RegExp, string])[] = [
  [/(?<![\w&/])#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![\w-])/g, 'a raw colour'],
  [/(?<![\w-])(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color-mix)\(|(?<![\w-])light-dark\((?!\s*var\()/g, 'a raw colour'],
  [
    /(?<![\w-])(?:color|background|backgroundColor|borderColor|fill|stroke)\s*[:=]\s*["'{]*(?:white|black|red|green|blue|yellow|orange|purple|gr[ae]y)\b/g,
    'a named colour',
  ],
];

const RULES: readonly (readonly [RegExp, string])[] = [
  [
    new RegExp(`${CLASS_START}(?:${PROPERTIES})-(?:${PALETTE})(?:-\\d{2,3})?(?:/\\d+)?${CLASS_END}`, 'g'),
    'a palette class',
  ],
  [
    new RegExp(
      `${CLASS_START}(?:${PROPERTIES})-(?:${OLD_NAMES})(?:-foreground|-tint|-text)?(?:/\\d+)?${CLASS_END}`,
      'g',
    ),
    'an old token name',
  ],
  [
    new RegExp(`${CLASS_START}(?:bg|text|border|ring)-accent(?:-foreground)?(?:/\\d+)?${CLASS_END}`, 'g'),
    'an old token name',
  ],
  [
    new RegExp(`var\\(--(?:(?:${OLD_NAMES}|border)(?:-foreground|-tint|-text)?|accent(?:-foreground)?)\\)`, 'g'),
    'an old token name',
  ],
  [
    new RegExp(
      `${CLASS_START}(?:rounded(?:-[trbl]{1,2})?-(?:sm|md|lg|xl|2xl|3xl)|text-(?:3xl|4xl|5xl|6xl)|shadow-(?:xs|sm|md|lg|xl|2xl)|tracking-(?:tight|tighter|wide|wider|widest))${CLASS_END}`,
      'g',
    ),
    'a size that is not on the scale',
  ],
];

export function findColorViolations(file: string, content: string): ColorViolation[] {
  if (file.startsWith(TOKEN_FOLDER)) return [];
  const rules = file in RAW_COLOR_EXCEPTIONS ? RULES : [...RAW_COLOR, ...RULES];
  return content.split('\n').flatMap((text, index) =>
    rules.flatMap(([pattern, what]) =>
      [...text.matchAll(pattern)].map((match) => ({
        file,
        line: index + 1,
        message: `${what}: ${match[0]}`,
      })),
    ),
  );
}

export function unusedExceptions(files: ReadonlyMap<string, string>): string[] {
  return Object.keys(RAW_COLOR_EXCEPTIONS).filter((file) => {
    const content = files.get(file);
    return content === undefined || RAW_COLOR.every(([pattern]) => content.search(pattern) === -1);
  });
}

function sources(root: string): Map<string, string> {
  const files = ['src', 'web/src', 'web/public', 'web/index.html'].flatMap((entry) => {
    if (entry.endsWith('.html')) return [entry];
    return readdirSync(join(root, entry), { recursive: true, encoding: 'utf8' })
      .map((file) => `${entry}/${file.split(sep).join('/')}`)
      .filter((file) => /\.(?:[cm]?[jt]sx?|css|html|svg)$/.test(file));
  });
  return new Map(files.map((file) => [file, readFileSync(join(root, file), 'utf8')]));
}

if (import.meta.main) {
  const files = sources(process.argv[2] ?? '.');
  const violations = [...files].flatMap(([file, content]) => findColorViolations(file, content));
  for (const { file, line, message } of violations) process.stdout.write(`${file}:${line}: ${message}\n`);
  const unused = unusedExceptions(files);
  for (const file of unused) process.stdout.write(`${file}: listed as an exception but holds no raw colour\n`);
  if (violations.length + unused.length > 0) {
    process.stderr.write(`colour check failed: ${violations.length + unused.length} violations\n`);
    process.exit(1);
  }
  process.stdout.write('colour check passed\n');
}
