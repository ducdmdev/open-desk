import type { AgentOverview, LessonStats } from '@web/api.ts';
import { applyTheme } from '@web/theme/theme.ts';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { inBothModes, settled, sideways } from './axe-checks.ts';
import { AGENT, agentToday, openSettings, type SettingsState } from './settings-desk.tsx';
import { barButton, barSays, barText, panelText, testId } from './settings-desk-parts.ts';

const PROJECT = '/settings/projects/SHOP/agent';
const DESK = '/settings/desk/agent';
const AMOUNT = 'An amount from 0 to 100,000, such as 2.50.';

const RATES = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({
  input,
  output,
  cacheRead,
  cacheWrite,
});

const MODELS: AgentOverview['models'] = [
  { model: 'claude-opus-5-6', price: RATES(4, 20, 0.2, 5), effort: true, taskBudget: true },
  {
    model: 'claude-haiku-5-5',
    price: { ...RATES(0.1, 0.5, 0.01, 0.125), long: { promptTokensOver: 100_000, ...RATES(0.5, 2.5, 0.05, 0.625) } },
    effort: true,
    taskBudget: true,
  },
];

const overview = (fields: Partial<AgentOverview> = {}): AgentOverview => ({
  ...AGENT,
  models: MODELS,
  spentUsd: 1.21,
  projects: [agentToday('SHOP', 'Online shop', true, null, 0.87), agentToday('KIOSK', 'Kiosk', true, 2, 0.34)],
  ...fields,
});

const settingsOf = (model: string, dailyUsdCap: number) => ({ model, dailyUsdCap, custom: null });

const button = (name: string) => page.getByRole('button', { name, exact: true });
const saveButton = () => button('Save');
const link = (name: string) => page.getByRole('link', { name, exact: true });
const question = () => page.getByRole('alertdialog', { name: 'Leave without saving?' });
const tick = () => page.getByRole('checkbox', { name: 'Describe new errors' });
const cap = () => testId('project-agent-cap');
const deskCap = () => testId('agent-cap');
const warning = () => testId('settings-warning');

async function open(path: string, overrides: Partial<SettingsState> = {}) {
  const desk = await openSettings(path, { agent: overview(), ...overrides });
  await expect.element(testId(path === DESK ? 'agent-form' : 'project-agent-form')).toBeVisible();
  return desk;
}

async function choose(option: string) {
  await testId('agent-model').click();
  await page.getByRole('option', { name: option, exact: true }).click();
}

async function tabTo(target: () => Element) {
  for (let step = 0; step < 80 && document.activeElement !== target(); step += 1) await userEvent.tab();
  expect(document.activeElement).toBe(target());
}

const tableRows = () =>
  Array.from(document.querySelectorAll('[data-testid="agent-project"]'), (row) =>
    Array.from(row.children, (cell) => cell.textContent).join(' | '),
  );

beforeEach(async () => {
  window.localStorage.clear();
  await page.viewport(1440, 900);
});

afterEach(() => {
  applyTheme('system');
});

