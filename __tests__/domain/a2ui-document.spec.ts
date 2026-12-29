import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  A2UI_BASIC_CATALOG_ID,
  type A2uiProblem,
  checkA2uiDocument,
  MAX_A2UI_ARRAY_LENGTH,
  MAX_A2UI_DEPTH,
  MAX_A2UI_LENGTH,
  MAX_A2UI_MESSAGES,
  MAX_A2UI_PATH_LENGTH,
  MAX_A2UI_PATH_SEGMENTS,
  MAX_A2UI_PROBLEMS,
  safePointer,
} from '@desk/domain/a2ui-document.ts';
import { A2UI_MESSAGES } from '@tests/fixtures/attachment-files.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const EXAMPLES_DIR = join(
  dirname(fileURLToPath(import.meta.resolve('@a2ui/web_core'))),
  'v1_0/schemas/catalogs/basic/examples',
);

const ExampleSchema = z.object({ messages: z.array(z.unknown()) });

const create = (surfaceId = 's', extra: Record<string, unknown> = {}) => ({
  version: '1.0',
  createSurface: { surfaceId, catalogId: A2UI_BASIC_CATALOG_ID, ...extra },
});
const update = (components: unknown, surfaceId = 's') => ({
  version: '1.0',
  updateComponents: { surfaceId, components },
});
const ROOT = { id: 'root', component: 'Text', text: 'hello' };

const check = (messages: unknown): A2uiProblem[] => checkA2uiDocument(JSON.stringify(messages));

