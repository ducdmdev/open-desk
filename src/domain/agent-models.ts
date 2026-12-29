export type TokenRates = { input: number; output: number; cacheRead: number; cacheWrite: number };

export type ModelPrice = TokenRates & { long?: TokenRates & { promptTokensOver: number } };

export type AgentModel = { model: string; price: ModelPrice; effort: boolean; taskBudget: boolean };

export const DEFAULT_AGENT_MODEL = 'claude-opus-5-6';

export const MODEL_ID_PATTERN = /^claude-[a-z0-9.-]{1,60}$/;

const BUILT_IN = { effort: true, taskBudget: true } as const;

const LISTED_MODELS: readonly AgentModel[] = [
  { model: 'claude-fable-5-2', price: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 }, ...BUILT_IN },
  { model: 'claude-opus-5-6', price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, ...BUILT_IN },
  { model: 'claude-opus-5-5', price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 }, ...BUILT_IN },
  { model: 'claude-sonnet-5-6', price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, ...BUILT_IN },
  { model: 'claude-sonnet-5-5', price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }, ...BUILT_IN },
  {
    model: 'claude-haiku-5-5',
    price: {
      input: 0.1,
      output: 0.5,
      cacheRead: 0.01,
      cacheWrite: 0.125,
      long: { promptTokensOver: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 },
    },
    ...BUILT_IN,
  },
];

export function listedModels(): readonly AgentModel[] {
  return LISTED_MODELS;
}

export function listedModel(model: string): AgentModel | null {
  return LISTED_MODELS.find((entry) => entry.model === model) ?? null;
}
