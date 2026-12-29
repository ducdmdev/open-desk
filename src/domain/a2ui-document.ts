import { MessageProcessor } from '@a2ui/web_core';
import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';

export const A2UI_CONTENT_TYPE = 'application/a2ui+json';

export const A2UI_VERSION = '1.0';

export const A2UI_BASIC_CATALOG_ID = 'https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json';

export const A2UI_BASIC_COMPONENTS = [
  'Text',
  'Image',
  'Icon',
  'Video',
  'AudioPlayer',
  'Row',
  'Column',
  'List',
  'Card',
  'Tabs',
  'Modal',
  'Divider',
  'Button',
  'TextField',
  'CheckBox',
  'ChoicePicker',
  'Slider',
  'DateTimeInput',
] as const;

export const A2UI_MESSAGE_TYPES = ['createSurface', 'updateComponents', 'updateDataModel', 'deleteSurface'] as const;

export const MAX_A2UI_MESSAGES = 500;

export const MAX_A2UI_PROBLEMS = 20;

export const MAX_A2UI_LENGTH = 262_144;

export const MAX_A2UI_VALUES = 20_000;

export const MAX_A2UI_ARRAY_LENGTH = 1_000;

export const MAX_A2UI_DEPTH = 32;

export const MAX_A2UI_STRING_LENGTH = 20_000;

export const MAX_A2UI_PATH_LENGTH = 256;

export const MAX_A2UI_PATH_SEGMENTS = 32;

const MAX_INDEX_DIGITS = 4;

const PATH_KEYS = new Set(['path', '@path']);

const MAX_ID_LENGTH = 200;

const ROOT_COMPONENT_ID = 'root';

export const A2UI_PROBLEMS = [
  'not_json',
  'not_a_list',
  'no_messages',
  'too_many_messages',
  'not_a_message',
  'version',
  'message_type',
  'surface_id',
  'surface_exists',
  'surface_unknown',
  'catalog',
  'components',
  'component_id',
  'component_type',
  'duplicate_component',
  'path',
  'no_root',
  'too_large',
  'too_complex',
  'invalid_component',
  'unallowed_child',
  'renderer_error',
] as const;

export type A2uiProblemCode = (typeof A2UI_PROBLEMS)[number];

export type A2uiProblem = { index: number | null; reason: A2uiProblemCode; path?: string };

const RENDERER_REASONS = new Map<string, A2uiProblemCode>([
  ['VALIDATION_FAILED', 'invalid_component'],
  ['UNALLOWED_PARENT', 'unallowed_child'],
  ['UNALLOWED_CHILD', 'unallowed_child'],
  ['CATALOG_NOT_FOUND', 'catalog'],
]);

const HIDDEN_SEGMENT = '*';

function keysOf(value: unknown, into: Set<string>): Set<string> {
  if (Array.isArray(value)) {
    for (const entry of value) keysOf(entry, into);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, entry] of Object.entries(value)) {
      into.add(key);
      keysOf(entry, into);
    }
  }
  return into;
}

const MESSAGE_KEYS = [
  'version',
  'surfaceId',
  'catalogId',
  'components',
  'component',
  'id',
  'dataModel',
  'path',
  'value',
];

const CATALOG_KEYS = keysOf(basicCatalog.toJson(), new Set<string>(MESSAGE_KEYS));

function isIndex(segment: string): boolean {
  return segment.length <= MAX_INDEX_DIGITS && /^\d+$/u.test(segment);
}

export function safePointer(pointer: string): string {
  return pointer
    .split('/')
    .map((segment) => (segment === '' || isIndex(segment) || CATALOG_KEYS.has(segment) ? segment : HIDDEN_SEGMENT))
    .join('/');
}

type MessageType = (typeof A2UI_MESSAGE_TYPES)[number];

type Surfaces = Map<string, Set<string>>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMessageType(value: string): value is MessageType {
  return A2UI_MESSAGE_TYPES.some((type) => type === value);
}

function isBasicComponent(value: unknown): boolean {
  return typeof value === 'string' && A2UI_BASIC_COMPONENTS.some((name) => name === value);
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.length <= MAX_ID_LENGTH;
}

function checkComponents(list: unknown, into: Set<string>): A2uiProblemCode | null {
  if (!Array.isArray(list) || list.length === 0) return 'components';
  const seen = new Set<string>();
  for (const entry of list) {
    if (!isRecord(entry) || !validId(entry.id)) return 'component_id';
    if (!isBasicComponent(entry.component)) return 'component_type';
    if (entry['@catalogId'] !== undefined && entry['@catalogId'] !== A2UI_BASIC_CATALOG_ID) return 'catalog';
    if (seen.has(entry.id)) return 'duplicate_component';
    seen.add(entry.id);
  }
  for (const id of seen) into.add(id);
  return null;
}

