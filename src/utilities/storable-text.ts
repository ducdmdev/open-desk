import { createHash } from 'node:crypto';

const NUL = String.fromCharCode(0);
const LONE_SURROGATES = /\p{Surrogate}/gu;
const LONE_SURROGATE = /\p{Surrogate}/u;
const HIGH_SURROGATE_AT_END = /[\uD800-\uDBFF]$/;

function replaceUnstorable(text: string, filler: string): string {
  return text.replaceAll(NUL, filler).replace(LONE_SURROGATES, filler);
}

export function storableText(text: string, isClean: (value: string) => boolean): string {
  const marked = replaceUnstorable(text, '\uFFFD');
  if (marked === text) return text;
  const joined = replaceUnstorable(text, '');
  return isClean(joined) ? marked : joined;
}

export function sliceText(text: string, max: number): string {
  const cut = text.slice(0, max);
  return HIGH_SURROGATE_AT_END.test(cut) ? cut.slice(0, -1) : cut;
}

export function textDigest(text: string): string {
  return createHash('sha256')
    .update(text, LONE_SURROGATE.test(text) ? 'utf16le' : 'utf8')
    .digest('hex');
}
