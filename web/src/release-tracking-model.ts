import {
  type ApiError,
  type GateFailure,
  TICKET_SOURCES,
  TICKET_TYPES,
  type TicketSource,
  type TicketType,
  type TrackingOutcome,
  type TrackingRule,
  type TrackingRuleInput,
  type TrackingRules,
} from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { ruleMessage } from '@web/new-ticket-model.ts';
import { count, list } from '@web/say.ts';
import { isRepoSlug } from '@web/settings-model.ts';
import type { Changed } from '@web/settings-save-model.ts';
import { oneSpaced } from '@web/text-match.ts';

export const RULE_LIMITS = { rules: 50, label: 64, note: 200 };

const CONTROL_CHARACTER = /\p{Cc}/u;

export const NEW_ROW = 'new-';

export type RuleDraft = {
  id: string;
  outcome: TrackingOutcome;
  labels: string;
  sources: TicketSource[];
  types: TicketType[];
  repos: string;
  note: string;
};

export type RuleEdit = Partial<Pick<RuleDraft, 'outcome' | 'labels' | 'repos' | 'note'>>;

export type RulesValues = { rules: RuleDraft[] };

export const RULES_NAMES: Record<keyof RulesValues, string> = { rules: 'Rules' };

export function splitList(text: string): string[] {
  return text
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

function distinctSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function inCanonicalOrder<T extends string>(values: readonly T[], order: readonly T[]): T[] {
  return order.filter((candidate) => values.includes(candidate));
}

export function ruleInput(draft: RuleDraft): TrackingRuleInput {
  const note = draft.note.trim();
  return {
    outcome: draft.outcome,
    labels: distinctSorted(splitList(draft.labels).map((label) => oneSpaced(label).toLowerCase())),
    sources: inCanonicalOrder(draft.sources, TICKET_SOURCES),
    types: inCanonicalOrder(draft.types, TICKET_TYPES),
    repos: distinctSorted(splitList(draft.repos).map((repo) => repo.toLowerCase())),
    note: note === '' ? null : note,
  };
}

function conditionKey(draft: RuleDraft): string {
  const { labels, sources, types, repos } = ruleInput(draft);
  return JSON.stringify([labels, sources, types, repos]);
}

export function blankRule(id: string): RuleDraft {
  return { id, outcome: 'untracked', labels: '', sources: [], types: [], repos: '', note: '' };
}

export function draftsFromRules(rules: readonly TrackingRule[]): RuleDraft[] {
  const seen = new Map<string, number>();
  return [...rules]
    .sort((left, right) => left.position - right.position)
    .map((rule) => {
      const draft = {
        ...blankRule(''),
        outcome: rule.outcome,
        labels: rule.labels.join(', '),
        sources: [...rule.sources],
        types: [...rule.types],
        repos: rule.repos.join(', '),
        note: rule.note ?? '',
      };
      const key = conditionKey(draft);
      const twin = seen.get(key) ?? 0;
      seen.set(key, twin + 1);
      return { ...draft, id: `saved-${twin}-${key}` };
    });
}

export function savedRules({ rules, revision }: { rules: readonly TrackingRule[]; revision: string }): {
  values: RulesValues;
  revision: string;
} {
  return { values: { rules: draftsFromRules(rules) }, revision };
}

export function sentText(rules: readonly RuleDraft[]): string {
  return JSON.stringify(rules.map(ruleInput));
}

export const rulesDiffer: Changed<RulesValues> = (base, draft) =>
  sentText(base.rules) === sentText(draft.rules) ? [] : ['rules'];

export function updateRule(drafts: readonly RuleDraft[], id: string, edit: RuleEdit): RuleDraft[] {
  return drafts.map((draft) => (draft.id === id ? { ...draft, ...edit } : draft));
}

function toggled<T extends string>(values: readonly T[], value: T, order: readonly T[]): T[] {
  const next = values.includes(value) ? values.filter((candidate) => candidate !== value) : [...values, value];
  return inCanonicalOrder(next, order);
}

export function toggleSource(drafts: readonly RuleDraft[], id: string, source: TicketSource): RuleDraft[] {
  return drafts.map((draft) =>
    draft.id === id ? { ...draft, sources: toggled(draft.sources, source, TICKET_SOURCES) } : draft,
  );
}

export function toggleType(drafts: readonly RuleDraft[], id: string, type: TicketType): RuleDraft[] {
  return drafts.map((draft) =>
    draft.id === id ? { ...draft, types: toggled(draft.types, type, TICKET_TYPES) } : draft,
  );
}

export function removeRule(drafts: readonly RuleDraft[], id: string): RuleDraft[] {
  return drafts.filter((draft) => draft.id !== id);
}

export function placeRule(drafts: RuleDraft[], id: string, before: string | null): RuleDraft[] {
  const moved = drafts.find((draft) => draft.id === id);
  if (moved === undefined) return drafts;
  const rest = drafts.filter((draft) => draft !== moved);
  const at = before === null ? rest.length : rest.findIndex((draft) => draft.id === before);
  if (at < 0) return drafts;
  const next = [...rest.slice(0, at), moved, ...rest.slice(at)];
  return next.every((draft, index) => draft === drafts[index]) ? drafts : next;
}

export function stepRule(drafts: RuleDraft[], id: string, by: -1 | 1): RuleDraft[] {
  const from = drafts.findIndex((draft) => draft.id === id);
  const moving = drafts[from];
  const displaced = drafts[from + by];
  if (moving === undefined || displaced === undefined) return drafts;
  const next = [...drafts];
  next[from] = displaced;
  next[from + by] = moving;
  return next;
}

type Conditions = { labels: string[]; sources: TicketSource[]; types: TicketType[]; repos: string[] };

function conditionsOf(draft: RuleDraft): Conditions {
  const { labels, sources, types, repos } = ruleInput(draft);
  return { labels, sources: sources.length === TICKET_SOURCES.length ? [] : sources, types, repos };
}

function takesAll({ labels, sources, types, repos }: Conditions): boolean {
  return [labels, sources, types, repos].every((values) => values.length === 0);
}

function isBlankRule(draft: RuleDraft): boolean {
  const { labels, sources, types, repos } = ruleInput(draft);
  return draft.id.startsWith(NEW_ROW) && takesAll({ labels, sources, types, repos });
}

const TYPE_WORDS: Record<TicketType, string> = { bug: 'bugs', feature: 'features', task: 'tasks' };

const SENTENCE_START = /^./u;

const SOURCE_WORDS: Record<TicketSource, string> = { error: 'from errors', github: 'from GitHub', desk: 'filed here' };

function typeWords(types: readonly TicketType[]): string | null {
  return types.length === 0 ? null : list(types.map((type) => TYPE_WORDS[type]));
}

function sourceWords(sources: readonly TicketSource[]): string | null {
  return sources.length === 0
    ? null
    : list(
        sources.map((source) => SOURCE_WORDS[source]),
        'or',
      );
}

function repoWords(repos: readonly string[]): string | null {
  return repos.length === 0 ? null : `in ${list(repos, 'or')}`;
}

function labelWords(labels: readonly string[]): string | null {
  return labels.length === 0 ? null : `with the label ${list(labels, 'or')}`;
}

type RuleWords = { tickets: string; outcome: string };

export function ruleWords(draft: RuleDraft, index: number): RuleWords | null {
  if (isBlankRule(draft)) return null;
  const followed = draft.outcome === 'tracked';
  const conditions = conditionsOf(draft);
  if (takesAll(conditions)) {
    const every = followed ? 'Every' : 'No';
    return { tickets: index === 0 ? `${every} ticket` : `${every} other ticket`, outcome: 'is followed' };
  }
  const { labels, sources, types, repos } = conditions;
  const tickets = [typeWords(types) ?? 'tickets', sourceWords(sources), labelWords(labels), repoWords(repos)]
    .filter((word) => word !== null)
    .join(' ')
    .replace(SENTENCE_START, (letter) => letter.toUpperCase());
  return { tickets, outcome: followed ? 'are followed' : 'are not followed' };
}

export function ruleSentence(draft: RuleDraft, index: number): string {
  const words = ruleWords(draft, index);
  return words === null ? 'A new rule' : `${words.tickets} ${words.outcome}.`;
}

export function movedSaid(drafts: readonly RuleDraft[], id: string): string {
  const at = drafts.findIndex((draft) => draft.id === id);
  const draft = drafts[at];
  if (draft === undefined) return '';
  const sentence = ruleSentence(draft, at);
  return `${sentence.endsWith('.') ? sentence : `${sentence}.`} Rule ${at + 1} of ${drafts.length}.`;
}

export function conditionsNote(draft: RuleDraft): string | undefined {
  const { sources, types, repos } = ruleInput(draft);
  const words = [typeWords(types), sourceWords(sources), repoWords(repos)].filter((word) => word !== null);
  return words.length === 0 ? undefined : words.join(', ');
}

function within<T>(wide: readonly T[], narrow: readonly T[]): boolean {
  return wide.length === 0 || (narrow.length > 0 && narrow.every((value) => wide.includes(value)));
}

function covers(wide: Conditions, narrow: Conditions): boolean {
  return (
    within(wide.labels, narrow.labels) &&
    within(wide.sources, narrow.sources) &&
    within(wide.types, narrow.types) &&
    within(wide.repos, narrow.repos)
  );
}

function coveredBy(drafts: readonly RuleDraft[], index: number): number | null {
  const rule = drafts[index];
  if (rule === undefined) return null;
  const narrow = conditionsOf(rule);
  const found = drafts.slice(0, index).findIndex((earlier) => covers(conditionsOf(earlier), narrow));
  return found < 0 ? null : found;
}

export function neverAsked(drafts: readonly RuleDraft[], index: number): string | null {
  const at = coveredBy(drafts, index);
  const earlier = at === null ? undefined : drafts[at];
  if (earlier === undefined) return null;
  return `Never asked: a rule above takes ${takesAll(conditionsOf(earlier)) ? 'every ticket' : 'them all'}.`;
}

export function trackingSaid(drafts: readonly RuleDraft[]): { say: string; sub: string | null } {
  const left = drafts.filter((draft, index) => draft.outcome === 'untracked' && coveredBy(drafts, index) === null);
  if (left.some((draft) => takesAll(conditionsOf(draft)))) {
    const some = drafts.some((draft, index) => draft.outcome === 'tracked' && coveredBy(drafts, index) === null);
    return some
      ? { say: 'Some tickets are followed until their fix is live.', sub: 'All others are not.' }
      : { say: 'No ticket is followed until its fix is live.', sub: null };
  }
  const say = 'Tickets are followed until their fix is live.';
  if (left.length === 0) return { say, sub: null };
  return { say, sub: `${count(left.length, 'kind')} of ticket ${left.length === 1 ? 'is' : 'are'} not.` };
}

type RuleField = 'labels' | 'repos' | 'note' | 'rule';

export type Trouble = { id: string; field: RuleField; text: string };

function labelTrouble({ labels }: RuleDraft): string | null {
  const typed = splitList(labels).map((label) => oneSpaced(label).toLowerCase());
  if (typed.some((label) => CONTROL_CHARACTER.test(label))) return 'A label has no tabs or line breaks.';
  const long = typed.some((label) => label.length > RULE_LIMITS.label);
  return long ? `A label has at most ${RULE_LIMITS.label} characters.` : null;
}

function repoTrouble({ repos }: RuleDraft): string | null {
  const written = splitList(repos).every((repo) => isRepoSlug(repo.toLowerCase()));
  return written ? null : 'Write it as owner/name.';
}

function noteTrouble({ note }: RuleDraft): string | null {
  return note.trim().length > RULE_LIMITS.note ? `At most ${RULE_LIMITS.note} characters.` : null;
}

const FIELD_CHECKS: readonly (readonly [RuleField, (draft: RuleDraft) => string | null])[] = [
  ['labels', labelTrouble],
  ['repos', repoTrouble],
  ['note', noteTrouble],
];

function fieldTroubles(draft: RuleDraft): Trouble[] {
  return FIELD_CHECKS.flatMap(([field, check]) => {
    const text = check(draft);
    return text === null ? [] : [{ id: draft.id, field, text }];
  });
}

function twinTroubles(drafts: readonly RuleDraft[]): Trouble[] {
  const keys = drafts.map(conditionKey);
  return drafts.flatMap((draft, index) => {
    if (keys.indexOf(keys[index] ?? '') === index) return [];
    const text = 'A rule above takes the same tickets. Remove 1 of them.';
    return [{ id: draft.id, field: 'rule' as const, text }];
  });
}

function troubles(drafts: readonly RuleDraft[]): Trouble[] {
  return [...drafts.flatMap(fieldTroubles), ...twinTroubles(drafts)];
}

export function troubleOf(drafts: readonly RuleDraft[]): Trouble | null {
  return troubles(drafts)[0] ?? null;
}

const REFUSALS = {
  too_many: `There are at most ${RULE_LIMITS.rules} rules.`,
  invalid_label: `A label has 1 to ${RULE_LIMITS.label} characters.`,
  invalid_repo: 'Write a repository as owner/name.',
  note_too_long: `A reason has at most ${RULE_LIMITS.note} characters.`,
  duplicate_rule: '2 rules take the same tickets.',
};

export function checkRules({ rules }: RulesValues): { errors: { rules?: string }; problem: string | null } | null {
  if (rules.length > RULE_LIMITS.rules) return { errors: {}, problem: REFUSALS.too_many };
  const trouble = troubleOf(rules);
  return trouble === null ? null : { errors: { rules: trouble.text }, problem: null };
}

const FIELD_OF_REASON = new Map<string, RuleField>([
  ['invalid_label', 'labels'],
  ['invalid_repo', 'repos'],
  ['note_too_long', 'note'],
  ['duplicate_rule', 'rule'],
]);

const REASON_TEXTS = new Map<string, string>(Object.entries(REFUSALS));

const SENT_FIELD = /^rules\.(\d+)\.(labels|repos|note)\b/;

export type RulesRefused = { trouble: Trouble | null; problem: string };

function refusedReason(reason: string, drafts: readonly RuleDraft[]): RulesRefused {
  const field = FIELD_OF_REASON.get(reason);
  const found = troubles(drafts).find((trouble) => trouble.field === field);
  if (found !== undefined) return { trouble: found, problem: found.text };
  return { trouble: null, problem: REASON_TEXTS.get(reason) ?? 'The desk refused these rules.' };
}

function refusedFields(error: ApiError, fields: readonly string[], drafts: readonly RuleDraft[]): RulesRefused {
  const problem = describeApiError(error);
  const sent = fields.map((field) => SENT_FIELD.exec(field)).find((match) => match !== null);
  const draft = sent === undefined ? undefined : drafts[Number(sent[1])];
  const field = FIELD_CHECKS.find(([name]) => name === sent?.[2])?.[0];
  if (draft === undefined || field === undefined) return { trouble: null, problem };
  return { trouble: { id: draft.id, field, text: 'The desk refused this.' }, problem };
}

function refusedNote(failure: GateFailure | undefined, drafts: readonly RuleDraft[]): RulesRefused {
  const problem = ruleMessage(failure?.rule ?? '');
  const sent = SENT_FIELD.exec(failure?.field ?? '');
  const draft = sent === null ? undefined : drafts[Number(sent[1])];
  return { trouble: draft === undefined ? null : { id: draft.id, field: 'note', text: problem }, problem };
}

export function rulesRefusal(error: ApiError, drafts: readonly RuleDraft[]): RulesRefused {
  if (error.kind !== 'request_failed') return { trouble: null, problem: describeApiError(error) };
  if (error.status === 403) return { trouble: null, problem: 'Only admins change these rules.' };
  if (error.code === 'invalid_release_tracking_rules') return refusedReason(error.detail?.reason ?? '', drafts);
  if (error.code === 'text_refused') return refusedNote(error.detail?.gate?.[0], drafts);
  const fields = error.detail?.fields ?? [];
  if (error.code === 'invalid_request' && fields.length > 0) return refusedFields(error, fields, drafts);
  return { trouble: null, problem: describeApiError(error) };
}

export function conflictRules(error: ApiError): TrackingRules | null {
  if (error.kind !== 'request_failed' || error.code !== 'rules_changed') return null;
  const rules = error.detail?.rules;
  const revision = error.detail?.revision;
  return rules === undefined || revision === undefined ? null : { rules, revision };
}

type ClosingPreview = { rules: TrackingRuleInput[] | null; blank: boolean };

function isUntouched(draft: RuleDraft): boolean {
  return isBlankRule(draft) && draft.outcome === 'untracked' && draft.note.trim() === '';
}

export function previewOf(saved: readonly RuleDraft[], drafts: readonly RuleDraft[]): ClosingPreview {
  const kept = drafts.filter((_, at) => drafts.slice(at).some((later) => !isUntouched(later)));
  const same = sentText(kept) === sentText(saved);
  const rules = same || troubleOf(kept) !== null ? null : kept.map(ruleInput);
  return { rules, blank: drafts.some(isBlankRule) };
}

export function savedSaid(closed: number): string {
  return closed === 0 ? 'Rules saved.' : `Rules saved. ${count(closed, 'ticket')} closed.`;
}
