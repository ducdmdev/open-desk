import { worstCaseTurnUsd } from '@desk/agent/pricing.ts';
import { DEFAULT_AGENT_LIMITS } from '@desk/agent/request.ts';
import { listedModels } from '@desk/domain/agent-models.ts';
import { brokenVoice } from '@tests/fixtures/voice-rules.ts';
import {
  deskCapHint,
  deskPanel,
  deskReasons,
  lessonSentences,
  lessonsOf,
  modelOption,
  needsUsd,
  ownBlock,
  projectCapHint,
  projectPanel,
  skippedSentences,
  typedUsd,
  usd,
} from '@web/agent-model.ts';
import type { AgentOverview, AgentProjectToday, LessonStats } from '@web/api.ts';
import { describe, expect, test } from 'vitest';

const NO_SKIPS: AgentProjectToday['skipped'] = {
  agent_off: 0,
  daily_cap: 0,
  project_cap: 0,
  daily_cap_too_low: 0,
  project_cap_too_low: 0,
  unknown_price: 0,
  settings_unreadable: 0,
};

const project = (fields: Partial<AgentProjectToday> = {}): AgentProjectToday => ({
  key: 'SHOP',
  name: 'Online shop',
  agentEnabled: true,
  dailyUsdCap: null,
  spentUsd: 0,
  skipped: NO_SKIPS,
  ...fields,
});

const OPUS = 'claude-opus-5-6';
const NEEDS = 0.71;

type Setting = {
  key?: boolean;
  readable?: boolean;
  model?: string;
  cap?: number;
  spent?: number;
  projects?: AgentProjectToday[];
};

function overview({
  key = true,
  readable = true,
  model = OPUS,
  cap = 5,
  spent = 1.21,
  projects = [],
}: Setting = {}): AgentOverview {
  return {
    hasApiKey: key,
    settings: { model, dailyUsdCap: cap, custom: null },
    settingsReadable: readable,
    priceKnown: listedModels().some((entry) => entry.model === model),
    models: [...listedModels()],
    spentUsd: spent,
    projects,
  };
}

const texts = (warnings: readonly { kind: string; text?: string; tail?: string; name?: string }[]) =>
  warnings.map((warning) => warning.text ?? warning.tail ?? warning.name ?? warning.kind);

describe('what one run needs', () => {
  test('is the worst case of its first request, as the budget sets it aside', () => {
    for (const { model, price } of listedModels()) {
      const reserve = worstCaseTurnUsd(price, {
        promptTokens: 14_000,
        maxOutputTokens: DEFAULT_AGENT_LIMITS.maxTokens,
      });
      expect([model, needsUsd(price)]).toEqual([model, Math.max(0.01, Math.round(reserve * 100) / 100)]);
    }
  });

  test('is the amount the documentation names', () => {
    const needs = Object.fromEntries(listedModels().map(({ model, price }) => [model, needsUsd(price)]));

    expect(needs).toMatchObject({
      'claude-fable-5-2': 1.42,
      'claude-opus-5-6': 0.71,
      'claude-sonnet-5-6': 0.36,
      'claude-haiku-5-5': 0.02,
    });
  });
});

