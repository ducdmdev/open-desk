import { AMOUNT_SENTENCE, typedAmount, typedUsd } from '@web/agent-model.ts';
import type { AgentModelView, AgentOverview, AgentSettingsRequest, ApiError } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { keysOf } from '@web/settings-save-model.ts';

export const OTHER_MODEL = 'other';

const MAX_USD_PER_MTOK = 10_000;
const MODEL_ID = /^claude-[a-z0-9.-]{1,60}$/;
const RATE = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

export const RATE_FIELDS = [
  { field: 'input', label: 'In' },
  { field: 'output', label: 'Out' },
  { field: 'cacheRead', label: 'Cache read' },
  { field: 'cacheWrite', label: 'Cache write' },
] as const;

type RateField = (typeof RATE_FIELDS)[number]['field'];

export type AgentDraft = {
  choice: string;
  cap: string;
  id: string;
  input: string;
  output: string;
  cacheRead: string;
  cacheWrite: string;
  effort: boolean;
  taskBudget: boolean;
};

type AgentProblems = { errors: Partial<Record<keyof AgentDraft, string>>; problem: string | null };

export const AGENT_NAMES = {
  choice: 'Model',
  cap: 'Limit',
  id: 'Model',
  input: 'Price',
  output: 'Price',
  cacheRead: 'Price',
  cacheWrite: 'Price',
  effort: 'Settings',
  taskBudget: 'Settings',
} as const satisfies Record<keyof AgentDraft, string>;

const listed = (models: readonly AgentModelView[], model: string) => models.find((entry) => entry.model === model);

export function agentDraft(overview: AgentOverview): AgentDraft {
  const { settings, models } = overview;
  const known = listed(models, settings.model) !== undefined;
  const rate = (field: RateField) => (settings.custom === null ? '' : String(settings.custom.price[field]));
  return {
    choice: known ? settings.model : OTHER_MODEL,
    cap: overview.settingsReadable ? typedUsd(settings.dailyUsdCap) : '',
    id: known ? '' : settings.model,
    input: rate('input'),
    output: rate('output'),
    cacheRead: rate('cacheRead'),
    cacheWrite: rate('cacheWrite'),
    effort: settings.custom?.effort ?? false,
    taskBudget: settings.custom?.taskBudget ?? false,
  };
}

export function savedDraft(typed: AgentDraft, saved: AgentDraft): AgentDraft {
  return saved.choice === OTHER_MODEL ? saved : { ...typed, choice: saved.choice, cap: saved.cap };
}

export function agentRevision({ settings, settingsReadable }: AgentOverview): string {
  return JSON.stringify([settings, settingsReadable]);
}

function draftModel(draft: Pick<AgentDraft, 'choice' | 'id'>): string {
  return draft.choice === OTHER_MODEL ? draft.id.trim() : draft.choice;
}

function rateOf(value: string): number | null {
  const text = value.trim();
  if (!RATE.test(text)) return null;
  const rate = Number(text);
  return rate > 0 && rate <= MAX_USD_PER_MTOK ? rate : null;
}

function ratesOf(draft: AgentDraft): Record<RateField, number> | null {
  const input = rateOf(draft.input);
  const output = rateOf(draft.output);
  const cacheRead = rateOf(draft.cacheRead);
  const cacheWrite = rateOf(draft.cacheWrite);
  if (input === null || output === null || cacheRead === null || cacheWrite === null) return null;
  return { input, output, cacheRead, cacheWrite };
}

export function draftPrice(draft: AgentDraft, models: readonly AgentModelView[]) {
  return listed(models, draftModel(draft))?.price ?? ratesOf(draft);
}

export function agentRequest(draft: AgentDraft, models: readonly AgentModelView[]): AgentSettingsRequest | null {
  const dailyUsdCap = typedAmount(draft.cap);
  if (typeof dailyUsdCap !== 'number') return null;
  const model = draftModel(draft);
  if (listed(models, model) !== undefined) return { model, dailyUsdCap, custom: null };
  const price = ratesOf(draft);
  if (price === null) return null;
  return { model, dailyUsdCap, custom: { price, effort: draft.effort, taskBudget: draft.taskBudget } };
}

const MODEL_SENTENCE = 'Write it like claude-opus-5-6.';

const RATE_SENTENCE = 'Above 0.';

const rateSentence = (value: string) => (Number(value.trim()) > MAX_USD_PER_MTOK ? 'At most 10,000.' : RATE_SENTENCE);

export function checkAgent(draft: AgentDraft, models: readonly AgentModelView[]): AgentProblems | null {
  const errors: AgentProblems['errors'] = {};
  if (typeof typedAmount(draft.cap) !== 'number') errors.cap = AMOUNT_SENTENCE;
  if (draft.choice === OTHER_MODEL) {
    if (!MODEL_ID.test(draft.id.trim())) errors.id = MODEL_SENTENCE;
    if (listed(models, draft.id.trim()) === undefined) {
      for (const { field } of RATE_FIELDS) {
        if (rateOf(draft[field]) === null) errors[field] = rateSentence(draft[field]);
      }
    }
  }
  return Object.keys(errors).length === 0 ? null : { errors, problem: null };
}

const SERVER_FIELDS = new Map<string, [keyof AgentDraft, string]>([
  ['model', ['id', MODEL_SENTENCE]],
  ['dailyUsdCap', ['cap', AMOUNT_SENTENCE]],
  ...RATE_FIELDS.map(({ field }): [string, [keyof AgentDraft, string]] => [
    `custom.price.${field}`,
    [field, RATE_SENTENCE],
  ]),
]);

function refusedFields(error: Extract<ApiError, { kind: 'request_failed' }>): AgentProblems['errors'] {
  if (error.code === 'price_required') return { input: 'A model not listed needs 4 prices.' };
  const found = (error.detail?.fields ?? []).flatMap((name) => {
    const field = SERVER_FIELDS.get(name);
    return field === undefined ? [] : [field];
  });
  return Object.fromEntries(found);
}

export function agentRefusal(error: ApiError, draft: AgentDraft): AgentProblems {
  if (error.kind !== 'request_failed') return { errors: {}, problem: describeApiError(error) };
  if (error.code === 'price_is_fixed') return { errors: {}, problem: 'The price of a listed model is fixed.' };
  const errors = refusedFields(error);
  const sentences = Object.values(errors);
  if (sentences.length === 0) return { errors, problem: describeApiError(error) };
  const shown = draft.choice === OTHER_MODEL || Object.keys(errors).every((field) => field === 'cap');
  return shown ? { errors, problem: null } : { errors: {}, problem: sentences.join(' ') };
}

export function agentChanged(base: AgentDraft, draft: AgentDraft): (keyof AgentDraft)[] {
  return keysOf(draft).filter((key) => {
    if (key !== 'cap') return base[key] !== draft[key];
    const before = typedAmount(base.cap);
    const after = typedAmount(draft.cap);
    return typeof after === 'number' ? before !== after : base.cap !== draft.cap;
  });
}
