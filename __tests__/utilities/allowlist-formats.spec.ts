import { allowErrorCode, allowValue, factTitle } from '@desk/utilities/allowlist-formats.ts';
import { LOG_SERVICE_NAME } from '@desk/utilities/log.ts';
import { describe, expect, test } from 'vitest';

const ACCEPTED_OPERATIONS: readonly string[] = [
  'flow.auth-login',
  'shop.orders.list',
  'shop.featureFlag.effective',
  'api.app.admin.AdminBff.AddOrganization',
  '$SYS.REQ.USER.AUTH',
  'Flow.Auth',
  `a.${'x'.repeat(118)}`,
  'console.error',
  '/auth/login/password-reset',
  '/api/admin/tenants/<key>',
  '/health',
  '/api/v1.2/items',
  '/a/deadbeef',
  '/a/12345',
  `/${'x'.repeat(119)}`,
];

const REJECTED_OPERATIONS: readonly string[] = [
  'lookup Erika Mustermann',
  'mustermann',
  'patient.1234567',
  'patient.3f2a9c1e',
  'patient.3F2A9C1E',
  'shop.$SYS.x',
  `a.${'x'.repeat(119)}`,
  '/auth//x',
  '/auth/x/',
  '/Auth/x',
  '/auth/x?y=1',
  '/auth/../x',
  '/auth/./x',
  '/a/3f2a9c1e',
  '/a/550e8400-e29b-41d4-a716-446655440000',
  '/a/x-3f2a9c1e-y',
  '/a/1234567',
  '/a/x y',
  '/a/<id>',
  '/a/<key>x',
  '/a/x<key>',
  '/a/john doe',
  '/a#frag',
  '/',
  '//',
  '/.hidden/x',
  `/${'x'.repeat(120)}`,
  'auth/login',
];

describe('allowValue operation', () => {
  test.concurrent.each(ACCEPTED_OPERATIONS)('accepts %j', (operation) => {
    expect(allowValue('operation', operation)).toBe(operation);
  });

  test.concurrent.each(REJECTED_OPERATIONS)('rejects %j', (operation) => {
    expect(allowValue('operation', operation)).toBeNull();
  });
});

describe('allowValue productArea', () => {
  test.concurrent.each(['stock', 'auth-callout', 'ab', 'a'.concat('b'.repeat(40)), 'sku2'])('accepts %s', (area) => {
    expect(allowValue('productArea', area)).toBe(area);
  });

  test.concurrent.each([
    'a',
    'a'.concat('b'.repeat(41)),
    'Stock',
    'featureFlag',
    '1stock',
    '-stock',
    'stock_get',
    'stock get',
    'c3-201 backend',
    'area-123456',
    '',
  ])('refuses %j', (area) => {
    expect(allowValue('productArea', area)).toBeNull();
  });
});

describe('allowErrorCode', () => {
  test.concurrent.each([
    ['the desk keeps a lowercase snake code', LOG_SERVICE_NAME, 'http_502', 'http_502'],
    ['the desk keeps its watch code', LOG_SERVICE_NAME, 'collector_silent', 'collector_silent'],
    ['a product service keeps an uppercase code', 'shop-backend', 'BILLING-SUBMIT_FAILED', 'BILLING-SUBMIT_FAILED'],
    ['a product service drops a lowercase snake code', 'shop-backend', 'collector_silent', null],
    ['the desk drops a value that is not shaped like a code', LOG_SERVICE_NAME, 'Erika Mustermann', null],
    ['the desk drops a snake code that spells a date', LOG_SERVICE_NAME, 'err_12_04_80', null],
  ])('%s', (_name, service, code, expected) => {
    expect(allowErrorCode(service, code)).toBe(expected);
  });
});

describe('factTitle', () => {
  test.concurrent('names an HTTP route like any other operation', () => {
    expect(
      factTitle({
        service: 'shop-backend',
        errorCode: 'VALIDATION_ERROR',
        exceptionType: null,
        operation: '/auth/login/password-reset',
      }),
    ).toBe('shop-backend: VALIDATION_ERROR in /auth/login/password-reset');
  });
});