describe('why the agent does not run on the desk', () => {
  test.each([
    { name: 'nothing', setting: {}, reasons: [] },
    { name: 'no key', setting: { key: false }, reasons: ['key'] },
    { name: 'broken settings', setting: { readable: false }, reasons: ['settings'] },
    { name: 'no price', setting: { model: 'claude-retired-1' }, reasons: ['price'] },
    { name: 'a limit of 0', setting: { cap: 0 }, reasons: ['zero'] },
    { name: 'a limit too small', setting: { cap: 0.7 }, reasons: ['little'] },
    { name: 'a limit used up', setting: { spent: 4.3 }, reasons: ['reached'] },
    { name: 'no key and broken settings', setting: { key: false, readable: false }, reasons: ['key', 'settings'] },
    { name: 'no key and no price', setting: { key: false, model: 'claude-retired-1' }, reasons: ['key', 'price'] },
    { name: 'no key and a limit of 0', setting: { key: false, cap: 0 }, reasons: ['key', 'zero'] },
    { name: 'no key and a limit used up', setting: { key: false, spent: 5 }, reasons: ['key', 'reached'] },
    { name: 'no price and a limit of 0', setting: { model: 'claude-retired-1', cap: 0 }, reasons: ['price', 'zero'] },
    { name: 'no price and money spent', setting: { model: 'claude-retired-1', spent: 9 }, reasons: ['price'] },
    { name: 'broken settings and money spent', setting: { readable: false, spent: 9 }, reasons: ['settings'] },
  ])('names $name', ({ setting, reasons }) => {
    expect(deskReasons(overview(setting))).toEqual(reasons);
  });

  test('takes exactly the need as enough', () => {
    expect(deskReasons(overview({ cap: NEEDS, spent: 0 }))).toEqual([]);
    expect(deskReasons(overview({ cap: 5, spent: 5 - NEEDS }))).toEqual([]);
  });

  test.each([
    { setting: {}, say: 'The AI agent spent $1.21 of $5 today.', sub: null, warnings: [] },
    {
      setting: { cap: 0 },
      say: 'The AI agent is off in every project.',
      sub: 'Its limit is $0. $1.21 spent today.',
      warnings: [],
    },
    { setting: { spent: 4.3 }, say: 'The AI agent has stopped for today.', sub: '$4.30 of $5 is spent.', warnings: [] },
    {
      setting: { key: false },
      say: 'The AI agent does not run.',
      sub: '$1.21 spent today.',
      warnings: ['It has no Anthropic API key. Whoever runs the desk sets it.'],
    },
    {
      setting: { readable: false },
      say: 'The AI agent does not run.',
      sub: '$1.21 spent today.',
      warnings: ['Its settings cannot be read. Enter the limit again and save.'],
    },
    {
      setting: { model: 'claude-retired-1' },
      say: 'The AI agent does not run.',
      sub: '$1.21 spent today.',
      warnings: ['Its model has no price.'],
    },
    {
      setting: { cap: 0.5 },
      say: 'The AI agent does not run.',
      sub: '$1.21 spent today.',
      warnings: ['$0.50 is too little for 1 run.'],
    },
    {
      setting: { key: false, spent: 5 },
      say: 'The AI agent does not run.',
      sub: null,
      warnings: ['It has no Anthropic API key. Whoever runs the desk sets it.', '$5 of $5 is spent.'],
    },
    {
      setting: { key: false, cap: 0 },
      say: 'The AI agent does not run.',
      sub: '$1.21 spent today.',
      warnings: ['It has no Anthropic API key. Whoever runs the desk sets it.', 'Its limit is $0.'],
    },
  ])('says on the desk page "$say"', ({ setting, say, sub, warnings }) => {
    const panel = deskPanel(overview(setting));

    expect([panel.say, panel.sub, texts(panel.warnings)]).toEqual([say, sub, warnings]);
  });

  test('names a project whose limit is too small, or counts them', () => {
    const kiosk = project({ key: 'KIOSK', name: 'Store kiosk', dailyUsdCap: 0.5 });
    const off = project({ key: 'PORTAL', name: 'Portal', dailyUsdCap: 0.5, agentEnabled: false });
    const zero = project({ key: 'BACK', name: 'Back office', dailyUsdCap: 0 });

    expect(deskPanel(overview({ projects: [kiosk, off, zero] })).warnings).toEqual([
      { kind: 'low', key: 'KIOSK', name: 'Store kiosk' },
    ]);
    expect(texts(deskPanel(overview({ projects: [kiosk, { ...kiosk, key: 'K2' }] })).warnings)).toEqual([
      'The limits of 2 projects are too low.',
    ]);
    expect(deskPanel(overview({ key: false, projects: [kiosk] })).warnings).toHaveLength(1);
  });
});

