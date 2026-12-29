import { githubSyncState } from '@desk/database/schemas/github-sync-state.ts';
import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { createDeskTicket } from '@desk/domain/desk-tickets.ts';
import { sanitizeErrorEvent } from '@desk/domain/ingest.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { createIssueWatcher } from '@desk/github/issue-watcher.ts';
import type { LessonHarvester } from '@desk/github/lessons-harvest.ts';
import type { IssueMirror, MirrorTally } from '@desk/github/mirror.ts';
import type { PullEvidenceRefresher, PullEvidenceTally } from '@desk/github/pull-evidence.ts';
import type { IssueTimer } from '@desk/resources/issue-timer.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { corpusHits, phiLadenEvent } from '@tests/fixtures/phi-corpus.ts';
import { emitStructured } from '@tests/fixtures/structured.ts';
import {
  githubWrites,
  REPO,
  saidToGithub,
  seedHeldIssue,
  type WatcherHarness,
  withWatcher,
} from '@tests/github/harness.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';

const SYNC_MS = 60_000;
const INTERVAL_MS = 60_000;

const EMPTY_MIRROR_TALLY: MirrorTally = {
  pages: 0,
  created: 0,
  updated: 0,
  reconciled: 0,
  stale: 0,
  pullPages: 0,
  pullsRead: 0,
  pullsLinked: 0,
  pullsRestated: 0,
  pullsUnlinked: 0,
  movedToReview: 0,
  fixesMerged: 0,
};

const EMPTY_EVIDENCE_TALLY: PullEvidenceTally = {
  refreshed: 0,
  headMoved: 0,
  failed: 0,
  relinked: 0,
  movedToReview: 0,
};

function countingMirror(): { mirror: IssueMirror; passes: () => number } {
  let passes = 0;
  return {
    passes: () => passes,
    mirror: {
      pass: async () => {
        passes += 1;
        return { status: 'ok', tally: EMPTY_MIRROR_TALLY };
      },
    },
  };
}

function countingEvidence(): { evidence: PullEvidenceRefresher; passes: () => number } {
  let passes = 0;
  return {
    passes: () => passes,
    evidence: {
      pass: async () => {
        passes += 1;
        return { status: 'ok', tally: EMPTY_EVIDENCE_TALLY };
      },
    },
  };
}

async function statusOf(h: WatcherHarness, key: string) {
  const [row] = await h.db
    .select({ status: workflowStatuses.key, category: workflowStatuses.category })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row;
}

function issueReads(h: WatcherHarness, number: number) {
  return h.fake.calls.filter((call) => call.method === 'GET' && call.path === `/repos/acme/shop/issues/${number}`);
}

