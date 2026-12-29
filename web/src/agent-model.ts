import type { AgentModelView, AgentOverview, AgentProjectToday, LessonStats } from '@web/api.ts';
import { count, number } from '@web/say.ts';

const MAX_DAILY_USD = 100_000;

const AMOUNT = /^(?:\d+(?:\.\d*)?|\.\d+)$/;

export function usdOf(value: string): number | null | 'invalid' {
  const text = value.trim();
  if (text === '') return null;
  if (!AMOUNT.test(text)) return 'invalid';
  const amount = Number(text);
  return amount <= MAX_DAILY_USD ? amount : 'invalid';
}

export function typedAmount(value: string): number | null | 'invalid' {
  return usdOf(value.trim().replace(/^\$/, ''));
}

export const AMOUNT_SENTENCE = 'An amount from 0 to 100,000, such as 2.50.';

const CENTS = new Intl.NumberFormat('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function usd(value: number): string {
  if (value > 0 && value < 0.01) return 'under $0.01';
  return `$${Number.isInteger(value) ? number(value) : CENTS.format(value)}`;
}

export function typedUsd(value: number | null): string {
  if (value === null) return '';
  if (Number.isInteger(value)) return String(value);
  return value.toLocaleString('en-US', { useGrouping: false, minimumFractionDigits: 2, maximumFractionDigits: 10 });
}

type Price = AgentModelView['price'] | NonNullable<AgentOverview['settings']['custom']>['price'];

const PROMPT_TOKENS = 14_000;
const OUTPUT_TOKENS = 32_000;
const PER_TOKEN = 1_000_000;

export function needsUsd(price: Price): number {
  const prompt = Math.max(price.input, price.cacheWrite, price.cacheRead) * PROMPT_TOKENS;
  const reserve = (prompt + price.output * OUTPUT_TOKENS) / PER_TOKEN;
  return Math.max(0.01, Math.round(reserve * 100) / 100);
}

