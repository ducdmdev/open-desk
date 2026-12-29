import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { maskSecrets } from '@desk/utilities/secret-mask.ts';
import { createScope } from '@pumped-fn/lite';
import { expect, test } from 'vitest';

const SHORT = 8_000;
const LONG = 4 * SHORT;
const MOST_TIMES_LONGER = 10;
const FLOOR_MS = 40;

type Shape = readonly [prefix: string, unit: string, suffix: string];

const SHAPES: readonly Shape[] = [
  ['', 'a', ''],
  ['', '1', ''],
  ['', '-', ''],
  ['', '0-', ''],
  ['', 'a_', ''],
  ['', 'a.', ''],
  ['', '1.', ''],
  ['', 'eyJ', ''],
  ['', 'sk-', ''],
  ['', 'xox', ''],
  ['', 'sk_live_', ''],
  ['', 'ä', ''],
  ['', 'a@', ''],
  ['', ' ', ''],
  ['', '\t', ''],
  ['', 'A-', ''],
  ['', 'Aweg-', ''],
  ['', '\\"', ''],
  ['', '"', ''],
  ['', '<', 'a'],
  ['', '(', ')'],
  ['', '\u{20BB7}', '@a.de'],
  ['token', '1', 'x'],
  ['@', 'a.', '1'],
  ['password', ' ', 'x'],
  ['pwd=', '${ ', ''],
  ['', 'abc8Q~', ''],
  ['abc8Q~', '.', ' '],
  ['', '0f3a', ''],
  ['', 'key-', ''],
  ['', 'v1.0-', ''],
  ['', 'pscale_pw_', ''],
  ['pscale_pw_', '.', ' '],
  ['', 'hvs.', ''],
  ['', 'fm2_', ''],
  ['', 'ops_eyJ', ''],
  ['', 'sntrys_', ''],
  ['', 'AccountKey=', ''],
  ['', 'pat', ''],
  ['', 'EAAA', ''],
  ['', 'glc_', ''],
  ['', 'dp.pt.', ''],
  ['', 'xoxe.xoxp-1-', ''],
  ['', '1m', ''],
  ['', '1m', 'x'],
  ['', '1minutes', 'x'],
  ['', '1.1m', 'x'],
  ['', '1,000', ''],
  ['', '12345a', ''],
  ['0x', '1', ''],
];

const scope = createScope();
const redact = await scope.resolve(redactUtility);
const fingerprint = await scope.resolve(fingerprintUtility);
const standard = redact.forProfile('standard');
const healthcare = redact.forProfile('healthcare-de');

const READERS: readonly [name: string, read: (text: string) => unknown][] = [
  ['secret masking', maskSecrets],
  ['the standard profile', standard.redactText],
  ['the healthcare profile', healthcare.redactText],
  ['the fingerprint template', fingerprint.normalizeMessage],
  [
    'reading a stack trace',
    (text) => {
      for (const trace of [
        text,
        `  at ${text}`,
        `${text}\n  /app/a.go:1`,
        `File "${text}", line 1, in ${text}`,
        `  at A.B(${text}) in ${text}`,
      ]) {
        healthcare.extractFrames(trace);
      }
    },
  ],
];

function textOf([prefix, unit, suffix]: Shape, length: number): string {
  return `${prefix}${unit.repeat(Math.floor(length / unit.length))}${suffix}`;
}

function quickest(run: () => unknown, tries: number, goodEnough: number): number {
  let best = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < tries && best >= goodEnough; attempt += 1) {
    const started = performance.now();
    run();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

test.each(READERS)('%s takes time in proportion to the length of the text', (_name, read) => {
  const tooSlow: string[] = [];
  for (const shape of SHAPES) {
    const short = textOf(shape, SHORT);
    const long = textOf(shape, LONG);
    const shortMs = quickest(() => read(short), 3, 0);
    const bound = Math.max(FLOOR_MS, MOST_TIMES_LONGER * shortMs);
    const longMs = quickest(() => read(long), 5, bound);
    if (longMs >= bound) {
      tooSlow.push(`${JSON.stringify(shape)}: ${shortMs.toFixed(1)} ms, four times as long ${longMs.toFixed(1)} ms`);
      break;
    }
  }
  expect(tooSlow).toEqual([]);
});
