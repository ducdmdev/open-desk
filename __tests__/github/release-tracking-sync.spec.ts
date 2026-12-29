import { githubSyncState } from '@desk/database/schemas/github-sync-state.ts';
import { releaseTrackingRules } from '@desk/database/schemas/release-tracking-rules.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { listReleaseEnvironments } from '@desk/domain/release-environments.ts';
import { lockRulesExclusive } from '@desk/domain/release-tracking.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR, type TicketActor } from '@desk/domain/ticket-context.ts';
import { moveTicket, moveTicketInTx, updateFields } from '@desk/domain/tickets.ts';
import { replaceTransitions } from '@desk/domain/workflow.ts';
import { findSyncTarget, syncIssue } from '@desk/github/sync.ts';
import { holdRepos, inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { hold, LOCK_WAIT, waitingAdvisoryLocks, waitingLocks } from '@tests/fixtures/lock-hold.ts';
import { insertUser } from '@tests/foundation.ts';
import { REPO as REPO_REF, seedHeldIssue, type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { and, asc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const SYNC_MS = 60_000;
const REPO = 'acme/shop';
const TIMELINE = /\/issues\/1\/timeline$/;
const LABEL = 'internal-tooling';
const DESK_LABELS = ['desk', 'bug'];

async function trackReleases(h: WatcherHarness): Promise<void> {
  const listed = await listReleaseEnvironments({ db: h.db, clock: h.clock, access: SYSTEM_ACCESS });
  await holdRepos(h.db, [REPO], { name: 'shop' });
  const result = await saveEnvironments(
    { db: h.db, clock: h.clock, ids: h.ids, access: SYSTEM_ACCESS },
    listed.map((view) => ({
      ...inputOf(view),
      versionUrl: `https://${view.key}.example.test/api/config`,
      repo: REPO,
      enabled: true,
    })),
  );
  if (result.status !== 'ok') throw new Error(`track releases: ${result.status}`);
}

async function untrackLabel(h: WatcherHarness): Promise<void> {
  await h.db.insert(releaseTrackingRules).values({
    id: h.ids.generate(),
    position: 1,
    outcome: 'untracked',
    labels: [LABEL],
    createdAt: h.clock.nowDate(),
    createdBy: 'test',
  });
}

async function published(h: WatcherHarness): Promise<void> {
  await trackReleases(h);
  await untrackLabel(h);
  await h.ingest([erroredSpanEvent()]);
  await seedHeldIssue(h, 'DESK-1', { labels: DESK_LABELS });
  await h.watcher({ options: { syncIntervalMs: SYNC_MS } }).tick();
}

async function mirrored(h: WatcherHarness): Promise<void> {
  await trackReleases(h);
  await untrackLabel(h);
  h.fake.seedIssue({ title: 'Reported by a person', body: 'Something broke.', labels: DESK_LABELS });
  await h.mirror().pass();
  await h.watcher({ options: { syncIntervalMs: SYNC_MS } }).tick();
}

async function ticketState(h: WatcherHarness) {
  const [row] = await h.db
    .select({ id: tickets.id, status: workflowStatuses.key, closedAt: tickets.closedAt, labels: tickets.githubLabels })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(eq(tickets.key, 'DESK-1'));
  if (row === undefined) throw new Error('no DESK-1');
  return row;
}

async function historyOf(h: WatcherHarness, field: string) {
  const { id } = await ticketState(h);
  return h.db
    .select({
      from: ticketHistory.fromValue,
      to: ticketHistory.toValue,
      actorKind: ticketHistory.actorKind,
      forced: ticketHistory.forced,
    })
    .from(ticketHistory)
    .where(and(eq(ticketHistory.ticketId, id), eq(ticketHistory.field, field)))
    .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id));
}

async function commentsOf(h: WatcherHarness): Promise<string[]> {
  const { id } = await ticketState(h);
  const rows = await h.db
    .select({ body: ticketComments.body })
    .from(ticketComments)
    .where(eq(ticketComments.ticketId, id))
    .orderBy(asc(ticketComments.createdAt), asc(ticketComments.id));
  return rows.map((row) => row.body);
}

function syncDeps(h: WatcherHarness) {
  return { db: h.db, clock: h.clock, ids: h.ids, transport: h.transport, repo: REPO_REF, redact: h.redact, log: h.log };
}

async function resync(h: WatcherHarness, etag: string | null = null) {
  h.clock.advance(SYNC_MS);
  const target = await findSyncTarget(h.db, SYSTEM_ACCESS, 'DESK-1');
  if (target === null) throw new Error('no sync target');
  return syncIssue(syncDeps(h), { ...target, etag });
}

async function personOf(h: WatcherHarness): Promise<TicketActor> {
  const userId = await insertUser(h.auth, { login: 'alice', role: 'admin' });
  return { kind: 'user', userId, via: 'ui', canForce: true };
}

async function forceMove(h: WatcherHarness, to: string, actor: TicketActor = SYSTEM_JOB_ACTOR): Promise<void> {
  const result = await moveTicket(
    {
      db: h.db,
      clock: h.clock,
      ids: h.ids,
      events: createTicketEvents({ onListenerError: () => undefined }),
      access: SYSTEM_ACCESS,
    },
    { key: 'DESK-1', to, force: true, comment: null, actor },
  );
  if (result.status !== 'moved') throw new Error(`move to ${to}: ${result.status}`);
}

describe('the sync decides release tracking from the labels it just read', () => {
  test.concurrent(
    'an open issue that gains an untracking label closes a ticket in fix merged, and the ticket stays closed while the issue stays open',
    async () => {
      await withWatcher(async (h) => {
        await mirrored(h);
        await forceMove(h, 'fix-merged');
        h.fake.humanUpdateIssue(1, { labels: [...DESK_LABELS, LABEL] });

        const closed = await resync(h);
        const again = await resync(h);

        expect(closed).toEqual({ status: 'synced', issueState: 'open', mirrored: 'untracked_closed' });
        expect(again).toEqual({ status: 'synced', issueState: 'open', mirrored: 'unchanged' });
        expect(await ticketState(h)).toMatchObject({ status: 'closed', labels: [...DESK_LABELS, LABEL].sort() });
        expect(await historyOf(h, 'release_tracking_close')).toEqual([
          {
            from: 'fix-merged',
            to: { status: 'closed', by: 'rule', rulePosition: 1, issueState: 'open' },
            actorKind: 'system',
            forced: true,
          },
        ]);
      });
    },
  );

  test.concurrent('a ticket the sync closed with its issue open stays put away once somebody archives it', async () => {
    await withWatcher(async (h) => {
      await mirrored(h);
      await forceMove(h, 'fix-merged');
      h.fake.humanUpdateIssue(1, { labels: [...DESK_LABELS, LABEL] });
      await resync(h);
      const before = await ticketState(h);
      h.clock.advance(SYNC_MS);
      await forceMove(h, 'archived');

      const again = await resync(h);

      expect(again).toEqual({ status: 'synced', issueState: 'open', mirrored: 'unchanged' });
      expect(await ticketState(h)).toMatchObject({ status: 'archived', closedAt: before.closedAt });
    });
  });

  test.concurrent('a person reopening the issue after the sync closed an untracked ticket reopens it', async () => {
    await withWatcher(async (h) => {
      await mirrored(h);
      await forceMove(h, 'fix-merged');
      h.fake.humanUpdateIssue(1, { labels: [...DESK_LABELS, LABEL] });
      h.fake.humanSetState(1, 'closed');

      const closed = await resync(h);
      h.fake.humanSetState(1, 'open');
      const reopened = await resync(h);

      expect(closed).toEqual({ status: 'synced', issueState: 'closed', mirrored: 'untracked_closed' });
      expect(reopened).toEqual({ status: 'synced', issueState: 'open', mirrored: 'reopened' });
      expect(await ticketState(h)).toMatchObject({ status: 'backlog' });
      expect(await historyOf(h, 'release_tracking_close')).toEqual([
        expect.objectContaining({ to: expect.objectContaining({ issueState: 'closed' }) }),
      ]);
    });
  });

  test.concurrent(
    'an issue closed by a merged pull request and labelled untracked in the same update records no fix and closes the ticket',
    async () => {
      await withWatcher(async (h) => {
        await published(h);
        const pull = h.fake.seedPull({
          title: 'fix(backend): handle the missing bucket',
          files: ['apps/backend/a.ts'],
        });
        h.fake.closeByPull(1, pull.number);
        h.fake.humanUpdateIssue(1, { labels: [...DESK_LABELS, LABEL] });

        const outcome = await resync(h);

        expect(outcome).toEqual({ status: 'synced', issueState: 'closed', mirrored: 'closed' });
        expect(await ticketState(h)).toMatchObject({ status: 'closed', closedAt: expect.any(Date) });
        expect(await h.db.select().from(ticketFixes)).toEqual([]);
        expect(h.fake.calls.filter((call) => call.method === 'GET' && TIMELINE.test(call.path))).toHaveLength(0);
      });
    },
  );

  test.concurrent('a label the rules do not mention changes nothing about how a closed issue is followed', async () => {
    await withWatcher(async (h) => {
      await published(h);
      const pull = h.fake.seedPull({ title: 'fix(backend): handle the missing bucket', files: ['apps/backend/a.ts'] });
      h.fake.closeByPull(1, pull.number);
      h.fake.humanUpdateIssue(1, { labels: [...DESK_LABELS, 'hotfix'] });

      const outcome = await resync(h);

      expect(outcome).toEqual({ status: 'synced', issueState: 'closed', mirrored: 'fix_merged' });
      expect(await ticketState(h)).toMatchObject({ status: 'fix-merged' });
      expect(await h.db.select().from(ticketFixes)).toHaveLength(1);
    });
  });

  test.concurrent('a 304 keeps the labels the last read stored', async () => {
    await withWatcher(async (h) => {
      await published(h);
      h.fake.humanUpdateIssue(1, { labels: [...DESK_LABELS, LABEL] });
      await resync(h);
      const [state] = await h.db.select().from(githubSyncState);
      const etag = state?.etag ?? null;
      expect(etag).not.toBeNull();

      const outcome = await resync(h, etag);

      expect(outcome).toEqual({ status: 'not_modified' });
      expect((await ticketState(h)).labels).toEqual([...DESK_LABELS, LABEL].sort());
    });
  });

  test.concurrent(
    'a read older than the labels the list mirror stored is dropped, and the next read starts without an ETag',
    async () => {
      await withWatcher(async (h) => {
        await published(h);
        const target = await findSyncTarget(h.db, SYSTEM_ACCESS, 'DESK-1');
        if (target === null) throw new Error('no sync target');
        const overtaken = {
          ...h.transport,
          getIssue: async (number: number, options: { etag: string | null }) => {
            const stale = await h.transport.getIssue(number, options);
            h.clock.advance(1_000);
            await h.db
              .update(tickets)
              .set({ githubLabels: [...DESK_LABELS, LABEL], githubUpdatedAt: h.clock.nowDate() })
              .where(eq(tickets.key, 'DESK-1'));
            return stale;
          },
        };

        const outcome = await syncIssue({ ...syncDeps(h), transport: overtaken }, { ...target, etag: null });

        expect(outcome).toMatchObject({ status: 'synced', mirrored: 'stale' });
        expect((await ticketState(h)).labels).toEqual([...DESK_LABELS, LABEL]);
        const [state] = await h.db.select().from(githubSyncState);
        expect(state?.etag).toBeNull();
      });
    },
  );
});

describe('the sync and a ticket that is being moved', () => {
  test.concurrent(
    'waits for the move and then applies what it read, instead of answering stale',
    async ({ expect }) => {
      await withWatcher(async (h) => {
        await published(h);
        h.fake.humanUpdateIssue(1, { labels: [...DESK_LABELS, 'hotfix'] });
        const move = hold(h.db, async (tx) => {
          await moveTicketInTx(
            tx,
            { clock: h.clock, ids: h.ids, access: SYSTEM_ACCESS },
            { key: 'DESK-1', to: 'in-progress', force: true, comment: null, actor: SYSTEM_JOB_ACTOR },
          );
        });
        await move.ready;
        const synced = resync(h);

        try {
          await expect.poll(() => waitingLocks(h.db), LOCK_WAIT).toBe(1);
        } finally {
          move.release();
          await move.done;
        }

        expect(await synced).toMatchObject({ status: 'synced', mirrored: 'unchanged' });
        expect(await ticketState(h)).toMatchObject({
          status: 'in-progress',
          labels: [...DESK_LABELS, 'hotfix'].sort(),
        });
      });
    },
  );
});

describe('a workflow with no transitions defined', () => {
  test.concurrent(
    'the sync still moves a merged fix to fix merged and a reopened issue to the first status',
    async () => {
      await withWatcher(async (h) => {
        await published(h);
        const cleared = await replaceTransitions(
          { db: h.db, clock: h.clock, ids: h.ids, access: SYSTEM_ACCESS },
          { transitions: [], actor: 'test-admin' },
        );
        expect(cleared.status).toBe('ok');
        const pull = h.fake.seedPull({
          title: 'fix(backend): handle the missing bucket',
          files: ['apps/backend/a.ts'],
        });
        h.fake.closeByPull(1, pull.number);

        const merged = await resync(h);
        h.fake.humanSetState(1, 'open');
        const reopened = await resync(h);

        expect(merged).toEqual({ status: 'synced', issueState: 'closed', mirrored: 'fix_merged' });
        expect(reopened).toEqual({ status: 'synced', issueState: 'open', mirrored: 'reopened' });
        expect(await ticketState(h)).toMatchObject({ status: 'backlog', closedAt: null });
        expect((await historyOf(h, 'status')).map((entry) => [entry.from, entry.to, entry.forced])).toEqual([
          ['backlog', 'fix-merged', true],
          ['fix-merged', 'backlog', true],
        ]);
      });
    },
  );
});

describe('an issue closed as not planned or as a duplicate is not shipped', () => {
  test.concurrent.each<['not_planned' | 'duplicate', string]>([
    ['not_planned', 'Closed as not planned (shop issue #1): not shipped.'],
    ['duplicate', 'Closed as a duplicate (shop issue #1): not shipped.'],
  ])('closing a ticket in fix merged as %s supersedes its fixes and says why', async (reason, comment) => {
    await withWatcher(async (h) => {
      await published(h);
      const pull = h.fake.seedPull({ title: 'fix(backend): handle the missing bucket', files: ['apps/backend/a.ts'] });
      h.fake.closeByPull(1, pull.number);
      await resync(h);
      expect(await ticketState(h)).toMatchObject({ status: 'fix-merged' });
      h.fake.closeWithoutPull(1, reason);

      const outcome = await resync(h);

      expect(outcome).toEqual({ status: 'synced', issueState: 'closed', mirrored: 'closed' });
      expect(await ticketState(h)).toMatchObject({ status: 'closed', closedAt: expect.any(Date) });
      const fixes = await h.db.select().from(ticketFixes);
      expect(fixes).toHaveLength(1);
      expect(fixes[0]?.supersededAt).not.toBeNull();
      expect(await historyOf(h, 'release_close')).toEqual([
        { from: 'fix-merged', to: { status: 'closed', reason }, actorKind: 'system', forced: true },
      ]);
      expect(await commentsOf(h)).toContain(comment);
    });
  });

  test.concurrent(
    'a ticket that is not in the release lifecycle is closed as before, with no release_close mark',
    async () => {
      await withWatcher(async (h) => {
        await published(h);
        h.fake.closeWithoutPull(1, 'not_planned');

        const outcome = await resync(h);

        expect(outcome).toMatchObject({ status: 'synced', issueState: 'closed' });
        expect(await historyOf(h, 'release_close')).toEqual([]);
      });
    },
  );
});

describe('a person overriding tracking on a ticket the rules leave untracked', () => {
  test.concurrent('keeps it in the lifecycle when the sync sees the label', async () => {
    await withWatcher(async (h) => {
      await published(h);
      const adminId = await insertUser(h.auth, { login: 'alice', role: 'admin' });
      await forceMove(h, 'fix-merged');
      const patched = await updateFields(
        {
          db: h.db,
          clock: h.clock,
          ids: h.ids,
          events: createTicketEvents({ onListenerError: () => undefined }),
          access: SYSTEM_ACCESS,
        },
        {
          key: 'DESK-1',
          patch: { releaseTracking: 'tracked' },
          actor: { kind: 'user', userId: adminId, via: 'api', canForce: true },
        },
      );
      expect(patched.status).toBe('updated');
      h.fake.humanUpdateIssue(1, { labels: [...DESK_LABELS, LABEL] });

      const outcome = await resync(h);

      expect(outcome).toEqual({ status: 'synced', issueState: 'open', mirrored: 'unchanged' });
      expect(await ticketState(h)).toMatchObject({ status: 'fix-merged' });
    });
  });
});

describe('the sync reads the tracking rules after a rules save in progress', () => {
  test.concurrent('a rule saved while the sync waits decides the verdict it applies', async ({ expect }) => {
    await withWatcher(async (h) => {
      await trackReleases(h);
      await h.ingest([erroredSpanEvent()]);
      await seedHeldIssue(h, 'DESK-1', { labels: DESK_LABELS });
      await h.watcher({ options: { syncIntervalMs: SYNC_MS } }).tick();
      await forceMove(h, 'fix-merged');
      h.fake.humanUpdateIssue(1, { labels: [...DESK_LABELS, LABEL] });
      const save = hold(h.db, async (tx) => {
        await lockRulesExclusive(tx);
        await tx.insert(releaseTrackingRules).values({
          id: h.ids.generate(),
          position: 1,
          outcome: 'untracked',
          labels: [LABEL],
          createdAt: h.clock.nowDate(),
          createdBy: 'test',
        });
      });
      await save.ready;

      const syncing = resync(h);
      await expect.poll(() => waitingAdvisoryLocks(h.db), LOCK_WAIT).toBe(1);
      expect(await ticketState(h)).toMatchObject({ status: 'fix-merged' });
      save.release();
      await save.done;

      expect(await syncing).toEqual({ status: 'synced', issueState: 'open', mirrored: 'untracked_closed' });
      expect(await ticketState(h)).toMatchObject({ status: 'closed' });
    });
  });
});

describe('what a person decided stays when GitHub is read', () => {
  test.concurrent('a title a person gave a mirrored ticket is not replaced by the issue title', async () => {
    await withWatcher(async (h) => {
      await mirrored(h);
      const renamed = await updateFields(
        {
          db: h.db,
          clock: h.clock,
          ids: h.ids,
          events: createTicketEvents({ onListenerError: () => undefined }),
          access: SYSTEM_ACCESS,
        },
        { key: 'DESK-1', patch: { title: 'In our own words' }, actor: await personOf(h) },
      );
      expect(renamed.status).toBe('updated');
      h.clock.advance(SYNC_MS);
      h.fake.humanUpdateIssue(1, { title: 'Renamed on GitHub', labels: [...DESK_LABELS, 'hotfix'] });

      await h.mirror().pass();
      await resync(h);

      const [row] = await h.db
        .select({ title: tickets.title, labels: tickets.githubLabels })
        .from(tickets)
        .where(eq(tickets.key, 'DESK-1'));
      expect(row).toEqual({ title: 'In our own words', labels: [...DESK_LABELS, 'hotfix'].sort() });
    });
  });

  test.concurrent('a ticket a person closed stays closed until its issue really is reopened', async () => {
    await withWatcher(async (h) => {
      await mirrored(h);
      await forceMove(h, 'closed', await personOf(h));
      const before = await ticketState(h);
      h.fake.humanUpdateIssue(1, { labels: [...DESK_LABELS, 'hotfix'] });

      expect(await resync(h)).toEqual({ status: 'synced', issueState: 'open', mirrored: 'unchanged' });
      expect(await ticketState(h)).toMatchObject({ status: 'closed', closedAt: before.closedAt });

      h.fake.humanSetState(1, 'closed');
      await resync(h);
      h.fake.humanSetState(1, 'open');

      expect(await resync(h)).toEqual({ status: 'synced', issueState: 'open', mirrored: 'reopened' });
      expect(await ticketState(h)).toMatchObject({ status: 'backlog' });
    });
  });

  test.concurrent('a ticket a person moved stays there while its issue stays closed as not planned', async () => {
    await withWatcher(async (h) => {
      await mirrored(h);
      await forceMove(h, 'fix-merged');
      h.fake.closeWithoutPull(1, 'not_planned');
      expect(await resync(h)).toMatchObject({ mirrored: 'closed' });
      await forceMove(h, 'fix-merged', await personOf(h));
      h.fake.humanUpdateIssue(1, { labels: [...DESK_LABELS, 'hotfix'] });

      expect(await resync(h)).toMatchObject({ issueState: 'closed', mirrored: 'unchanged' });
      expect(await ticketState(h)).toMatchObject({ status: 'fix-merged' });
    });
  });
});