describe('the issue watcher writes nothing to GitHub', () => {
  test.concurrent('the search for patient data leaves the signed token out and nothing else', ({ expect }) => {
    const call = {
      at: 0,
      method: 'POST',
      path: '/repos/acme/shop/issues',
      search: '',
      authorization: 'Bearer eyJhbGciOiJSUzI1NiJ9.i10Mustermann.sig',
      ifNoneMatch: null,
      body: '{"title":"Export fails"}',
    };

    expect(corpusHits(saidToGithub([call]))).toEqual([]);
    expect(corpusHits(saidToGithub([{ ...call, body: '{"title":"I10"}' }]))).toEqual(['I10']);
  });

  test.concurrent(
    'a tick with every pass on writes nothing for an ingested, a structured and a hand-filed ticket, and none gets an issue',
    async () => {
      await withWatcher(async (h) => {
        await h.addErrorSource('prod', { environmentTag: 'dev', payload: 'structured' });
        await h.ingest([
          erroredSpanEvent(),
          phiLadenEvent(1, {
            service: 'shop-backend',
            errorCode: 'BILLING-SUBMIT_FAILED',
            operation: 'flow.stock-get.erika-mustermann',
            failureKind: 'mustermann',
            setupStep: 'erika',
          }),
        ]);
        const sanitised = sanitizeErrorEvent(
          h.ingestDeps.redact.forProfile('healthcare-de'),
          erroredSpanEvent({ naturalKey: 'structured-1', operation: 'flow.other-get' }),
        );
        if (sanitised.status !== 'ok') throw new Error('fixture did not sanitize');
        await h.ingestInto(
          'prod',
          [emitStructured(h.ingestDeps, sanitised.event, { environmentTag: 'dev' })],
          'structured',
        );
        const filed = await createDeskTicket(
          {
            db: h.db,
            clock: h.clock,
            ids: h.ids,
            events: h.ingestDeps.events,
            redact: h.redact,
            access: SYSTEM_ACCESS,
          },
          {
            type: 'task',
            title: 'Update the runbook',
            summary: 'Describe the new step.',
            acceptanceCriteria: '- Merged',
          },
          SYSTEM_JOB_ACTOR,
        );
        if (filed.status !== 'created') throw new Error(filed.status);
        const watcher = h.watcher({
          mirror: h.mirror(),
          evidence: h.evidence(),
          options: { syncIntervalMs: SYNC_MS, mirrorIntervalMs: SYNC_MS, evidenceIntervalMs: SYNC_MS },
        });

        await watcher.tick();
        h.clock.advance(60 * SYNC_MS);
        await watcher.tick();

        expect(await h.db.select({ key: tickets.key }).from(tickets)).toHaveLength(4);
        expect(h.fake.calls.some((call) => call.method === 'GET' && call.path.endsWith('/issues'))).toBe(true);
        expect(githubWrites(h)).toEqual([]);
        expect(h.issueCreates()).toEqual([]);
        expect(h.kioskCreates()).toEqual([]);
        expect(await h.db.select().from(issuePublications)).toEqual([]);
        expect(corpusHits(saidToGithub(h.fake.calls))).toEqual([]);
        expect(saidToGithub(h.fake.calls).toLowerCase()).not.toContain('mustermann');
      });
    },
  );

  test.concurrent(
    'an issue a ticket holds is only read: a tick never comments, labels, patches or closes it',
    async () => {
      await withWatcher(async (h) => {
        await h.ingest([erroredSpanEvent()]);
        const held = await seedHeldIssue(h, 'DESK-1');
        const watcher = h.watcher({
          mirror: h.mirror(),
          options: { syncIntervalMs: SYNC_MS, mirrorIntervalMs: SYNC_MS },
        });

        await watcher.tick();
        h.fake.humanUpdateIssue(held.number, { labels: ['bug', 'someone-added-this'] });
        h.clock.advance(SYNC_MS);
        await watcher.tick();
        await h.ingest([erroredSpanEvent({ naturalKey: 'again', occurredAt: '2026-11-13T10:30:00.000Z' })]);
        h.clock.advance(SYNC_MS);
        await watcher.tick();

        expect(githubWrites(h)).toEqual([]);
        expect(h.fake.issues.get(held.number)).toMatchObject({
          state: 'open',
          labels: ['bug', 'someone-added-this'],
          comments: [],
        });
        const [stored] = await h.db.select({ labels: tickets.githubLabels }).from(tickets);
        expect(stored?.labels).toEqual(['bug', 'someone-added-this']);
      });
    },
  );
});

