import type { ReactNode } from 'react';

const QUOTED = /“[^“”]*”/g;

export function isolatedNames(text: string): ReactNode {
  const parts: ReactNode[] = [];
  let from = 0;
  for (const found of text.matchAll(QUOTED)) {
    parts.push(text.slice(from, found.index), <bdi key={found.index}>{found[0]}</bdi>);
    from = found.index + found[0].length;
  }
  parts.push(text.slice(from));
  return parts;
}