describe('Settings › AI agent of a project', () => {
  test('says that the agent describes new errors, and what it spent today', async () => {
    await open(PROJECT);

    await expect.element(panelText()).toHaveTextContent('The AI agent describes new errors.');
    await expect.element(panelText()).toHaveTextContent('$0.87 spent today.');
    await expect.poll(() => document.title).toBe('AI agent · Online shop · Settings · Acme Desk');
    await expect.element(tick()).toBeChecked();
    await expect.element(tick()).toHaveAccessibleDescription('It guesses a title, a cause and a severity.');
    await expect.element(cap()).toHaveValue('');
    await expect.element(cap()).toHaveAccessibleDescription('Empty: the limit of the desk, $5.');
    await expect.element(link('Model and limit of the desk')).toHaveAttribute('href', DESK);
    expect(saveButton().query()).toBeNull();
    expect(warning().query()).toBeNull();
  });

  test('says under the field at once what an amount means, and refuses one with a comma', async () => {
    const desk = await open(PROJECT);

    await cap().fill('0.5');
    await expect.element(cap()).toHaveAccessibleDescription('Too little. 1 run needs $0.71.');
    await cap().fill('0');
    await expect.element(cap()).toHaveAccessibleDescription('With 0 the AI agent never runs here.');
    await cap().fill('7');
    await expect.element(cap()).toHaveAccessibleDescription('The limit of the desk, $5, comes first.');
    await cap().fill('2,50');
    await saveButton().click();

    await expect.element(cap()).toHaveAttribute('aria-invalid', 'true');
    await expect.element(cap()).toHaveFocus();
    await expect.element(cap()).toHaveAccessibleDescription(new RegExp(AMOUNT.replaceAll('.', '\\.')));
    expect(desk.writes()).toEqual([]);
  });

  test('switches it off and gives it a limit, saves both and takes them back with Undo', async () => {
    const desk = await open(PROJECT);

    await cap().fill('1.50');
    await tick().click();
    expect(cap().query()).toBeNull();
    await saveButton().click();

    await barSays('AI agent and limit saved.');
    await expect.element(panelText()).toHaveTextContent('The AI agent is off here.');
    expect(desk.writes()).toEqual([
      {
        method: 'PATCH',
        path: '/api/projects/SHOP',
        body: { revision: 1, agentEnabled: false, agentDailyUsdCap: 1.5 },
      },
    ]);

    await barButton('Undo').click();

    await barSays('Undone.');
    await expect.element(tick()).toBeChecked();
    await expect.element(cap()).toHaveValue('');
    expect(desk.writes().at(-1)?.body).toEqual({ revision: 2, agentEnabled: true, agentDailyUsdCap: null });
  });

  test('says why runs were skipped, and what to do', async () => {
    await open(PROJECT, {
      projects: [{ ...(await import('./settings-desk.tsx')).SHOP, agentDailyUsdCap: 0.5 }],
      agent: overview({
        projects: [agentToday('SHOP', 'Online shop', true, 0.5, 0, { project_cap_too_low: 2 })],
      }),
    });

    await expect.element(panelText()).toHaveTextContent('The AI agent does not run here.');
    await expect
      .element(warning())
      .toHaveTextContent('2 runs skipped, its limit was too low. Raise it to $0.71 or more.');
  });

  test.each([
    {
      name: 'no key',
      agent: overview({ hasApiKey: false }),
      say: 'The AI agent does not run.',
      warn: 'It has no Anthropic API key. Whoever runs the desk sets it.',
      to: null,
    },
    {
      name: 'settings that cannot be read',
      agent: overview({ settingsReadable: false }),
      say: 'The AI agent does not run.',
      warn: 'Check its model and limit.',
      to: 'model and limit',
    },
    {
      name: 'a model without a price',
      agent: overview({ priceKnown: false, settings: settingsOf('claude-retired-1', 5) }),
      say: 'The AI agent does not run.',
      warn: 'Check its model and limit.',
      to: 'model and limit',
    },
    {
      name: 'a limit of the desk that is too low',
      agent: overview({ settings: settingsOf('claude-opus-5-6', 0) }),
      say: 'The AI agent does not run.',
      warn: 'The limit of the desk is too low.',
      to: 'limit of the desk',
    },
    {
      name: 'a limit of the desk that is used up',
      agent: overview({ spentUsd: 4.9 }),
      say: 'The AI agent has stopped for today.',
      warn: 'The limit of the desk is used up.',
      to: 'limit of the desk',
    },
    {
      name: 'no key and settings that cannot be read',
      agent: overview({ hasApiKey: false, settingsReadable: false }),
      say: 'The AI agent does not run.',
      warn: 'It has no Anthropic API key. Whoever runs the desk sets it. Check its model and limit.',
      to: 'model and limit',
    },
  ])('says that no run starts with $name, and who can change that', async ({ agent, say, warn, to }) => {
    const desk = await open(PROJECT, { agent });

    await expect.element(panelText()).toHaveTextContent(say);
    await expect.element(warning()).toHaveTextContent(warn);
    if (to !== null) {
      await link(to).click();
      await expect.poll(desk.path).toBe(DESK);
    }
  });

  const month = (fields: Partial<LessonStats['months'][number]>): LessonStats['months'][number] => ({
    month: '2026-12',
    project: 'SHOP',
    total: 0,
    confirmed: 0,
    partial: 0,
    missed: 0,
    noFixPr: 0,
    noPrediction: 0,
    ...fields,
  });

  test('says what it learned from the closed errors of this project', async () => {
    const desk = await open(PROJECT, {
      lessons: [
        month({ total: 12, confirmed: 8, partial: 2, missed: 1, noFixPr: 1 }),
        month({ project: 'KIOSK', total: 40, confirmed: 40 }),
      ],
    });

    const lessons = testId('agent-lessons');
    await expect.element(lessons).toHaveTextContent('Learned from closed errors');
    await expect.element(lessons).toHaveTextContent('12 closed errors have taught it.');
    await expect.element(lessons).toHaveTextContent('8 of 11 guesses were right.');
    await expect.element(lessons).toHaveTextContent('2 were partly right.');
    await expect.element(lessons).toHaveTextContent('1 was wrong.');
    await expect.element(lessons).toHaveTextContent('1 could not be compared.');
    expect(desk.calls.some((call) => call.path === '/api/lessons/stats?months=36')).toBe(true);
  });

  test('says when nothing taught it, and reads again after a failure', async () => {
    const desk = await openSettings('/connect', { agent: overview() });
    desk.override('GET /api/lessons/stats', 500, { error: 'internal' });
    await desk.go(PROJECT);

    await expect.element(testId('agent-lessons')).toHaveTextContent('The desk could not read this.');
    desk.restore('GET /api/lessons/stats');
    await button('Try again').click();

    await expect.element(testId('agent-lessons')).toHaveTextContent('No closed error has taught it yet.');
  });

  test('can be switched off while its figures cannot be read, and says that it does not know', async () => {
    const desk = await openSettings('/connect', { agent: overview() });
    desk.override('GET /api/agent', 500, { error: 'internal' });
    await desk.go(PROJECT);

    await expect.element(testId('agent-error')).toHaveTextContent('Today’s figures could not be loaded.');
    await expect.element(panelText()).toHaveTextContent('The AI agent is on here.');
    await expect.element(warning()).toHaveTextContent('The desk cannot say whether it runs.');
    await tick().click();
    await saveButton().click();
    await barSays('AI agent saved.');

    desk.restore('GET /api/agent');
    await button('Try again').click();
    await expect.element(panelText()).toHaveTextContent('The AI agent is off here.');
    expect(testId('agent-error').query()).toBeNull();
  });

  test('takes a refusal of the desk at the field', async () => {
    const desk = await open(PROJECT);
    desk.override('PATCH /api/projects/SHOP', 400, {
      error: 'invalid_project',
      problems: [{ field: 'agentDailyUsdCap', code: 'invalid' }],
    });

    await cap().fill('3');
    await saveButton().click();

    await expect.element(cap()).toHaveAccessibleDescription(new RegExp(AMOUNT.replaceAll('.', '\\.')));
    await expect.element(cap()).toHaveFocus();
    await expect.element(cap()).toHaveValue('3');
  });

  test('says that Farah saved first, keeps the limit and saves it on top of theirs', async () => {
    const desk = await open(PROJECT);
    await cap().fill('3');
    desk.change('SHOP', { agentDailyUsdCap: 9 });

    await saveButton().click();

    await barSays('Farah saved this first.');
    await expect.element(cap()).toHaveValue('3');
    await expect.element(cap()).toHaveAccessibleDescription('Farah saved “9”.');
    await barButton('Save mine').click();
    await barSays('Limit saved.');
    expect(desk.writes().at(-1)?.body).toEqual({ revision: 2, agentDailyUsdCap: 3 });
  });

  test('takes what Farah saved, also that the agent is off, when told to', async () => {
    const desk = await open(PROJECT);
    await cap().fill('3');
    desk.change('SHOP', { agentEnabled: false });

    await saveButton().click();

    await barSays('Farah saved this first.');
    await expect.element(tick()).not.toBeChecked();
    await barButton('Take theirs').click();
    expect(saveButton().query()).toBeNull();
    await expect.element(panelText()).toHaveTextContent('The AI agent is off here.');
    expect(desk.writes()).toHaveLength(1);
  });

  test('keeps what was typed while the desk is away, and says Saving while it waits', async () => {
    const desk = await open(PROJECT);
    desk.down('PATCH /api/projects/SHOP');
    await cap().fill('3');

    await saveButton().click();

    await barSays('Not saved. The desk does not answer.');
    await expect.element(cap()).toHaveValue('3');
    desk.hang('PATCH /api/projects/SHOP');
    await barButton('Try again').click();
    await barSays('Saving');
    await expect.element(cap()).toHaveAttribute('readonly');
    await expect.element(page.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-busy', 'true');
  });

  test('keeps what was typed when the session has ended', async () => {
    const desk = await open(PROJECT);
    desk.override('PATCH /api/projects/SHOP', 401, { error: 'unauthenticated' });
    await cap().fill('3');

    await saveButton().click();

    await expect.element(testId('session-ended-dialog')).toHaveTextContent('Nothing was sent');
    expect(barText()).toBe('');
    await page.getByRole('button', { name: 'Back to the page' }).click();
    await expect.element(cap()).toHaveValue('3');
  });

  test('asks before it is left with a limit that is not saved', async () => {
    const desk = await open(PROJECT);
    await cap().fill('3');

    await link('Model and limit of the desk').click();
    await question().getByRole('button', { name: 'Stay' }).click();
    expect(desk.path()).toBe(PROJECT);
    await link('Model and limit of the desk').click();
    await question().getByRole('button', { name: 'Leave' }).click();

    await expect.poll(desk.path).toBe(DESK);
    expect(desk.writes()).toEqual([]);
  });

  test('is changed and saved with the keyboard alone', async () => {
    const desk = await open(PROJECT);
    await tabTo(() => cap().element());
    await userEvent.keyboard('4{Enter}');

    await barSays('Limit saved.');
    await tabTo(() => tick().element());
    await userEvent.keyboard(' ');
    await tabTo(() => saveButton().element());
    await userEvent.keyboard('{Enter}');

    await barSays('AI agent saved.');
    expect(desk.writes()).toHaveLength(2);
  });
});

describe('Settings › Model and limit of the AI agent', () => {
  test('says what was spent today of the limit, and what each project spent', async () => {
    await open(DESK, {
      agent: overview({
        projects: [
          agentToday('SHOP', 'Online shop', true, null, 0.87),
          agentToday('KIOSK', 'Kiosk', true, 0.5, 0, { project_cap_too_low: 2 }),
          agentToday('PORTAL', 'Portal', false, null, 0, { agent_off: 1 }),
          agentToday('BACK', 'Back office', true, 2, 0.34),
          agentToday('DOCS', 'Docs', false, null, 0.25),
        ],
      }),
    });

    await expect.element(panelText()).toHaveTextContent('The AI agent spent $1.21 of $5 today.');
    await expect.element(warning()).toHaveTextContent('The limit of Kiosk is too low.');
    await expect.poll(() => document.title).toBe('Model and limit · Settings · Acme Desk');
    await expect.element(testId('agent-today')).toHaveTextContent('Online shop');
    expect(tableRows()).toEqual([
      'Online shop | $0.87 | ',
      'Kiosk | $0 of $0.50 | 2 runs skipped, its limit was too low.',
      'Portal | Off | 1 run skipped.',
      'Back office | $0.34 of $2 | ',
      'Docs | $0.25, off | ',
    ]);
    await expect.element(link('Kiosk').first()).toHaveAttribute('href', '/settings/projects/KIOSK/agent');
  });

  test('shows the price in and out behind each model', async () => {
    await open(DESK);

    await expect.element(testId('agent-model')).toHaveTextContent('Claude Opus 5.6, $4 in, $20 out');
    await expect.element(testId('agent-model')).toHaveAccessibleDescription('Per million tokens.');
    await choose('Claude Haiku 5.5, $0.10 in, $0.50 out');

    await expect
      .element(testId('agent-model'))
      .toHaveAccessibleDescription('Per million tokens. Very long errors cost more.');
    await expect.element(deskCap()).toHaveAccessibleDescription('A run starts only while $0.02 is left.');
  });

  test('saves the limit, takes it back with Undo, and says at once when nothing would run', async () => {
    const desk = await open(DESK);

    await deskCap().fill('0');
    await expect.element(deskCap()).toHaveAccessibleDescription('With 0 the AI agent never runs.');
    await deskCap().fill('0.7');
    await expect.element(deskCap()).toHaveAccessibleDescription('Too little. 1 run needs $0.71.');
    await deskCap().fill('9');
    await saveButton().click();

    await barSays('Limit saved.');
    await expect.element(panelText()).toHaveTextContent('The AI agent spent $1.21 of $9 today.');
    await barButton('Undo').click();
    await barSays('Undone.');
    await expect.element(deskCap()).toHaveValue('5');
    expect(desk.writes().map((call) => call.body)).toEqual([
      { model: 'claude-opus-5-6', dailyUsdCap: 9, custom: null },
      { model: 'claude-opus-5-6', dailyUsdCap: 5, custom: null },
    ]);
  });

  test('takes a model that is not listed with its 4 prices and 2 ticks', async () => {
    const desk = await open(DESK);
    await choose('Another model');

    await testId('agent-model-id').fill('gpt-1');
    await saveButton().click();

    await expect.element(testId('agent-model-id')).toHaveAccessibleDescription('Write it like claude-opus-5-6.');
    await expect.element(testId('agent-model-id')).toHaveFocus();
    await expect.element(testId('agent-rate-input')).toHaveAccessibleDescription('Above 0.');
    await testId('agent-model-id').fill('claude-next-6');
    await testId('agent-rate-input').fill('6');
    await testId('agent-rate-output').fill('30');
    await testId('agent-rate-cacheRead').fill('20000');
    await testId('agent-rate-cacheWrite').fill('7.5');
    await saveButton().click();
    await expect.element(testId('agent-rate-cacheRead')).toHaveAccessibleDescription('At most 10,000.');
    await testId('agent-rate-cacheRead').fill('0.6');
    await page.getByRole('checkbox', { name: 'It takes an effort setting' }).click();
    await expect
      .element(page.getByRole('checkbox', { name: 'It takes a task budget' }))
      .toHaveAccessibleDescription('Tick only what its documentation names. Otherwise runs fail.');
    await saveButton().click();

    await barSays('Saved.');
    expect(desk.writes()).toEqual([
      {
        method: 'PUT',
        path: '/api/agent',
        body: {
          model: 'claude-next-6',
          dailyUsdCap: 5,
          custom: { price: { input: 6, output: 30, cacheRead: 0.6, cacheWrite: 7.5 }, effort: true, taskBudget: false },
        },
      },
    ]);
  });

  test('brings a model that is not listed back with Undo, prices and ticks included', async () => {
    const custom = { price: RATES(6, 30, 0.6, 7.5), effort: true, taskBudget: false };
    const desk = await open(DESK, {
      agent: overview({ settings: { model: 'claude-next-6', dailyUsdCap: 5, custom } }),
    });
    await choose('Claude Opus 5.6, $4 in, $20 out');
    await saveButton().click();
    await barSays('Model saved.');

    await barButton('Undo').click();

    await barSays('Undone.');
    await expect.element(testId('agent-model-id')).toHaveValue('claude-next-6');
    await expect.element(testId('agent-rate-output')).toHaveValue('30');
    expect(desk.writes().at(-1)?.body).toEqual({ model: 'claude-next-6', dailyUsdCap: 5, custom });
  });

  test('asks for no prices for a listed model typed by hand', async () => {
    const desk = await open(DESK);
    await choose('Another model');

    await testId('agent-model-id').fill('claude-haiku-5-5');

    await expect.element(testId('agent-custom')).toHaveTextContent('The desk knows its price.');
    await saveButton().click();
    await expect
      .poll(() => desk.writes().at(-1)?.body)
      .toEqual({
        model: 'claude-haiku-5-5',
        dailyUsdCap: 5,
        custom: null,
      });
  });

  test.each([
    {
      name: 'no key',
      agent: overview({ hasApiKey: false }),
      say: 'The AI agent does not run.',
      shown: ['It has no Anthropic API key. Whoever runs the desk sets it.'],
    },
    {
      name: 'settings that cannot be read',
      agent: overview({ settingsReadable: false }),
      say: 'The AI agent does not run.',
      shown: ['Its settings cannot be read. Enter the limit again and save.'],
    },
    {
      name: 'a model without a price',
      agent: overview({ priceKnown: false, settings: settingsOf('claude-retired-1', 5) }),
      say: 'The AI agent does not run.',
      shown: ['Its model has no price.'],
    },
    {
      name: 'a limit used up',
      agent: overview({ spentUsd: 4.62 }),
      say: 'The AI agent has stopped for today.',
      shown: ['$4.62 of $5 is spent.'],
    },
    {
      name: 'a limit of 0',
      agent: overview({ settings: settingsOf('claude-opus-5-6', 0) }),
      say: 'The AI agent is off in every project.',
      shown: ['Its limit is $0.'],
    },
    {
      name: 'no key and a model without a price',
      agent: overview({ hasApiKey: false, priceKnown: false, settings: settingsOf('claude-retired-1', 5) }),
      say: 'The AI agent does not run.',
      shown: ['It has no Anthropic API key. Whoever runs the desk sets it.', 'Its model has no price.'],
    },
  ])('says why it does not run with $name', async ({ agent, say, shown }) => {
    await open(DESK, { agent });

    await expect.element(panelText()).toHaveTextContent(say);
    for (const text of shown) await expect.element(panelText()).toHaveTextContent(text);
    if (!agent.hasApiKey) {
      await expect
        .element(testId('settings-desk-agent'))
        .toHaveTextContent('Set ANTHROPIC_API_KEY and restart the desk.');
    }
  });

  test('asks for the limit again while the stored settings cannot be read', async () => {
    const desk = await open(DESK, { agent: overview({ settingsReadable: false }) });

    await expect.element(deskCap()).toHaveValue('');
    await deskCap().fill('0');
    await saveButton().click();

    await barSays('Limit saved.');
    await expect.element(panelText()).toHaveTextContent('The AI agent is off in every project.');
    expect(desk.writes().at(-1)?.body).toEqual({ model: 'claude-opus-5-6', dailyUsdCap: 0, custom: null });
    expect(page.getByRole('button', { name: 'Undo', exact: true }).query()).toBeNull();
  });

  test('says that somebody else saved first, and saves on top of theirs only when told to', async () => {
    const desk = await open(DESK);
    await deskCap().fill('9');
    desk.state.agent = { ...desk.state.agent, settings: settingsOf('claude-haiku-5-5', 1) };

    await saveButton().click();

    await barSays('Somebody else saved this first.');
    expect(desk.writes()).toEqual([]);
    await expect.element(deskCap()).toHaveValue('9');
    await expect.element(deskCap()).toHaveAccessibleDescription(/Somebody else saved “1”\./);
    await expect.element(testId('agent-model')).toHaveTextContent('Claude Haiku 5.5');
    await barButton('Save mine').click();

    await barSays('Limit saved.');
    expect(desk.writes().map((call) => call.body)).toEqual([
      { model: 'claude-haiku-5-5', dailyUsdCap: 9, custom: null },
    ]);
  });

  test('puts a refusal of the desk at its field', async () => {
    const desk = await open(DESK);
    await choose('Another model');
    await testId('agent-model-id').fill('claude-next-6');
    for (const field of ['input', 'output', 'cacheRead', 'cacheWrite']) await testId(`agent-rate-${field}`).fill('1');
    desk.override('PUT /api/agent', 400, { error: 'price_required' });

    await saveButton().click();

    await expect.element(testId('agent-rate-input')).toHaveAccessibleDescription('A model not listed needs 4 prices.');
    await expect.element(testId('agent-rate-input')).toHaveFocus();
  });

  test('keeps what was typed while the desk is away, or the session has ended', async () => {
    const desk = await open(DESK);
    desk.down('PUT /api/agent');
    await deskCap().fill('9');

    await saveButton().click();

    await barSays('Not saved. The desk does not answer.');
    desk.restore('PUT /api/agent');
    desk.override('PUT /api/agent', 401, { error: 'unauthenticated' });
    await barButton('Try again').click();
    await expect.element(testId('session-ended-dialog')).toHaveTextContent('Nothing was sent');
    await page.getByRole('button', { name: 'Back to the page' }).click();
    await expect.element(deskCap()).toHaveValue('9');
  });

  test('says Saving until the desk has answered, and sends nothing twice', async () => {
    const desk = await open(DESK);
    desk.hang('PUT /api/agent');
    await deskCap().fill('9');

    await saveButton().click();

    await barSays('Saving');
    await expect.element(page.getByRole('button', { name: 'Save' })).toHaveAttribute('aria-busy', 'true');
    await deskCap().click();
    await userEvent.keyboard('{Enter}');
    expect(desk.writes()).toHaveLength(1);
  });

  test('reads the figures again by itself, and never replaces what is being typed', async () => {
    const desk = await open(DESK);
    await deskCap().fill('9');
    desk.state.agent = overview({ spentUsd: 2.5, settings: settingsOf('claude-opus-5-6', 4) });

    window.dispatchEvent(new Event('focus'));

    await expect.element(panelText()).toHaveTextContent('The AI agent spent $2.50 of $4 today.');
    await expect.element(deskCap()).toHaveValue('9');
  });

  test('keeps its rows and says from when they are while the desk does not answer', async () => {
    const desk = await open(DESK);
    desk.down('GET /api/agent');

    window.dispatchEvent(new Event('focus'));

    await expect.element(warning()).toHaveTextContent('The desk does not answer.');
    await expect.element(testId('agent-today')).toBeVisible();
  });

  test('asks before it is left with a change that is not saved', async () => {
    const desk = await open(DESK);
    await deskCap().fill('9');

    await link('People').click();
    await question().getByRole('button', { name: 'Stay' }).click();

    expect(desk.path()).toBe(DESK);
  });

  test('is changed and saved with the keyboard alone', async () => {
    const desk = await open(DESK);
    await tabTo(() => testId('agent-model').element());
    await userEvent.keyboard('{Enter}');
    await expect.element(page.getByRole('option', { name: 'Claude Opus 5.6, $4 in, $20 out' })).toHaveFocus();
    await userEvent.keyboard('{ArrowDown}');
    await expect.element(page.getByRole('option', { name: 'Claude Haiku 5.5, $0.10 in, $0.50 out' })).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.element(testId('agent-model')).toHaveTextContent('Claude Haiku 5.5');
    await tabTo(() => deskCap().element());
    await userEvent.keyboard('{End}{Backspace}7{Enter}');

    await expect
      .poll(() => desk.writes().at(-1)?.body)
      .toEqual({
        model: 'claude-haiku-5-5',
        dailyUsdCap: 7,
        custom: null,
      });
  });
});

describe('the agent pages in their states', () => {
  test.each([PROJECT, DESK])('tell a member of %s to ask an admin', async (path) => {
    const desk = await openSettings(path, { role: 'member' });

    await expect.element(testId('settings-forbidden')).toHaveTextContent('Settings are for admins.');
    expect(desk.calls.some((call) => call.path === '/api/agent')).toBe(false);
    expect(desk.writes()).toEqual([]);
  });

  test.each([390, 820, 1440])('of a project have no finding at %d pixels, in both themes', async (width) => {
    await page.viewport(width, 2400);
    const { SHOP } = await import('./settings-desk.tsx');
    const desk = await open(PROJECT, {
      projects: [{ ...SHOP, agentDailyUsdCap: 0.5 }],
      agent: overview({ projects: [agentToday('SHOP', 'Online shop', true, 0.5, 0.1, { project_cap_too_low: 2 })] }),
      lessons: [
        {
          month: '2026-12',
          project: 'SHOP',
          total: 3,
          confirmed: 1,
          partial: 1,
          missed: 1,
          noFixPr: 0,
          noPrediction: 0,
        },
      ],
    });
    desk.change('SHOP', { agentEnabled: false });
    await cap().fill('2,50');
    await saveButton().click();
    await expect.element(cap()).toHaveAttribute('aria-invalid', 'true');

    await settled();
    await expect.poll(sideways).toEqual([]);
    window.scrollTo(0, 0);
    await inBothModes();
  });

  test.each([390, 820, 1440])('of the desk have no finding at %d pixels, in both themes', async (width) => {
    await page.viewport(width, 2400);
    const long = 'PaymentProviderIntegrationForReturningCustomersWithVouchersAndSubscriptions';
    await open(DESK, {
      agent: overview({
        hasApiKey: false,
        projects: [
          agentToday('SHOP', long, true, 0.5, 0, { project_cap_too_low: 2, daily_cap: 1 }),
          agentToday('KIOSK', 'Kiosk', false, null, 0.34, { agent_off: 3 }),
        ],
      }),
    });
    await choose('Another model');
    await saveButton().click();
    await expect.element(testId('agent-model-id')).toHaveAttribute('aria-invalid', 'true');

    await settled();
    await expect.poll(sideways).toEqual([]);
    window.scrollTo(0, 0);
    await inBothModes();
  });
});

describe('Try again on what the AI agent learned', () => {
  test('hands the focus to the heading of its lessons', async () => {
    const desk = await openSettings(PROJECT);
    desk.override('GET /api/lessons/stats', 500, { error: 'internal' });
    await expect.element(testId('agent-lessons')).toHaveTextContent('The desk could not read this.');
    const again = testId('agent-lessons').getByRole('button', { name: 'Try again' }).element();
    again.focus();
    desk.restore('GET /api/lessons/stats');
    again.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    await expect.element(testId('agent-lessons')).not.toHaveTextContent('could not read');
    await expect.element(page.getByRole('heading', { name: 'Learned from closed errors' })).toHaveFocus();
  });
});
