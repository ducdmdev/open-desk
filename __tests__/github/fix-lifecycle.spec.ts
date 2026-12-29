import { githubSyncState } from '@desk/database/schemas/github-sync-state.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { ticketFixCoverage } from '@desk/database/schemas/ticket-fix-coverage.ts';
import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { listReleaseEnvironments } from '@desk/domain/release-environments.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR, type TicketActor } from '@desk/domain/ticket-context.ts';
import { liveFixes, recordFixes, supersedeAfterMoveBack } from '@desk/domain/ticket-fixes.ts';
import { addLink, moveTicket } from '@desk/domain/tickets.ts';
import { deleteStatus, loadWorkflow, replaceStatuses } from '@desk/domain/workflow.ts';
import { MAX_BACKPORTS_PER_FIX, MAX_PULL_READS } from '@desk/github/fix-detection.ts';
import type { IssueWatcher } from '@desk/github/issue-watcher.ts';
import { findSyncTarget, syncIssue } from '@desk/github/sync.ts';
import { holdRepos, inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { insertUser } from '@tests/foundation.ts';
import {
  githubWrites,
  REPO as REPO_REF,
  seedHeldIssue,
  type WatcherHarness,
  withWatcher,
} from '@tests/github/harness.ts';
import { and, asc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const SYNC_MS = 60_000;
const REPO = 'acme/shop';
const ISSUE_PATH = `/repos/${REPO}/issues/1`;
const ISSUE_READ = /\/issues\/1$/;
const TIMELINE = /\/issues\/1\/timeline$/;
const COMMIT_PULLS = /\/commits\/[0-9a-f]{40}\/pulls$/;
const PULL = /\/pulls\/\d+$/;
const MANY_PULLS = 7;

async function trackReleases(h: WatcherHarness, repo: string = REPO): Promise<void> {
  const listed = await listReleaseEnvironments({ db: h.db, clock: h.clock, access: SYSTEM_ACCESS });
  await holdRepos(h.db, [repo], { name: 'shop' });
  const result = await saveEnvironments(
    { db: h.db, clock: h.clock, ids: h.ids, access: SYSTEM_ACCESS },
    listed.map((view) => ({
      ...inputOf(view),
      versionUrl: `https://${view.key}.example.test/api/config`,
      repo,
      enabled: true,
    })),
  );
  if (result.status !== 'ok') throw new Error(`track releases: ${result.status}`);
}

async function published(h: WatcherHarness, releaseRepo: string = REPO): Promise<IssueWatcher> {
  await trackReleases(h, releaseRepo);
  await h.ingest([erroredSpanEvent()]);
  await seedHeldIssue(h, 'DESK-1');
  const watcher = h.watcher({ options: { syncIntervalMs: SYNC_MS } });
  await watcher.tick();
  expect(gets(h, ISSUE_READ)).toHaveLength(1);
  return watcher;
}

async function syncAfter(h: WatcherHarness, watcher: IssueWatcher): Promise<void> {
  h.clock.advance(SYNC_MS);
  await watcher.tick();
}

async function ticketState(h: WatcherHarness) {
  const [row] = await h.db
    .select({ id: tickets.id, status: workflowStatuses.key, closedAt: tickets.closedAt })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(eq(tickets.key, 'DESK-1'));
  if (row === undefined) throw new Error('no DESK-1');
  return row;
}

async function fixesOf(h: WatcherHarness) {
  return h.db.select().from(ticketFixes).orderBy(asc(ticketFixes.prNumber));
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

function gets(h: WatcherHarness, pattern: RegExp) {
  return h.fake.calls.filter((call) => call.method === 'GET' && pattern.test(call.path));
}

function backportSearches(h: WatcherHarness) {
  return h.fake.calls.filter(
    (call) =>
      call.method === 'GET' &&
      call.path === '/search/issues' &&
      (new URLSearchParams(call.search).get('q') ?? '').includes('Backport of'),
  );
}

function syncDeps(h: WatcherHarness) {
  return { db: h.db, clock: h.clock, ids: h.ids, transport: h.transport, repo: REPO_REF, redact: h.redact, log: h.log };
}

async function resync(h: WatcherHarness) {
  const target = await findSyncTarget(h.db, SYSTEM_ACCESS, 'DESK-1');
  if (target === null) throw new Error('no sync target');
  return syncIssue(syncDeps(h), { ...target, etag: null });
}

function ticketDeps(h: WatcherHarness) {
  return { db: h.db, clock: h.clock, ids: h.ids, events: createTicketEvents({ onListenerError: () => undefined }) };
}

async function forceMove(h: WatcherHarness, to: string, actor: TicketActor = SYSTEM_JOB_ACTOR) {
  const result = await moveTicket(
    { ...ticketDeps(h), access: SYSTEM_ACCESS },
    { key: 'DESK-1', to, force: true, comment: null, actor },
  );
  if (result.status !== 'moved') throw new Error(`move to ${to}: ${result.status}`);
  return result.event;
}

async function humanActor(h: WatcherHarness): Promise<TicketActor> {
  const userId = await insertUser(h.auth, { login: 'alice', role: 'admin' });
  return { kind: 'user', userId, via: 'ui', canForce: true };
}

async function mergedAndClosed(h: WatcherHarness, watcher: IssueWatcher) {
  const pull = h.fake.seedPull({ title: 'fix(backend): handle the missing bucket', files: ['apps/backend/a.ts'] });
  h.fake.closeByPull(1, pull.number);
  await syncAfter(h, watcher);
  return pull;
}

describe('fix detection on a closed issue', () => {
  test.concurrent('a close by a merged pull request records the fix and moves the ticket to fix merged', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      const pull = h.fake.seedPull({ title: 'fix(backend): handle the missing bucket', files: ['apps/backend/a.ts'] });
      h.fake.closeByPull(1, pull.number);

      await syncAfter(h, watcher);

      expect(await ticketState(h)).toMatchObject({ status: 'fix-merged', closedAt: null });
      expect(await fixesOf(h)).toEqual([
        expect.objectContaining({
          repo: REPO,
          prNumber: pull.number,
          mergeSha: pull.mergeCommitSha,
          mergedAt: new Date(pull.mergedAt ?? ''),
          source: 'close_commit',
          backportOfFixId: null,
          supersededAt: null,
          createdBy: 'system',
        }),
      ]);
      expect(await commentsOf(h)).toEqual([`Fix merged in shop: #${pull.number}. Issue #1 is closed.`]);
      expect(await historyOf(h, 'fixes')).toEqual([
        { from: { live: [] }, to: { live: [`${REPO}#${pull.number}`] }, actorKind: 'system', forced: false },
      ]);
      const [move] = (await historyOf(h, 'status')).slice(-1);
      expect(move).toMatchObject({ from: 'backlog', to: 'fix-merged', actorKind: 'system', forced: true });
      expect(gets(h, TIMELINE)).toHaveLength(1);
      expect(gets(h, COMMIT_PULLS)).toHaveLength(1);
      expect(gets(h, PULL)).toHaveLength(0);
      expect(backportSearches(h)).toHaveLength(1);
      expect(githubWrites(h)).toEqual([]);
    });
  });

  test.concurrent('an issue in a repository no enabled environment releases closes the ticket as before', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h, 'acme/kiosk');
      const pull = h.fake.seedPull({ title: 'fix: kiosk', files: [] });
      h.fake.closeByPull(1, pull.number);

      await syncAfter(h, watcher);

      expect(await ticketState(h)).toMatchObject({ status: 'closed', closedAt: expect.any(Date) });
      expect(await fixesOf(h)).toEqual([]);
      expect(gets(h, TIMELINE)).toHaveLength(0);
    });
  });

  test.concurrent('the sync outcome names the move to fix merged', async () => {
    await withWatcher(async (h) => {
      await published(h);
      const pull = h.fake.seedPull({ title: 'fix: x', files: [] });
      h.fake.closeByPull(1, pull.number);

      expect(await resync(h)).toEqual({ status: 'synced', issueState: 'closed', mirrored: 'fix_merged' });
    });
  });

  test.concurrent('without a closing commit the merged cross-referenced pull requests are the fix', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      const merged = h.fake.seedPull({ title: 'fix: merged', files: [] });
      const open = h.fake.seedPull({ title: 'wip: not merged', files: [], merged: false });
      h.fake.crossReference(1, open.number);
      h.fake.closeByPull(1, merged.number, { viaCommit: false });

      await syncAfter(h, watcher);

      expect(await ticketState(h)).toMatchObject({ status: 'fix-merged' });
      expect(await fixesOf(h)).toEqual([
        expect.objectContaining({
          prNumber: merged.number,
          source: 'cross_reference',
          mergeSha: merged.mergeCommitSha,
        }),
      ]);
      expect(gets(h, COMMIT_PULLS)).toHaveLength(0);
      expect(gets(h, PULL)).toHaveLength(2);
    });
  });

  test.concurrent('a cross-referenced pull request merged into another branch than main is not a fix', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      const onMain = h.fake.seedPull({ title: 'fix: on main', files: [] });
      const onFeature = h.fake.seedPull({
        title: 'feat: on a feature branch',
        files: [],
        baseRef: 'feature/shop-exit',
      });
      h.fake.crossReference(1, onFeature.number);
      h.fake.closeByPull(1, onMain.number, { viaCommit: false });

      await syncAfter(h, watcher);

      expect(await ticketState(h)).toMatchObject({ status: 'fix-merged' });
      expect((await fixesOf(h)).map((fix) => fix.prNumber)).toEqual([onMain.number]);
    });
  });

  test.concurrent(
    'an issue whose only cross-referenced pull request went into a feature branch closes to done',
    async () => {
      await withWatcher(async (h) => {
        const watcher = await published(h);
        const onFeature = h.fake.seedPull({
          title: 'feat: on a feature branch',
          files: [],
          baseRef: 'feature/shop-exit',
        });
        h.fake.crossReference(1, onFeature.number);
        h.fake.closeWithoutPull(1, 'completed');

        await syncAfter(h, watcher);

        expect(await ticketState(h)).toMatchObject({ status: 'closed' });
        expect(await fixesOf(h)).toEqual([]);
      });
    },
  );

  test.concurrent('a pull request linked by hand is a fix, and a link into another repository is ignored', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      const pull = h.fake.seedPull({ title: 'fix: by hand', files: [] });
      const link = (url: string) =>
        addLink(
          { ...ticketDeps(h), access: SYSTEM_ACCESS },
          {
            key: 'DESK-1',
            kind: 'pr',
            url,
            number: pull.number,
            state: null,
            actor: SYSTEM_JOB_ACTOR,
          },
        );
      await link(`https://github.com/${REPO}/pull/${pull.number}`);
      await link(`https://github.com/acme/kiosk/pull/${pull.number}`);
      h.fake.closeWithoutPull(1, 'completed');

      await syncAfter(h, watcher);

      expect(await ticketState(h)).toMatchObject({ status: 'fix-merged' });
      expect(await fixesOf(h)).toEqual([expect.objectContaining({ prNumber: pull.number, source: 'manual' })]);
      expect(gets(h, PULL)).toHaveLength(1);
    });
  });

  test.concurrent('the backport pull requests of a fix are recorded with the fix they backport', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      const pull = h.fake.seedPull({ title: 'fix: origin', files: [] });
      const body = (to: string, origin = pull.number) =>
        `Backport of #${origin} (https://github.com/${REPO}/pull/${origin}, merged into main as ccccccc, squash merge) to \`release/${to}.x\`.`;
      const first = h.fake.seedPull({ title: 'fix(1.109): origin', files: [], body: body('1.109') });
      const second = h.fake.seedPull({ title: 'fix(1.110): origin', files: [], body: body('1.110') });
      h.fake.seedPull({ title: 'open backport', files: [], merged: false, body: body('1.111') });
      h.fake.seedPull({ title: 'another number', files: [], body: body('1.112', 20) });
      h.fake.seedPull({
        title: 'mentions it',
        files: [],
        body: `Context only.\nSee Backport of #${pull.number} for the original.`,
      });
      h.fake.closeByPull(1, pull.number);

      await syncAfter(h, watcher);

      const fixes = await fixesOf(h);
      const origin = fixes.find((fix) => fix.prNumber === pull.number);
      expect(fixes.map((fix) => [fix.prNumber, fix.source])).toEqual([
        [pull.number, 'close_commit'],
        [first.number, 'backport'],
        [second.number, 'backport'],
      ]);
      expect(fixes.filter((fix) => fix.source === 'backport').map((fix) => fix.backportOfFixId)).toEqual([
        origin?.id,
        origin?.id,
      ]);
      expect(fixes.find((fix) => fix.prNumber === first.number)?.mergeSha).toBe(first.mergeCommitSha);
      const [search] = backportSearches(h);
      expect(new URLSearchParams(search?.search).get('q')).toBe(
        `repo:${REPO} is:pr is:merged in:body "Backport of #${pull.number}"`,
      );
      expect(gets(h, PULL)).toHaveLength(2);
      expect(await commentsOf(h)).toEqual([
        `Fix merged in shop: #${pull.number}, backport #${first.number}, backport #${second.number}. Issue #1 is closed.`,
      ]);
    });
  });

  test.concurrent('one backport pull request carrying two sources is recorded once and covers both', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      const first = h.fake.seedPull({ title: 'fix: first half', files: [] });
      const second = h.fake.seedPull({ title: 'fix: second half', files: [] });
      const carried = h.fake.seedPull({
        title: 'fix(1.109): both halves',
        files: [],
        body: [first.number, second.number]
          .map((origin) => `Backport of #${origin} (https://github.com/${REPO}/pull/${origin}) to \`release/1.109.x\`.`)
          .join('\n'),
      });
      h.fake.crossReference(1, first.number);
      h.fake.crossReference(1, second.number);
      h.fake.closeWithoutPull(1, 'completed');

      await syncAfter(h, watcher);

      const fixes = await fixesOf(h);
      expect(fixes.map((fix) => [fix.prNumber, fix.source])).toEqual([
        [first.number, 'cross_reference'],
        [second.number, 'cross_reference'],
        [carried.number, 'backport'],
      ]);
      const coverage = await h.db.select().from(ticketFixCoverage);
      const covering = fixes.find((fix) => fix.prNumber === carried.number);
      expect(coverage.map((row) => [row.fixId, row.coversFixId]).sort()).toEqual(
        fixes
          .filter((fix) => fix.source !== 'backport')
          .map((fix) => [covering?.id, fix.id])
          .sort(),
      );
      expect(await commentsOf(h)).toEqual([
        `Fix merged in shop: #${second.number}, backport #${carried.number}, #${first.number}. Issue #1 is closed.`,
      ]);
    });
  });

  test.concurrent('detection records every merged pull request, not only the newest three', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      const pulls = Array.from({ length: MANY_PULLS }, (_, index) =>
        h.fake.seedPull({ title: `fix ${index}`, files: [] }),
      );
      for (const pull of pulls) h.fake.crossReference(1, pull.number);
      h.fake.closeWithoutPull(1, 'completed');

      await syncAfter(h, watcher);

      expect((await fixesOf(h)).map((fix) => fix.prNumber)).toEqual(pulls.map((pull) => pull.number));
      expect(gets(h, PULL)).toHaveLength(MANY_PULLS);
      expect(backportSearches(h)).toHaveLength(MANY_PULLS);
    });
  });

  test.concurrent('candidate pull requests are read a bounded number of times', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      for (let index = 0; index < MAX_PULL_READS + 3; index += 1) {
        const open = h.fake.seedPull({ title: `wip ${index}`, files: [], merged: false });
        h.fake.crossReference(1, open.number);
      }
      h.fake.closeWithoutPull(1, 'completed');

      await syncAfter(h, watcher);

      expect(await ticketState(h)).toMatchObject({ status: 'closed' });
      expect(await fixesOf(h)).toEqual([]);
      expect(gets(h, PULL)).toHaveLength(MAX_PULL_READS);
      expect(backportSearches(h)).toHaveLength(0);
    });
  });

  test.concurrent('a bounded number of backports is read per fix', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      const pull = h.fake.seedPull({ title: 'fix: origin', files: [] });
      for (let index = 0; index < MAX_BACKPORTS_PER_FIX + 2; index += 1) {
        h.fake.seedPull({ title: `backport ${index}`, files: [], body: `Backport of #${pull.number} (url)` });
      }
      h.fake.closeByPull(1, pull.number);

      await syncAfter(h, watcher);

      expect((await fixesOf(h)).filter((fix) => fix.source === 'backport')).toHaveLength(MAX_BACKPORTS_PER_FIX);
      expect(gets(h, PULL)).toHaveLength(MAX_BACKPORTS_PER_FIX);
    });
  });

  test.concurrent('a close with no pull request keeps going to the done status as before', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      h.fake.closeWithoutPull(1, 'completed');

      await syncAfter(h, watcher);

      const state = await ticketState(h);
      expect(state.status).toBe('closed');
      expect(state.closedAt).not.toBeNull();
      expect(await fixesOf(h)).toEqual([]);
      expect(await commentsOf(h)).toEqual(['Closed (shop issue #1).']);
      expect(backportSearches(h)).toHaveLength(0);
    });
  });

  test.concurrent(
    'the comments of a close, a fix and a reopen name the project that holds the repository',
    async () => {
      await withWatcher(async (h) => {
        const watcher = await published(h);
        await holdRepos(h.db, [REPO], { name: 'Kiosk' });
        const pull = h.fake.seedPull({
          title: 'fix(backend): handle the missing bucket',
          files: ['apps/backend/a.ts'],
        });
        h.fake.closeByPull(1, pull.number);
        await syncAfter(h, watcher);
        h.fake.humanSetState(1, 'open');
        await syncAfter(h, watcher);

        expect(await commentsOf(h)).toEqual([
          `Fix merged in Kiosk: #${pull.number}. Issue #1 is closed.`,
          'Reopened (Kiosk issue #1).',
        ]);
      });
    },
  );

  test.concurrent('an issue closed as not planned or duplicate has no fix whatever it references', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      const pull = h.fake.seedPull({ title: 'mentions the issue', files: [] });
      await addLink(
        { ...ticketDeps(h), access: SYSTEM_ACCESS },
        {
          key: 'DESK-1',
          kind: 'pr',
          url: `https://github.com/${REPO}/pull/${pull.number}`,
          number: pull.number,
          state: null,
          actor: SYSTEM_JOB_ACTOR,
        },
      );
      h.fake.crossReference(1, pull.number);
      h.fake.closeWithoutPull(1, 'not_planned');

      await syncAfter(h, watcher);

      expect(await ticketState(h)).toMatchObject({ status: 'closed' });
      expect(await fixesOf(h)).toEqual([]);
      expect(gets(h, PULL)).toHaveLength(0);
    });
  });

  test.concurrent('without a fix-merged status the issue lifecycle is exactly the old one', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      await h.db.update(workflowStatuses).set({ lifecycleRole: null }).where(eq(workflowStatuses.key, 'fix-merged'));
      const pull = h.fake.seedPull({ title: 'fix: x', files: [] });
      h.fake.closeByPull(1, pull.number);

      await syncAfter(h, watcher);

      expect(await ticketState(h)).toMatchObject({ status: 'closed' });
      expect(await fixesOf(h)).toEqual([]);
      expect(await commentsOf(h)).toEqual(['Closed (shop issue #1).']);
      expect(gets(h, TIMELINE)).toHaveLength(0);
    });
  });

  test.concurrent('a failing GitHub read during detection moves nothing and is retried with a fresh read', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      const pull = h.fake.seedPull({ title: 'fix: x', files: [] });
      h.fake.closeByPull(1, pull.number);
      h.fake.failWith(500, { match: `GET ${ISSUE_PATH}/timeline` });

      await syncAfter(h, watcher);

      expect(await ticketState(h)).toMatchObject({ status: 'backlog' });
      expect(await fixesOf(h)).toEqual([]);
      expect(watcher.metrics().lastError).toBe('sync_http_500');
      const [state] = await h.db.select().from(githubSyncState);
      expect(state?.etag).toBeNull();

      await syncAfter(h, watcher);

      expect(await ticketState(h)).toMatchObject({ status: 'fix-merged' });
      expect(gets(h, ISSUE_READ).map((call) => call.ifNoneMatch)).toEqual([null, '"issue-1-v1"', null]);
    });
  });

  test.concurrent('a rate-limited detection backs the watcher off and moves nothing', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      const pull = h.fake.seedPull({ title: 'fix: x', files: [] });
      h.fake.closeByPull(1, pull.number);
      h.fake.failWith(429, { match: `GET ${ISSUE_PATH}/timeline`, headers: { 'retry-after': '120' } });

      await syncAfter(h, watcher);

      expect(await ticketState(h)).toMatchObject({ status: 'backlog' });
      expect(watcher.metrics().lastError).toBe('sync_rate_limited');

      h.clock.advance(5 * 60_000);
      await watcher.tick();

      expect(await ticketState(h)).toMatchObject({ status: 'fix-merged' });
    });
  });
});

