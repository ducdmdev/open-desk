import { ERROR_REF_PATTERN } from '@desk/domain/errors.ts';
import {
  canonicalTicketKey,
  formatTicketKey,
  TICKET_KEY_ANY_CASE_PATTERN,
  TICKET_KEY_PATTERN,
  upperCaseTicketKey,
} from '@desk/domain/ticket-key.ts';
import { describe, expect, test } from 'vitest';

const ACCEPTED = ['SHOP-1', 'INF-99999', 'DESK-1234567890', 'A1-7', 'ABCDEFGHIJ-3'];
const REFUSED = [
  '',
  'SHOP-',
  'SHOP-0',
  'SHOP-01',
  'SHOP-12345678901',
  'shop-5',
  'S-5',
  '1SHOP-5',
  'ABCDEFGHIJK-5',
  'SHOP5',
  'SHOP 5',
  'SHOP-5-6',
  ' SHOP-5',
  'SHOP-5\n',
  'ed-0123456789abcdef',
];

describe('ticket keys', () => {
  test.concurrent('a key is the project key, a hyphen and the number', () => {
    expect(formatTicketKey('SHOP', 12)).toBe('SHOP-12');
  });

  test.concurrent.each(ACCEPTED)('%s is a ticket key everywhere a key is read', (key) => {
    expect(TICKET_KEY_PATTERN.test(key)).toBe(true);
    expect(canonicalTicketKey(key)).toBe(key);
    expect(ERROR_REF_PATTERN.test(key)).toBe(true);
  });

  test.concurrent.each(REFUSED)('%j is not a ticket key', (key) => {
    expect(TICKET_KEY_PATTERN.test(key)).toBe(false);
    expect(canonicalTicketKey(key)).toBeNull();
  });

  test.concurrent('an error ref is a ticket key or a fingerprint ref, nothing longer or shorter', () => {
    expect(ERROR_REF_PATTERN.test('ed-0123456789abcdef')).toBe(true);
    expect(ERROR_REF_PATTERN.test('ed-0123456789abcde')).toBe(false);
    expect(ERROR_REF_PATTERN.test('SHOP-1 ed-0123456789abcdef')).toBe(false);
  });

  test.concurrent.each([
    ['shop-5', 'SHOP-5'],
    ['Shop-5', 'SHOP-5'],
    ['iNf-1234567890', 'INF-1234567890'],
    ['SHOP-5', 'SHOP-5'],
  ])('%s typed by hand is the key %s', (typed, key) => {
    expect(TICKET_KEY_ANY_CASE_PATTERN.test(typed)).toBe(true);
    expect(upperCaseTicketKey(typed)).toBe(key);
    expect(TICKET_KEY_PATTERN.test(key)).toBe(true);
  });

  test.concurrent.each(['', 'shop-0', 'shop-05', 's-5', ' shop-5', 'shop-5\n', 'ed-0123456789abcdef'])(
    '%j typed by hand is no key and stays as typed',
    (typed) => {
      expect(TICKET_KEY_ANY_CASE_PATTERN.test(typed)).toBe(false);
      expect(upperCaseTicketKey(typed)).toBe(typed);
    },
  );
});
