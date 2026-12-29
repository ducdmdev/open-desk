const ANY = '*';
const LIKE_SPECIAL = /[\\%_]/g;

export type TextMatcher = (text: string) => boolean;

type Part = { text: string; fallback: readonly number[] };

function fold(text: string): string {
  return text.toLowerCase().replaceAll('ς', 'σ');
}

function part(text: string): Part {
  const fallback = new Array<number>(text.length).fill(0);
  let length = 0;
  for (let index = 1; index < text.length; index += 1) {
    while (length > 0 && text[index] !== text[length]) length = fallback[length - 1] ?? 0;
    if (text[index] === text[length]) length += 1;
    fallback[index] = length;
  }
  return { text, fallback };
}

function endOfFirst(text: string, wanted: Part, from: number, to: number): number | null {
  let matched = 0;
  for (let index = from; index < to; index += 1) {
    while (matched > 0 && text[index] !== wanted.text[matched]) matched = wanted.fallback[matched - 1] ?? 0;
    if (text[index] === wanted.text[matched]) matched += 1;
    if (matched === wanted.text.length) return index + 1;
  }
  return null;
}

export function matchesEverything(pattern: string): boolean {
  return pattern !== '' && pattern.split(ANY).every((segment) => segment === '');
}

export function globMatcher(pattern: string): TextMatcher {
  const segments = fold(pattern).split(ANY);
  const [head = '', ...rest] = segments;
  if (rest.length === 0) return (text) => fold(text) === head;
  const tail = rest.at(-1) ?? '';
  const inner = rest
    .slice(0, -1)
    .filter((segment) => segment !== '')
    .map(part);
  return (value) => {
    const text = fold(value);
    if (text.length < head.length + tail.length || !text.startsWith(head) || !text.endsWith(tail)) return false;
    const end = text.length - tail.length;
    let from = head.length;
    for (const wanted of inner) {
      const next = endOfFirst(text, wanted, from, end);
      if (next === null) return false;
      from = next;
    }
    return true;
  };
}

export function globToLike(pattern: string): string {
  return pattern.replace(LIKE_SPECIAL, (special) => `\\${special}`).replaceAll(ANY, '%');
}
