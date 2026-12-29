import { sourceCursors } from '@desk/database/schemas/source-cursors.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { dbCursorStore, pruneSeenKeys, seenKey } from '@desk/scan/cursor.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createTestDatabase, insertErrorSource, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';

describe('seen keys', () => {
  test.concurrent('a seen key carries the event millisecond and a short hash of the natural key', async () => {
    const clock = await createScope().resolve(dateUtility);
    const key = seenKey(clock, { naturalKey: 'a|b', occurredAt: '2026-11-13T08:00:00.123456Z' });
    expect(key).toMatch(/^1794556800123:[0-9a-f]{24}$/);
    expect(seenKey(clock, { naturalKey: 'a|b', occurredAt: '2026-11-13T08:00:00.123456Z' })).toBe(key);
    expect(seenKey(clock, { naturalKey: 'a|c', occurredAt: '2026-11-13T08:00:00.123456Z' })).not.toBe(key);
  });

  test.concurrent('pruning drops keys older than the cutoff and keeps the newest up to the cap', () => {
    const keys = ['100:a', '200:b', '300:c', '400:d', 'garbage'];
    expect(pruneSeenKeys(keys, 200, 10)).toEqual(['200:b', '300:c', '400:d']);
    expect(pruneSeenKeys(keys, 0, 2)).toEqual(['300:c', '400:d']);
  });
});

describe('dbCursorStore', () => {
  test.concurrent(
    'keeps one row per error source and source and refuses an error source it does not know',
    async () => {
      const database = await createTestDatabase('seeded');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const deps = await resolveAuthDeps(scope);
        const errorSourceId = await insertErrorSource(deps, 'dev');
        const store = dbCursorStore(deps);
        const at = (iso: string) => deps.clock.parseIso(iso);

        await store.advance('dev', 'logs', {
          watermarkAt: at('2026-11-13T08:10:00Z'),
          seenKeys: ['1:a'],
          at: at('2026-11-13T08:10:01Z'),
        });
        await store.recordError('dev', 'logs', { error: 'victoria_http_error_500', at: at('2026-11-13T08:13:00Z') });
        await store.recordError('dev', 'traces', { error: 'victoria_network_error', at: at('2026-11-13T08:13:00Z') });

        const rows = await deps.db.select().from(sourceCursors);
        expect(
          rows
            .map((row) => ({
              errorSourceId: row.errorSourceId,
              source: row.source,
              watermarkAt: row.watermarkAt?.toISOString() ?? null,
              lastRunAt: row.lastRunAt?.toISOString() ?? null,
              lastError: row.lastError,
            }))
            .sort((a, b) => a.source.localeCompare(b.source)),
        ).toEqual([
          {
            errorSourceId,
            source: 'logs',
            watermarkAt: '2026-11-13T08:10:00.000Z',
            lastRunAt: '2026-11-13T08:13:00.000Z',
            lastError: 'victoria_http_error_500',
          },
          {
            errorSourceId,
            source: 'traces',
            watermarkAt: null,
            lastRunAt: '2026-11-13T08:13:00.000Z',
            lastError: 'victoria_network_error',
          },
        ]);

        await expect(store.load('missing', 'logs')).rejects.toThrow('error_source_not_found');
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );
});
