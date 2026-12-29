import type { ApiError } from '@web/api.ts';
import { describeApiError } from '@web/board-model.ts';
import { firstName, list, moment } from '@web/say.ts';

const CLIPPED_AT = 60;

const OWN_SPELLING = /^(?:[A-Z][a-z]*[A-Z]|Grafana\b)/;

const NAMED_AT_MOST = 2;

export type Changed<Values> = (base: Values, draft: Values) => readonly (keyof Values & string)[];

export function keysOf<Values extends object>(values: Values): (keyof Values & string)[] {
  return Object.keys(values).filter((key): key is keyof Values & string => key in values);
}

export function differing<Values extends object>(base: Values, draft: Values): (keyof Values & string)[] {
  return keysOf(draft).filter((key) => JSON.stringify(base[key]) !== JSON.stringify(draft[key]));
}

export function rebased<Values extends object>(
  base: Values,
  draft: Values,
  theirs: Values,
  changed: Changed<Values> = differing,
): { draft: Values; conflicts: (keyof Values & string)[] } {
  const mine = changed(base, draft);
  const next: Values = { ...theirs };
  for (const key of mine) next[key] = draft[key];
  const theyChanged = changed(base, theirs);
  const stillMine = changed(theirs, draft);
  return { draft: next, conflicts: mine.filter((key) => theyChanged.includes(key) && stillMine.includes(key)) };
}

function someone(by: string | null): string {
  return by === null ? 'Somebody else' : firstName(by);
}

export function savedFirst(by: string | null): string {
  return `${someone(by)} saved this first.`;
}

export function theirsSentence(by: string | null, value: unknown): string {
  if (typeof value !== 'string') return `${someone(by)} changed this.`;
  const text = value.trim().replace(/\s+/g, ' ');
  if (text === '') return `${someone(by)} emptied this.`;
  const shown = text.length > CLIPPED_AT ? `${text.slice(0, CLIPPED_AT).trimEnd()}…` : text;
  return `${someone(by)} saved “${shown}”.`;
}

function inSentence(name: string, place: number): string {
  if (place === 0 || OWN_SPELLING.test(name)) return name;
  return `${name.charAt(0).toLowerCase()}${name.slice(1)}`;
}

export function savedSentence(names: readonly string[]): string {
  const said = [...new Set(names)];
  if (said.length === 0 || said.length > NAMED_AT_MOST) return 'Saved.';
  return `${list(said.map(inSentence))} saved.`;
}

export function leftUnsaved(page: string, names: readonly string[], why: string): string {
  const said = [...new Set(names)];
  const named = said.length > 0 && said.length <= NAMED_AT_MOST;
  return `${named ? `${list(said.map(inSentence))} not saved` : 'Not saved'} on ${page}. ${why}`;
}

export function changedByOf(error: ApiError): string | null {
  return error.kind === 'request_failed' ? (error.detail?.changedBy ?? null) : null;
}

export function notSaved(why: string): string {
  return /Nothing was (saved|removed)\./.test(why) ? why : `Not saved. ${why}`;
}

export function passing(error: ApiError): boolean {
  return error.kind !== 'request_failed' || error.status >= 500;
}

export function staleSentence(error: ApiError, loadedAt: string, now: string): string | null {
  if (error.kind === 'unauthorized') return null;
  return `As of ${moment(loadedAt, now)}. ${describeApiError(error)}`;
}
