import type { ApiError, DeskIgnoreRule, IgnoreField, IgnorePreview, IgnoreRule, IgnoreSuggestion } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { epochMs } from '@web/format.ts';
import { GATE_RULE_MESSAGES, REFUSED_BY_PRIVACY } from '@web/new-ticket-model.ts';
import { ago, count, glue, number } from '@web/say.ts';

export const IGNORE_LIMITS = { pattern: 500, reason: 500, rules: 100 } as const;

export const IGNORE_PARTS = {
  message: { name: 'message', hint: 'What the error says' },
  service: { name: 'service', hint: 'The program it comes from' },
  operation: { name: 'operation', hint: 'The route or job that failed' },
  environment: { name: 'environment', hint: 'Where it happened' },
} as const satisfies Record<IgnoreField, { name: string; hint: string }>;

export const PART_ORDER = ['message', 'service', 'operation', 'environment'] as const satisfies readonly IgnoreField[];

export const FULL_SENTENCE = `A project holds ${IGNORE_LIMITS.rules} rules. Delete an old rule first.`;

const CLIPPED_AT = 60;

export function deleteQuestion(pattern: string, wide = false): string {
  const shown = pattern.length > CLIPPED_AT ? `${pattern.slice(0, CLIPPED_AT).trimEnd()}…` : pattern;
  return `Delete “${shown}”${wide ? ' for every project' : ''}? These errors come in again.`;
}

export function switchedSentence(enabled: boolean): string {
  return enabled ? 'The rule drops errors again.' : 'These errors come in again.';
}

export type IgnoreDraft = { field: IgnoreField; pattern: string; reason: string };

export const EMPTY_IGNORE_DRAFT: IgnoreDraft = { field: 'message', pattern: '', reason: '' };

const PREFERRED: readonly IgnoreField[] = ['message', 'operation', 'service', 'environment'];

export function suggestedDraft(values: IgnoreSuggestion['values']): IgnoreDraft {
  const field = PREFERRED.find((candidate) => (values[candidate] ?? '') !== '') ?? 'message';
  return { field, pattern: values[field] ?? '', reason: '' };
}

export function withField(
  draft: IgnoreDraft,
  field: IgnoreField,
  values: IgnoreSuggestion['values'] | null,
): IgnoreDraft {
  const untouched = draft.pattern === '' || draft.pattern === (values?.[draft.field] ?? null);
  return { ...draft, field, pattern: untouched ? (values?.[field] ?? '') : draft.pattern };
}

type Switchable = Pick<IgnoreRule | DeskIgnoreRule, 'enabled'>;

function latest(moments: readonly (string | null)[]): string | null {
  return moments.reduce<string | null>(
    (found, moment) => (moment !== null && (found === null || epochMs(moment) > epochMs(found)) ? moment : found),
    null,
  );
}

export function ignoreSaid(
  rules: readonly IgnoreRule[],
  deskRules: readonly Switchable[],
  now: string,
): { say: string; sub: string | null } {
  const all: readonly Switchable[] = [...rules, ...deskRules];
  const on = all.filter((rule) => rule.enabled).length;
  const off = all.length - on;
  const running = on === 0 ? 'Every error comes in.' : `${count(on, 'rule')} ${on === 1 ? 'drops' : 'drop'} errors.`;
  const which = on === 0 ? count(off, 'rule') : number(off);
  const stopped = off === 0 ? '' : ` ${which} ${off === 1 ? 'is' : 'are'} off.`;
  return { say: glue(`${running}${stopped}`), sub: droppedByOwn(rules, deskRules.length > 0, now) };
}

function droppedByOwn(rules: readonly IgnoreRule[], besideDesk: boolean, now: string): string | null {
  const last = latest(rules.map((rule) => rule.lastDroppedAt));
  if (last === null) return null;
  const dropped = rules.reduce((sum, rule) => sum + rule.droppedCount, 0);
  return besideDesk
    ? `This project's rules dropped ${count(dropped, 'error')}.`
    : `${number(dropped)} dropped so far, the last ${ago(last, now)}.`;
}

export function droppedSentence(
  rule: { droppedCount: number | null; lastDroppedAt: string | null },
  now: string,
): string | null {
  const { droppedCount, lastDroppedAt } = rule;
  if (droppedCount === null) return null;
  if (droppedCount === 0) return 'Nothing dropped yet.';
  const last = lastDroppedAt === null ? '' : `, last ${ago(lastDroppedAt, now)}`;
  return `Dropped ${count(droppedCount, 'error')}${last}.`;
}

export function typingProblem(pattern: string): string | null {
  const text = pattern.trim();
  if (text !== '' && text.replaceAll('*', '') === '') return 'Only * would drop every error. Add some text.';
  return text.length > IGNORE_LIMITS.pattern ? `At most ${IGNORE_LIMITS.pattern} characters.` : null;
}

export function patternProblem(field: IgnoreField, pattern: string): string | null {
  if (pattern.trim() === '') return `Write what the ${IGNORE_PARTS[field].name} looks like.`;
  return typingProblem(pattern);
}

