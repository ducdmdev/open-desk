import { runInNewContext } from 'node:vm';
import { curlExample, readPushedError } from '@desk/domain/http-push.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { idUtility } from '@desk/utilities/id.ts';
import { createScope } from '@pumped-fn/lite';
import { collectorEnv, linesOf, pushAddress, pushUrl, WAYS } from '@web/source-lines-model.ts';
import { describe, expect, test } from 'vitest';

const TOKEN = `dsp_${'A'.repeat(43)}`;
const ADDRESS = pushUrl('https://desk.example.com');

type Sent = { url: string; init: { method: string; headers: Record<string, string>; body: string } };

describe('the lines a program sends an error with', () => {
  test('are found at the address the desk answers with', () => {
    expect(pushAddress(curlExample('https://desk.example.com', TOKEN))).toBe(ADDRESS);
    expect(pushAddress('echo')).toBeNull();
    expect(ADDRESS).toBe('https://desk.example.com/api/ingest/errors');
  });

  test('come in curl, JavaScript and Python', () => {
    expect(WAYS.map((way) => way.name)).toEqual(['curl', 'JavaScript', 'Python']);
    const curl = linesOf('curl', ADDRESS, TOKEN).split('\n');
    expect(curl).toHaveLength(4);
    expect(curl.map((line) => line.replace(/ \\$/, '').trim()).join(' ')).toBe(
      curlExample('https://desk.example.com', TOKEN),
    );
    expect(linesOf('python', ADDRESS, TOKEN)).toContain(`"Authorization": "Bearer ${TOKEN}"`);
    expect(linesOf('python', ADDRESS, TOKEN)).toContain(`"${ADDRESS}"`);
  });

  test('of JavaScript send what the desk accepts', async () => {
    const scope = createScope();
    try {
      const deps = { clock: await scope.resolve(dateUtility), ids: await scope.resolve(idUtility) };
      const sent: Sent[] = [];
      const context: { fetch: (url: string, init: Sent['init']) => void; report?: (error: Error, at: string) => void } =
        {
          fetch: (url, init) => {
            sent.push({ url, init });
          },
        };

      runInNewContext(linesOf('javascript', ADDRESS, TOKEN).replace('export const report =', 'report ='), context);
      context.report?.(new TypeError('this order has no lines'), 'GET /orders/:id');

      expect(sent[0]?.url).toBe(ADDRESS);
      expect(sent[0]?.init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
      expect(readPushedError(deps, 'shop-web', JSON.parse(sent[0]?.init.body ?? '{}'))).toMatchObject({
        status: 'ok',
        event: { errorCode: null, exceptionType: 'TypeError', operation: 'GET /orders/:id' },
      });
    } finally {
      await scope.dispose();
    }
  });
});

describe('the settings of a collector', () => {
  test('name its services only when the source has some', () => {
    const settings = { environmentTag: 'floor', payload: 'redacted' };
    const lines = (services: string) =>
      collectorEnv('https://desk.example.com', 'kiosk-floor', settings, 'dsk_x', services).split('\n');

    expect(lines('')).toHaveLength(9);
    expect(lines(' kiosk-app, receipts ,kiosk-app')).toContain("DESK_COLLECTOR_SERVICES='kiosk-app,receipts'");
  });
});
