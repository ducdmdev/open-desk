import { githubSyncState } from '@desk/database/schemas/github-sync-state.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const DAY_MS = 86_400_000;

async function openedAt(h: WatcherHarness, number: number): Promise<string | null> {
  const [row] = await h.db
    .select({ openedAt: tickets.githubCreatedAt })
    .from(tickets)
    .where(eq(tickets.githubIssueNumber, number));
  if (row === undefined) throw new Error(`no ticket for #${number}`);
  return row.openedAt === null ? null : h.clock.fromDate(row.openedAt).toString();
}

const forget = (h: WatcherHarness) => h.db.update(tickets).set({ githubCreatedAt: null });

describe('when a GitHub issue was opened', () => {
  test.concurrent('is kept with its ticket, not when the desk copied it', async () => {
    await withWatcher(async (h) => {
      const issue = h.fake.seedIssue({ title: 'old', body: 'b' });
      h.clock.advance(3 * DAY_MS);

      await h.mirror().pass();

      expect(await openedAt(h, issue.number)).toBe(issue.createdAt);
    });
  });

  test.concurrent('comes to an older ticket when the desk reads the issue again, changed or not', async () => {
    await withWatcher(async (h) => {
      const quiet = h.fake.seedIssue({ title: 'quiet', body: 'b' });
      h.clock.advance(10 * 60_000);
      const changed = h.fake.seedIssue({ title: 'changed', body: 'b' });
      await h.mirror().pass();
      await forget(h);

      h.clock.advance(60_000);
      h.fake.humanUpdateIssue(changed.number, { body: 'edited' });
      await h.mirror().pass();
      const after = [await openedAt(h, changed.number), await openedAt(h, quiet.number)];
      h.clock.advance(2 * DAY_MS);
      await h.mirror().pass();

      expect(after).toEqual([changed.createdAt, null]);
      expect(await openedAt(h, quiet.number)).toBe(quiet.createdAt);
    });
  });

  test.concurrent('comes to an older ticket with the sync of its issue', async () => {
    await withWatcher(async (h) => {
      const issue = h.fake.seedIssue({ title: 'synced', body: 'b' });
      await h.mirror().pass();
      await forget(h);
      await h.db.delete(githubSyncState);
      h.clock.advance(60_000);

      await h.watcher({ options: { syncIntervalMs: 1 } }).tick();

      expect(await openedAt(h, issue.number)).toBe(issue.createdAt);
    });
  });
});
