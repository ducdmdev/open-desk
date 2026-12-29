import { staticScanTargets } from '@desk/scan/targets.ts';
import { devScanTarget } from '@tests/fixtures/victoria.ts';
import { describe, expect, test } from 'vitest';

const TARGET = devScanTarget({
  key: 'staging',
  services: ['shop-backend'],
  logsUrl: 'http://victoria-logs:9428',
  tracesUrl: null,
});

describe('staticScanTargets', () => {
  test.concurrent('lists the targets it was given and finds one by key', async () => {
    const targets = staticScanTargets([TARGET]);

    expect(await targets.list()).toEqual([TARGET]);
    expect(await targets.find('staging')).toEqual({ status: 'ok', target: TARGET });
    expect(await targets.find('production')).toEqual({ status: 'not_found' });
  });

  test.concurrent('no targets list nothing and find nothing', async () => {
    const targets = staticScanTargets([]);

    expect(await targets.list()).toEqual([]);
    expect(await targets.find('staging')).toEqual({ status: 'not_found' });
  });
});
