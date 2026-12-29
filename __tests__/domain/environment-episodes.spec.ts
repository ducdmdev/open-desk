import { listEpisodes } from '@desk/domain/environment-episodes.ts';
import { withRelease } from '@tests/fixtures/release-harness.ts';
import { sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

describe('the episodes of an environment', () => {
  test.concurrent('are the newest 1,000, the running one among them', async () => {
    await withRelease(async (h) => {
      await h.configure();
      const dev = h.environmentIds.dev ?? '';
      await h.db.execute(sql`
        insert into environment_episodes (id, release_environment_id, version, first_seen_at, last_seen_at, ended_at,
          created_at, created_by)
        select 'episode-' || n, ${dev}, '1.' || n || '.0', now() - (1006 - n) * interval '1 minute', now(),
          case when n < 1005 then now() end, now(), 'test'
        from generate_series(1, 1005) as n`);

      const found = (await listEpisodes(h.db, [dev])).get(dev) ?? [];

      expect(found).toHaveLength(1_000);
      expect(found[0]).toMatchObject({ version: '1.6.0' });
      expect(found.at(-1)).toMatchObject({ version: '1.1005.0', endedAt: null });
    });
  });
});
