import type { HistoryActorKind } from '@desk/database/schemas/ticket-history.ts';
import type { TicketEvidence, TicketSource } from '@desk/database/schemas/tickets.ts';
import { sentText } from '@desk/domain/pull-text.ts';
import { type PrivacyProfile, redactRules } from '@desk/utilities/redact.ts';
import { sliceText } from '@desk/utilities/storable-text.ts';

export type TitleBy = 'desk' | 'person' | 'agent' | 'github';

export const MAX_HEADLINE = 200;
export const SHORT_MESSAGE = 12;
const MAX_REMEMBERED_LINES = 10_000;
const MAX_REMEMBERED_LENGTH = 500;
const FRAME_LINE = /^ {2}at .+ \(.+:(?:\d+|\?)\)(?: \[dependency\])?$/;

const WRITERS: Record<HistoryActorKind, TitleBy> = { user: 'person', agent: 'agent', github: 'github', system: 'desk' };
const FILED_BY_DEFAULT: Record<TicketSource, TitleBy> = { error: 'desk', github: 'github', desk: 'person' };

export function titleByOf(writer: HistoryActorKind | undefined, source: TicketSource): TitleBy {
  return writer === undefined ? FILED_BY_DEFAULT[source] : WRITERS[writer];
}

export function frameLine(frame: {
  file: string;
  line: number | null;
  function: string | null;
  foreign?: boolean | undefined;
}): string {
  const marker = frame.foreign === true ? ' [dependency]' : '';
  return `  at ${frame.function ?? '<anonymous>'} (${frame.file}:${frame.line ?? '?'})${marker}`;
}

function messageLine(excerpt: string): string | null {
  const line = excerpt.split(/\r?\n/).find((candidate) => candidate.trim() !== '');
  return line === undefined || FRAME_LINE.test(line) ? null : line.trim();
}

function cut(text: string): string {
  return text.length <= MAX_HEADLINE ? text : `${sliceText(text, MAX_HEADLINE - 1)}…`;
}

const remembered = new Map<string, string>();

function masked(privacy: PrivacyProfile | null, line: string): string {
  const rules = redactRules.forProfile(privacy);
  if (line.length > MAX_REMEMBERED_LENGTH) return sentText(rules, line);
  const key = `${privacy}\n${line}`;
  const known = remembered.get(key);
  if (known !== undefined) return known;
  if (remembered.size >= MAX_REMEMBERED_LINES) remembered.clear();
  const result = sentText(rules, line);
  remembered.set(key, result);
  return result;
}

export function headlineOf(input: {
  title: string;
  titleBy: TitleBy;
  source: TicketSource;
  evidence: TicketEvidence | null;
  privacy: PrivacyProfile | null;
}): string {
  const { evidence, title } = input;
  if (input.source !== 'error' || input.titleBy !== 'desk' || evidence === null) return title;
  const line = messageLine(evidence.excerpt);
  if (line === null) return title;
  const message = masked(input.privacy, line);
  if (message === '') return title;
  const name = evidence.exceptionType ?? evidence.errorCode;
  return cut(Array.from(message).length < SHORT_MESSAGE && name !== null ? `${name}: ${message}` : message);
}
