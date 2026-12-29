import { listedModels } from '@desk/domain/agent-models.ts';
import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import {
  agentChanged,
  agentDraft,
  agentRefusal,
  agentRequest,
  agentRevision,
  checkAgent,
  draftPrice,
  OTHER_MODEL,
  savedDraft,
} from '@web/agent-settings-model.ts';
import type { AgentOverview, ApiError } from '@web/api.ts';
import {
  checkProjectAgent,
  projectAgentChanged,
  projectAgentPatch,
  projectAgentRefusal,
  projectAgentValues,
} from '@web/project-agent-model.ts';
import { describe, expect, test } from 'vitest';

const MODELS = [...listedModels()];
const AMOUNT = 'An amount from 0 to 100,000, such as 2.50.';
const RATES = { input: 6, output: 30, cacheRead: 0.6, cacheWrite: 7.5 };

function overview(fields: Partial<AgentOverview> = {}): AgentOverview {
  return {
    hasApiKey: true,
    settings: { model: 'claude-opus-5-6', dailyUsdCap: 5, custom: null },
    settingsReadable: true,
    priceKnown: true,
    models: MODELS,
    spentUsd: 0,
    projects: [],
    ...fields,
  };
}

const own = overview({
  settings: { model: 'claude-next-6', dailyUsdCap: 2.5, custom: { price: RATES, effort: true, taskBudget: false } },
});

const failed = (code: string, detail?: Extract<ApiError, { kind: 'request_failed' }>['detail']): ApiError => ({
  kind: 'request_failed',
  status: 400,
  code,
  ...(detail === undefined ? {} : { detail }),
});

describe('model and limit of the desk', () => {
  test('are filled in as they are saved', () => {
    expect(agentDraft(overview())).toEqual({
      choice: 'claude-opus-5-6',
      cap: '5',
      id: '',
      input: '',
      output: '',
      cacheRead: '',
      cacheWrite: '',
      effort: false,
      taskBudget: false,
    });
    expect(agentDraft(own)).toMatchObject({ choice: OTHER_MODEL, id: 'claude-next-6', cap: '2.50', input: '6' });
    expect(agentDraft(overview({ settingsReadable: false })).cap).toBe('');
  });

  test('send a listed model without prices and another one with them', () => {
    const draft = agentDraft(own);

    expect(agentRequest(draft, MODELS)).toEqual({
      model: 'claude-next-6',
      dailyUsdCap: 2.5,
      custom: { price: RATES, effort: true, taskBudget: false },
    });
    expect(agentRequest({ ...draft, choice: 'claude-haiku-5-5', cap: '0' }, MODELS)).toEqual({
      model: 'claude-haiku-5-5',
      dailyUsdCap: 0,
      custom: null,
    });
    expect(agentRequest({ ...draft, id: ' claude-opus-5-6 ' }, MODELS)?.custom).toBeNull();
    expect(agentRequest({ ...draft, cap: '' }, MODELS)).toBeNull();
    expect(agentRequest({ ...draft, output: '' }, MODELS)).toBeNull();
  });

  test.each(['', '2,50', '-1', 'five', '1e3', '100001'])('refuse the limit %j', (cap) => {
    expect(checkAgent({ ...agentDraft(overview()), cap }, MODELS)?.errors).toEqual({ cap: AMOUNT });
  });

  test.each(['0', '0.001', '$5', ' 100000 '])('take the limit %j', (cap) => {
    expect(checkAgent({ ...agentDraft(overview()), cap }, MODELS)).toBeNull();
  });

  test('refuse a strange model id and prices that are missing or too high', () => {
    const draft = { ...agentDraft(own), id: 'gpt-5', input: '', output: '0', cacheRead: '10001', cacheWrite: '5' };

    expect(checkAgent(draft, MODELS)?.errors).toEqual({
      id: 'Write it like claude-opus-5-6.',
      input: 'Above 0.',
      output: 'Above 0.',
      cacheRead: 'At most 10,000.',
    });
    expect(checkAgent({ ...draft, id: 'claude-opus-5-6' }, MODELS)).toBeNull();
    expect(checkAgent({ ...draft, choice: 'claude-haiku-5-5' }, MODELS)).toBeNull();
  });

  test('keep what was typed for a model that is not listed once a listed one is saved, for Undo', () => {
    const typed = { ...agentDraft(own), choice: 'claude-opus-5-6' };
    const saved = agentDraft(overview());

    expect(savedDraft(typed, saved)).toEqual({ ...typed, cap: '5' });
    expect(savedDraft(typed, agentDraft(own))).toEqual(agentDraft(own));
  });

  test('price a run with the model that is chosen', () => {
    const draft = agentDraft(own);

    expect(draftPrice(draft, MODELS)).toEqual(RATES);
    expect(draftPrice({ ...draft, output: '' }, MODELS)).toBeNull();
    expect(draftPrice({ ...draft, choice: 'claude-opus-5-6' }, MODELS)?.output).toBe(20);
  });

  test('have a new revision when what is saved changed', () => {
    const saved = overview();

    expect(agentRevision(saved)).toBe(agentRevision(overview({ spentUsd: 3 })));
    expect(agentRevision(saved)).not.toBe(agentRevision(overview({ settingsReadable: false })));
    expect(agentRevision(saved)).not.toBe(agentRevision(own));
  });

  test('count an amount that reads the same as unchanged', () => {
    const base = agentDraft(overview());

    expect(agentChanged(base, { ...base, cap: '5.00' })).toEqual([]);
    expect(agentChanged(base, { ...base, cap: 'five' })).toEqual(['cap']);
    expect(agentChanged(base, { ...base, choice: 'claude-haiku-5-5', cap: '' })).toEqual(['choice', 'cap']);
  });

  test('say what the desk refused, at its field', () => {
    const other = agentDraft(own);

    expect(agentRefusal(failed('price_required'), other)).toEqual({
      errors: { input: 'A model not listed needs 4 prices.' },
      problem: null,
    });
    expect(agentRefusal(failed('price_is_fixed'), other)).toEqual({
      errors: {},
      problem: 'The price of a listed model is fixed.',
    });
    expect(
      agentRefusal(failed('invalid_request', { fields: ['model', 'dailyUsdCap', 'custom.price.output'] }), other)
        .errors,
    ).toEqual({ id: 'Write it like claude-opus-5-6.', cap: AMOUNT, output: 'Above 0.' });
    expect(agentRefusal({ kind: 'network' }, other).problem).toBe('The desk does not answer.');
    const sentences = [failed('price_required'), failed('price_is_fixed'), { kind: 'network' } as const].flatMap(
      (error) => {
        const refusal = agentRefusal(error, other);
        return [...Object.values(refusal.errors), refusal.problem ?? ''];
      },
    );
    expect([...sentences, AMOUNT].flatMap(brokenVoice)).toEqual([]);
  });

  test('say in the bar what no field on the page can hold', () => {
    const listed = agentDraft(overview());

    expect(agentRefusal(failed('price_required'), listed)).toEqual({
      errors: {},
      problem: 'A model not listed needs 4 prices.',
    });
    expect(agentRefusal(failed('invalid_request', { fields: ['model'] }), listed)).toEqual({
      errors: {},
      problem: 'Write it like claude-opus-5-6.',
    });
    expect(agentRefusal(failed('invalid_request', { fields: ['dailyUsdCap'] }), listed)).toEqual({
      errors: { cap: AMOUNT },
      problem: null,
    });
  });
});