export function reasonProblem(reason: string): string | null {
  const text = reason.trim();
  if (text === '') return 'Say why. The next person reads it.';
  return text.length > IGNORE_LIMITS.reason ? `At most ${IGNORE_LIMITS.reason} characters.` : null;
}

export function numbersAsStars(pattern: string): string {
  return pattern.replace(/\d+(?:[.,:]\d+)*/g, '*');
}

const NAMED_TICKETS = 3;

type PreviewAnswer = {
  sentence: string;
  window: string | null;
  warn: boolean;
  rows: IgnorePreview['examples'];
  more: string | null;
};

function counted({ errors, total, days }: IgnorePreview): Pick<PreviewAnswer, 'sentence' | 'window' | 'warn'> {
  if (total === 0) return { sentence: `No error in the last ${days} days.`, window: null, warn: false };
  if (errors === 0) return { sentence: `Nothing in ${days} days looks like this.`, window: null, warn: false };
  const all = errors === total;
  const every = total === 1 ? 'the only error' : `all ${count(total, 'error')}`;
  const dropped = all ? every : `${number(errors)} of ${count(total, 'error')}`;
  return { sentence: `Would have dropped ${dropped}.`, window: `In the last ${days} days.`, warn: all };
}

export function previewAnswer(preview: IgnorePreview): PreviewAnswer {
  const rows = preview.examples.slice(0, NAMED_TICKETS);
  const rest = preview.tickets - rows.length;
  return { ...counted(preview), rows, more: rest > 0 ? `and ${count(rest, 'more ticket')}` : null };
}

const NAMED_STAYING = 4;

export type Staying = { shown: string[]; more: number; tail: string };

const STAYS = {
  open: ['stays open', 'stay open'],
  closed: ['stays closed', 'stay closed'],
  unknown: ['is kept', 'are kept'],
} as const;

function fateOf(from: string | null, preview: IgnorePreview | null): keyof typeof STAYS {
  if (preview === null || (from !== null && !preview.examples.some((example) => example.key === from))) {
    return 'unknown';
  }
  if (preview.closed === 0) return 'open';
  return preview.closed === preview.tickets ? 'closed' : 'unknown';
}

export function staying(from: string | null, preview: IgnorePreview | null): Staying | null {
  const found = preview?.examples.map((example) => example.key) ?? [];
  const keys = [...new Set([...(from === null ? [] : [from]), ...found])];
  const total = Math.max(keys.length, preview?.tickets ?? 0);
  if (total === 0) return null;
  const shown = keys.slice(0, NAMED_STAYING);
  const [one, many] = STAYS[fateOf(from, preview)];
  return { shown, more: total - shown.length, tail: `${total === 1 ? one : many}. Only new errors are dropped.` };
}

const RULE_SENTENCES = new Map<string, string>([
  ...GATE_RULE_MESSAGES,
  ['empty', 'Say why. The next person reads it.'],
  ['too_long', `At most ${IGNORE_LIMITS.reason} characters.`],
]);

const HIDDEN_PATTERN = 'The desk hides this text. Write * instead.';

const PROBLEMS = new Map<string, string>(
  Object.entries({
    too_many_ignore_rules: FULL_SENTENCE,
    ignore_rule_not_found: 'This rule is gone.',
    project_not_found: 'This project is gone.',
  }),
);

type IgnoreRefusal = { pattern: string | null; reason: string | null; problem: string | null };

function sentenceOf(field: 'pattern' | 'reason', rule: string): string {
  if (field === 'pattern' && rule === 'not_clean') return HIDDEN_PATTERN;
  return RULE_SENTENCES.get(rule) ?? REFUSED_BY_PRIVACY;
}

function refusedText(failures: readonly { field: string; rule: string }[]): IgnoreRefusal {
  const at = (field: 'pattern' | 'reason') => {
    const failure = failures.find((candidate) => candidate.field === field);
    return failure === undefined ? null : sentenceOf(field, failure.rule);
  };
  const pattern = at('pattern');
  const reason = at('reason');
  return { pattern, reason, problem: pattern === null && reason === null ? REFUSED_BY_PRIVACY : null };
}

function refusedInput(fields: readonly string[]): IgnoreRefusal {
  const pattern = fields.includes('pattern') ? 'The desk refused this pattern.' : null;
  const reason = fields.includes('reason') ? 'The desk refused this reason.' : null;
  return { pattern, reason, problem: pattern === null && reason === null ? 'The desk refused this rule.' : null };
}

export function ignoreRefusal(error: ApiError): IgnoreRefusal {
  if (error.kind !== 'request_failed') return { pattern: null, reason: null, problem: describeApiError(error) };
  if (error.code === 'text_refused') return refusedText(error.detail?.gate ?? []);
  if (error.code === 'invalid_request') return refusedInput(error.detail?.fields ?? []);
  return { pattern: null, reason: null, problem: PROBLEMS.get(error.code) ?? describeApiError(error) };
}
