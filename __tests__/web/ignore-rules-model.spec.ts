import { FREE_TEXT_HINTS } from '@desk/utilities/free-text-gate.ts';
import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import { type ApiError, IGNORE_FIELDS, type IgnorePreview, type IgnoreRule } from '@web/api.ts';
import {
  deleteQuestion,
  droppedSentence,
  IGNORE_PARTS,
  ignoreRefusal,
  ignoreSaid,
  numbersAsStars,
  patternProblem,
  previewAnswer,
  reasonProblem,
  staying,
  suggestedDraft,
  switchedSentence,
  typingProblem,
  withField,
} from '@web/ignore-rules-model.ts';
import { describe, expect, test } from 'vitest';

const NOW = '2026-12-25T15:00:00.000Z';
const FIVE_MINUTES_AGO = '2026-12-25T14:55:00.000Z';
const FIVE_HOURS_AGO = '2026-12-25T10:00:00.000Z';

function rule(enabled: boolean, droppedCount = 0, lastDroppedAt: string | null = null): IgnoreRule {
  return {
    id: `rule-${enabled}-${droppedCount}`,
    project: 'SHOP',
    field: 'message',
    pattern: '*reset*',
    reason: 'noise',
    enabled,
    droppedCount,
    lastDroppedAt,
  };
}

const on = rule(true);
const off = rule(false);
const wide = (enabled: boolean) => ({ ...rule(enabled, 3, FIVE_MINUTES_AGO), droppedCount: 3 });

const preview = (fields: Partial<IgnorePreview>): IgnorePreview => ({
  errors: 0,
  tickets: 0,
  closed: 0,
  days: 14,
  total: 0,
  examples: [],
  ...fields,
});

const example = (number: number, errors: number) => ({ key: `SHOP-${number}`, headline: `Error ${number}`, errors });

const failed = (code: string, detail?: Extract<ApiError, { kind: 'request_failed' }>['detail']): ApiError => ({
  kind: 'request_failed',
  status: 409,
  code,
  ...(detail === undefined ? {} : { detail }),
});

const refused = (field: string, name: string) => failed('text_refused', { gate: [{ field, rule: name }] });

describe('what the panel says about ignore rules', () => {
  test.each([
    { rules: [], wide: [], say: 'Every error comes in.' },
    { rules: [on], wide: [], say: '1 rule drops errors.' },
    { rules: [on, on], wide: [], say: '2 rules drop errors.' },
    { rules: [on, on, off], wide: [], say: '2 rules drop errors. 1 is off.' },
    { rules: [on, off, off], wide: [], say: '1 rule drops errors. 2 are off.' },
    { rules: [off], wide: [], say: 'Every error comes in. 1 rule is off.' },
    { rules: [off, off], wide: [], say: 'Every error comes in. 2 rules are off.' },
    { rules: [], wide: [wide(true)], say: '1 rule drops errors.' },
    { rules: [on], wide: [wide(false)], say: '1 rule drops errors. 1 is off.' },
  ])('says "$say"', ({ rules, wide, say }) => {
    expect(ignoreSaid(rules, wide, NOW).say).toBe(say.replace(/(\d) /g, '$1\u00a0'));
  });

  test('keeps a number and its word on one line', () => {
    expect(ignoreSaid([on, off], [], NOW).say).toBe('1\u00a0rule drops errors. 1\u00a0is off.');
  });

  test('says that a rule that is switched on drops its errors again', () => {
    expect(switchedSentence(true)).toBe('The rule drops errors again.');
    expect(switchedSentence(false)).toBe('These errors come in again.');
  });

  test('names the rule before it is deleted, and clips a long pattern', () => {
    expect(deleteQuestion('*ResizeObserver loop*')).toBe('Delete “*ResizeObserver loop*”? These errors come in again.');
    expect(deleteQuestion('x'.repeat(80))).toBe(`Delete “${'x'.repeat(60)}…”? These errors come in again.`);
    expect(deleteQuestion('preview-*', true)).toBe('Delete “preview-*” for every project? These errors come in again.');
  });

  test('adds what the rules of the project dropped, and when last', () => {
    const rules = [rule(true, 1_204, FIVE_HOURS_AGO), rule(false, 3_504, FIVE_MINUTES_AGO)];

    expect(ignoreSaid(rules, [], NOW).sub).toBe('4,708 dropped so far, the last 5 min ago.');
    expect(ignoreSaid(rules, [wide(true)], NOW).sub).toBe("This project's rules dropped 4,708 errors.");
    expect(ignoreSaid([on], [], NOW).sub).toBeNull();
    expect(ignoreSaid([], [wide(true)], NOW).sub).toBeNull();
    expect(ignoreSaid([rule(true, 1, FIVE_HOURS_AGO)], [wide(true)], NOW).sub).toBe(
      "This project's rules dropped 1 error.",
    );
  });
});

