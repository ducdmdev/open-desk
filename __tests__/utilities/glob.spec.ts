import { globMatcher, globToLike, matchesEverything } from '@desk/utilities/glob.ts';
import { describe, expect, test } from 'vitest';

const matches = (pattern: string, value: string): boolean => globMatcher(pattern)(value);

describe('a plain pattern with * for anything', () => {
  test.concurrent('matches the whole value and ignores letter case', ({ expect }) => {
    expect(matches('KV read failed', 'kv READ failed')).toBe(true);
    expect(matches('read failed', 'KV read failed')).toBe(false);
    expect(matches('KV read', 'KV read failed')).toBe(false);
    expect(matches('*read*', 'KV read failed')).toBe(true);
    expect(matches('kv*failed', 'KV read failed')).toBe(true);
    expect(matches('kv**failed', 'KV read failed')).toBe(true);
    expect(matches('*failed', 'KV read failed')).toBe(true);
    expect(matches('KV*', 'KV read failed')).toBe(true);
    expect(matches('Überweisung*', 'ÜBERWEISUNG abgelehnt')).toBe(true);
  });

  test.concurrent('takes every other character as it is written', ({ expect }) => {
    for (const literal of ['a.c', 'a+', '(x)', '[y]', 'q?', 'a|b', '^start', 'end$', 'c:\\temp', '{n}']) {
      expect(matches(literal, literal)).toBe(true);
    }
    expect(matches('a.c', 'abc')).toBe(false);
    expect(matches('a+', 'aaa')).toBe(false);
    expect(matches('q?', 'q')).toBe(false);
  });

  test.concurrent('keeps the parts in their order and never uses a character twice', ({ expect }) => {
    expect(matches('ab*ba', 'aba')).toBe(false);
    expect(matches('ab*ba', 'abba')).toBe(true);
    expect(matches('*one*two*', 'two one')).toBe(false);
    expect(matches('*aa*aa*', 'aaa')).toBe(false);
    expect(matches('*aa*aa*', 'aaaa')).toBe(true);
    expect(matches('a*a', 'a')).toBe(false);
    expect(matches('*abab*c', 'abaababxc')).toBe(true);
  });

  test.concurrent('answers on texts of 100,000 characters with many stars', ({ expect }) => {
    const text = 'a'.repeat(100_000);
    const stars = `${'*a'.repeat(1_000)}*b`;

    expect(matches('*a*a*a*a*a*b', text)).toBe(false);
    expect(matches(stars, text)).toBe(false);
    expect(matches(stars, `${text}b`)).toBe(true);
    expect(matches(`*${'a'.repeat(400)}b*`, text)).toBe(false);
    expect(matches(`*${'a'.repeat(400)}b*`, `${text}b`)).toBe(true);
    expect(matches(`*${'a'.repeat(50_000)}c${'a'.repeat(10)}*`, text)).toBe(false);
  });

  test.concurrent('knows a pattern that would match everything', () => {
    expect(['*', '**', '***'].every(matchesEverything)).toBe(true);
    expect(['', 'a', '*a', 'a*', '* *'].some(matchesEverything)).toBe(false);
  });

  test.concurrent('is the same question to the database, with its own wildcards taken literally', () => {
    expect(globToLike('100%_done\\*')).toBe('100\\%\\_done\\\\%');
    expect(globToLike('*timeout*')).toBe('%timeout%');
  });
});
