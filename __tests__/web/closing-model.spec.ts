import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import { closingQuestion } from '@web/closing-model.ts';
import { describe, expect, test } from 'vitest';

describe('the question before tickets close', () => {
  test.concurrent.each([
    [{ count: 1, tickets: ['SHOP-7'] }, 'Saving closes SHOP-7. Nothing reopens it by itself.'],
    [{ count: 2, tickets: ['SHOP-7', 'SHOP-12'] }, 'Saving closes SHOP-7 and SHOP-12. Nothing reopens them by itself.'],
    [
      { count: 4, tickets: ['S-1', 'S-2', 'S-3', 'S-4'] },
      'Saving closes S-1, S-2, S-3 and S-4. Nothing reopens them by itself.',
    ],
    [{ count: 12, tickets: ['S-1'] }, 'Saving closes 12 tickets. Nothing reopens them by itself.'],
  ])('names up to 4 tickets and counts more: %o', (closing, question) => {
    expect(closingQuestion(closing)).toBe(question);
  });

  test.concurrent('keeps to the voice', () => {
    const many = Array.from({ length: 10 }, (_, index) => `SHOP-${index + 1}`);
    const said = [
      closingQuestion({ count: 2, tickets: ['SHOP-7', 'SHOP-12'] }),
      closingQuestion({ count: 14, tickets: many }),
    ];

    for (const text of said) expect(brokenVoice(text), text).toEqual([]);
  });
});
