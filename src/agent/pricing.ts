import type { ModelPrice, TokenRates } from '@desk/domain/agent-models.ts';

export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

const PER_TOKEN = 1_000_000;
const MICRO_DOLLARS = 1_000_000;

export const ZERO_USAGE: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

export function roundUsd(value: number): number {
  return Math.round(value * MICRO_DOLLARS) / MICRO_DOLLARS;
}

export function promptTokensOf(usage: TokenUsage): number {
  return usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
}

function ratesFor(price: ModelPrice, promptTokens: number): TokenRates {
  return price.long !== undefined && promptTokens > price.long.promptTokensOver ? price.long : price;
}

export function costUsd(price: ModelPrice, request: TokenUsage): number {
  const rates = ratesFor(price, promptTokensOf(request));
  const total =
    request.inputTokens * rates.input +
    request.outputTokens * rates.output +
    request.cacheReadTokens * rates.cacheRead +
    request.cacheWriteTokens * rates.cacheWrite;
  return roundUsd(total / PER_TOKEN);
}

export function worstCaseTurnUsd(price: ModelPrice, turn: { promptTokens: number; maxOutputTokens: number }): number {
  const rates = ratesFor(price, turn.promptTokens);
  const promptRate = Math.max(rates.input, rates.cacheWrite, rates.cacheRead);
  return roundUsd((turn.promptTokens * promptRate + turn.maxOutputTokens * rates.output) / PER_TOKEN);
}

export function addUsage(left: TokenUsage, right: TokenUsage): TokenUsage {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
  };
}
