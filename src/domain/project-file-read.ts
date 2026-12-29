import { ErrorSourceFields, ErrorSourceInputSchema } from '@desk/domain/error-sources.ts';
import { IGNORE_RULE_LIMITS, IgnoreRuleInputSchema, ignorePatternInput } from '@desk/domain/ignore-rules.ts';
import {
  ENVIRONMENT_MESSAGES,
  IGNORE_MESSAGES,
  nearest,
  projectMessage,
  SECRET_TEXT,
  SOURCE_FIELD_MESSAGES,
  settingsMessage,
} from '@desk/domain/project-file-messages.ts';
import {
  EnvironmentEntrySchema,
  type FileEnvironment,
  type FileIgnoreRule,
  type FileProjectSection,
  type FileSource,
  IGNORE_FIELDS,
  IgnoreEntrySchema,
  MAX_PROJECT_FILE_BYTES,
  PROJECT_FILE_DEFAULTS,
  PROJECT_FILE_VERSION,
  ProjectFileSchema,
  projectFileJsonSchema,
  repoInputOf,
  SourceEntrySchema,
} from '@desk/domain/project-file-schema.ts';
import { normalizeProject, PROJECT_KEY_PATTERN, type ProjectChanges } from '@desk/domain/projects.ts';
import { environmentProblems, type ReleaseEnvironmentRefusal } from '@desk/domain/release-environments.ts';
import {
  environmentNameInput,
  environmentRepoInput,
  MAX_ENVIRONMENTS_PER_PROJECT,
  versionFieldInput,
  versionUrlInput,
} from '@desk/domain/release-environments-input.ts';
import { openSource, type SourceKind } from '@desk/domain/source-kinds.ts';
import type { RedactUtility } from '@desk/utilities/redact.ts';
import { type DocumentPath, readYaml } from '@desk/utilities/yaml-document.ts';
import type { z } from 'zod';

export type FileProblem = { path: string; line: number | null; message: string };

export type FileEntry<T> = { at: number; value: T };

export type CleanFile = {
  project: FileProjectSection;
  environments: FileEntry<FileEnvironment>[] | null;
  brokenEnvironments: FileEntry<FileEnvironment>[];
  sources: FileEntry<FileSource>[] | null;
  ignore: FileEntry<FileIgnoreRule>[] | null;
};

export type Locate = (path: DocumentPath, message: string) => FileProblem;

export type ReadProjectFile =
  | { status: 'unreadable'; problems: FileProblem[] }
  | { status: 'read'; file: CleanFile; problems: FileProblem[]; locate: Locate };

export type ReadFileDeps = {
  sourceKinds: readonly SourceKind[];
  redact: Pick<RedactUtility, 'secretGate'>;
};

type Report = (path: DocumentPath, message: string) => void;

const TYPE_NAMES: Record<string, string> = {
  string: 'text',
  number: 'a number',
  boolean: 'true or false',
  array: 'a list',
  object: 'a mapping (key: value)',
  record: 'a mapping (key: value)',
};

const SHAPE = projectFileJsonSchema();