describe('the issue watcher tick', () => {
  test.concurrent('the metrics stamp the tick and the sync and count the issues read and the 304 answers', async () => {
    await withWatcher(async (h) => {
      await h.ingest([erroredSpanEvent()]);
      await seedHeldIssue(h, 'DESK-1');
      const watcher = h.watcher({ options: { syncIntervalMs: SYNC_MS } });
      expect(watcher.metrics()).toEqual({
        synced: 0,
        notModified: 0,
        lastError: null,
        lastTickAt: null,
        lastSyncAt: null,
      });

      await watcher.tick();
      const firstTickAt = h.clock.nowIso();
      expect(watcher.metrics()).toMatchObject({
        synced: 1,
        notModified: 0,
        lastTickAt: firstTickAt,
        lastSyncAt: firstTickAt,
      });

      h.clock.advance(SYNC_MS);
      await watcher.tick();

      expect(watcher.metrics()).toMatchObject({
        synced: 1,
        notModified: 1,
        lastTickAt: h.clock.nowIso(),
        lastSyncAt: h.clock.nowIso(),
        lastError: null,
      });
      expect(issueReads(h, 1).map((call) => call.ifNoneMatch)).toEqual([null, '"issue-1-v1"']);
    });
  });

  test.concurrent(
    'a tick that throws is logged with the first driver code of its cause chain and no message',
    async () => {
      await withWatcher(async (h) => {
        const scheduled: (() => void)[] = [];
        const timer: IssueTimer = {
          after: (_ms, run) => {
            scheduled.push(run);
            return () => undefined;
          },
        };
        const driver = Object.assign(new Error('duplicate key value violates unique constraint "x"'), {
          code: '23505',
        });
        const lessons: LessonHarvester = {
          pass: async () => {
            throw new Error('Failed query: select 1', { cause: driver });
          },
        };
        const watcher = createIssueWatcher(
          {
            db: h.db,
            clock: h.clock,
            ids: h.ids,
            redact: h.redact,
            repos: { list: async () => [REPO], paused: () => false, transport: () => h.transport },
            timer,
            log: h.log,
            lessons,
          },
          { tickMs: 5_000, syncIntervalMs: SYNC_MS },
        );

        watcher.start();
        scheduled.shift()?.();
        await vi.waitFor(() => expect(h.logs.filter((line) => line.level === 'error')).toHaveLength(1));
        await watcher.stop();

        const [failure] = h.logs.filter((line) => line.level === 'error');
        expect(failure).toMatchObject({
          msg: 'desk issue publisher tick failed',
          attributes: { 'error.source': 'issue.publisher-tick', 'exception.type': 'Error', dbCode: '23505' },
        });
        expect(JSON.stringify(failure?.attributes)).not.toMatch(/duplicate key|Failed query/);
      });
    },
  );

  test.concurrent('start schedules the next tick after each run, and stop cancels the timer', async () => {
    await withWatcher(async (h) => {
      const scheduled: { ms: number; run: () => void }[] = [];
      let cancelled = 0;
      const timer: IssueTimer = {
        after: (ms, run) => {
          scheduled.push({ ms, run });
          return () => {
            cancelled += 1;
          };
        },
      };
      const watcher = createIssueWatcher(
        {
          db: h.db,
          clock: h.clock,
          ids: h.ids,
          redact: h.redact,
          repos: { list: async () => [REPO], paused: () => false, transport: () => h.transport },
          timer,
          log: h.log,
          mirror: countingMirror().mirror,
        },
        { tickMs: 5_000, mirrorIntervalMs: 1_000 },
      );

      watcher.start();
      watcher.start();
      expect(scheduled.map((entry) => entry.ms)).toEqual([0]);

      scheduled[0]?.run();
      await vi.waitFor(() => expect(scheduled).toHaveLength(2));
      expect(scheduled[1]?.ms).toBe(5_000);

      await watcher.stop();
      expect(cancelled).toBe(1);
    });
  });

  test.concurrent('concurrent ticks share one run, so an issue is read once', async () => {
    await withWatcher(async (h) => {
      await h.ingest([erroredSpanEvent()]);
      await seedHeldIssue(h, 'DESK-1');
      const watcher = h.watcher({ options: { syncIntervalMs: SYNC_MS } });

      await Promise.all([watcher.tick(), watcher.tick(), watcher.tick()]);

      expect(issueReads(h, 1)).toHaveLength(1);
      expect(watcher.metrics().synced).toBe(1);
    });
  });

  test.concurrent(
    'repeated rate limits of an installation back off further each time, and a read that works resets it',
    async () => {
      await withWatcher(async (h) => {
        await h.ingest([erroredSpanEvent()]);
        await seedHeldIssue(h, 'DESK-1');
        const watcher = h.watcher({ options: { syncIntervalMs: 1_000 } });
        const askedAfter = async (ms: number): Promise<number> => {
          h.clock.advance(ms);
          await watcher.tick();
          return h.fake.calls.length;
        };
        await watcher.tick();

        h.fake.rateLimitNext(1, 60);
        const limited = await askedAfter(2_000);
        expect(await askedAfter(59_000)).toBe(limited);
        h.fake.rateLimitNext(1, 60);
        const again = await askedAfter(2_000);
        expect(again).toBe(limited + 1);
        expect(await askedAfter(61_000)).toBe(again);
        const read = await askedAfter(60_000);
        expect(read).toBe(again + 1);

        h.fake.rateLimitNext(1, 60);
        const third = await askedAfter(2_000);
        expect(third).toBe(read + 1);
        expect(await askedAfter(59_000)).toBe(third);
        expect(await askedAfter(2_000)).toBe(third + 1);
      });
    },
  );

  test.concurrent(
    'syncNow answers rate_limited with the time left while the installation is rate limited',
    async () => {
      await withWatcher(async (h) => {
        await h.ingest([erroredSpanEvent()]);
        await seedHeldIssue(h, 'DESK-1');
        const watcher = h.watcher({ options: { syncIntervalMs: SYNC_MS } });
        h.fake.rateLimitNext(1, 120);
        await watcher.tick();
        const readsBefore = issueReads(h, 1).length;

        h.clock.advance(20_000);
        const blocked = await watcher.syncNow(SYSTEM_ACCESS, 'DESK-1');

        expect(blocked).toMatchObject({ status: 'rate_limited' });
        if (blocked.status !== 'rate_limited') throw new Error(blocked.status);
        expect(blocked.retryAfterMs).toBeGreaterThan(90_000);
        expect(blocked.retryAfterMs).toBeLessThanOrEqual(100_000);
        expect(issueReads(h, 1)).toHaveLength(readsBefore);

        h.clock.advance(blocked.retryAfterMs + 1_000);
        expect(await watcher.syncNow(SYSTEM_ACCESS, 'DESK-1')).toEqual({ status: 'synced', issueState: 'open' });
      });
    },
  );
});