describe('a closed issue whose ticket is already in the release lifecycle', () => {
  test.concurrent('stays where it is, in the fix-merged and in a deployed status, and reads nothing more', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      await mergedAndClosed(h, watcher);
      const timelineReads = gets(h, TIMELINE).length;
      const pullReads = gets(h, PULL).length;

      expect(await resync(h)).toEqual({ status: 'synced', issueState: 'closed', mirrored: 'unchanged' });
      expect(await ticketState(h)).toMatchObject({ status: 'fix-merged' });

      await forceMove(h, 'ready-on-dev');
      expect(await resync(h)).toEqual({ status: 'synced', issueState: 'closed', mirrored: 'unchanged' });
      expect(await ticketState(h)).toMatchObject({ status: 'ready-on-dev' });
      expect(gets(h, TIMELINE)).toHaveLength(timelineReads);
      expect(gets(h, PULL)).toHaveLength(pullReads);
    });
  });

  test.concurrent('a board move away between the detection check and the write is deferred, not closed', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      await mergedAndClosed(h, watcher);
      const target = await findSyncTarget(h.db, SYSTEM_ACCESS, 'DESK-1');
      if (target === null) throw new Error('no sync target');
      const racing = new Proxy(h.db, {
        get(db, property) {
          if (property === 'transaction') {
            return async (...args: Parameters<typeof db.transaction>) => {
              await forceMove(h, 'backlog');
              return db.transaction(...args);
            };
          }
          const value = Reflect.get(db, property, db);
          return typeof value === 'function' ? value.bind(db) : value;
        },
      });

      await h.db.update(githubSyncState).set({ lastSeenIssueState: 'open' });

      const outcome = await syncIssue({ ...syncDeps(h), db: racing }, { ...target, etag: null });

      expect(outcome).toEqual({ status: 'synced', issueState: 'closed', mirrored: 'deferred' });
      expect(await ticketState(h)).toMatchObject({ status: 'backlog' });
      const [state] = await h.db.select().from(githubSyncState);
      expect(state?.etag).toBeNull();
      expect(state?.lastSeenIssueState).toBe('open');
    });
  });

  test.concurrent(
    'a person moving the ticket back after the close is not undone by a later read of the closed issue',
    async () => {
      await withWatcher(async (h) => {
        const watcher = await published(h);
        await mergedAndClosed(h, watcher);
        const human = await humanActor(h);
        h.clock.advance(1_000);
        await forceMove(h, 'backlog', human);

        expect(await resync(h)).toEqual({ status: 'synced', issueState: 'closed', mirrored: 'unchanged' });
        expect(await ticketState(h)).toMatchObject({ status: 'backlog' });
      });
    },
  );
});

