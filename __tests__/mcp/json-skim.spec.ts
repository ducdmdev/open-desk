import { createSkim, type SkimPath, type SkimValue } from '@desk/mcp/json-skim.ts';
import { describe, expect, test } from 'vitest';

type Seen = { path: (string | number)[]; value: SkimValue; batch: boolean };

const encoder = new TextEncoder();

function skim(text: string | Uint8Array, chunkSize = Number.POSITIVE_INFINITY) {
  const bytes = typeof text === 'string' ? encoder.encode(text) : text;
  const seen: Seen[] = [];
  const reader = createSkim((path: SkimPath, value, batch) => {
    seen.push({ path: [...path], value, batch });
  });
  const size = Math.min(chunkSize, Math.max(bytes.length, 1));
  for (let at = 0; at < bytes.length; at += size) reader.feed(bytes.subarray(at, at + size));
  reader.finish();
  return { seen, failed: reader.failed };
}

const SAMPLE = '{"a":1,"b":[true,null,"x",-2.5e3],"c":{"d":"y\\"z\\\\w\\u0041"},"e":"héllo wörld ✓","f":{},"g":[]}';

describe('createSkim', () => {
  test.concurrent('reports every value with its path and kind', () => {
    const { seen, failed } = skim(SAMPLE);

    expect(failed).toBe(false);
    expect(seen.map(({ path, value }) => [path.join('/'), value])).toEqual([
      ['', { kind: 'object' }],
      ['a', { kind: 'number', value: 1 }],
      ['b', { kind: 'array' }],
      ['b/0', { kind: 'boolean', value: true }],
      ['b/1', { kind: 'null' }],
      ['b/2', { kind: 'string', text: 'x', truncated: false }],
      ['b/3', { kind: 'number', value: -2500 }],
      ['c', { kind: 'object' }],
      ['c/d', { kind: 'string', text: 'y"z\\wA', truncated: false }],
      ['e', { kind: 'string', text: 'héllo wörld ✓', truncated: false }],
      ['f', { kind: 'object' }],
      ['g', { kind: 'array' }],
    ]);
    expect(seen.every((entry) => !entry.batch)).toBe(true);
  });

  test.concurrent('reports the same values however the bytes are split', () => {
    const whole = skim(SAMPLE).seen;

    for (const size of [1, 2, 3, 5, 7, 16]) {
      expect(skim(SAMPLE, size).seen, `chunks of ${size} bytes`).toEqual(whole);
    }
  });

  test.concurrent('a top-level array is a batch and every path starts with the index of its entry', () => {
    const { seen, failed } = skim('[{"id":1,"method":"a"},7,{"id":2}]');

    expect(failed).toBe(false);
    expect(seen.every((entry) => entry.batch)).toBe(true);
    expect(seen.map((entry) => entry.path.join('/'))).toEqual(['', '0', '0/id', '0/method', '1', '2', '2/id']);
  });

  test.concurrent('a long string is cut to a prefix, flagged, and never held whole', () => {
    const long = 'abc'.repeat(100_000);

    const { seen } = skim(`{"data":"${long}","after":true}`, 4096);

    const [, data, after] = seen;
    expect(data?.value).toMatchObject({ kind: 'string', truncated: true });
    expect(data?.value.kind === 'string' && long.startsWith(data.value.text)).toBe(true);
    expect(data?.value.kind === 'string' ? data.value.text.length : 0).toBeLessThan(1000);
    expect(after).toMatchObject({ path: ['after'], value: { kind: 'boolean', value: true } });
  });

  test.concurrent('a key longer than the window never equals the key that was sent', () => {
    const key = 'k'.repeat(400);

    const { seen } = skim(`{"${key}":"v"}`);

    expect(seen[1]?.path).toHaveLength(1);
    expect(seen[1]?.path[0]).not.toBe(key);
  });

  test.concurrent('an escaped quote or backslash at the end of a chunk does not end the string early', () => {
    const text = '{"a":"one\\"two\\\\","b":2}';

    for (const size of [1, 2, 3, 4]) {
      const { seen, failed } = skim(text, size);
      expect(failed, `chunks of ${size} bytes`).toBe(false);
      expect(seen[1]?.value, `chunks of ${size} bytes`).toEqual({
        kind: 'string',
        text: 'one"two\\',
        truncated: false,
      });
      expect(seen[2]?.path, `chunks of ${size} bytes`).toEqual(['b']);
    }
  });

  test.concurrent('a top-level literal is reported when the input ends and whitespace around a value is fine', () => {
    expect(skim('123').seen).toEqual([{ path: [], value: { kind: 'number', value: 123 }, batch: false }]);
    expect(skim('  {"a" :\n 1 }\r\n').seen.map((entry) => entry.path.join('/'))).toEqual(['', 'a']);
  });

  test.concurrent('input that is not JSON, or has anything after the value, is failed', () => {
    const broken = [
      '{"a":}',
      '{"a" 1}',
      "{'a':1}",
      '[1 2]',
      '{"a":1}}',
      'nope',
      '{"a":1} x',
      '{]',
      '[1,]x',
      '{"a":tru}',
    ];

    for (const text of broken) expect(skim(text).failed, text).toBe(true);
  });

  test.concurrent('nesting deeper than the limit is failed and shallower is not', () => {
    expect(skim('['.repeat(32) + ']'.repeat(32)).failed).toBe(false);
    expect(skim('['.repeat(33) + ']'.repeat(33)).failed).toBe(true);
  });

  test.concurrent(
    'input that stops in the middle is neither failed nor complete, so what was read still counts',
    () => {
      const { seen, failed } = skim('{"method":"tools/call","params":{"name":"who');

      expect(failed).toBe(false);
      expect(seen.map((entry) => entry.path.join('/'))).toEqual(['', 'method', 'params']);
    },
  );
});