export function pathText(path: DocumentPath): string {
  return path.reduce<string>((text, part) => {
    if (typeof part === 'number') return `${text}[${part}]`;
    return text === '' ? part : `${text}.${part}`;
  }, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function keysAt(path: DocumentPath): string[] {
  let node: unknown = SHAPE;
  for (const part of path) {
    if (!isRecord(node)) return [];
    const { items, properties } = node;
    if (typeof part === 'number') node = items;
    else node = isRecord(properties) ? properties[part] : undefined;
  }
  return isRecord(node) && isRecord(node.properties) ? Object.keys(node.properties) : [];
}

function valueAt(value: unknown, path: DocumentPath): unknown {
  return path.reduce<unknown>((node, part) => {
    if (Array.isArray(node)) return node[Number(part)];
    return isRecord(node) ? node[String(part)] : undefined;
  }, value);
}

function removeAt(value: unknown, path: DocumentPath): void {
  const holder = valueAt(value, path.slice(0, -1));
  const last = path.at(-1);
  if (isRecord(holder) && last !== undefined) delete holder[String(last)];
  if (Array.isArray(holder) && typeof last === 'number') holder[last] = null;
}

function typeOf(value: unknown): string {
  if (value === null) return 'nothing';
  if (Array.isArray(value)) return 'a list';
  return TYPE_NAMES[typeof value] ?? typeof value;
}

function emptyList(found: unknown): string {
  return `expected a list, got ${typeOf(found)}; write [] for an empty one`;
}

function unknownKey(path: DocumentPath, key: string): string {
  const known = keysAt(path);
  const meant = nearest(key, known);
  return meant === null
    ? `unknown key \`${key}\`; the keys here are ${known.join(', ')}`
    : `unknown key \`${key}\`: did you mean \`${meant}\`?`;
}

function shapeMessage(issue: z.core.$ZodIssue, found: unknown): string {
  if (found === undefined) return 'is missing';
  if (issue.code === 'invalid_union' && issue.path[0] === 'repositories') {
    return 'write owner/name, or { name: owner/name, issues: all, labelled or off }';
  }
  if (issue.code === 'invalid_type') {
    const quote = issue.expected === 'string' && typeof found !== 'object' ? '; put it in quotes' : '';
    return `expected ${TYPE_NAMES[issue.expected] ?? issue.expected}, got ${typeOf(found)}${quote}`;
  }
  if (issue.code === 'invalid_value') return `expected one of ${issue.values.map(String).join(', ')}`;
  return 'the desk does not accept this value';
}

function parsed<T>(schema: z.ZodType<T>, raw: unknown, at: DocumentPath, report: Report): T | null {
  const first = schema.safeParse(raw);
  if (first.success) return first.data;
  const cleaned: unknown = structuredClone(raw);
  let usable = true;
  for (const issue of first.error.issues) {
    const path = issue.path.map((part) => (typeof part === 'number' ? part : String(part)));
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) {
        report([...at, ...path, key], unknownKey([...at, ...path], key));
        removeAt(cleaned, [...path, key]);
      }
      continue;
    }
    report([...at, ...path], shapeMessage(issue, valueAt(raw, path)));
    if (path.length === 0) usable = false;
    else removeAt(cleaned, path);
  }
  if (!usable) return null;
  const second = schema.safeParse(cleaned);
  return second.success ? second.data : null;
}

function reportEmptyList(value: unknown, path: DocumentPath, report: Report): void {
  if (value === null) report(path, emptyList(value));
}

function reportEmptyLists(top: Record<string, unknown>, report: Report): void {
  const { project, sources } = top;
  if (isRecord(project)) {
    for (const key of ['repositories', 'areaLabels', 'issueLabels'])
      reportEmptyList(project[key], ['project', key], report);
  }
  if (!Array.isArray(sources)) return;
  sources.forEach((source: unknown, at) => {
    if (isRecord(source)) reportEmptyList(source.services, ['sources', at, 'services'], report);
  });
}

function entries<T>(
  schema: z.ZodType<T>,
  raw: unknown,
  name: string,
  limit: number,
  report: Report,
): FileEntry<T>[] | null {
  if (raw === undefined) return null;
  if (!Array.isArray(raw)) {
    report([name], emptyList(raw));
    return null;
  }
  if (raw.length > limit) report([name], `has ${raw.length} entries; at most ${limit}`);
  return raw.slice(0, limit).flatMap((item: unknown, at) => {
    const value = parsed(schema, item, [name, at], report);
    return value === null ? [] : [{ at, value }];
  });
}

function withoutSecrets(deps: ReadFileDeps, value: unknown, path: DocumentPath, report: Report): unknown {
  if (typeof value === 'string') {
    const verdict = deps.redact.secretGate(value);
    if (verdict.ok || verdict.rule !== 'secret') return value;
    report(path, SECRET_TEXT);
    return undefined;
  }
  if (Array.isArray(value)) return value.map((item, i) => withoutSecrets(deps, item, [...path, i], report) ?? null);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) => {
      const kept = withoutSecrets(deps, item, [...path, key], report);
      return kept === undefined ? [] : [[key, kept]];
    }),
  );
}

const PROJECT_FIELDS = [
  ['name', 'name'],
  ['description', 'description'],
  ['workRules', 'workRules'],
  ['repositories', 'repos'],
  ['areaLabels', 'areaLabels'],
  ['issueLabels', 'issueLabels'],
] as const;

function checkProject(project: FileProjectSection, report: Report): FileProjectSection {
  const cleaned: FileProjectSection = { ...project };
  const refuse = (path: DocumentPath, changes: ProjectChanges): boolean => {
    const [problem] = normalizeProject(changes).problems;
    if (problem === undefined) return false;
    report(['project', ...path], projectMessage(problem));
    return true;
  };
  if (!PROJECT_KEY_PATTERN.test(project.key))
    report(['project', 'key'], projectMessage({ field: 'key', code: 'invalid' }));
  for (const [name, domain] of PROJECT_FIELDS) {
    const value = name === 'repositories' ? project.repositories?.map(repoInputOf) : project[name];
    if (value === undefined) continue;
    let bad = false;
    if (Array.isArray(value)) {
      value.forEach((item, i) => {
        bad = refuse([name, i], { [domain]: [item] }) || bad;
      });
      if (!bad) bad = refuse([name], { [domain]: value });
    } else bad = refuse([name], { [domain]: value });
    if (bad) delete cleaned[name];
  }
  const cap = project.agent?.dailyLimitUsd;
  if (cap !== undefined && refuse(['agent', 'dailyLimitUsd'], { agentDailyUsdCap: cap })) cleaned.agent = undefined;
  return cleaned;
}

