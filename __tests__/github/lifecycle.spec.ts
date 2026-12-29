import { githubSyncState } from '@desk/database/schemas/github-sync-state.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import type { IssueWatcher } from '@desk/github/issue-watcher.ts';
import { findSyncTarget, syncIssue } from '@desk/github/sync.ts';
import type { GithubAppTransport } from '@desk/resources/github-app-transport.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { corpusHits, phiMessageEvent } from '@tests/fixtures/phi-corpus.ts';
import { githubWrites, REPO, seedHeldIssue, type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { asc, eq } from 'drizzle-orm';
import { Temporal } from 'temporal-polyfill';
import { describe, expect, test } from 'vitest';

const SYNC_MS = 60_000;
const ISSUE_PATH = '/repos/acme/shop/issues/1';

function recurrence(n: number, occurredAt: string): Record<string, unknown> {
  return erroredSpanEvent({
    naturalKey: `recur-${n}`,
    rawDigest: n.toString(16).padStart(64, '0'),
    occurredAt,
  });
}

async function published(h: WatcherHarness): Promise<IssueWatcher> {
  await h.ingest([erroredSpanEvent()]);
  await seedHeldIssue(h, 'DESK-1');
  const watcher = h.watcher({ options: { syncIntervalMs: SYNC_MS } });
  await watcher.tick();
  expect(issueGets(h)).toHaveLength(1);
  return watcher;
}

async function ticketState(h: WatcherHarness) {
  const [row] = await h.db
    .select({
      id: tickets.id,
      status: workflowStatuses.key,
      closedAt: tickets.closedAt,
      labels: tickets.labels,
      regressedAt: tickets.regressedAt,
    })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(eq(tickets.key, 'DESK-1'));
  if (row === undefined) throw new Error('no DESK-1');
  return row;
}

async function deskComments(h: WatcherHarness): Promise<string[]> {
  const { id } = await ticketState(h);
  const rows = await h.db
    .select({ body: ticketComments.body })
    .from(ticketComments)
    .where(eq(ticketComments.ticketId, id))
    .orderBy(asc(ticketComments.createdAt), asc(ticketComments.id));
  return rows.map((row) => row.body);
}

function issueGets(h: WatcherHarness) {
  return h.fake.calls.filter((call) => call.method === 'GET' && call.path === ISSUE_PATH);
}

function syncLogs(h: WatcherHarness) {
  return h.logs.filter((line) => line.level !== 'info' && line.msg.startsWith('desk issue sync'));
}

async function failingSyncPass(
  h: WatcherHarness,
  watcher: IssueWatcher,
  status: number,
  match = `GET ${ISSUE_PATH}`,
): Promise<void> {
  h.fake.failWith(status, { times: 100, match });
  h.clock.advance(SYNC_MS);
  await watcher.tick();
  h.fake.failWith(status, { times: 0 });
}

async function humanCloses(h: WatcherHarness, watcher: IssueWatcher): Promise<string> {
  h.fake.humanSetState(1, 'closed');
  const closedAt = h.fake.issues.get(1)?.closedAt;
  if (closedAt === null || closedAt === undefined) throw new Error('fake did not stamp closed_at');
  h.clock.advance(SYNC_MS);
  await watcher.tick();
  return closedAt;
}

describe('issue lifecycle: regression', () => {
  test.concurrent(
    'a recurrence after a GitHub close reopens the ticket on the desk and leaves the closed issue alone',
    async () => {
      await withWatcher(async (h) => {
        const watcher = await published(h);
        const closedAt = await humanCloses(h, watcher);
        expect(await ticketState(h)).toMatchObject({ status: 'closed' });

        h.clock.advance(5 * 60_000);
        const event = recurrence(2, '2026-11-13T10:05:00.000Z');
        expect(await h.ingest([event])).toEqual(['DESK-1']);
        await h.ingest([event]);
        await h.ingest([recurrence(3, '2026-11-13T10:06:00.000Z')]);
        await watcher.tick();
        await watcher.tick();

        const state = await ticketState(h);
        expect(state.status).toBe('backlog');
        expect(state.labels).toContain('regression');
        expect((await deskComments(h)).filter((body) => body.startsWith('The error came back'))).toHaveLength(1);
        expect(h.fake.issues.get(1)).toMatchObject({ state: 'closed', comments: [], closedAt });
        expect(githubWrites(h)).toEqual([]);
      });
    },
  );

  test.concurrent('an event older than the GitHub close time does not reopen; a newer one does', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      const closedAt = await humanCloses(h, watcher);
      expect((await ticketState(h)).closedAt?.toISOString()).toBe(new Date(closedAt).toISOString());

      await h.ingest([recurrence(2, '2026-11-13T09:59:30.000Z')]);
      await watcher.tick();
      expect(await ticketState(h)).toMatchObject({ status: 'closed' });
      expect(await deskComments(h)).not.toContainEqual(expect.stringMatching(/^The error came back/));

      await h.ingest([recurrence(3, '2026-11-13T10:00:30.000Z')]);
      await watcher.tick();
      expect(await ticketState(h)).toMatchObject({ status: 'backlog' });
      expect((await deskComments(h)).filter((body) => body.startsWith('The error came back'))).toHaveLength(1);
      expect(githubWrites(h)).toEqual([]);
    });
  });

  test.concurrent(
    'a ticket the desk reopened is not closed again by the sync while its issue stays closed',
    async () => {
      await withWatcher(async (h) => {
        const watcher = await published(h);
        await humanCloses(h, watcher);
        await h.ingest([recurrence(2, '2026-11-13T10:05:00.000Z')]);
        expect(await ticketState(h)).toMatchObject({ status: 'backlog' });

        h.clock.advance(SYNC_MS);
        await watcher.tick();
        h.clock.advance(10 * 60_000);
        await watcher.tick();

        expect(h.fake.issues.get(1)?.state).toBe('closed');
        expect(await ticketState(h)).toMatchObject({ status: 'backlog' });
        expect(githubWrites(h)).toEqual([]);
      });
    },
  );
});

