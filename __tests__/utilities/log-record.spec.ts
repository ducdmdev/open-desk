import { readLogRecordFields } from '@desk/utilities/log-record.ts';
import { describe, expect, test } from 'vitest';

describe('the OpenTelemetry names of a log record', () => {
  test('reads the environment by its current name before the older one', () => {
    const both = { 'deployment.environment.name': 'staging', 'deployment.environment': 'old' };

    expect(readLogRecordFields(both).environment).toBe('staging');
    expect(readLogRecordFields({ 'deployment.environment': 'qa' }).environment).toBe('qa');
  });

  test.for<[Record<string, unknown>, string | null]>([
    [{ 'http.route': '/orders/:id', 'rpc.method': 'Load', 'code.function.name': 'shop.load' }, '/orders/:id'],
    [{ 'rpc.method': 'Load', 'code.function.name': 'shop.load' }, 'Load'],
    [{ 'code.function.name': 'shop.orders.load', 'code.function': 'old' }, 'shop.orders.load'],
    [{ 'code.function': 'load', 'code.namespace': 'shop.orders' }, 'shop.orders.load'],
    [{ 'code.function': 'load' }, 'load'],
    [{ 'error.source': 'job.import', 'http.route': '/orders' }, 'job.import'],
    [{ 'code.namespace': 'shop.orders' }, null],
  ])('takes the operation of %o', ([record, operation], { expect }) => {
    expect(readLogRecordFields(record).operation).toBe(operation);
  });
});
