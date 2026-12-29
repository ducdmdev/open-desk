import { formatTicketKey, TICKET_KEY_IN_TEXT } from '@desk/domain/ticket-key.ts';

export type PullReference = { repo: string | null; number: number };

export type TicketReference = { key: string; fixing: boolean };

export const MAX_PULL_REFERENCES = 20;
const MAX_BODY_CHARACTERS = 65_536;

const KEYWORDS = 'close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?';
const KEYWORD_REFERENCE = new RegExp(
  `(?<![\\w/-])(?:${KEYWORDS}):?[ \\t]+(?:(?<slug>[\\w.-]+/[\\w.-]+)?#(?<hash>[1-9]\\d{0,8})(?!\\d)|https://github\\.com/(?<urlSlug>[\\w.-]+/[\\w.-]+)/issues/(?<urlNumber>[1-9]\\d{0,8})(?!\\d))`,
  'gi',
);
const ISSUE_BRANCH = /^issue\/(?<number>[1-9]\d{0,8})(?:[-_/].*)?$/;
const TICKET_KEY = new RegExp(String.raw`(?<!\w)${TICKET_KEY_IN_TEXT}`, 'gi');
const FIXING_KEYWORDS = 'close[sd]?|fix(?:e[sd])?|resolve[sd]?';
const FIXING_TICKET_KEY = new RegExp(`(?<![\\w/-])(?:${FIXING_KEYWORDS}):?[ \\t]+${TICKET_KEY_IN_TEXT}`, 'gi');
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const INLINE_CODE = /(`+)[^\n]*?\1/g;

function withoutFencedCode(text: string): string {
  const kept: string[] = [];
  let fence: { char: string; length: number } | null = null;
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (fence === null) {
      const marker = FENCE_OPEN.exec(line)?.[1];
      if (marker === undefined) {
        kept.push(line);
        continue;
      }
      fence = { char: marker.charAt(0), length: marker.length };
      continue;
    }
    const closing = FENCE_CLOSE.exec(line)?.[1];
    if (closing !== undefined && closing.charAt(0) === fence.char && closing.length >= fence.length) fence = null;
  }
  return kept.join('\n');
}

function visibleText(body: string): string {
  return withoutFencedCode(body.slice(0, MAX_BODY_CHARACTERS).replace(HTML_COMMENT, '')).replace(INLINE_CODE, '');
}

function referencesInBody(body: string): PullReference[] {
  return Array.from(visibleText(body).matchAll(KEYWORD_REFERENCE), (match): PullReference => {
    const groups = match.groups ?? {};
    return {
      repo: groups.slug ?? groups.urlSlug ?? null,
      number: Number(groups.hash ?? groups.urlNumber),
    };
  });
}

function referenceInBranch(headRef: string): PullReference[] {
  const number = ISSUE_BRANCH.exec(headRef)?.groups?.number;
  return number === undefined ? [] : [{ repo: null, number: Number(number) }];
}

export function pullReferences(input: { body: string | null; headRef: string }): PullReference[] {
  const found = [...referencesInBody(input.body ?? ''), ...referenceInBranch(input.headRef)];
  const seen = new Set<string>();
  return found
    .filter((reference) => {
      const key = `${reference.repo?.toLowerCase() ?? ''}#${reference.number}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, MAX_PULL_REFERENCES);
}

function ticketKeyOf(groups: Record<string, string> | undefined, prefixes: ReadonlySet<string>): string | null {
  const prefix = groups?.prefix?.toUpperCase();
  if (prefix === undefined || !prefixes.has(prefix)) return null;
  return formatTicketKey(prefix, Number(groups?.number));
}

export function ticketReferences(
  input: { title: string; body: string | null; headRef: string },
  prefixes: ReadonlySet<string>,
): TicketReference[] {
  const keysIn = (text: string, pattern: RegExp): string[] =>
    Array.from(text.matchAll(pattern), (match) => ticketKeyOf(match.groups, prefixes)).filter((key) => key !== null);
  const title = visibleText(input.title);
  const body = visibleText(input.body ?? '');
  const fixing = new Set([
    ...keysIn(title, TICKET_KEY),
    ...keysIn(input.headRef, TICKET_KEY),
    ...keysIn(title, FIXING_TICKET_KEY),
    ...keysIn(body, FIXING_TICKET_KEY),
  ]);
  const linked = [...keysIn(title, TICKET_KEY), ...keysIn(input.headRef, TICKET_KEY), ...keysIn(body, TICKET_KEY)];
  const keys = [...new Set(linked)].slice(0, MAX_PULL_REFERENCES);
  return keys.map((key) => ({ key, fixing: fixing.has(key) }));
}
