import { projects } from '@desk/database/schemas/projects.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { updateFields } from '@desk/domain/tickets.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { REPO, type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const TITLE = 'Login fails for Herr Mustermann born 1984-03-12';
const LABELS = ['bug', 'born 1984-03-12'];

async function movedToTheStricterProject(h: WatcherHarness): Promise<{ key: string; issue: number }> {
  await h.db.update(projects).set({ privacy: 'standard', repos: ['acme/shop'] });
  await insertProjects(h, [{ key: 'WARD', name: 'ward', isDefault: false, repos: [] }]);
  await h.db.update(projects).set({ privacy: 'healthcare-de' }).where(eq(projects.key, 'WARD'));
  const issue = h.fake.seedIssue({ title: 'Login fails', body: 'b', labels: ['bug'] });
  await h.mirror().pass();
  const [ticket] = await h.db.select({ key: tickets.key }).from(tickets).where(eq(tickets.githubRepo, 'acme/shop'));
  if (ticket === undefined) throw new Error('the issue was not imported');
  const events = createTicketEvents({ onListenerError: () => undefined });
  const moved = await updateFields(
    { db: h.db, clock: h.clock, ids: h.ids, events, access: SYSTEM_ACCESS },
    { key: ticket.key, patch: { project: 'WARD' }, actor: SYSTEM_JOB_ACTOR },
  );
  if (moved.status !== 'updated') throw new Error(`move: ${moved.status}`);
  h.clock.advance(60_000);
  h.fake.humanUpdateIssue(issue.number, { title: TITLE, labels: LABELS });
  return { key: ticket.key, issue: issue.number };
}

async function stored(h: WatcherHarness, key: string): Promise<{ title: string; labels: string }> {
  const [ticket] = await h.db
    .select({ title: tickets.title, labels: tickets.githubLabels })
    .from(tickets)
    .where(eq(tickets.key, key));
  if (ticket === undefined) throw new Error(`no ticket ${key}`);
  return { title: ticket.title, labels: ticket.labels.join(' | ') };
}

describe('a ticket moved to a stricter project is refreshed with the profile of its own project', () => {
  test.concurrent('by the issue mirror', async () => {
    await withWatcher(async (h) => {
      const { key } = await movedToTheStricterProject(h);

      await h.mirror().pass();

      const found = await stored(h, key);
      expect(found.title).not.toContain('Mustermann');
      expect(found.title).not.toContain('1984-03-12');
      expect(found.labels).not.toContain('1984-03-12');
    });
  });

  test.concurrent('by the issue sync', async () => {
    await withWatcher(async (h) => {
      const { key } = await movedToTheStricterProject(h);

      await h.watcher({ repos: [REPO], options: { syncIntervalMs: 0 } }).tick();

      expect((await stored(h, key)).labels).not.toContain('1984-03-12');
    });
  });
});