describe('the mirror and the pull evidence passes of the watcher tick', () => {
  test.concurrent(
    'the mirror runs once per interval, never without an interval and never without a mirror',
    async () => {
      await withWatcher(async (h) => {
        const counted = countingMirror();
        const off = countingMirror();
        const watcher = h.watcher({ mirror: counted.mirror, options: { mirrorIntervalMs: INTERVAL_MS } });
        const withoutInterval = h.watcher({ mirror: off.mirror });
        const withoutMirror = h.watcher({ options: { mirrorIntervalMs: INTERVAL_MS } });

        await watcher.tick();
        await watcher.tick();
        h.clock.advance(INTERVAL_MS);
        await watcher.tick();
        await withoutInterval.tick();
        await withoutMirror.tick();

        expect(counted.passes()).toBe(2);
        expect(off.passes()).toBe(0);
      });
    },
  );

  test.concurrent('the pull evidence refresher runs once per interval and never without an interval', async () => {
    await withWatcher(async (h) => {
      const counted = countingEvidence();
      const off = countingEvidence();
      const watcher = h.watcher({ evidence: counted.evidence, options: { evidenceIntervalMs: INTERVAL_MS } });
      const withoutInterval = h.watcher({ evidence: off.evidence });

      await watcher.tick();
      await watcher.tick();
      h.clock.advance(INTERVAL_MS);
      await watcher.tick();
      await withoutInterval.tick();

      expect(counted.passes()).toBe(2);
      expect(off.passes()).toBe(0);
    });
  });

  test.concurrent('a mirror and an evidence pass that throw are logged by kind, and the sync still runs', async () => {
    await withWatcher(async (h) => {
      await h.ingest([erroredSpanEvent()]);
      await seedHeldIssue(h, 'DESK-1');
      const mirror: IssueMirror = {
        pass: async () => {
          throw new Error('boom');
        },
      };
      const evidence: PullEvidenceRefresher = {
        pass: async () => {
          throw new Error('boom');
        },
      };
      const watcher = h.watcher({
        mirror,
        evidence,
        options: { mirrorIntervalMs: INTERVAL_MS, evidenceIntervalMs: INTERVAL_MS, syncIntervalMs: SYNC_MS },
      });

      await watcher.tick();

      expect(h.logs.filter((line) => line.level === 'error')).toEqual([
        {
          level: 'error',
          msg: 'desk mirror pass threw',
          attributes: expect.objectContaining({ 'error.source': 'github.mirror', 'exception.type': 'Error' }),
        },
        {
          level: 'error',
          msg: 'desk pull evidence pass threw',
          attributes: expect.objectContaining({ 'error.source': 'github.pull-evidence', 'exception.type': 'Error' }),
        },
      ]);
      expect(watcher.metrics().synced).toBe(1);
    });
  });
});

describe('an issue that changes on GitHub is synced by the next tick', () => {
  test.concurrent(
    'the mirror clears the sync state of a held issue it sees change, so that issue is read first',
    async () => {
      await withWatcher(async (h) => {
        await h.ingest([erroredSpanEvent(), erroredSpanEvent({ naturalKey: 'n2', operation: 'flow.other-get' })]);
        const first = await seedHeldIssue(h, 'DESK-1');
        const second = await seedHeldIssue(h, 'DESK-2');
        const watcher = h.watcher({
          mirror: h.mirror(),
          options: { mirrorIntervalMs: SYNC_MS, syncIntervalMs: SYNC_MS, maxSyncPerTick: 1 },
        });

        await watcher.tick();
        h.clock.advance(SYNC_MS);
        await watcher.tick();
        expect(issueReads(h, first.number)).toHaveLength(1);
        expect(issueReads(h, second.number)).toHaveLength(1);
        const [pulled] = await h.db
          .select({ etag: githubSyncState.etag })
          .from(githubSyncState)
          .where(eq(githubSyncState.issueNodeId, `I_fake_${second.number}`));
        expect(pulled?.etag).not.toBeNull();

        h.fake.humanSetState(second.number, 'closed');
        h.clock.advance(SYNC_MS);
        await watcher.tick();

        expect(await statusOf(h, 'DESK-2')).toMatchObject({ category: 'done' });
        expect(await statusOf(h, 'DESK-1')).toMatchObject({ category: 'open' });
        expect(issueReads(h, first.number)).toHaveLength(1);
        expect(issueReads(h, second.number).map((call) => call.ifNoneMatch)).toEqual([null, null]);
        expect(githubWrites(h)).toEqual([]);
      });
    },
  );
});
