import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadCollectorConfig } from '@desk/collector-config.ts';
import { collectorEnv } from '@web/source-lines-model.ts';
import { describe, test } from 'vitest';

const read = (path: string): string => readFileSync(fileURLToPath(new URL(`../../${path}`, import.meta.url)), 'utf8');

const example = read('deploy/collector.env.example');
const assignments = (text: string): [string, string][] =>
  [...text.matchAll(/^([A-Z][A-Z0-9_]+)=(.*)$/gmu)].map((found) => [found[1] ?? '', found[2] ?? '']);
const keys = (text: string): string[] => assignments(text).map(([key]) => key);

const lines = collectorEnv(
  'https://desk.example.com',
  'kiosk-floor',
  { environmentTag: 'floor', payload: 'structured' },
  '<token>',
);

const filledIn = (chosen: Record<string, string>): Record<string, string> => ({
  ...Object.fromEntries(assignments(lines).map(([key, value]) => [key, value.slice(1, -1)])),
  DESK_COLLECTOR_STATE_DIR: '/state',
  DESK_PORT: '3601',
  ...chosen,
});

const TOKEN = `dsk_${'A'.repeat(43)}`;

describe('the settings of a new collector', () => {
  test.concurrent('are the required keys of the example file, in its order', ({ expect }) => {
    expect(keys(lines)).toEqual(keys(example));
    expect(keys(example).length).toBeGreaterThan(5);
  });

  test.concurrent('quote every value and hold what the source and the desk know', ({ expect }) => {
    expect(assignments(lines).filter(([, value]) => !/^'[^']*'$/u.test(value))).toEqual([]);
    expect(lines.split('\n')).toEqual([
      "DESK_CENTRAL_URL='https://desk.example.com'",
      "DESK_COLLECTOR_TOKEN='<token>'",
      "DESK_ERROR_SOURCE='kiosk-floor'",
      "DESK_COLLECTOR_ENVIRONMENT_TAG='floor'",
      "DESK_COLLECTOR_PAYLOAD='structured'",
      "DESK_COLLECTOR_LOGS_URL='<http://victoria-logs:9428>'",
      "DESK_COLLECTOR_TRACES_URL='<http://victoria-traces:10428>'",
      "DESK_SCAN_INTERVAL='60s'",
      "DESK_SCAN_BACKFILL='24h'",
    ]);
  });

  test.concurrent('start the collector once the token and the addresses are in', ({ expect }) => {
    const both = filledIn({
      DESK_COLLECTOR_TOKEN: TOKEN,
      DESK_COLLECTOR_LOGS_URL: 'http://victoria-logs:9428',
      DESK_COLLECTOR_TRACES_URL: 'http://victoria-traces:10428',
    });

    expect(loadCollectorConfig(both).status).toBe('ok');
    expect(loadCollectorConfig({ ...both, DESK_COLLECTOR_TRACES_URL: '' }).status).toBe('ok');
  });

  test.concurrent('are refused by name while a placeholder is left in them', ({ expect }) => {
    const result = loadCollectorConfig(filledIn({}));

    expect(result).toEqual({
      status: 'invalid',
      issues: [
        { key: 'DESK_COLLECTOR_LOGS_URL', code: 'placeholder' },
        { key: 'DESK_COLLECTOR_TOKEN', code: 'placeholder' },
        { key: 'DESK_COLLECTOR_TRACES_URL', code: 'placeholder' },
      ],
    });
  });
});
