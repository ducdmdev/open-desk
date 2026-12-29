import type {
  ApiError,
  ErrorSource,
  ErrorSourceChangeRequest,
  ErrorSourceCreateRequest,
  ErrorSourceFields,
  SourceKindView,
} from '@web/api.ts';
import { describeSourceError } from '@web/error-sources-model.ts';
import { splitList } from '@web/release-tracking-model.ts';
import { list } from '@web/say.ts';
import { differing } from '@web/settings-save-model.ts';
import { z } from 'zod';

export type SourceValues = Record<string, string>;

const SETTING = 'settings.';

export const settingKey = (name: string): string => `${SETTING}${name}`;

export const changesSettings = (changed: readonly string[]): boolean => changed.some((key) => key.startsWith(SETTING));

const ENVIRONMENT_TAG = 'environmentTag';
const TAG = settingKey(ENVIRONMENT_TAG);

const NestedSettings = z.record(z.string(), z.unknown());

type SettingEntry = readonly [string, string];

function flatSettings(settings: Record<string, unknown>, prefix = ''): SettingEntry[] {
  return Object.entries(settings).flatMap(([name, value]): SettingEntry[] => {
    const nested = NestedSettings.safeParse(value);
    if (nested.success) return flatSettings(nested.data, `${prefix}${name}.`);
    return [[`${prefix}${name}`, Array.isArray(value) ? value.join(', ') : String(value)]];
  });
}

function nestedSettings(entries: readonly SettingEntry[]): Record<string, unknown> {
  const heads = [...new Set(entries.map(([name]) => name.split('.')[0] ?? name))];
  return Object.fromEntries(
    heads.map((head) => {
      const direct = entries.find(([name]) => name === head);
      if (direct !== undefined) return [head, direct[1]];
      const prefix = `${head}.`;
      const below = entries
        .filter(([name]) => name.startsWith(prefix))
        .map(([name, value]): SettingEntry => [name.slice(prefix.length), value]);
      return [head, nestedSettings(below)];
    }),
  );
}

function firstChoice(field: SourceKindView['fields'][number]): string {
  return field.choices?.[0]?.value ?? '';
}

function settingValues(kind: SourceKindView | undefined, held: ReadonlyMap<string, string>): SourceValues {
  return Object.fromEntries(
    (kind?.fields ?? []).map((field) => [settingKey(field.name), held.get(field.name) ?? firstChoice(field)]),
  );
}

export function valuesOfSource(
  source: Pick<ErrorSource, 'displayName' | 'environment' | 'services' | 'settings'>,
  kind: SourceKindView | undefined,
): SourceValues {
  return {
    displayName: source.displayName,
    environment: source.environment,
    services: source.services.join(', '),
    ...settingValues(kind, new Map(flatSettings(source.settings))),
  };
}

const PRODUCTION = 'production';

function free(numbered: (count: number) => string, taken: (found: string) => boolean): string {
  let count = 1;
  while (taken(numbered(count))) count += 1;
  return numbered(count);
}

const sameName = (name: string): string => name.trim().replace(/\s+/g, ' ').toLowerCase();

export type ExistingSource = { key: string; displayName: string };

export function suggestedValues(
  kind: SourceKindView,
  project: { key: string; name: string },
  existing: readonly ExistingSource[],
  retired: readonly string[] = [],
): SourceValues {
  const base = `${project.key.toLowerCase()}-${PRODUCTION}`;
  const keys = new Set([...existing.map((source) => source.key), ...retired]);
  const names = new Set(existing.map((source) => sameName(source.displayName)));
  const settings = settingValues(kind, new Map());
  return {
    key: free(
      (count) => (count === 1 ? base : `${base}-${count}`),
      (key) => keys.has(key),
    ),
    displayName: free(
      (count) => `${project.name} ${PRODUCTION}${count === 1 ? '' : ` ${count}`}`,
      (name) => names.has(sameName(name)),
    ),
    environment: PRODUCTION,
    services: '',
    ...settings,
    ...(TAG in settings ? { [TAG]: PRODUCTION } : {}),
  };
}

export function withEnvironment(values: SourceValues, environment: string): SourceValues {
  return { environment, ...(values[TAG] === values.environment ? { [TAG]: environment } : {}) };
}

