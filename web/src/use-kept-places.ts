import { useRef } from 'react';

export function keepPlaces<T>(order: readonly string[], items: readonly T[], idOf: (item: T) => string): T[] {
  const present = new Map(items.map((item) => [idOf(item), item]));
  const kept = order.flatMap((id): T[] => {
    const item = present.get(id);
    return item === undefined ? [] : [item];
  });
  const known = new Set(order);
  items.forEach((item, at) => {
    if (known.has(idOf(item))) return;
    const before = items[at - 1];
    kept.splice(before === undefined ? 0 : kept.indexOf(before) + 1, 0, item);
  });
  return kept;
}

export function useKeptPlaces<T>(items: readonly T[], idOf: (item: T) => string): T[] {
  const order = useRef<readonly string[]>([]);
  const placed = keepPlaces(order.current, items, idOf);
  order.current = placed.map(idOf);
  return placed;
}
