import { canonicalTicketKey } from '@desk/domain/ticket-key.ts';
import { canonicalKeyOf, deskKeyOf } from '@web/ticket-key.ts';
import { describe, expect, test } from 'vitest';

describe('ticket key redirect', () => {
  test.concurrent.each([
    ['shop-5', 'SHOP-5'],
    ['Inf-5', 'INF-5'],
    ['dEsK-1234567890', 'DESK-1234567890'],
  ])('/tickets/%s typed by hand redirects to /tickets/%s', (key, canonical) => {
    expect(canonicalKeyOf(key)).toBe(canonical);
  });

  test.concurrent.each(['SHOP-5', 'SHOP-05', 'shop-05', 's-5', 'shop5', 'ed-0123456789abcdef'])(
    '%j stays where it is',
    (key) => {
      expect(canonicalKeyOf(key)).toBeNull();
    },
  );
});

describe('a key typed into a field', () => {
  test.concurrent.each([
    ['SHOP-5', 'SHOP-5'],
    ['  inf-5  ', 'INF-5'],
    ['desk-1234567890', 'DESK-1234567890'],
  ])('%j is the ticket key %s', (typed, key) => {
    expect(deskKeyOf(typed)).toBe(key);
    expect(deskKeyOf(typed)).toBe(canonicalTicketKey(typed.trim().toUpperCase()));
  });

  test.concurrent.each([
    '',
    'SHOP-',
    'SHOP-05',
    'SHOP-12345678901',
    's-5',
    'ABCDEFGHIJK-5',
    'SHOP-5 SHOP-6',
    'ed-0123456789abcdef',
  ])('%j is not a ticket key', (typed) => {
    expect(deskKeyOf(typed)).toBeNull();
  });
});