describe('checkA2uiDocument', () => {
  test.concurrent('accepts every v1.0 basic-catalog example the A2UI project ships', () => {
    const files = readdirSync(EXAMPLES_DIR).filter((name) => name.endsWith('.json'));
    expect(files.length).toBeGreaterThan(20);
    const refused = files.flatMap((name) => {
      const example = ExampleSchema.parse(JSON.parse(readFileSync(join(EXAMPLES_DIR, name), 'utf8')));
      const problems = check(example.messages);
      return problems.length === 0 ? [] : [{ name, problems }];
    });
    expect(refused).toEqual([]);
  });

  test.concurrent('accepts the fixture prototype and a surface whose components come inline', () => {
    expect(check(A2UI_MESSAGES)).toEqual([]);
    expect(check([create('s', { catalogId: A2UI_BASIC_CATALOG_ID, components: [ROOT], dataModel: {} })])).toEqual([]);
  });

  test.each<[string, string, A2uiProblem[]]>([
    ['text that is not JSON', '[{', [{ index: null, reason: 'not_json' }]],
    ['one message instead of a list', JSON.stringify(create()), [{ index: null, reason: 'not_a_list' }]],
    ['an empty list', '[]', [{ index: null, reason: 'no_messages' }]],
  ])('refuses %s', (_name, text, problems) => {
    expect(checkA2uiDocument(text)).toEqual(problems);
  });

  test.each<[string, unknown[], A2uiProblem[]]>([
    ['a message that is not an object', [create(), 'hello'], [{ index: 1, reason: 'not_a_message' }]],
    [
      'another protocol version',
      [{ version: '0.9', createSurface: { surfaceId: 's' } }],
      [{ index: 0, reason: 'version' }],
    ],
    [
      'two message types in one message',
      [{ ...create(), deleteSurface: { surfaceId: 's' } }],
      [{ index: 0, reason: 'message_type' }],
    ],
    [
      'a message type a stored prototype cannot answer',
      [create(), { version: '1.0', callRendererFunction: { surfaceId: 's' } }],
      [{ index: 1, reason: 'message_type' }],
    ],
    [
      'a surface without an id',
      [{ version: '1.0', createSurface: { surfaceId: '' } }],
      [{ index: 0, reason: 'surface_id' }],
    ],
    ['a surface created twice', [create(), update([ROOT]), create()], [{ index: 2, reason: 'surface_exists' }]],
    [
      'a surface that names no catalog',
      [{ version: '1.0', createSurface: { surfaceId: 's' } }],
      [{ index: 0, reason: 'catalog' }],
    ],
    [
      'a surface of another catalog',
      [create('s', { catalogId: 'example.com:cards' })],
      [{ index: 0, reason: 'catalog' }],
    ],
    [
      'a component of another catalog',
      [create(), update([{ ...ROOT, '@catalogId': 'example.com:cards' }])],
      [{ index: 1, reason: 'catalog' }],
    ],
    ['components that are not a list', [create(), update({ root: ROOT })], [{ index: 1, reason: 'components' }]],
    ['a component without an id', [create(), update([{ component: 'Text' }])], [{ index: 1, reason: 'component_id' }]],
    [
      'a component outside the basic catalog',
      [create(), update([{ id: 'root', component: 'Chart' }])],
      [{ index: 1, reason: 'component_type' }],
    ],
    ['one id twice in a message', [create(), update([ROOT, ROOT])], [{ index: 1, reason: 'duplicate_component' }]],
    ['an update of a surface never created', [update([ROOT])], [{ index: 0, reason: 'surface_unknown' }]],
    [
      'a data path that is not a JSON Pointer',
      [create(), update([ROOT]), { version: '1.0', updateDataModel: { surfaceId: 's', path: 'title', value: 1 } }],
      [{ index: 2, reason: 'path' }],
    ],
    [
      'a surface deleted and then updated',
      [create(), update([ROOT]), { version: '1.0', deleteSurface: { surfaceId: 's' } }, update([ROOT])],
      [{ index: 3, reason: 'surface_unknown' }],
    ],
    [
      'a surface with nothing to show',
      [create(), update([{ id: 'title', component: 'Text', text: 'x' }])],
      [{ index: null, reason: 'no_root' }],
    ],
  ])('refuses %s and names the message', (_name, messages, problems) => {
    expect(check(messages)).toEqual(problems);
  });

  test.concurrent('a component the A2UI renderer would refuse is refused here too, with its place and no value', () => {
    const problems = check([create(), update([{ ...ROOT, variant: 'Erika Mustermann' }])]);
    expect(problems).toEqual([{ index: 1, reason: 'invalid_component', path: '/components/0/variant' }]);
    expect(JSON.stringify(problems)).not.toContain('Erika');
  });

  test.concurrent('a pointer keeps indexes and the catalog words and hides any other key', () => {
    expect(safePointer('/components/3/variant')).toBe('/components/3/variant');
    expect(safePointer('/dataModel/Erika Mustermann/age')).toBe('/dataModel/*/*');
    expect(safePointer('/components/0/12041980')).toBe('/components/0/*');
  });

  test.concurrent('a document over the size limit is refused before it is parsed', () => {
    expect(checkA2uiDocument(' '.repeat(MAX_A2UI_LENGTH + 1))).toEqual([{ index: null, reason: 'too_large' }]);
  });

  test.each<[string, unknown[]]>([
    [
      'an array longer than the limit',
      [
        create(),
        update([
          {
            id: 'root',
            component: 'ChoicePicker',
            options: Array.from({ length: MAX_A2UI_ARRAY_LENGTH + 1 }, () => ({})),
          },
        ]),
      ],
    ],
    [
      'nesting deeper than the limit',
      [create(), update([{ ...ROOT, extra: JSON.parse('['.repeat(MAX_A2UI_DEPTH) + ']'.repeat(MAX_A2UI_DEPTH)) }])],
    ],
  ])('refuses %s before the renderer runs', (_name, messages) => {
    expect(check(messages)).toEqual([{ index: null, reason: 'too_complex' }]);
  });

  test.each<[string, string]>([
    ['too long', `/${'a'.repeat(MAX_A2UI_PATH_LENGTH)}`],
    ['too many segments', '/a'.repeat(MAX_A2UI_PATH_SEGMENTS + 1)],
  ])('refuses a data path that is %s, in a data update and in a binding', (_name, path) => {
    expect(
      check([create(), update([ROOT]), { version: '1.0', updateDataModel: { surfaceId: 's', path, value: 1 } }]),
    ).toEqual([{ index: null, reason: 'path' }]);
    expect(check([create(), update([{ ...ROOT, text: { '@path': path } }])])).toEqual([
      { index: null, reason: 'path' },
    ]);
  });

  test.concurrent('a list too long is refused before any message is read', () => {
    expect(check(Array.from({ length: MAX_A2UI_MESSAGES + 1 }, () => create()))).toEqual([
      { index: null, reason: 'too_many_messages' },
    ]);
  });

  test.concurrent('reports at most a fixed number of problems and never repeats what the file says', () => {
    const secret = 'Erika Mustermann 12.04.1980';
    const messages = [create(), ...Array.from({ length: 40 }, () => update([{ id: secret, component: secret }]))];
    const problems = check(messages);
    expect(problems).toHaveLength(MAX_A2UI_PROBLEMS);
    expect(JSON.stringify(problems)).not.toContain('Erika');
  });
});