describe('a ticket in review whose issue closes', () => {
  test.concurrent('is found by fix detection like one in progress and moves to fix merged', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      await forceMove(h, 'in-review');
      const pull = h.fake.seedPull({ title: 'fix(backend): handle the missing bucket', files: [] });
      h.fake.closeByPull(1, pull.number);

      await syncAfter(h, watcher);

      expect(await ticketState(h)).toMatchObject({ status: 'fix-merged', closedAt: null });
      expect(await fixesOf(h)).toEqual([expect.objectContaining({ prNumber: pull.number, source: 'close_commit' })]);
      expect(gets(h, TIMELINE)).toHaveLength(1);
      const [move] = (await historyOf(h, 'status')).slice(-1);
      expect(move).toMatchObject({ from: 'in-review', to: 'fix-merged', actorKind: 'system', forced: false });
    });
  });

  test.concurrent('without a fix goes to the done status as one in progress does', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      await forceMove(h, 'in-review');
      h.fake.closeWithoutPull(1, 'completed');

      await syncAfter(h, watcher);

      expect(await ticketState(h)).toMatchObject({ status: 'closed', closedAt: expect.any(Date) });
      expect(await fixesOf(h)).toEqual([]);
    });
  });

  test.concurrent('stays in review while its issue is open', async () => {
    await withWatcher(async (h) => {
      await published(h);
      await forceMove(h, 'in-review');

      expect(await resync(h)).toEqual({ status: 'synced', issueState: 'open', mirrored: 'unchanged' });
      expect(await ticketState(h)).toMatchObject({ status: 'in-review' });
      expect(gets(h, TIMELINE)).toHaveLength(0);
    });
  });

  test.concurrent(
    'a reopened issue sends a ticket back from review to the initial status and supersedes its fixes',
    async () => {
      await withWatcher(async (h) => {
        const watcher = await published(h);
        await mergedAndClosed(h, watcher);
        const human = await humanActor(h);
        h.clock.advance(1_000);
        await forceMove(h, 'in-review', human);

        h.fake.humanSetState(1, 'open');
        await syncAfter(h, watcher);

        expect(await ticketState(h)).toMatchObject({ status: 'backlog', closedAt: null });
        expect(await liveFixes(h.db, (await ticketState(h)).id)).toEqual([]);
        expect((await commentsOf(h)).slice(-1)).toEqual(['Reopened (shop issue #1).']);
      });
    },
  );
});

