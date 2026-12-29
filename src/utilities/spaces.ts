export function oneSpaced(value: string): string {
  return value.replace(/[\p{Zs}\t]+/gu, ' ').trim();
}
