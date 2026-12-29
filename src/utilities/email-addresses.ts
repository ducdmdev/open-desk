const AT_DOMAIN = /@[\p{L}\d.-]+\.\p{L}{2,}/gu;
const LOCAL_CHARACTER = /^[\p{L}\d._%+-]$/u;
const LAST_BASIC_CODE_POINT = 0xffff;

function localStart(text: string, at: number, floor: number): number {
  let start = at;
  while (start > floor) {
    const paired = start - 2 >= floor && (text.codePointAt(start - 2) ?? 0) > LAST_BASIC_CODE_POINT;
    const before = start - (paired ? 2 : 1);
    if (!LOCAL_CHARACTER.test(text.slice(before, start))) break;
    start = before;
  }
  return start;
}

export function replaceEmails(text: string, replacement: (address: string, next: string) => string): string {
  let out = '';
  let done = 0;
  for (const found of text.matchAll(AT_DOMAIN)) {
    const at = found.index;
    const start = localStart(text, at, done);
    if (start === at) continue;
    const end = at + found[0].length;
    out += text.slice(done, start) + replacement(text.slice(start, end), text.charAt(end));
    done = end;
  }
  return out + text.slice(done);
}