describe('issue lifecycle: GitHub state sync', () => {
  test.concurrent('a GitHub close moves the ticket to the terminal done status, whatever its key', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      await h.db
        .update(workflowStatuses)
        .set({ key: 'resolved', name: 'Resolved' })
        .where(eq(workflowStatuses.key, 'closed'));
      await h.db.insert(workflowStatuses).values({
        id: h.ids.generate(),
        key: 'closed',
        name: 'Closed early',
        position: 0,
        category: 'done',
        color: '#000000',
        isTerminal: false,
        createdAt: h.clock.nowDate(),
        createdBy: 'test',
      });

      await humanCloses(h, watcher);

      expect(await ticketState(h)).toMatchObject({ status: 'resolved' });
    });
  });

  test.concurrent('a close that follows a reopen between two polls is the close time the ticket records', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      h.fake.humanSetState(1, 'closed');
      h.clock.advance(60_000);
      h.fake.humanSetState(1, 'open');
      h.clock.advance(120_000);
      h.fake.humanSetState(1, 'closed');
      const lastClose = h.fake.issues.get(1)?.closedAt ?? '';
      h.clock.advance(SYNC_MS);
      await watcher.tick();
      expect((await ticketState(h)).closedAt?.toISOString()).toBe(new Date(lastClose).toISOString());

      const between = Temporal.Instant.from(lastClose).subtract({ seconds: 30 }).toString();
      await h.ingest([recurrence(2, between)]);
      await watcher.tick();
      expect(await ticketState(h)).toMatchObject({ status: 'closed' });
      const after = Temporal.Instant.from(lastClose).add({ seconds: 30 }).toString();
      await h.ingest([recurrence(3, after)]);
      expect(await ticketState(h)).toMatchObject({ status: 'backlog' });
    });
  });

  test.concurrent('a poll answer overtaken by a newer poll is discarded', async () => {
    await withWatcher(async (h) => {
      await published(h);
      const syncDeps = {
        db: h.db,
        clock: h.clock,
        ids: h.ids,
        transport: h.transport,
        repo: REPO,
        redact: h.redact,
        log: h.log,
      };
      const target = await findSyncTarget(h.db, SYSTEM_ACCESS, 'DESK-1');
      if (target === null) throw new Error('no sync target');
      const overtaken: GithubAppTransport = {
        ...h.transport,
        getIssue: async (number) => {
          const stale = await h.transport.getIssue(number, { etag: null });
          h.fake.humanSetState(1, 'closed');
          h.clock.advance(1_000);
          await syncIssue(syncDeps, { ...target, etag: null });
          return stale;
        },
      };

      const outcome = await syncIssue({ ...syncDeps, transport: overtaken }, { ...target, etag: null });

      expect(outcome).toMatchObject({ status: 'synced', issueState: 'open', mirrored: 'stale' });
      expect(await ticketState(h)).toMatchObject({ status: 'closed' });
    });
  });

  test.concurrent('an unreadable issue rotates out of the batch instead of starving the others', async () => {
    await withWatcher(async (h) => {
      await h.ingest([erroredSpanEvent(), erroredSpanEvent({ naturalKey: 'n2', operation: 'flow.other-get' })]);
      await seedHeldIssue(h, 'DESK-1');
      await seedHeldIssue(h, 'DESK-2');
      const watcher = h.watcher({ options: { syncIntervalMs: SYNC_MS, maxSyncPerTick: 1 } });
      await watcher.tick();
      h.fake.issues.delete(1);
      h.clock.advance(SYNC_MS);
      await watcher.tick();
      h.clock.advance(SYNC_MS);
      await watcher.tick();

      const polled = h.fake.calls
        .filter((call) => call.method === 'GET' && /\/issues\/\d+$/.test(call.path))
        .map((call) => call.path.split('/').at(-1));
      expect(polled.slice(-2).sort()).toEqual(['1', '2']);
    });
  });

  test.concurrent('a 304 answer costs no ticket write, and the poll honours the sync interval', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      expect(issueGets(h)).toHaveLength(1);
      expect(issueGets(h)[0]?.ifNoneMatch).toBeNull();
      const [stored] = await h.db.select().from(githubSyncState);
      expect(stored?.etag).toBe('"issue-1-v1"');
      expect(stored?.issueNodeId).toBe('I_fake_1');

      await watcher.tick();
      expect(issueGets(h)).toHaveLength(1);

      const before = await h.db.select({ updatedAt: tickets.updatedAt }).from(tickets);
      h.clock.advance(SYNC_MS);
      await watcher.tick();
      expect(issueGets(h).map((call) => call.ifNoneMatch)).toEqual([null, '"issue-1-v1"']);
      expect(await h.db.select({ updatedAt: tickets.updatedAt }).from(tickets)).toEqual(before);
      expect(githubWrites(h)).toEqual([]);
    });
  });

  test.concurrent('a rate-limited poll backs off without touching the ticket', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      h.fake.humanSetState(1, 'closed');
      h.fake.rateLimitNext(1, 120);
      h.clock.advance(SYNC_MS);
      await watcher.tick();
      expect(await ticketState(h)).toMatchObject({ status: 'backlog' });
      expect(watcher.metrics().lastError).toBe('sync_rate_limited');

      h.clock.advance(5 * 60_000);
      await watcher.tick();
      expect(await ticketState(h)).toMatchObject({ status: 'closed' });
    });
  });

  test.concurrent('syncNow polls one issue immediately, outside the interval', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);
      h.fake.humanSetState(1, 'closed');

      expect(await watcher.syncNow(SYSTEM_ACCESS, 'DESK-1')).toEqual({ status: 'synced', issueState: 'closed' });
      expect(await ticketState(h)).toMatchObject({ status: 'closed' });
      expect(await watcher.syncNow(SYSTEM_ACCESS, 'DESK-404')).toEqual({ status: 'not_found' });
    });
  });
});