function written(values: SourceValues, kind: SourceKindView): Omit<ErrorSourceFields, 'kind' | 'enabled'> {
  const entries = kind.fields.flatMap((field): SettingEntry[] => {
    const value = values[settingKey(field.name)]?.trim() ?? '';
    return value === '' ? [] : [[field.name, value]];
  });
  return {
    displayName: (values.displayName ?? '').trim(),
    environment: (values.environment ?? '').trim(),
    services: [...new Set(splitList(values.services ?? ''))],
    settings: nestedSettings(entries),
  };
}

export function createRequest(values: SourceValues, kind: SourceKindView): ErrorSourceCreateRequest {
  return { key: (values.key ?? '').trim(), kind: kind.kind, ...written(values, kind), enabled: true };
}

function compared(values: SourceValues): SourceValues {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      key === 'services' ? [...new Set(splitList(value))].join(',') : value.trim(),
    ]),
  );
}

export function changedValues(base: SourceValues, draft: SourceValues): string[] {
  return differing(compared(base), compared(draft));
}

export function patchOfValues(
  values: SourceValues,
  changed: readonly string[],
  kind: SourceKindView,
  revision: number,
): ErrorSourceChangeRequest {
  const fields = written(values, kind);
  return {
    revision,
    ...(changed.includes('displayName') ? { displayName: fields.displayName } : {}),
    ...(changed.includes('environment') ? { environment: fields.environment } : {}),
    ...(changed.includes('services') ? { services: fields.services } : {}),
    ...(changesSettings(changed) ? { settings: fields.settings } : {}),
  };
}

const COLUMN_NAMES: Record<string, string> = {
  key: 'Key',
  displayName: 'Name',
  environment: 'Environment',
  services: 'Services',
};

function shortName({ name, label }: SourceKindView['fields'][number]): string {
  if (name.startsWith('grafana.')) return 'Grafana';
  return name === 'origins' ? 'Web pages' : label;
}

export function valueNames(kind: SourceKindView | undefined): Record<string, string> {
  return {
    ...COLUMN_NAMES,
    ...Object.fromEntries((kind?.fields ?? []).map((field) => [settingKey(field.name), shortName(field)])),
  };
}

const NAME_RULE = 'Use letters, digits, dots, colons, dashes, underscores. Start with a letter or digit.';
const ADDRESS_RULE = 'An address starts with http:// or https://. No password, query or fragment.';
const GRAFANA_RULE = 'Grafana needs all 3 fields, or none.';
const UID_RULE = 'Use letters, digits, dots, dashes, underscores.';

const FIELD_REASONS = new Map<string, string>(
  Object.entries({
    key: 'Small letters, digits and dashes, at most 63. Start with a letter or digit.',
    displayName: 'A name has 1 to 120 characters.',
    environment: NAME_RULE,
    'settings.environmentTag': NAME_RULE,
    services: `At most 20 services, separated by commas. ${NAME_RULE}`,
    'settings.origins': 'Write https://shop.example.com, without a path. At most 20, with commas.',
    'settings.tracesUiUrl': 'Start with http:// or https://. No password.',
    'settings.grafana.url': 'Start with https://, without a password.',
    'settings.grafana.logsDatasourceUid': UID_RULE,
    'settings.grafana.tracesDatasourceUid': UID_RULE,
    expiresAt: 'The end date lies in the future.',
  }),
);

const CODE_REASONS = new Map<string, string>(
  Object.entries({
    needs_logs_or_traces_url: 'Give VictoriaLogs, VictoriaTraces, or both.',
    too_far_ahead: 'The token of a collector ends within 1 year.',
  }),
);

function reasonOf(key: string, code: string): string {
  if (code === 'invalid_type' && key.startsWith(settingKey('grafana.'))) return GRAFANA_RULE;
  const known = CODE_REASONS.get(code) ?? FIELD_REASONS.get(key);
  if (known !== undefined) return known;
  return /url$/i.test(key) ? ADDRESS_RULE : 'The desk refused this value.';
}

function saidOnce(placed: readonly (readonly [string, string])[]): Record<string, string> {
  const first = placed.find(([, reason]) => reason === GRAFANA_RULE);
  return Object.fromEntries(placed.filter((entry) => entry[1] !== GRAFANA_RULE || entry === first));
}

function valueAt(path: string, kind: SourceKindView | undefined): string | null {
  const [head = path, ...rest] = path.split('.');
  if (head !== 'settings') return head in COLUMN_NAMES ? head : null;
  const name = rest.join('.');
  if (name === '') return null;
  const fields = kind?.fields ?? [];
  const found =
    fields.find((field) => field.name === name) ??
    fields.find((field) => field.name.startsWith(`${name}.`) || name.startsWith(`${field.name}.`));
  return found === undefined ? null : settingKey(found.name);
}