function boundedPath(path: string): boolean {
  return path.length <= MAX_A2UI_PATH_LENGTH && path.split('/').length - 1 <= MAX_A2UI_PATH_SEGMENTS;
}

function checkPath(path: unknown): boolean {
  return path === undefined || (typeof path === 'string' && (path === '' || path.startsWith('/')) && boundedPath(path));
}

type Shape = 'ok' | 'too_complex' | 'path';

function checkShape(root: unknown): Shape {
  const pending: { value: unknown; depth: number; key: string | null }[] = [{ value: root, depth: 0, key: null }];
  let values = 0;
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { value, depth, key } = next;
    values += 1;
    if (values > MAX_A2UI_VALUES || depth > MAX_A2UI_DEPTH) return 'too_complex';
    if (typeof value === 'string') {
      if (value.length > MAX_A2UI_STRING_LENGTH) return 'too_complex';
      if (key !== null && PATH_KEYS.has(key) && !boundedPath(value)) return 'path';
    } else if (Array.isArray(value)) {
      if (value.length > MAX_A2UI_ARRAY_LENGTH) return 'too_complex';
      for (const entry of value) pending.push({ value: entry, depth: depth + 1, key: null });
    } else if (isRecord(value)) {
      for (const [entryKey, entry] of Object.entries(value))
        pending.push({ value: entry, depth: depth + 1, key: entryKey });
    }
  }
  return 'ok';
}

function applyMessage(type: MessageType, body: Record<string, unknown>, surfaces: Surfaces): A2uiProblemCode | null {
  const surfaceId = body.surfaceId;
  if (!validId(surfaceId)) return 'surface_id';
  const components = surfaces.get(surfaceId);
  switch (type) {
    case 'createSurface': {
      if (components !== undefined) return 'surface_exists';
      if (body.catalogId !== A2UI_BASIC_CATALOG_ID) return 'catalog';
      const created = new Set<string>();
      if (body.components !== undefined) {
        const problem = checkComponents(body.components, created);
        if (problem !== null) return problem;
      }
      surfaces.set(surfaceId, created);
      return null;
    }
    case 'updateComponents':
      if (components === undefined) return 'surface_unknown';
      return checkComponents(body.components, components);
    case 'updateDataModel':
      if (components === undefined) return 'surface_unknown';
      return checkPath(body.path) ? null : 'path';
    case 'deleteSurface':
      if (components === undefined) return 'surface_unknown';
      surfaces.delete(surfaceId);
      return null;
    default:
      return type satisfies never;
  }
}

function checkMessage(message: unknown, surfaces: Surfaces): A2uiProblemCode | null {
  if (!isRecord(message)) return 'not_a_message';
  if (message.version !== A2UI_VERSION) return 'version';
  const keys = Object.keys(message).filter((key) => key !== 'version');
  const [type] = keys;
  if (keys.length !== 1 || type === undefined || !isMessageType(type)) return 'message_type';
  const body = message[type];
  if (!isRecord(body)) return 'not_a_message';
  return applyMessage(type, body, surfaces);
}

function parse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

export function checkA2uiDocument(text: string): A2uiProblem[] {
  if (text.length > MAX_A2UI_LENGTH) return [{ index: null, reason: 'too_large' }];
  const parsed = parse(text);
  if (!parsed.ok) return [{ index: null, reason: 'not_json' }];
  const messages = parsed.value;
  if (!Array.isArray(messages)) return [{ index: null, reason: 'not_a_list' }];
  if (messages.length === 0) return [{ index: null, reason: 'no_messages' }];
  if (messages.length > MAX_A2UI_MESSAGES) return [{ index: null, reason: 'too_many_messages' }];
  const shape = checkShape(messages);
  if (shape !== 'ok') return [{ index: null, reason: shape }];
  const surfaces: Surfaces = new Map();
  const problems: A2uiProblem[] = [];
  messages.forEach((message, index) => {
    const problem = checkMessage(message, surfaces);
    if (problem !== null) problems.push({ index, reason: problem });
  });
  if (problems.length > 0) return problems.slice(0, MAX_A2UI_PROBLEMS);
  const rootless = [...surfaces.values()].filter((ids) => !ids.has(ROOT_COMPONENT_ID));
  if (rootless.length > 0) return [{ index: null, reason: 'no_root' }];
  return rendererProblems(messages).slice(0, MAX_A2UI_PROBLEMS);
}

function rendererProblems(messages: readonly unknown[]): A2uiProblem[] {
  const processor = new MessageProcessor([basicCatalog]);
  return messages.flatMap((message, index) =>
    processor.processMessagesWithErrors(message).map(({ error }): A2uiProblem => {
      const reason = RENDERER_REASONS.get(error.code) ?? 'renderer_error';
      return error.path === undefined ? { index, reason } : { index, reason, path: safePointer(error.path) };
    }),
  );
}
