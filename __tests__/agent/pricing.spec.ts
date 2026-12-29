import { costUsd, worstCaseTurnUsd } from '@desk/agent/pricing.ts';
import { listedModel, listedModels, type ModelPrice } from '@desk/domain/agent-models.ts';
import { describe, expect, test } from 'vitest';

function priceOf(model: string): ModelPrice {
  const entry = listedModel(model);
  if (entry === null) throw new Error(`no price for ${model}`);
  return entry.price;
}

const MILLION_EACH = {
  inputTokens: 1_000_000,
  outputTokens: 1_000_000,
  cacheReadTokens: 1_000_000,
  cacheWriteTokens: 1_000_000,
};

describe('triage agent pricing', () => {
  test.concurrent('lists the models with their list prices and refuses unknown ones', () => {
    expect(
      listedModels().map(({ model, price }) => [model, price.input, price.cacheWrite, price.cacheRead, price.output]),
    ).toEqual([
      ['claude-fable-5-2', 8, 10, 0.2, 40],
      ['claude-opus-5-6', 4, 5, 0.2, 20],
      ['claude-opus-5-5', 4, 5, 0.2, 20],
      ['claude-sonnet-5-6', 2, 2.5, 0.1, 10],
      ['claude-sonnet-5-5', 2, 2.5, 0.1, 10],
      ['claude-haiku-5-5', 0.1, 0.125, 0.01, 0.5],
    ]);
    expect(listedModels().every((entry) => entry.effort && entry.taskBudget)).toBe(true);
    expect(listedModel('claude-opus-5-5-20260401')).toBeNull();
    expect(listedModel('toString')).toBeNull();
  });

  test.concurrent('a turn costs input, output, cache reads and cache writes at their own rates', () => {
    const opus = priceOf('claude-opus-5-5');

    expect(costUsd(opus, MILLION_EACH)).toBe(29.2);
    expect(
      costUsd(opus, { inputTokens: 3_700, outputTokens: 1_600, cacheReadTokens: 11_000, cacheWriteTokens: 2_000 }),
    ).toBe(0.059);
    expect(costUsd(priceOf('claude-sonnet-5-5'), MILLION_EACH)).toBe(14.6);
  });

  test.concurrent('Haiku 5.5 charges the whole request five times as much over 100,000 prompt tokens', () => {
    const haiku = priceOf('claude-haiku-5-5');
    const request = (cacheReadTokens: number) => ({
      inputTokens: 40_000,
      outputTokens: 1_000,
      cacheReadTokens,
      cacheWriteTokens: 20_000,
    });

    expect(costUsd(haiku, request(40_000))).toBe(0.0074);
    expect(costUsd(haiku, request(40_001))).toBe(0.037);
    expect(worstCaseTurnUsd(haiku, { promptTokens: 100_000, maxOutputTokens: 32_000 })).toBe(0.0285);
    expect(worstCaseTurnUsd(haiku, { promptTokens: 100_001, maxOutputTokens: 32_000 })).toBe(0.142501);
  });

  test.concurrent('the worst case of a turn prices every prompt token as a cache write and the full max_tokens', () => {
    expect(worstCaseTurnUsd(priceOf('claude-opus-5-5'), { promptTokens: 100_000, maxOutputTokens: 32_000 })).toBe(1.14);
  });
});