describe('what a rule dropped', () => {
  test.each([
    [0, null, 'Nothing dropped yet.'],
    [1, FIVE_HOURS_AGO, 'Dropped 1 error, last 5 h ago.'],
    [212, FIVE_HOURS_AGO, 'Dropped 212 errors, last 5 h ago.'],
    [null, null, null],
  ])('with %j errors, last %j, says %j', (droppedCount, lastDroppedAt, sentence) => {
    expect(droppedSentence({ droppedCount, lastDroppedAt }, NOW)).toBe(sentence);
  });
});

describe('a pattern and a reason', () => {
  test.each([
    ['message', '  ', 'Write what the message looks like.'],
    ['operation', '', 'Write what the operation looks like.'],
    ['message', ' ** ', 'Only * would drop every error. Add some text.'],
    ['message', 'x'.repeat(501), 'At most 500 characters.'],
    ['message', '*reset*', null],
  ] as const)('refuses the %s pattern %j with %j', (field, pattern, why) => {
    expect(patternProblem(field, pattern)).toBe(why);
  });

  test('refuses while typing only what is wrong already', () => {
    expect(typingProblem('')).toBeNull();
    expect(typingProblem('*')).toBe('Only * would drop every error. Add some text.');
    expect(typingProblem('x'.repeat(501))).toBe('At most 500 characters.');
    expect(typingProblem('a')).toBeNull();
  });

  test('needs a reason of at most 500 characters', () => {
    expect(reasonProblem('  ')).toBe('Say why. The next person reads it.');
    expect(reasonProblem('x'.repeat(501))).toBe('At most 500 characters.');
    expect(reasonProblem('Browser noise')).toBeNull();
  });

  test('puts * for numbers and keeps the rest', () => {
    expect(numbersAsStars('Order 4711 of 2026-12-25 failed after 30.5 s')).toBe('Order * of *-*-* failed after * s');
  });
});

describe('what a rule would have dropped', () => {
  test('counts the errors among all of 14 days and names 3 tickets with their counts', () => {
    const answer = previewAnswer(
      preview({
        errors: 212,
        tickets: 5,
        total: 1_628,
        examples: [example(3, 120), example(1, 60), example(7, 20), example(9, 8), example(2, 4)],
      }),
    );

    expect(answer).toEqual({
      sentence: 'Would have dropped 212 of 1,628 errors.',
      window: 'In the last 14 days.',
      warn: false,
      rows: [example(3, 120), example(1, 60), example(7, 20)],
      more: 'and 2 more tickets',
    });
  });

  test.each([
    [preview({ total: 0 }), 'No error in the last 14 days.', false],
    [preview({ total: 40 }), 'Nothing in 14 days looks like this.', false],
    [preview({ errors: 7, tickets: 2, total: 7 }), 'Would have dropped all 7 errors.', true],
    [preview({ errors: 1, tickets: 1, total: 1 }), 'Would have dropped the only error.', true],
    [preview({ errors: 1, tickets: 1, total: 2 }), 'Would have dropped 1 of 2 errors.', false],
    [preview({ errors: 1, total: 2, days: 30 }), 'Would have dropped 1 of 2 errors.', false],
  ])('%o says %j', (answer, sentence, warn) => {
    expect(previewAnswer(answer)).toMatchObject({ sentence, warn });
  });

  test('says how many days it looked at', () => {
    expect(previewAnswer(preview({ total: 40, days: 30 })).sentence).toBe('Nothing in 30 days looks like this.');
  });
});

describe('the tickets that stay after a rule', () => {
  const found = preview({
    errors: 30,
    tickets: 12,
    total: 40,
    examples: [1, 2, 3, 4, 5].map((n) => example(n, 9 - n)),
  });
  const one = preview({ tickets: 1, examples: [example(1, 3)] });

  test('are the ticket the rule started from and those it counted', () => {
    expect(staying('SHOP-1', one)).toEqual({
      shown: ['SHOP-1'],
      more: 0,
      tail: 'stays open. Only new errors are dropped.',
    });
    expect(staying(null, found)).toEqual({
      shown: ['SHOP-1', 'SHOP-2', 'SHOP-3', 'SHOP-4'],
      more: 8,
      tail: 'stay open. Only new errors are dropped.',
    });
    expect(staying(null, preview({ total: 3 }))).toBeNull();
    expect(staying(null, null)).toBeNull();
  });

  test('are never called open when the desk does not know that they are', () => {
    expect(staying('SHOP-8', one)).toEqual({
      shown: ['SHOP-8', 'SHOP-1'],
      more: 0,
      tail: 'are kept. Only new errors are dropped.',
    });
    expect(staying('SHOP-1', preview({ tickets: 1, closed: 1, examples: [example(1, 3)] }))?.tail).toBe(
      'stays closed. Only new errors are dropped.',
    );
    expect(staying(null, { ...found, closed: 12 })?.tail).toBe('stay closed. Only new errors are dropped.');
    expect(staying(null, { ...found, closed: 2 })?.tail).toBe('are kept. Only new errors are dropped.');
  });
});

