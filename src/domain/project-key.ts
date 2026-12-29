export const PROJECT_KEY_LENGTH = 10;

const SPELLED_OUT = [
  ['Ä', 'AE'],
  ['Ö', 'OE'],
  ['Ü', 'UE'],
] as const;

function wordsOf(name: string): string[] {
  const upper = SPELLED_OUT.reduce(
    (text, [from, to]) => text.replaceAll(from, to),
    name.toUpperCase().normalize('NFC'),
  );
  return upper
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .split(/[^A-Z0-9]+/)
    .filter((word) => word !== '');
}

function keyBase(name: string): string {
  let base = '';
  for (const word of wordsOf(name)) {
    const next = base === '' ? word.replace(/^[0-9]+/, '') : `${base}${word}`;
    if (next.length > PROJECT_KEY_LENGTH) return base === '' ? next.slice(0, PROJECT_KEY_LENGTH) : base;
    base = next;
  }
  return base;
}

export function freeProjectKey(name: string, taken: ReadonlySet<string>): string | null {
  const base = keyBase(name);
  if (base.length < 2) return null;
  if (!taken.has(base)) return base;
  for (let number = 2; number < 1_000; number += 1) {
    const suffix = String(number);
    const candidate = `${base.slice(0, PROJECT_KEY_LENGTH - suffix.length)}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return null;
}
