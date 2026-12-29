import { githubMirrorCursors } from '@desk/database/schemas/github-mirror-cursors.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { holdIssue } from '@tests/fixtures/held-issue.ts';
import { REPO, SHOP_AND_KIOSK_REPOS, type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { and, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const SYNC_MS = 60_000;
const SLUG = 'acme/shop';
const KIOSK_SLUG = 'acme/kiosk';

function kioskEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return erroredSpanEvent({
    naturalKey: 'kiosk-1',
    rawDigest: 'd'.repeat(64),
    service: 'kiosk',
    operation: 'flow.kiosk-devices-list',
    errorCode: 'KIOSK-DEVICES-LIST_ERROR_FORBIDDEN',
    ...overrides,
  });
}

async function statusOf(h: WatcherHarness, key: string): Promise<string> {
  const [row] = await h.db
    .select({ status: workflowStatuses.key })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row.status;
}

function issueReads(api: WatcherHarness['fake'], slug: string, number: number) {
  return api.calls.filter((call) => call.method === 'GET' && call.path === `/repos/${slug}/issues/${number}`);
}

function mutations(h: WatcherHarness) {
  return [h.fake, h.kiosk].flatMap((fake) =>
    fake.calls.filter((call) => call.method !== 'GET' && !call.path.endsWith('/access_tokens')),
  );
}

describe('issue reads by repository', () => {
  test.concurrent(
    'an issue is read in the repository it is stored with, and no more once that repository belongs to no project',
    async () => {
      await withWatcher(async (h) => {
        await h.ingest([
          kioskEvent(),
          kioskEvent({ naturalKey: 'kiosk-2', rawDigest: 'f'.repeat(64), operation: 'flow.kiosk-devices-get' }),
        ]);
        const inDefault = h.fake.seedIssue({ title: 'filed in the default repository', body: 'b' });
        const inKiosk = h.kiosk.seedIssue({ title: 'filed in the kiosk repository', body: 'b' });
        expect(inDefault.number).toBe(inKiosk.number);
        await holdIssue(h, { key: 'DESK-1', number: inDefault.number, repo: SLUG });
        await holdIssue(h, { key: 'DESK-2', number: inKiosk.number, repo: KIOSK_SLUG });
        const watcher = h.watcher({ repos: SHOP_AND_KIOSK_REPOS, options: { syncIntervalMs: SYNC_MS } });
        h.kiosk.humanSetState(inKiosk.number, 'closed');

        await watcher.tick();

        expect(await statusOf(h, 'DESK-1')).toBe('backlog');
        expect(await statusOf(h, 'DESK-2')).toBe('closed');
        expect(issueReads(h.fake, SLUG, inDefault.number)).toHaveLength(1);
        expect(issueReads(h.kiosk, KIOSK_SLUG, inKiosk.number)).toHaveLength(1);
        expect(mutations(h)).toEqual([]);

        const left = h.watcher({ options: { syncIntervalMs: SYNC_MS } });
        h.fake.humanSetState(inDefault.number, 'closed');
        h.kiosk.humanSetState(inKiosk.number, 'open');
        h.clock.advance(SYNC_MS);
        await left.tick();

        expect(await statusOf(h, 'DESK-1')).toBe('closed');
        expect(await statusOf(h, 'DESK-2')).toBe('closed');
        expect(issueReads(h.kiosk, KIOSK_SLUG, inKiosk.number)).toHaveLength(1);
        expect(mutations(h)).toEqual([]);
      });
    },
  );

  test.concurrent(
    'a repository the App cannot reach stops only its own mirror: the cursor names the code and the other goes on',
    async () => {
      await withWatcher(async (h) => {
        const reachable = h.fake.seedIssue({ title: 'in the default repository', body: 'b' });

        const outcome = await h.mirror({ repos: [REPO, { owner: 'acme', name: 'ghost' }] }).pass();

        expect(outcome).toMatchObject({ status: 'ok', tally: { created: 1 } });
        const cursors = await h.db
          .select({ repo: githubMirrorCursors.repo, lastError: githubMirrorCursors.lastError })
          .from(githubMirrorCursors)
          .where(and(eq(githubMirrorCursors.resource, 'issues')));
        expect(cursors.sort((left, right) => left.repo.localeCompare(right.repo))).toEqual([
          { repo: 'acme/ghost', lastError: 'http_404' },
          { repo: SLUG, lastError: null },
        ]);
        const [mirrored] = await h.db.select().from(tickets).where(eq(tickets.source, 'github'));
        expect(mirrored).toMatchObject({ githubRepo: SLUG, githubIssueNumber: reachable.number });
        expect(h.kiosk.calls.filter((call) => !call.path.endsWith('/access_tokens'))).toEqual([]);
        expect(mutations(h)).toEqual([]);
      });
    },
  );
});