function under(path: string, entry: string): boolean {
  return path === entry || path.startsWith(`${entry}.`);
}

export function minutesToMs(minutes: number): number {
  return Math.round(minutes * 60_000);
}

const STATIC_ENVIRONMENT_PROBLEMS: Partial<Record<ReleaseEnvironmentRefusal, DocumentPath>> = {
  invalid_key: ['key'],
  duplicate_key: ['key'],
  invalid_url: ['version', 'url'],
  invalid_repo: ['repository'],
  invalid_grace: ['version', 'graceMinutes'],
  invalid_interval: ['version', 'everyMinutes'],
};

function checkEnvironments(list: readonly FileEntry<FileEnvironment>[], report: Report): void {
  const inputs = list.map(({ value }) => ({
    key: value.key,
    name: value.name ?? value.key,
    versionUrl: value.version?.url ?? null,
    versionField: value.version?.field ?? PROJECT_FILE_DEFAULTS.versionField,
    repo: value.repository ?? '',
    isClosing: false,
    statusKey: null,
    graceMs: minutesToMs(value.version?.graceMinutes ?? PROJECT_FILE_DEFAULTS.graceMinutes),
    pollIntervalMs: minutesToMs(value.version?.everyMinutes ?? PROJECT_FILE_DEFAULTS.everyMinutes),
    enabled: false,
  }));
  for (const problem of environmentProblems(inputs)) {
    const field = STATIC_ENVIRONMENT_PROBLEMS[problem.reason];
    const entry = list[problem.index];
    if (field !== undefined && entry !== undefined) {
      report(['environments', entry.at, ...field], ENVIRONMENT_MESSAGES[problem.reason]);
    }
  }
  for (const { at, value } of list) {
    const checks = [
      [['name'], environmentNameInput, value.name, 'Every environment needs a name of at most 64 characters.'],
      [['repository'], environmentRepoInput, value.repository, ENVIRONMENT_MESSAGES.invalid_repo],
      [['version', 'url'], versionUrlInput, value.version?.url ?? undefined, ENVIRONMENT_MESSAGES.invalid_url],
      [['version', 'field'], versionFieldInput, value.version?.field, 'A version field has 1 to 64 characters.'],
    ] as const;
    for (const [path, schema, given, message] of checks) {
      if (given !== undefined && !schema.safeParse(given).success) report(['environments', at, ...path], message);
    }
  }
}

function checkSettings(deps: ReadFileDeps, at: number, source: FileSource, report: Report): void {
  const kind = deps.sourceKinds.find((candidate) => candidate.kind === source.kind);
  const { settings } = source;
  if (kind === undefined || settings === undefined) return;
  const present = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== null));
  const opened = openSource(deps.sourceKinds, { kind: kind.kind, settings: present });
  if (opened.status === 'ok') return;
  for (const issue of opened.issues) {
    const path = issue.path.slice(1);
    const written = issue.code === 'unrecognized_keys' || valueAt(present, path) !== undefined;
    if (written) report(['sources', at, ...issue.path], settingsMessage(kind, issue));
  }
}

function checkSources(deps: ReadFileDeps, list: readonly FileEntry<FileSource>[], report: Report): void {
  const seen = new Set<string>();
  const kinds = deps.sourceKinds.map((kind) => kind.kind);
  for (const { at, value } of list) {
    if (!ErrorSourceInputSchema.shape.key.safeParse(value.key).success) {
      report(['sources', at, 'key'], SOURCE_FIELD_MESSAGES.get('key') ?? '');
    }
    if (seen.has(value.key)) report(['sources', at, 'key'], `the source ${value.key} is listed twice`);
    seen.add(value.key);
    const checks = [
      ['name', ErrorSourceFields.displayName, value.name],
      ['environment', ErrorSourceFields.environment, value.environment],
      ['services', ErrorSourceFields.services, value.services],
    ] as const;
    for (const [name, schema, given] of checks) {
      if (given !== undefined && !schema.safeParse(given).success) {
        report(['sources', at, name], SOURCE_FIELD_MESSAGES.get(name) ?? '');
      }
    }
    if (value.kind !== undefined && !kinds.includes(value.kind)) {
      const meant = nearest(value.kind, kinds);
      const hint = meant === null ? `the kinds are ${kinds.join(', ')}` : `did you mean \`${meant}\`?`;
      report(['sources', at, 'kind'], `unknown kind \`${value.kind}\`: ${hint}`);
    }
    checkSettings(deps, at, value, report);
  }
}