describe('what the panel says was spent', () => {
  test('is said whether the agent runs or not, and never twice', () => {
    const settings: Setting[] = [{}, { cap: 0 }, { key: false }, { readable: false }, { spent: 4.3 }, { spent: 0 }];
    for (const setting of settings) {
      const panel = deskPanel(overview(setting));
      const said = [panel.say, panel.sub ?? '', ...texts(panel.warnings)].join(' ');
      expect(said).toMatch(/(spent today\.|of \$5 today\.|of \$5 is spent\.)/);
      expect(said.match(/spent/g)).toHaveLength(1);
    }
    expect(deskPanel(overview({ key: false, spent: 0 })).sub).toBe('$0 spent today.');
  });
});

describe('the agent in one project', () => {
  test.each([
    { own: project(), block: null },
    { own: project({ agentEnabled: false, dailyUsdCap: 0 }), block: 'off' },
    { own: project({ dailyUsdCap: 0 }), block: 'zero' },
    { own: project({ dailyUsdCap: 0.5 }), block: 'little' },
    { own: project({ dailyUsdCap: 1, spentUsd: 0.3 }), block: 'reached' },
    { own: project({ dailyUsdCap: 1, spentUsd: 1 - NEEDS }), block: null },
  ])('is $block with the limit $own.dailyUsdCap and $own.spentUsd spent', ({ own, block }) => {
    expect(ownBlock(overview(), own)).toBe(block);
  });

  test.each([
    { setting: {}, own: project(), say: 'The AI agent describes new errors.', sub: '$0 spent today.', warnings: [] },
    {
      setting: {},
      own: project({ spentUsd: 0.87 }),
      say: 'The AI agent describes new errors.',
      sub: '$0.87 spent today.',
      warnings: [],
    },
    {
      setting: {},
      own: project({ spentUsd: 0.2, dailyUsdCap: 2 }),
      say: 'The AI agent describes new errors.',
      sub: '$0.20 of $2 spent today.',
      warnings: [],
    },
    {
      setting: {},
      own: project({ agentEnabled: false, spentUsd: 0.4, skipped: { ...NO_SKIPS, agent_off: 2 } }),
      say: 'The AI agent is off here.',
      sub: '$0.40 spent today.',
      warnings: [],
    },
    {
      setting: {},
      own: project({ dailyUsdCap: 0 }),
      say: 'The AI agent does not run here.',
      sub: 'Its limit is $0. $0 spent today.',
      warnings: [],
    },
    {
      setting: {},
      own: project({ dailyUsdCap: 0.5 }),
      say: 'The AI agent does not run here.',
      sub: '$0 spent today.',
      warnings: ['Its limit is too low.'],
    },
    {
      setting: {},
      own: project({ dailyUsdCap: 0.5, skipped: { ...NO_SKIPS, project_cap_too_low: 2 } }),
      say: 'The AI agent does not run here.',
      sub: '$0 spent today.',
      warnings: ['2 runs skipped, its limit was too low. Raise it to $0.71 or more.'],
    },
    {
      setting: {},
      own: project({ dailyUsdCap: 1, spentUsd: 0.6, skipped: { ...NO_SKIPS, project_cap: 14 } }),
      say: 'The AI agent has stopped for today.',
      sub: '$0.60 of $1 is spent.',
      warnings: ['14 runs skipped, its limit was used up. Ask again on the ticket.'],
    },
    {
      setting: {},
      own: project({ skipped: { ...NO_SKIPS, agent_off: 1 } }),
      say: 'The AI agent describes new errors.',
      sub: '$0 spent today.',
      warnings: ['1 run skipped. Ask again on the ticket.'],
    },
    {
      setting: { key: false },
      own: project(),
      say: 'The AI agent does not run.',
      sub: '$0 spent today.',
      warnings: ['It has no Anthropic API key. Whoever runs the desk sets it.'],
    },
    {
      setting: { readable: false },
      own: project(),
      say: 'The AI agent does not run.',
      sub: '$0 spent today.',
      warnings: ['check'],
    },
    {
      setting: { model: 'claude-retired-1' },
      own: project(),
      say: 'The AI agent does not run.',
      sub: '$0 spent today.',
      warnings: ['check'],
    },
    {
      setting: { cap: 0 },
      own: project(),
      say: 'The AI agent does not run.',
      sub: '$0 spent today.',
      warnings: ['is too low.'],
    },
    {
      setting: { spent: 5 },
      own: project({ spentUsd: 3, skipped: { ...NO_SKIPS, daily_cap: 1 } }),
      say: 'The AI agent has stopped for today.',
      sub: '$3 spent today.',
      warnings: ['is used up.', '1 run skipped today.'],
    },
    {
      setting: { key: false, readable: false },
      own: project(),
      say: 'The AI agent does not run.',
      sub: '$0 spent today.',
      warnings: ['It has no Anthropic API key. Whoever runs the desk sets it.', 'check'],
    },
    {
      setting: { model: 'claude-retired-1', key: false },
      own: project({ agentEnabled: false }),
      say: 'The AI agent is off here.',
      sub: '$0 spent today.',
      warnings: [],
    },
  ])('says "$say" with the desk $setting', ({ setting, own, say, sub, warnings }) => {
    const panel = projectPanel(overview(setting), own);

    expect([panel.say, panel.sub, texts(panel.warnings)]).toEqual([say, sub, warnings]);
  });
});