describe('a ticket a person moved from fix merged to in review', () => {
  test.concurrent('stays in review on the next read of its still closed issue and keeps its fixes', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      const pull = await mergedAndClosed(h, watcher);
      const human = await humanActor(h);
      h.clock.advance(1_000);
      await forceMove(h, 'in-review', human);

      expect(await resync(h)).toEqual({ status: 'synced', issueState: 'closed', mirrored: 'unchanged' });

      expect(await ticketState(h)).toMatchObject({ status: 'in-review' });
      expect((await liveFixes(h.db, (await ticketState(h)).id)).map((fix) => fix.prNumber)).toEqual([pull.number]);
    });
  });
});

describe('a closed issue whose error is still reported by environments running the old code', () => {
  function stillReported(n: number, occurredAt: string): Record<string, unknown> {
    return erroredSpanEvent({ naturalKey: `old-code-${n}`, rawDigest: n.toString(16).padStart(64, '0'), occurredAt });
  }

  test.concurrent('a fix that was found wins: fix merged, no regression, no reopen of the issue', async () => {
    await withWatcher(async (h) => {
      await published(h);
      const pull = h.fake.seedPull({ title: 'fix(backend): handle the missing bucket', files: ['apps/backend/a.ts'] });
      h.fake.closeByPull(1, pull.number);
      await h.ingest([stillReported(2, '2026-11-13T10:00:30.000Z')]);

      expect(await resync(h)).toEqual({ status: 'synced', issueState: 'closed', mirrored: 'fix_merged' });

      expect(await ticketState(h)).toMatchObject({ status: 'fix-merged' });
      expect((await fixesOf(h)).map((fix) => fix.prNumber)).toEqual([pull.number]);
      const [ticket] = await h.db.select({ labels: tickets.labels, regressedAt: tickets.regressedAt }).from(tickets);
      expect(ticket?.labels).not.toContain('regression');
      expect(ticket?.regressedAt).toBeNull();
      expect(githubWrites(h)).toEqual([]);
    });
  });
});