export function ignoreMatchOf(rule: FileIgnoreRule): { field: (typeof IGNORE_FIELDS)[number]; pattern: string } | null {
  const given = IGNORE_FIELDS.flatMap((field) => {
    const pattern = rule[field];
    return pattern === undefined ? [] : [{ field, pattern }];
  });
  const [only] = given;
  return given.length === 1 && only !== undefined ? only : null;
}

function patternMessage(pattern: string): string | null {
  const checked = ignorePatternInput.safeParse(pattern);
  if (checked.success) return null;
  const [issue] = checked.error.issues;
  if (issue?.code === 'custom') return IGNORE_MESSAGES.everything;
  return issue?.code === 'too_big' ? IGNORE_MESSAGES.tooLong : IGNORE_MESSAGES.emptyPattern;
}

function checkIgnore(list: readonly FileEntry<FileIgnoreRule>[], report: Report): void {
  for (const { at, value } of list) {
    const match = ignoreMatchOf(value);
    if (match === null) {
      report(['ignore', at], IGNORE_MESSAGES.oneField);
      continue;
    }
    const problem = patternMessage(match.pattern);
    if (problem !== null) report(['ignore', at, match.field], problem);
    if (value.reason !== undefined && !IgnoreRuleInputSchema.shape.reason.safeParse(value.reason).success) {
      report(['ignore', at, 'reason'], IGNORE_MESSAGES.reason);
    }
  }
}

export function readProjectFile(deps: ReadFileDeps, text: string): ReadProjectFile {
  const read = readYaml(text, MAX_PROJECT_FILE_BYTES);
  if (read.status === 'invalid') {
    return {
      status: 'unreadable',
      problems: read.problems.map((problem) => ({ path: '', ...problem })),
    };
  }
  const { value, lineOf } = read.parsed;
  const locate: Locate = (path, message) => ({ path: pathText(path), line: lineOf(path), message });
  const problems: FileProblem[] = [];
  const report: Report = (path, message) => {
    problems.push(locate(path, message));
  };
  if (!isRecord(value)) {
    report([], 'the file must be a mapping with version and project at the top');
    return { status: 'unreadable', problems };
  }
  const safe = withoutSecrets(deps, value, [], report);
  const top = isRecord(safe) ? safe : {};
  for (const key of Object.keys(top)) {
    if (!keysAt([]).includes(key)) report([key], unknownKey([], key));
  }
  if (value.version === undefined) report(['version'], `is missing; write version: ${PROJECT_FILE_VERSION}`);
  else if (value.version !== PROJECT_FILE_VERSION) {
    const quoted = value.version === String(PROJECT_FILE_VERSION);
    const fix = `write version: ${PROJECT_FILE_VERSION}${quoted ? ' without quotes' : ''}`;
    report(['version'], `this desk reads version ${PROJECT_FILE_VERSION}; ${fix}`);
  }
  const project =
    top.project === undefined ? null : parsed(ProjectFileSchema.shape.project, top.project, ['project'], report);
  if (top.project === undefined) report(['project'], 'is missing');
  reportEmptyLists(top, report);
  const environments = entries(
    EnvironmentEntrySchema,
    top.environments,
    'environments',
    MAX_ENVIRONMENTS_PER_PROJECT,
    report,
  );
  const sources = entries(SourceEntrySchema, top.sources, 'sources', Number.POSITIVE_INFINITY, report);
  const ignore = entries(IgnoreEntrySchema, top.ignore, 'ignore', IGNORE_RULE_LIMITS.rules, report);
  if (project === null || !PROJECT_KEY_PATTERN.test(project.key)) {
    if (project !== null) checkProject(project, report);
    return { status: 'unreadable', problems };
  }
  const beforeEnvironments = problems.length;
  if (environments !== null) checkEnvironments(environments, report);
  const environmentsBroken =
    problems.length > beforeEnvironments || problems.some((problem) => problem.path.startsWith('environments'));
  if (sources !== null) checkSources(deps, sources, report);
  if (ignore !== null) checkIgnore(ignore, report);
  const checkedProject = checkProject(project, report);
  const clean = <T>(name: string, list: FileEntry<T>[] | null): FileEntry<T>[] | null =>
    list?.filter(({ at }) => !problems.some((problem) => under(problem.path, `${name}[${at}]`))) ?? null;
  return {
    status: 'read',
    problems,
    locate,
    file: {
      project: checkedProject,
      environments: environmentsBroken ? null : environments,
      brokenEnvironments: environmentsBroken ? (environments ?? []) : [],
      sources: clean('sources', sources),
      ignore: clean('ignore', ignore),
    },
  };
}