describe('runs skipped today', () => {
  test('says how many, and why, one reason a sentence', () => {
    expect(
      skippedSentences({
        agent_off: 1,
        daily_cap: 2,
        project_cap: 1,
        daily_cap_too_low: 1,
        project_cap_too_low: 3,
        unknown_price: 1,
        settings_unreadable: 1,
      }),
    ).toEqual([
      '1 run skipped.',
      '2 runs skipped, the desk’s limit was used up.',
      '1 run skipped, its limit was used up.',
      '1 run skipped, the desk’s limit was too low.',
      '3 runs skipped, its limit was too low.',
      '1 run skipped, the model had no price.',
      '1 run skipped, the settings could not be read.',
    ]);
    expect(skippedSentences(NO_SKIPS)).toEqual([]);
  });
});

describe('an amount under the limit field', () => {
  test.each([
    ['', { text: 'Empty: the limit of the desk, $5.', warn: false }],
    ['0', { text: 'With 0 the AI agent never runs here.', warn: true }],
    ['0.5', { text: 'Too little. 1 run needs $0.71.', warn: true }],
    ['$2', { text: 'A run starts only while $0.71 is left.', warn: false }],
    ['7', { text: 'The limit of the desk, $5, comes first.', warn: false }],
    ['2,50', { text: 'A run starts only while $0.71 is left.', warn: false }],
  ])('of a project reads %j', (typed, hint) => {
    expect(projectCapHint(typed, overview())).toEqual(hint);
  });

  test('of a project says nothing it does not know', () => {
    expect(projectCapHint('', overview({ readable: false }))).toEqual({
      text: 'Empty: the limit of the desk.',
      warn: false,
    });
    expect(projectCapHint('3', overview({ model: 'claude-retired-1' }))).toBeNull();
  });

  test.each([
    ['0', { text: 'With 0 the AI agent never runs.', warn: true }],
    ['0.70', { text: 'Too little. 1 run needs $0.71.', warn: true }],
    ['0.71', { text: 'A run starts only while $0.71 is left.', warn: false }],
    ['', { text: 'A run starts only while $0.71 is left.', warn: false }],
  ])('of the desk reads %j', (typed, hint) => {
    expect(deskCapHint(typed, listedModels()[1]?.price ?? null)).toEqual(hint);
  });

  test('of the desk says nothing about what a run needs without a price', () => {
    expect(deskCapHint('0.001', null)).toBeNull();
    expect(deskCapHint('0', null)).toEqual({ text: 'With 0 the AI agent never runs.', warn: true });
  });
});