export type SourceRefusal = { errors: Record<string, string>; problem: string | null };

export function refusedValues(error: ApiError, kind: SourceKindView | undefined): SourceRefusal {
  if (error.kind === 'request_failed' && error.code === 'error_source_key_taken') {
    return { errors: { key: describeSourceError(error) }, problem: null };
  }
  if (error.kind !== 'request_failed' || error.code !== 'invalid_request') {
    return { errors: {}, problem: describeSourceError(error) };
  }
  const paths = error.detail?.fields ?? [];
  const placed = paths.flatMap((path) => {
    const key = valueAt(path, kind);
    return key === null ? [] : [[key, reasonOf(key, error.detail?.codes?.[path] ?? '')] as const];
  });
  const unplaced = paths.some((path) => valueAt(path, kind) === null);
  const problem = !unplaced && placed.length > 0 ? null : describeSourceError(error);
  return { errors: saidOnce(placed), problem };
}

export function brokenValues(
  source: Pick<ErrorSource, 'issues'>,
  kind: SourceKindView | undefined,
): Record<string, string> {
  return saidOnce(
    (source.issues ?? []).flatMap((issue) => {
      const key = valueAt(issue.path.join('.'), kind);
      return key === null ? [] : [[key, reasonOf(key, issue.code)] as const];
    }),
  );
}

const advancedNames = (kind: SourceKindView): string[] =>
  kind.fields.filter((field) => field.advanced === true).map((field) => field.name);

const isLink = (name: string) => name === 'tracesUiUrl' || name.startsWith('grafana.');

export function foldTitle(kind: SourceKindView, adding: boolean): string {
  const rare = advancedNames(kind);
  const others = rare.filter((name) => name !== ENVIRONMENT_TAG && name !== 'origins');
  const parts = [
    adding ? 'Key' : null,
    rare.includes(ENVIRONMENT_TAG) ? 'Tag' : null,
    'Services',
    rare.includes('origins') ? 'web pages' : null,
    others.some(isLink) ? 'links' : null,
    others.some((name) => !isLink(name)) ? 'more' : null,
  ].filter((part) => part !== null);
  return list(parts.map((part, at) => (at === 0 ? part : part.charAt(0).toLowerCase() + part.slice(1))));
}

export function foldedKeys(kind: SourceKindView, adding: boolean): string[] {
  return [...(adding ? ['key'] : []), 'services', ...advancedNames(kind).map(settingKey)];
}

export function foldedSet(values: SourceValues, kind: SourceKindView): boolean {
  return foldedKeys(kind, false).some((key) => {
    const value = values[key]?.trim() ?? '';
    return value !== '' && !(key === TAG && value === values.environment?.trim());
  });
}

type FieldHint = { text: string; warning: boolean };

export function environmentHint(
  values: SourceValues,
  kind: SourceKindView,
  known: readonly string[],
): FieldHint | undefined {
  const environment = values.environment?.trim() ?? '';
  if (known.length > 0 && environment !== '' && !known.includes(environment)) {
    return { text: `No environment is called ${environment}. Fixes are not followed there.`, warning: true };
  }
  if (kind.sourceTokens) return { text: 'For errors that name none.', warning: false };
  const tag = values[TAG]?.trim();
  if (tag === undefined) return undefined;
  const text = tag === environment ? 'As deployment.environment says in your logs.' : `Your logs call it ${tag}.`;
  return { text, warning: false };
}

export function servicesHint(kind: SourceKindView): string {
  return kind.sourceTokens
    ? 'The names your program sends. Only a note, it blocks nothing.'
    : 'Only these are read. Leave it empty for all.';
}

export function nextWords(kind: SourceKindView): string | undefined {
  if (kind.pulls) return 'Next: the desk tries to read it.';
  if (kind.heartbeat) return 'Next: its token and its settings.';
  if (!kind.sourceTokens) return undefined;
  return kind.protocol === 'otlp' ? 'Next: its token and 3 variables.' : 'Next: its token and a line to paste.';
}

export function offeredKinds(kinds: readonly SourceKindView[]): SourceKindView[] {
  const rank = (kind: SourceKindView): number => {
    if (kind.sourceTokens) return 0;
    if (kind.pulls) return 1;
    return 2;
  };
  return [...kinds].sort((left, right) => rank(left) - rank(right));
}
