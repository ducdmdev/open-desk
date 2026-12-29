import type { Ticket } from '@web/api.ts';
import { epochMs } from '@web/format.ts';

const SMALL_WORDS: ReadonlySet<string> = new Set([
  'a',
  'an',
  'and',
  'at',
  'by',
  'for',
  'from',
  'in',
  'is',
  'it',
  'of',
  'on',
  'or',
  'the',
  'to',
  'with',
]);
const QUOTED = /["“„]([^"“”„]*)["“”]/g;
const QUOTES = /["“”„]/g;
const NUMBER_WORD = /^#?([1-9]\d{0,8})$/;
const INGEST_SUMMARY =
  /^Created by ingest from (a (log|span) error in [^ \t\r\n]+|an error that [^ \t\r\n]+ sent over HTTP push) on [^ \t\r\n]+\.$/;
const UNACCENTED: Readonly<Record<string, string>> = {
  ø: 'o',
  ł: 'l',
  đ: 'd',
  ı: 'i',
  æ: 'ae',
  œ: 'oe',
  ß: 'ss',
  þ: 'th',
};
const UNACCENTED_LETTERS = /[øłđıæœßþ]/g;

export function foldText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(UNACCENTED_LETTERS, (letter) => UNACCENTED[letter] ?? letter);
}

export function isSmallWord(word: string): boolean {
  return SMALL_WORDS.has(word);
}

export function oneSpaced(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function queryWords(text: string): string[] {
  const quoted: string[] = [];
  const rest = text.replace(QUOTED, (_match, inner: string) => {
    quoted.push(oneSpaced(foldText(inner)));
    return ' ';
  });
  const words = rest
    .split(/\s+/)
    .map((word) => foldText(word.replace(QUOTES, '')))
    .filter((word) => word !== '');
  const phrases = quoted.filter((phrase) => phrase !== '');
  const telling = words.filter((word) => !SMALL_WORDS.has(word));
  return [...new Set(phrases.length + telling.length > 0 ? [...phrases, ...telling] : words)];
}

type TicketText = { key: string; all: string; head: string; numbers: readonly number[] };

const read = new WeakMap<Ticket, TicketText>();

function messageOf(excerpt: string): string {
  return excerpt.startsWith('  at ') ? '' : (excerpt.split('\n  at ')[0] ?? '');
}

function peopleOf({ assignees, assignee, author }: Ticket): (string | null | undefined)[] {
  return [
    ...assignees.flatMap((person) => [person.handle, person.githubLogin]),
    assignee?.handle,
    author?.handle,
    author?.githubLogin,
  ];
}

function writtenSummary(summary: Ticket['summary']): string | null {
  return summary == null || INGEST_SUMMARY.test(summary) ? null : summary;
}

function textOf(ticket: Ticket): TicketText {
  const known = read.get(ticket);
  if (known !== undefined) return known;
  const { evidence, headline } = ticket;
  const message = messageOf(evidence?.excerpt ?? '');
  const head = [ticket.title, headline, message].filter((part) => part != null && part !== '').join('\n');
  const all = [
    ticket.key,
    head,
    writtenSummary(ticket.summary),
    ticket.component,
    ...ticket.environments,
    ...ticket.labels,
    ...ticket.githubLabels,
    evidence?.errorCode,
    evidence?.exceptionType,
    ...peopleOf(ticket),
  ].filter((part) => part != null && part !== '');
  const numbers = [ticket.githubIssueNumber, ticket.pullRequest?.number].flatMap((found) =>
    found == null ? [] : [found],
  );
  const text = { key: ticket.key.toLowerCase(), all: foldText(all.join('\n')), head: foldText(head), numbers };
  read.set(ticket, text);
  return text;
}

export function holdsWords(ticket: Ticket, words: readonly string[]): boolean {
  const { all, numbers } = textOf(ticket);
  return words.every((word) => {
    const digits = NUMBER_WORD.exec(word)?.[1];
    return all.includes(word) || (digits !== undefined && numbers.includes(Number(digits)));
  });
}

type Rank = 0 | 1 | 2 | 3;

export function rankOf(ticket: Ticket, typed: string): Rank {
  const words = queryWords(typed);
  const whole = oneSpaced(foldText(typed));
  const { key, head } = textOf(ticket);
  if (key === whole || words.includes(key)) return 0;
  if (key.startsWith(whole)) return 1;
  return words.every((word) => head.includes(word)) ? 2 : 3;
}

function changedMs(ticket: Pick<Ticket, 'createdAt' | 'updatedAt'>): number {
  return epochMs(ticket.updatedAt ?? ticket.createdAt);
}

export function byRelevance(tickets: readonly Ticket[], typed: string): Ticket[] {
  return tickets
    .map((ticket) => ({ ticket, rank: rankOf(ticket, typed), changed: changedMs(ticket) }))
    .sort((left, right) => left.rank - right.rank || right.changed - left.changed)
    .map((entry) => entry.ticket);
}