function modelName(model: string): string {
  const [maker = '', family = '', ...version] = model.split('-');
  const capital = (word: string) => `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
  return `${capital(maker)} ${capital(family)} ${version.join('.')}`;
}

export function modelOption({ model, price }: AgentModelView): string {
  return `${modelName(model)}, ${usd(price.input)} in, ${usd(price.output)} out`;
}

function priceOf(overview: AgentOverview): Price | null {
  const listed = overview.models.find((entry) => entry.model === overview.settings.model);
  return listed?.price ?? overview.settings.custom?.price ?? null;
}

const plus = (left: number, right: number): number => Math.round((left + right) * PER_TOKEN) / PER_TOKEN;

type DeskReason = 'key' | 'settings' | 'price' | 'zero' | 'little' | 'reached';

export function deskReasons(overview: AgentOverview): DeskReason[] {
  const key: DeskReason[] = overview.hasApiKey ? [] : ['key'];
  if (!overview.settingsReadable) return [...key, 'settings'];
  const price = overview.priceKnown ? priceOf(overview) : null;
  const reasons: DeskReason[] = price === null ? [...key, 'price'] : key;
  const cap = overview.settings.dailyUsdCap;
  if (cap === 0) return [...reasons, 'zero'];
  if (price === null) return reasons;
  if (cap < needsUsd(price)) return [...reasons, 'little'];
  return plus(overview.spentUsd, needsUsd(price)) > cap ? [...reasons, 'reached'] : reasons;
}

type Skipped = AgentProjectToday['skipped'];

export type ProjectFacts = Pick<AgentProjectToday, 'agentEnabled' | 'dailyUsdCap' | 'spentUsd' | 'skipped'>;

type OwnBlock = 'off' | 'zero' | 'little' | 'reached' | null;

export function ownBlock(overview: AgentOverview, own: ProjectFacts): OwnBlock {
  if (!own.agentEnabled) return 'off';
  const cap = own.dailyUsdCap;
  if (cap === null) return null;
  if (cap === 0) return 'zero';
  const price = overview.settingsReadable ? priceOf(overview) : null;
  if (price === null) return null;
  if (cap < needsUsd(price)) return 'little';
  return plus(own.spentUsd, needsUsd(price)) > cap ? 'reached' : null;
}

const SKIP_REASONS = [
  ['agent_off', null],
  ['daily_cap', 'the desk’s limit was used up'],
  ['project_cap', 'its limit was used up'],
  ['daily_cap_too_low', 'the desk’s limit was too low'],
  ['project_cap_too_low', 'its limit was too low'],
  ['unknown_price', 'the model had no price'],
  ['settings_unreadable', 'the settings could not be read'],
] as const;

export function skippedSentences(skipped: Skipped): string[] {
  return SKIP_REASONS.flatMap(([reason, why]) => {
    const runs = skipped[reason];
    if (runs === 0) return [];
    const said = `${count(runs, 'run')} skipped`;
    return [why === null ? `${said}.` : `${said}, ${why}.`];
  });
}

function skippedRuns(skipped: Skipped): number {
  return SKIP_REASONS.reduce((sum, [reason]) => sum + skipped[reason], 0);
}

const NO_KEY = 'It has no Anthropic API key. Whoever runs the desk sets it.';

function reached(spent: number, cap: number): string {
  return `${usd(spent)} of ${usd(cap)} is spent.`;
}

export type DeskWarning = { kind: 'text'; text: string } | { kind: 'low'; key: string; name: string };

type DeskPanel = { say: string; sub: string | null; warnings: DeskWarning[] };

function deskText(reason: DeskReason, overview: AgentOverview): string {
  switch (reason) {
    case 'key':
      return NO_KEY;
    case 'settings':
      return 'Its settings cannot be read. Enter the limit again and save.';
    case 'price':
      return 'Its model has no price.';
    case 'zero':
      return 'Its limit is $0.';
    case 'little':
      return `${usd(overview.settings.dailyUsdCap)} is too little for 1 run.`;
    case 'reached':
      return reached(overview.spentUsd, overview.settings.dailyUsdCap);
    default:
      return reason satisfies never;
  }
}

function lowProjects(overview: AgentOverview): DeskWarning[] {
  const low = overview.projects.filter((entry) => ownBlock(overview, entry) === 'little');
  const [first, ...others] = low;
  if (first === undefined) return [];
  if (others.length === 0) return [{ kind: 'low', key: first.key, name: first.name }];
  return [{ kind: 'text', text: `The limits of ${number(low.length)} projects are too low.` }];
}

const spentToday = (spent: number) => `${usd(spent)} spent today.`;

export function deskPanel(overview: AgentOverview): DeskPanel {
  const reasons = deskReasons(overview);
  const cap = overview.settings.dailyUsdCap;
  if (reasons.length === 0) {
    const say = `The AI agent spent ${usd(overview.spentUsd)} of ${usd(cap)} today.`;
    return { say, sub: null, warnings: lowProjects(overview) };
  }
  const only = reasons.length === 1 ? reasons[0] : null;
  const spent = spentToday(overview.spentUsd);
  if (only === 'zero') {
    return { say: 'The AI agent is off in every project.', sub: `Its limit is $0. ${spent}`, warnings: [] };
  }
  if (only === 'reached') {
    return { say: 'The AI agent has stopped for today.', sub: reached(overview.spentUsd, cap), warnings: [] };
  }
  const warnings = reasons.map((reason): DeskWarning => ({ kind: 'text', text: deskText(reason, overview) }));
  return { say: 'The AI agent does not run.', sub: reasons.includes('reached') ? null : spent, warnings };
}

export type ProjectWarning = { kind: 'text'; text: string } | { kind: 'check' } | { kind: 'desk-limit'; tail: string };

type ProjectPanel = { say: string; sub: string | null; warnings: ProjectWarning[] };

function deskWarning(reason: DeskReason): ProjectWarning {
  switch (reason) {
    case 'key':
      return { kind: 'text', text: NO_KEY };
    case 'settings':
    case 'price':
      return { kind: 'check' };
    case 'zero':
    case 'little':
      return { kind: 'desk-limit', tail: 'is too low.' };
    case 'reached':
      return { kind: 'desk-limit', tail: 'is used up.' };
    default:
      return reason satisfies never;
  }
}

function blockedByDesk(reasons: readonly DeskReason[], own: ProjectFacts, sub: string): ProjectPanel {
  const warnings = reasons.map(deskWarning);
  const runs = skippedRuns(own.skipped);
  if (runs > 0) warnings.push({ kind: 'text', text: `${count(runs, 'run')} skipped today.` });
  const stopped = reasons.length === 1 && reasons[0] === 'reached';
  return { say: stopped ? 'The AI agent has stopped for today.' : 'The AI agent does not run.', sub, warnings };
}

export function projectPanel(overview: AgentOverview, own: ProjectFacts): ProjectPanel {
  const block = ownBlock(overview, own);
  const spent = spentToday(own.spentUsd);
  if (block === 'off') return { say: 'The AI agent is off here.', sub: spent, warnings: [] };
  const reasons = deskReasons(overview);
  if (reasons.length > 0) return blockedByDesk(reasons, own, spent);
  const price = priceOf(overview);
  const raise = price === null ? null : `Raise it to ${usd(needsUsd(price))} or more.`;
  const tooLow = block === 'zero' || block === 'little';
  const advice = tooLow && raise !== null ? raise : 'Ask again on the ticket.';
  const skipped = skippedSentences(own.skipped);
  const said: ProjectWarning[] = skipped.length === 0 ? [] : [{ kind: 'text', text: [...skipped, advice].join(' ') }];
  const cap = own.dailyUsdCap;
  switch (block) {
    case 'zero':
      return { say: 'The AI agent does not run here.', sub: `Its limit is $0. ${spent}`, warnings: said };
    case 'little': {
      const low: ProjectWarning[] = [{ kind: 'text', text: 'Its limit is too low.' }];
      return { say: 'The AI agent does not run here.', sub: spent, warnings: said.length === 0 ? low : said };
    }
    case 'reached':
      return { say: 'The AI agent has stopped for today.', sub: reached(own.spentUsd, cap ?? 0), warnings: said };
    case null: {
      const of = cap === null ? '' : ` of ${usd(cap)}`;
      const sub = `${usd(own.spentUsd)}${of} spent today.`;
      return { say: 'The AI agent describes new errors.', sub, warnings: said };
    }
    default:
      return block satisfies never;
  }
}

type AmountHint = { text: string; warn: boolean };

const calm = (text: string): AmountHint => ({ text, warn: false });

const warn = (text: string): AmountHint => ({ text, warn: true });

function tooLittle(value: number | null | 'invalid', need: number | null): AmountHint | null {
  if (typeof value !== 'number' || need === null || value >= need) return null;
  return warn(`Too little. 1 run needs ${usd(need)}.`);
}

const leftOver = (need: number | null): AmountHint | null =>
  need === null ? null : calm(`A run starts only while ${usd(need)} is left.`);

export function projectCapHint(typed: string, overview: AgentOverview): AmountHint | null {
  const value = typedAmount(typed);
  const price = overview.settingsReadable ? priceOf(overview) : null;
  const need = price === null ? null : needsUsd(price);
  const deskCap = overview.settingsReadable ? overview.settings.dailyUsdCap : null;
  if (value === null) {
    const desk = deskCap === null ? '' : `, ${usd(deskCap)}`;
    return calm(`Empty: the limit of the desk${desk}.`);
  }
  if (value === 0) return warn('With 0 the AI agent never runs here.');
  const little = tooLittle(value, need);
  if (little !== null) return little;
  if (typeof value === 'number' && deskCap !== null && value > deskCap) {
    return calm(`The limit of the desk, ${usd(deskCap)}, comes first.`);
  }
  return leftOver(need);
}

export function deskCapHint(typed: string, price: Price | null): AmountHint | null {
  const value = typedAmount(typed);
  const need = price === null ? null : needsUsd(price);
  if (value === 0) return warn('With 0 the AI agent never runs.');
  return tooLittle(value, need) ?? leftOver(need);
}

type LessonCounts = {
  total: number;
  confirmed: number;
  partial: number;
  missed: number;
  uncompared: number;
};

export function lessonsOf(stats: LessonStats, project: string): LessonCounts {
  const own = stats.months.filter((entry) => entry.project === project);
  const sum = (of: (month: LessonStats['months'][number]) => number) =>
    own.reduce((total, month) => total + of(month), 0);
  return {
    total: sum((month) => month.total),
    confirmed: sum((month) => month.confirmed),
    partial: sum((month) => month.partial),
    missed: sum((month) => month.missed),
    uncompared: sum((month) => month.noFixPr + month.noPrediction),
  };
}

const were = (runs: number) => (runs === 1 ? 'was' : 'were');

export function lessonSentences({ total, confirmed, partial, missed, uncompared }: LessonCounts): string[] {
  if (total === 0) return ['No closed error has taught it yet.'];
  const taught = `${count(total, 'closed error')} ${total === 1 ? 'has' : 'have'} taught it.`;
  const judged = confirmed + partial + missed;
  if (judged === 0) return [taught, 'None could be compared with a fix.'];
  return [
    taught,
    `${number(confirmed)} of ${count(judged, 'guess', 'guesses')} ${were(confirmed === 1 ? confirmed : judged)} right.`,
    ...(partial === 0 ? [] : [`${number(partial)} ${were(partial)} partly right.`]),
    ...(missed === 0 ? [] : [`${number(missed)} ${were(missed)} wrong.`]),
    ...(uncompared === 0 ? [] : [`${number(uncompared)} could not be compared.`]),
  ];
}
