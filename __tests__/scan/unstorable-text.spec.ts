import { refuseEvents } from '@tests/fixtures/refused-events.ts';
import { logRecord, SCAN_NOW, withVictoriaScan } from '@tests/fixtures/victoria-scan.ts';
import { Temporal } from 'temporal-polyfill';
import { describe, test } from 'vitest';

const NUL = String.fromCharCode(0);
const NOW_MS = Temporal.Instant.from(SCAN_NOW).epochMilliseconds;

describe('a read source and a line Postgres cannot store', () => {
  test.concurrent('stores a line with NUL or half a surrogate pair and reads on', async ({ expect }) => {
    const logs = [
      logRecord(1, 'first failure', 'FirstError'),
      logRecord(2, `broken${NUL}line \ud800 here`, 'BrokenError'),
      logRecord(3, 'third failure', 'ThirdError'),
    ];

    await withVictoriaScan({ logs }, async (scan) => {
      const pass = await scan.pass();

      expect(pass.logs).toMatchObject({ status: 'ok', error: null, failed: 0, rejected: 0, accepted: 3 });
      expect(pass.stored.map((event) => event.message)).toEqual([
        'first failure',
        'broken\uFFFDline \uFFFD here',
        'third failure',
      ]);
      expect(pass.cursor?.watermarkAt?.getTime()).toBe(NOW_MS);
    });
  });

  test.concurrent(
    'counts an event with a data error as rejected, logs no text of it, and moves on',
    async ({ expect }) => {
      const logs = [
        logRecord(1, 'first failure', 'FirstError'),
        logRecord(2, 'poison in this line', 'PoisonError'),
        logRecord(3, 'duplicate key in this line', 'KeyError'),
        logRecord(4, 'last failure', 'LastError'),
      ];

      await withVictoriaScan({ logs }, async (scan) => {
        await refuseEvents(scan.db);

        const pass = await scan.pass();

        expect(pass.logs).toMatchObject({ status: 'ok', error: null, failed: 0, rejected: 2, accepted: 2 });
        expect(pass.stored.map((event) => event.message)).toEqual(['first failure', 'last failure']);
        expect(pass.cursor?.watermarkAt?.getTime()).toBe(NOW_MS);
        const refused = scan.lines.filter((line) => line.level === 'error');
        expect(refused.map((line) => line.attributes)).toEqual([
          { 'error.source': 'ingest.store', errorSourceKey: 'victoria', index: 1, code: '22021' },
          { 'error.source': 'ingest.store', errorSourceKey: 'victoria', index: 2, code: '23514' },
        ]);
        expect(JSON.stringify(scan.lines)).not.toContain('in this line');
      });
    },
  );

  test.concurrent('keeps its place for a temporary failure and reads the line again', async ({ expect }) => {
    const logs = [logRecord(1, 'first failure', 'FirstError'), logRecord(2, 'flaky line', 'FlakyError')];

    await withVictoriaScan({ logs }, async (scan) => {
      const allow = await refuseEvents(scan.db);

      const refused = await scan.pass();
      await allow();
      const again = await scan.pass();

      expect(refused.logs).toMatchObject({ status: 'error', error: 'ingest_failed_1' });
      expect(refused.cursor?.watermarkAt?.getTime()).toBeLessThan(NOW_MS - 3_600_000);
      expect(again.logs).toMatchObject({ status: 'ok', error: null, accepted: 1, duplicates: 1 });
      expect(again.cursor?.watermarkAt?.getTime()).toBe(NOW_MS);
    });
  });
});
