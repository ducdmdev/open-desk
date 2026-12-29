export const UNNAMED_CLIENT = 'MCP client';

export const NO_NAME = 'a program without a name';

const QUOTES =
  /[\p{Quotation_Mark}\u0060\u00b4\u02ba\u02dd\u02ee\u2032-\u2037\u2057\u275b-\u2760\u3003\u{1f676}-\u{1f678}]/gu;

const HIDDEN = /\p{C}/gu;

const SHOWS_NOTHING = /[\p{Default_Ignorable_Code_Point}\u2800\s]/gu;

export function printable(name: string): string {
  return name.replace(/\s+/g, ' ').replace(HIDDEN, '').replace(/ {2,}/g, ' ').trim();
}

export function clientName(raw: string): string | null {
  const name = printable(printable(raw).replace(QUOTES, ''));
  return name.replace(SHOWS_NOTHING, '') === '' || name === UNNAMED_CLIENT ? null : name;
}

export function quotedName(name: string | null): string {
  return name === null ? NO_NAME : `“${name}”`;
}

export function startingSentence(text: string): string {
  return text.startsWith(NO_NAME) ? `A${text.slice(1)}` : text;
}
