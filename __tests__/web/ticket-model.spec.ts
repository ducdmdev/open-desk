import { clippedText, hiddenFramesLabel, shownFrames, stackView } from '@web/ticket-model.ts';
import { describe, expect, test } from 'vitest';

describe('the stack of an error', () => {
  const excerpt = [
    'TypeError: cannot read the voucher',
    'while the cart was summed',
    '  at sum (src/cart/total.ts:41)',
    '  at next (node_modules/hono/compose.js:22) [dependency]',
    '  at handle (src/http/checkout.ts:8)',
  ].join('\n');

  test('splits the message from the frames at the end', () => {
    const stack = stackView(excerpt);
    expect(stack.message).toBe('TypeError: cannot read the voucher\nwhile the cart was summed');
    expect(stack.frames.map((frame) => [frame.name, frame.location, frame.foreign])).toEqual([
      ['sum', 'src/cart/total.ts:41', false],
      ['next', 'node_modules/hono/compose.js:22', true],
      ['handle', 'src/http/checkout.ts:8', false],
    ]);
  });

  test('shows the own frames until everything is asked for', () => {
    const { frames } = stackView(excerpt);
    expect(shownFrames(frames, false).map((frame) => frame.name)).toEqual(['sum', 'handle']);
    expect(shownFrames(frames, true)).toHaveLength(3);
  });

  test('shows the frames of dependencies when there are no others', () => {
    const { frames } = stackView('Error: no\n  at next (node_modules/hono/compose.js:22) [dependency]');
    expect(shownFrames(frames, false)).toHaveLength(1);
  });

  test('shows the first two own frames of a very deep one and offers the rest', () => {
    const lines = Array.from({ length: 200 }, (_, index) => `  at step${index} (src/roles/walk.ts:${index + 1})`);
    const { frames } = stackView(['RangeError: too deep', ...lines].join('\n'));
    expect(shownFrames(frames, false).map((frame) => frame.name)).toEqual(['step0', 'step1']);
    expect(shownFrames(frames, true)).toHaveLength(200);
    expect(hiddenFramesLabel(frames)).toBe('198 more');
    expect(hiddenFramesLabel(stackView(excerpt).frames)).toBe('1 more, 1 from dependencies');
    expect(hiddenFramesLabel(frames.slice(0, 2))).toBeNull();
  });

  test('keeps a last frame that was cut off', () => {
    const stack = stackView('Error: no\n  at sum (src/cart/total.ts:41)\n  at handle (src/http/che…');
    expect(stack.message).toBe('Error: no');
    expect(stack.frames).toHaveLength(2);
    expect(stack.frames[1]?.location).toBe('');
  });

  test('text without frames stays a message', () => {
    expect(stackView('look at line 4')).toEqual({ message: 'look at line 4', frames: [] });
  });
});

describe('long text', () => {
  test('is cut after twelve lines or 1200 characters', () => {
    expect(clippedText('one\ntwo')).toBeNull();
    const lines = Array.from({ length: 200 }, (_, index) => `line ${index}`).join('\n');
    expect(clippedText(lines)?.split('\n')).toHaveLength(12);
    expect(clippedText('x'.repeat(5_000))).toHaveLength(1_201);
  });
});