describe('a rule started from a ticket', () => {
  const values = { service: 'shop-web', operation: 'cart.save', message: null, environment: 'production' };

  test('takes the first part of the error that has a value', () => {
    expect(suggestedDraft(values)).toEqual({ field: 'operation', pattern: 'cart.save', reason: '' });
    expect(suggestedDraft({ ...values, message: 'Cart total wrong' })).toEqual({
      field: 'message',
      pattern: 'Cart total wrong',
      reason: '',
    });
  });

  test('follows the chosen part until somebody changed the pattern', () => {
    const start = suggestedDraft(values);

    expect(withField(start, 'service', values).pattern).toBe('shop-web');
    expect(withField({ ...start, pattern: 'cart.*' }, 'service', values).pattern).toBe('cart.*');
    expect(withField({ ...start, pattern: '' }, 'environment', values).pattern).toBe('production');
    expect(withField(start, 'service', null).pattern).toBe('cart.save');
  });
});

describe('why the desk refuses', () => {
  test('says it at the field of the text', () => {
    expect(ignoreRefusal(refused('pattern', 'not_clean'))).toEqual({
      pattern: 'The desk hides this text. Write * instead.',
      reason: null,
      problem: null,
    });
    expect(ignoreRefusal(refused('pattern', 'secret')).pattern).toBe('This looks like a password or key. Take it out.');
    expect(ignoreRefusal(refused('reason', 'date')).reason).toBe('Leave out the date. Say how long ago.');
    expect(ignoreRefusal(failed('invalid_request', { fields: ['pattern'] })).pattern).toBe(
      'The desk refused this pattern.',
    );
  });

  test.each([
    ['too_many_ignore_rules', 'A project holds 100 rules. Delete an old rule first.'],
    ['ignore_rule_not_found', 'This rule is gone.'],
    ['project_not_found', 'This project is gone.'],
  ])('%s says %j', (code, sentence) => {
    expect(ignoreRefusal(failed(code))).toEqual({ pattern: null, reason: null, problem: sentence });
  });

  test('has a short sentence of its own for every rule the desk refuses text with', () => {
    const rules = Object.keys(FREE_TEXT_HINTS);
    const sentences = rules.map((name) => ignoreRefusal(refused('reason', name)).reason ?? '');
    const fallback = ignoreRefusal(refused('reason', 'something_new')).reason;

    expect(rules.length).toBeGreaterThan(10);
    expect(sentences).not.toContain(fallback);
    expect([...sentences, fallback ?? ''].flatMap(brokenVoice)).toEqual([]);
  });

  test('speaks in short sentences everywhere', () => {
    const sentences = [
      ...IGNORE_FIELDS.flatMap((field) => [IGNORE_PARTS[field].name, IGNORE_PARTS[field].hint]),
      ...IGNORE_FIELDS.map((field) => patternProblem(field, '') ?? ''),
      typingProblem('*') ?? '',
      reasonProblem('') ?? '',
      deleteQuestion('*reset*'),
      deleteQuestion('*reset*', true),
      switchedSentence(true),
      staying('SHOP-1', preview({ tickets: 1, examples: [example(1, 3)] }))?.tail ?? '',
      ignoreSaid([on, on, off], [wide(true)], NOW).say,
      ignoreSaid([rule(true, 4_708, FIVE_MINUTES_AGO)], [], NOW).sub ?? '',
      ignoreSaid([rule(true, 4_708, FIVE_MINUTES_AGO)], [wide(true)], NOW).sub ?? '',
      droppedSentence({ droppedCount: 212, lastDroppedAt: FIVE_HOURS_AGO }, NOW) ?? '',
      previewAnswer(preview({ errors: 212, total: 1_628 })).sentence,
      ignoreRefusal(failed('too_many_ignore_rules')).problem ?? '',
      ignoreRefusal(refused('pattern', 'not_clean')).pattern ?? '',
    ];

    expect(sentences.flatMap(brokenVoice)).toEqual([]);
  });
});