describe('issue lifecycle: an issue is read in every status', () => {
  test.concurrent(
    'an issue the mirror took in is still read after its ticket is done, so a reopen is seen',
    async () => {
      await withWatcher(async (h) => {
        const person = h.fake.seedIssue({ title: 'Reported by a person', body: 'body', labels: ['bug'] });
        const watcher = h.watcher({
          mirror: h.mirror(),
          options: { mirrorIntervalMs: SYNC_MS, syncIntervalMs: SYNC_MS },
        });
        await watcher.tick();
        const mirrored = async () => {
          const [row] = await h.db
            .select({ status: workflowStatuses.key, category: workflowStatuses.category })
            .from(tickets)
            .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
            .where(eq(tickets.source, 'github'));
          if (row === undefined) throw new Error('no mirrored ticket');
          return row;
        };
        expect(await mirrored()).toMatchObject({ category: 'open' });

        h.fake.humanSetState(person.number, 'closed');
        h.clock.advance(SYNC_MS);
        await watcher.tick();
        expect(await mirrored()).toMatchObject({ category: 'done' });

        h.fake.humanSetState(person.number, 'open');
        h.clock.advance(SYNC_MS);
        await watcher.tick();
        h.clock.advance(SYNC_MS);
        await watcher.tick();

        expect(await mirrored()).toMatchObject({ status: 'backlog', category: 'open' });
        expect(githubWrites(h)).toEqual([]);
      });
    },
  );
});