describe('a reopened issue', () => {
  test.concurrent('moves the ticket back, supersedes its fixes and never revives the same pull request', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      const pull = await mergedAndClosed(h, watcher);

      h.fake.humanSetState(1, 'open');
      await syncAfter(h, watcher);

      expect(await ticketState(h)).toMatchObject({ status: 'backlog', closedAt: null });
      const [fix] = await fixesOf(h);
      expect(fix?.supersededAt).not.toBeNull();
      expect(fix?.supersededBy).toBe('system');
      expect(await liveFixes(h.db, (await ticketState(h)).id)).toEqual([]);
      expect((await historyOf(h, 'fixes')).slice(-1)).toEqual([
        {
          from: { live: [`${REPO}#${pull.number}`] },
          to: { live: [], reason: 'reopened_on_github' },
          actorKind: 'system',
          forced: false,
        },
      ]);
      expect((await commentsOf(h)).slice(-1)).toEqual(['Reopened (shop issue #1).']);
      expect(githubWrites(h)).toEqual([]);

      h.fake.closeByPull(1, pull.number);
      await syncAfter(h, watcher);

      expect(await ticketState(h)).toMatchObject({ status: 'closed' });
      expect(await fixesOf(h)).toHaveLength(1);
    });
  });

  test.concurrent('a new pull request after the reopen becomes the live fix next to the superseded one', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      const first = await mergedAndClosed(h, watcher);
      h.fake.humanSetState(1, 'open');
      await syncAfter(h, watcher);

      const second = h.fake.seedPull({ title: 'fix: really', files: [] });
      h.fake.closeByPull(1, second.number);
      await syncAfter(h, watcher);

      expect(await ticketState(h)).toMatchObject({ status: 'fix-merged' });
      const { id } = await ticketState(h);
      expect((await fixesOf(h)).map((fix) => [fix.prNumber, fix.supersededAt === null])).toEqual([
        [first.number, false],
        [second.number, true],
      ]);
      expect((await liveFixes(h.db, id)).map((fix) => fix.prNumber)).toEqual([second.number]);
    });
  });

  test.concurrent(
    'leaves a ticket the board put in fix merged by hand alone, there is no fix to supersede',
    async () => {
      await withWatcher(async (h) => {
        await published(h);
        await forceMove(h, 'fix-merged');

        expect(await resync(h)).toEqual({ status: 'synced', issueState: 'open', mirrored: 'unchanged' });
        expect(await ticketState(h)).toMatchObject({ status: 'fix-merged' });
      });
    },
  );
});