describe('the agent of a project', () => {
  const saved = { agentEnabled: true, agentDailyUsdCap: 1 };

  test('is filled in as it is saved', () => {
    expect(projectAgentValues(saved)).toEqual({ on: true, cap: '1' });
    expect(projectAgentValues({ agentEnabled: false, agentDailyUsdCap: null })).toEqual({ on: false, cap: '' });
  });

  test('sends only what changed, an empty limit as none', () => {
    const values = { on: false, cap: ' 1.50 ' };

    expect(projectAgentPatch(values, ['on', 'cap'])).toEqual({ agentEnabled: false, agentDailyUsdCap: 1.5 });
    expect(projectAgentPatch({ on: true, cap: '' }, ['cap'])).toEqual({ agentDailyUsdCap: null });
    expect(projectAgentPatch({ on: true, cap: '$0' }, ['cap'])).toEqual({ agentDailyUsdCap: 0 });
  });

  test.each(['2,50', '-1', 'five'])('refuses the limit %j while the agent is on', (cap) => {
    expect(checkProjectAgent({ on: true, cap })?.errors).toEqual({ cap: AMOUNT });
    expect(checkProjectAgent({ on: false, cap })).toBeNull();
  });

  test('counts a hidden limit that is no amount as unchanged', () => {
    const base = projectAgentValues(saved);

    expect(projectAgentChanged(base, { on: true, cap: '1.00' })).toEqual([]);
    expect(projectAgentChanged(base, { on: false, cap: 'x' })).toEqual(['on']);
    expect(projectAgentChanged(base, { on: true, cap: 'x' })).toEqual(['cap']);
    expect(projectAgentChanged(base, { on: true, cap: '' })).toEqual(['cap']);
  });

  test('says what the desk refused, in the bar while the limit is not on the page', () => {
    const refused = failed('invalid_project', { projectProblems: [{ field: 'agentDailyUsdCap', code: 'invalid' }] });

    expect(projectAgentRefusal(refused, { on: true, cap: '3' })).toEqual({ errors: { cap: AMOUNT }, problem: null });
    expect(projectAgentRefusal(refused, { on: false, cap: '3' })).toEqual({ errors: {}, problem: AMOUNT });
    expect(projectAgentRefusal(failed('project_not_found'), { on: false, cap: '' }).problem).toBe(
      'This project is gone. Nothing was saved.',
    );
  });
});