describe('money and models', () => {
  test('writes dollars with 2 digits, or none for a whole amount', () => {
    expect([0, 0.004, 0.5, 5, 0.87, 100_000, 1_234.5].map(usd)).toEqual([
      '$0',
      'under $0.01',
      '$0.50',
      '$5',
      '$0.87',
      '$100,000',
      '$1,234.50',
    ]);
    expect([null, 0, 2.5, 1, 0.125, 0.0000001].map(typedUsd)).toEqual(['', '0', '2.50', '1', '0.125', '0.0000001']);
  });

  test('names each listed model with what it costs', () => {
    expect(listedModels().map(modelOption)).toEqual([
      'Claude Fable 5.2, $8 in, $40 out',
      'Claude Opus 5.6, $4 in, $20 out',
      'Claude Opus 5.5, $4 in, $20 out',
      'Claude Sonnet 5.6, $2 in, $10 out',
      'Claude Sonnet 5.5, $2 in, $10 out',
      'Claude Haiku 5.5, $0.10 in, $0.50 out',
    ]);
  });
});

describe('what the agent learned from closed tickets', () => {
  const month = (name: string, fields: Partial<LessonStats['months'][number]>): LessonStats['months'][number] => ({
    month: name,
    project: 'SHOP',
    total: 0,
    confirmed: 0,
    partial: 0,
    missed: 0,
    noFixPr: 0,
    noPrediction: 0,
    ...fields,
  });

  const stats: LessonStats = {
    months: [
      month('2026-12', { total: 6, confirmed: 4, partial: 1, missed: 0, noFixPr: 1 }),
      month('2026-11', { total: 6, confirmed: 4, partial: 1, missed: 1 }),
      month('2026-11', { project: 'KIOSK', total: 9, confirmed: 9 }),
    ],
  };

  test('adds up the months of the project only', () => {
    expect(lessonSentences(lessonsOf(stats, 'SHOP'))).toEqual([
      '12 closed errors have taught it.',
      '8 of 11 guesses were right.',
      '2 were partly right.',
      '1 was wrong.',
      '1 could not be compared.',
    ]);
  });

  test.each([
    [{ total: 0 }, ['No closed error has taught it yet.']],
    [{ total: 1, confirmed: 1 }, ['1 closed error has taught it.', '1 of 1 guess was right.']],
    [
      { total: 2, noFixPr: 1, noPrediction: 1 },
      ['2 closed errors have taught it.', 'None could be compared with a fix.'],
    ],
    [{ total: 3, missed: 3 }, ['3 closed errors have taught it.', '0 of 3 guesses were right.', '3 were wrong.']],
    [
      { total: 2, confirmed: 1, missed: 1 },
      ['2 closed errors have taught it.', '1 of 2 guesses was right.', '1 was wrong.'],
    ],
  ])('says %o as %j', (fields, sentences) => {
    expect(lessonSentences(lessonsOf({ months: [month('2026-12', fields)] }, 'SHOP'))).toEqual(sentences);
  });
});

describe('the words of the agent pages', () => {
  test('are short sentences', () => {
    const settings: Setting[] = [
      {},
      { key: false, spent: 5 },
      { readable: false },
      { model: 'claude-retired-1', cap: 0 },
      { cap: 0.5 },
      { spent: 4.9 },
    ];
    const owns = [
      project({ spentUsd: 0.87, dailyUsdCap: 2 }),
      project({ dailyUsdCap: 0, skipped: { ...NO_SKIPS, project_cap_too_low: 2, settings_unreadable: 1 } }),
      project({ agentEnabled: false }),
    ];
    const sentences = settings.flatMap((setting) => {
      const desk = deskPanel(overview(setting));
      return [
        desk.say,
        desk.sub ?? '',
        ...texts(desk.warnings),
        ...owns.flatMap((own) => {
          const panel = projectPanel(overview(setting), own);
          return [panel.say, panel.sub ?? '', ...texts(panel.warnings)];
        }),
        projectCapHint('0.5', overview(setting))?.text ?? '',
        deskCapHint('', listedModels()[0]?.price ?? null)?.text ?? '',
      ];
    });

    expect(sentences.flatMap(brokenVoice)).toEqual([]);
  });
});