describe('a person moving a ticket back on the board', () => {
  function supersedeOnMoveBack(h: WatcherHarness): void {
    h.ingestDeps.events.onStatusChanged((event) =>
      supersedeAfterMoveBack({ db: h.db, clock: h.clock, ids: h.ids }, event).then(() => undefined),
    );
  }

  test.concurrent('supersedes the fixes and writes nothing to the closed GitHub issue', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      const pull = await mergedAndClosed(h, watcher);
      const human = await humanActor(h);
      supersedeOnMoveBack(h);

      const moved = await moveTicket(
        { ...ticketDeps(h), events: h.ingestDeps.events, access: SYSTEM_ACCESS },
        { key: 'DESK-1', to: 'backlog', force: true, comment: null, actor: human },
      );
      if (moved.status !== 'moved') throw new Error(moved.status);

      expect(await liveFixes(h.db, (await ticketState(h)).id)).toEqual([]);
      expect((await historyOf(h, 'fixes')).slice(-1)).toEqual([
        {
          from: { live: [`${REPO}#${pull.number}`] },
          to: { live: [], reason: 'moved_back_on_board' },
          actorKind: 'user',
          forced: false,
        },
      ]);
      expect(await historyOf(h, 'github_issue_action')).toEqual([]);
      expect(githubWrites(h)).toEqual([]);
      expect(h.fake.issues.get(1)?.state).toBe('closed');
      expect(await fixesOf(h)).toHaveLength(1);
    });
  });

  test.concurrent(
    'from a deployed status supersedes the fixes, and a repeated event finds nothing more to do',
    async () => {
      await withWatcher(async (h) => {
        const watcher = await published(h);
        await mergedAndClosed(h, watcher);
        const human = await humanActor(h);
        await forceMove(h, 'ready-on-dev');
        h.clock.advance(1_000);

        const event = await forceMove(h, 'in-progress', human);
        const deps = { db: h.db, clock: h.clock, ids: h.ids };
        const first = await supersedeAfterMoveBack(deps, event);
        const again = await supersedeAfterMoveBack(deps, event);

        expect(first).toEqual({ status: 'superseded', superseded: 1 });
        expect(again).toEqual({ status: 'superseded', superseded: 0 });
        expect(await liveFixes(h.db, (await ticketState(h)).id)).toEqual([]);
        expect(await historyOf(h, 'fixes')).toHaveLength(2);
      });
    },
  );

  test.concurrent('from the done status has no fix to supersede and needs no live issue', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      h.fake.closeWithoutPull(1, 'completed');
      await syncAfter(h, watcher);
      const human = await humanActor(h);

      const event = await forceMove(h, 'backlog', human);
      const result = await supersedeAfterMoveBack({ db: h.db, clock: h.clock, ids: h.ids }, event);

      expect(result).toEqual({ status: 'superseded', superseded: 0 });
      expect(await historyOf(h, 'fixes')).toEqual([]);
    });
  });

  test.concurrent('works for a ticket that never had a GitHub issue', async () => {
    await withWatcher(async (h) => {
      await trackReleases(h);
      await h.ingest([erroredSpanEvent()]);
      const human = await humanActor(h);
      const { id } = await ticketState(h);
      await recordFixes(
        { db: h.db, clock: h.clock, ids: h.ids },
        {
          ticketId: id,
          repo: REPO,
          fixes: [{ prNumber: 77, mergeSha: null, mergedAt: null, source: 'pr_link', backportOfPr: null }],
          actor: SYSTEM_JOB_ACTOR,
        },
      );
      await forceMove(h, 'fix-merged');
      h.clock.advance(1_000);

      const event = await forceMove(h, 'backlog', human);
      const result = await supersedeAfterMoveBack({ db: h.db, clock: h.clock, ids: h.ids }, event);

      expect(result).toEqual({ status: 'superseded', superseded: 1 });
      expect(await liveFixes(h.db, id)).toEqual([]);
    });
  });

  test.concurrent(
    'does nothing for a system move, a move within the lifecycle or a move that is not backwards',
    async () => {
      await withWatcher(async (h) => {
        const watcher = await published(h);
        await mergedAndClosed(h, watcher);
        const human = await humanActor(h);
        const deps = { db: h.db, clock: h.clock, ids: h.ids };
        const id = (await ticketState(h)).id;

        const bySystem = await forceMove(h, 'backlog');
        expect(await supersedeAfterMoveBack(deps, bySystem)).toEqual({ status: 'ignored', reason: 'not_human' });
        expect(await liveFixes(h.db, id)).toHaveLength(1);

        await forceMove(h, 'fix-merged');
        h.clock.advance(1_000);
        const toDeployed = await forceMove(h, 'ready-on-dev', human);
        expect(await supersedeAfterMoveBack(deps, toDeployed)).toEqual({ status: 'ignored', reason: 'not_moved_back' });
        h.clock.advance(1_000);
        const toDone = await forceMove(h, 'closed', human);
        expect(await supersedeAfterMoveBack(deps, toDone)).toEqual({ status: 'ignored', reason: 'not_moved_back' });
        await forceMove(h, 'in-progress');
        h.clock.advance(1_000);
        const forward = await forceMove(h, 'fix-merged', human);
        expect(await supersedeAfterMoveBack(deps, forward)).toEqual({ status: 'ignored', reason: 'not_moved_back' });

        expect(await liveFixes(h.db, id)).toHaveLength(1);
      });
    },
  );

  test.concurrent('does not supersede the fixes of tickets an admin moves out by deleting their status', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      h.fake.closeWithoutPull(1, 'completed');
      await syncAfter(h, watcher);
      const human = await humanActor(h);
      supersedeOnMoveBack(h);
      const live = await loadWorkflow(h.db);
      const withSecondDone = await replaceStatuses(
        { ...ticketDeps(h), access: SYSTEM_ACCESS },
        {
          statuses: [
            ...live.statuses,
            {
              key: 'wont-fix',
              name: 'Wont fix',
              category: 'done',
              color: '#94a3b8',
              isInitial: false,
              isTerminal: true,
              lifecycleRole: null,
            },
          ],
          actor: human,
        },
      );
      expect(withSecondDone.status).toBe('ok');

      const deleted = await deleteStatus(
        { ...ticketDeps(h), events: h.ingestDeps.events, access: SYSTEM_ACCESS },
        { key: 'closed', moveTo: 'backlog', actor: human },
      );

      expect(deleted).toMatchObject({ status: 'deleted', moved: 1 });
      expect(await ticketState(h)).toMatchObject({ status: 'backlog' });
      expect(await historyOf(h, 'fixes')).toEqual([]);
    });
  });

  test.concurrent('from fix merged to in review keeps the fixes live', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      await mergedAndClosed(h, watcher);
      const human = await humanActor(h);
      const deps = { db: h.db, clock: h.clock, ids: h.ids };
      h.clock.advance(1_000);

      const event = await forceMove(h, 'in-review', human);

      expect(await supersedeAfterMoveBack(deps, event)).toEqual({ status: 'ignored', reason: 'not_moved_back' });
      expect(await liveFixes(h.db, (await ticketState(h)).id)).toHaveLength(1);
    });
  });

  test.concurrent('from a deployed status to in review keeps the fixes live too', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      await mergedAndClosed(h, watcher);
      const human = await humanActor(h);
      await forceMove(h, 'ready-on-dev');
      h.clock.advance(1_000);

      const event = await forceMove(h, 'in-review', human);

      expect(await supersedeAfterMoveBack({ db: h.db, clock: h.clock, ids: h.ids }, event)).toEqual({
        status: 'ignored',
        reason: 'not_moved_back',
      });
      expect(await liveFixes(h.db, (await ticketState(h)).id)).toHaveLength(1);
    });
  });

  test.concurrent('from fix merged to in progress, positioned before in review, supersedes the fixes', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      await mergedAndClosed(h, watcher);
      const human = await humanActor(h);
      h.clock.advance(1_000);

      const event = await forceMove(h, 'in-progress', human);
      const result = await supersedeAfterMoveBack({ db: h.db, clock: h.clock, ids: h.ids }, event);

      expect(result).toEqual({ status: 'superseded', superseded: 1 });
      expect(await liveFixes(h.db, (await ticketState(h)).id)).toEqual([]);
    });
  });

  test.concurrent('from review back to in progress leaves the fixes of an open ticket alone', async () => {
    await withWatcher(async (h) => {
      await published(h);
      await forceMove(h, 'in-review');
      const human = await humanActor(h);
      h.clock.advance(1_000);

      const event = await forceMove(h, 'in-progress', human);

      expect(await supersedeAfterMoveBack({ db: h.db, clock: h.clock, ids: h.ids }, event)).toEqual({
        status: 'ignored',
        reason: 'not_moved_back',
      });
    });
  });

  test.concurrent('without an in_review binding the boundary is fix merged as before', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      await mergedAndClosed(h, watcher);
      await h.db.update(workflowStatuses).set({ lifecycleRole: null }).where(eq(workflowStatuses.key, 'in-review'));
      const human = await humanActor(h);
      h.clock.advance(1_000);

      const event = await forceMove(h, 'in-review', human);
      const result = await supersedeAfterMoveBack({ db: h.db, clock: h.clock, ids: h.ids }, event);

      expect(result).toEqual({ status: 'superseded', superseded: 1 });
    });
  });

  test.concurrent('the boundary follows the in_review role when it is bound to another status', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      await mergedAndClosed(h, watcher);
      await h.db.update(workflowStatuses).set({ lifecycleRole: null }).where(eq(workflowStatuses.key, 'in-review'));
      await h.db
        .update(workflowStatuses)
        .set({ lifecycleRole: 'in_review' })
        .where(eq(workflowStatuses.key, 'in-progress'));
      const human = await humanActor(h);
      h.clock.advance(1_000);

      const toReview = await forceMove(h, 'in-progress', human);
      const staysClosed = await supersedeAfterMoveBack({ db: h.db, clock: h.clock, ids: h.ids }, toReview);
      h.clock.advance(1_000);
      await forceMove(h, 'fix-merged');
      h.clock.advance(1_000);
      const earlier = await forceMove(h, 'ready', human);
      const superseded = await supersedeAfterMoveBack({ db: h.db, clock: h.clock, ids: h.ids }, earlier);

      expect(staysClosed).toEqual({ status: 'ignored', reason: 'not_moved_back' });
      expect(superseded).toMatchObject({ status: 'superseded' });
    });
  });

  test.concurrent('does nothing without a configured lifecycle', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      h.fake.closeWithoutPull(1, 'completed');
      await syncAfter(h, watcher);
      await h.db.update(workflowStatuses).set({ lifecycleRole: null }).where(eq(workflowStatuses.key, 'fix-merged'));
      const human = await humanActor(h);

      const event = await forceMove(h, 'backlog', human);

      expect(await supersedeAfterMoveBack({ db: h.db, clock: h.clock, ids: h.ids }, event)).toEqual({
        status: 'ignored',
        reason: 'not_configured',
      });
    });
  });
});
