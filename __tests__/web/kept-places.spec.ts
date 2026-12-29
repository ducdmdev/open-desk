import { keepPlaces } from '@web/use-kept-places.ts';
import { describe, expect, test } from 'vitest';

const placed = (order: readonly string[], items: readonly string[]) => keepPlaces(order, items, (item) => item);

describe('a list whose rows keep their place', () => {
  test.concurrent('starts in the order it is given', ({ expect }) => {
    expect(placed([], ['a', 'b', 'c'])).toEqual(['a', 'b', 'c']);
  });

  test.concurrent('leaves a row where it was, whatever the new order says', ({ expect }) => {
    expect(placed(['a', 'b', 'c'], ['b', 'c', 'a'])).toEqual(['a', 'b', 'c']);
  });

  test.concurrent('puts a new row after the one that now comes before it, and drops a gone one', ({ expect }) => {
    expect(placed(['a', 'b', 'c'], ['a', 'x', 'c', 'y'])).toEqual(['a', 'x', 'c', 'y']);
    expect(placed(['a', 'b'], ['x', 'b', 'a'])).toEqual(['x', 'a', 'b']);
    expect(placed(['a', 'b', 'c'], [])).toEqual([]);
  });

  test('is a new order for a list it never saw', () => {
    expect(placed(['a', 'b'], ['x', 'y'])).toEqual(['x', 'y']);
  });
});
