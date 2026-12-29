import { causeCode } from '@desk/utilities/cause-code.ts';
import { describe, expect, test } from 'vitest';

const withCode = (message: string, code: unknown, cause?: unknown) =>
  Object.assign(new Error(message, cause === undefined ? undefined : { cause }), { code });

describe('causeCode', () => {
  test.concurrent('answers the first driver code on the cause chain, nearest error first', () => {
    const wrapped = new Error('Failed query', {
      cause: withCode('duplicate key', '23505', withCode('inner', 'ECONNRESET')),
    });

    expect(causeCode(wrapped)).toBe('23505');
    expect(causeCode(withCode('refused', 'ECONNREFUSED'))).toBe('ECONNREFUSED');
  });

  test.concurrent('skips a code that is not a plain word and stops after four errors', () => {
    const chain = new Error('a', {
      cause: new Error('b', { cause: new Error('c', { cause: new Error('d', { cause: withCode('e', '23505') }) }) }),
    });

    expect(
      causeCode(withCode('odd', 'has spaces and a very long text that is not a code', withCode('x', '42P01'))),
    ).toBe('42P01');
    expect(causeCode(withCode('numeric', 23505))).toBeNull();
    expect(causeCode(chain)).toBeNull();
  });

  test.concurrent('answers null for what is not an error', () => {
    expect(causeCode('23505')).toBeNull();
    expect(causeCode({ code: '23505' })).toBeNull();
    expect(causeCode(null)).toBeNull();
  });
});