describe('issue lifecycle: transient issue sync failures', () => {
  test.concurrent(
    'a one-off 504 on an issue read warns, the next pass syncs the issue, and a later 504 counts from 1 again',
    async () => {
      await withWatcher(async (h) => {
        const watcher = await published(h);
        h.fake.humanSetState(1, 'closed');

        await failingSyncPass(h, watcher, 504);
        expect(syncLogs(h)).toEqual([
          {
            level: 'warn',
            msg: 'desk issue sync will retry',
            attributes: { ticketKey: 'DESK-1', issueNumber: 1, code: 'http_504', failures: 1 },
          },
        ]);
        expect(await ticketState(h)).toMatchObject({ status: 'backlog' });

        h.clock.advance(SYNC_MS);
        await watcher.tick();
        expect(await ticketState(h)).toMatchObject({ status: 'closed' });
        expect(syncLogs(h)).toHaveLength(1);

        h.fake.humanSetState(1, 'open');
        await failingSyncPass(h, watcher, 504);
        expect(syncLogs(h).at(-1)).toEqual({
          level: 'warn',
          msg: 'desk issue sync will retry',
          attributes: { ticketKey: 'DESK-1', issueNumber: 1, code: 'http_504', failures: 1 },
        });
        expect(h.logs.filter((line) => line.attributes?.['error.source'] === 'issue.sync')).toEqual([]);
      });
    },
  );

  test.concurrent(
    'a third consecutive transient failure of one issue is an issue.sync error, and later failures stay errors',
    async () => {
      await withWatcher(async (h) => {
        const watcher = await published(h);

        for (const status of [504, 502, 500, 503]) await failingSyncPass(h, watcher, status);

        expect(syncLogs(h)).toEqual([
          {
            level: 'warn',
            msg: 'desk issue sync will retry',
            attributes: { ticketKey: 'DESK-1', issueNumber: 1, code: 'http_504', failures: 1 },
          },
          {
            level: 'warn',
            msg: 'desk issue sync will retry',
            attributes: { ticketKey: 'DESK-1', issueNumber: 1, code: 'http_502', failures: 2 },
          },
          {
            level: 'error',
            msg: 'desk issue sync failed',
            attributes: {
              ticketKey: 'DESK-1',
              issueNumber: 1,
              code: 'http_500',
              failures: 3,
              'error.source': 'issue.sync',
            },
          },
          {
            level: 'error',
            msg: 'desk issue sync failed',
            attributes: {
              ticketKey: 'DESK-1',
              issueNumber: 1,
              code: 'http_503',
              failures: 4,
              'error.source': 'issue.sync',
            },
          },
        ]);
      });
    },
  );

  test.concurrent('a permanent 404 on an issue read is an issue.sync error on its first failure', async () => {
    await withWatcher(async (h) => {
      const watcher = await published(h);

      await failingSyncPass(h, watcher, 404);

      expect(syncLogs(h)).toEqual([
        {
          level: 'error',
          msg: 'desk issue sync failed',
          attributes: {
            ticketKey: 'DESK-1',
            issueNumber: 1,
            code: 'http_404 (acme/shop)',
            failures: 1,
            'error.source': 'issue.sync',
          },
        },
      ]);
    });
  });

  test.concurrent(
    'an outage that fails every issue read in one pass warns once per issue and files no error',
    async () => {
      await withWatcher(async (h) => {
        await h.ingest([
          erroredSpanEvent(),
          erroredSpanEvent({ naturalKey: 'n2', operation: 'flow.other-get' }),
          erroredSpanEvent({ naturalKey: 'n3', operation: 'flow.third-get' }),
        ]);
        for (const key of ['DESK-1', 'DESK-2', 'DESK-3']) await seedHeldIssue(h, key);
        const watcher = h.watcher({ options: { syncIntervalMs: SYNC_MS } });
        await watcher.tick();

        await failingSyncPass(h, watcher, 504, 'GET /repos/acme/shop/issues/');

        const lines = syncLogs(h);
        expect(lines.map((line) => line.level)).toEqual(['warn', 'warn', 'warn']);
        expect(lines.map((line) => line.attributes?.ticketKey).sort()).toEqual(['DESK-1', 'DESK-2', 'DESK-3']);
        expect(lines.map((line) => line.attributes?.failures)).toEqual([1, 1, 1]);
        expect(h.logs.filter((line) => line.attributes?.['error.source'] === 'issue.sync')).toEqual([]);
      });
    },
  );
});

describe('issue lifecycle: patient data', () => {
  test.concurrent(
    'a regression of a ticket with patient data in its events sends no corpus token to GitHub',
    async () => {
      await withWatcher(async (h) => {
        await h.ingest([phiMessageEvent(1)]);
        await seedHeldIssue(h, 'DESK-1');
        const watcher = h.watcher({ options: { syncIntervalMs: SYNC_MS } });
        await watcher.tick();
        await humanCloses(h, watcher);
        await h.ingest([
          phiMessageEvent(1, {
            naturalKey: 'phi-recur-2',
            rawDigest: '2'.padStart(64, '0'),
            occurredAt: '2026-11-13T10:05:00.000Z',
          }),
        ]);
        await watcher.tick();

        expect(await ticketState(h)).toMatchObject({ status: 'backlog' });
        expect(h.fake.calls.length).toBeGreaterThan(2);
        for (const call of h.fake.calls) {
          expect(corpusHits(`${call.path}${call.search}\n${call.body}`)).toEqual([]);
        }
      });
    },
  );
});
