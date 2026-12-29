import { productArea } from '@desk/domain/product-area.ts';
import { describe, expect, test } from 'vitest';

type Row = [service: string | null, operation: string | null, area: string | null];

const WORDS: Row[] = [
  ['shop-backend', 'orders.create', 'orders'],
  ['shop-backend', 'billing-2024-01', 'billing'],
  ['shop-backend', 'cart_checkout.submit', 'cart'],
  ['shop-backend', 'orders.get.erika-mustermann', 'orders'],
  ['shop-backend', 'flow.stock-get', 'flow'],
  ['shop-frontend', 'model.order-search.load', 'model'],
];

const ROUTES: Row[] = [
  ['shop-backend', '/auth/login/password-reset', 'auth'],
  ['shop-printer', '/printer/devices', 'printer'],
  ['shop-webhook', '/webhooks/payments', 'webhooks'],
  ['shop-backend', '/api/tickets/<n>', 'api'],
  ['shop-backend', '/auth/<n>/refresh', 'auth'],
];

const DESK: Row[] = [
  ['desk', 'issue.publisher-tick', 'desk'],
  ['desk-collector', 'collector.push', 'desk'],
  ['desk', 'orders.create', 'desk'],
  [null, 'issue.publisher-tick', 'desk'],
];

const SERVICE_FALLBACK: Row[] = [
  ['shop-frontend', null, 'shop-frontend'],
  ['kiosk', null, 'kiosk'],
  ['request-hub', null, 'request-hub'],
  ['my.service_v2', null, 'my-service-v2'],
  ['shop-worker', '', 'shop-worker'],
  ['shop-backend', '<n>.create', 'shop-backend'],
  ['shop-backend', '$SYS.REQ.USER.AUTH', 'shop-backend'],
  ['shop-backend', 'GET /api/orders', 'shop-backend'],
  ['shop-frontend', 'Mustermann.load', 'shop-frontend'],
  ['shop-backend', 'Erika Mustermann', 'shop-backend'],
  ['shop-backend', 'x.create', 'shop-backend'],
];

const NONE: Row[] = [
  [null, null, null],
  ['unknown-service', null, null],
  ['unknown', '<n>', null],
  ['svc-123456', null, null],
  [null, 'Weird', null],
];

const UNKNOWN_SERVICE_WITH_OPERATION: Row[] = [['unknown-service', 'orders.create', 'orders']];

function rows(title: string, table: Row[]) {
  test.concurrent.each(table)(`${title}: %j, %j`, (service, operation, area) => {
    expect(productArea(service, operation)).toBe(area);
  });
}

describe('productArea', () => {
  describe('the first word of the operation', () => rows('word', WORDS));
  describe('the first word of a route', () => rows('route', ROUTES));
  describe('the desk itself', () => rows('desk', DESK));
  describe('falls back to the service', () => rows('fallback', SERVICE_FALLBACK));
  describe('no area', () => rows('none', NONE));
  describe('an unknown service does not hide the operation', () => rows('operation', UNKNOWN_SERVICE_WITH_OPERATION));
});
