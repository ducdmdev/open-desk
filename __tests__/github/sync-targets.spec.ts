import { githubSyncState } from '@desk/database/schemas/github-sync-state.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { attachTicket, detachTicket } from '@desk/domain/canonical-tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { createTicket, moveTicket } from '@desk/domain/tickets.ts';
import type { LessonHarvester } from '@desk/github/lessons-harvest.ts';
import { findSyncTarget, listSyncTargets } from '@desk/github/sync.ts';
import { logCaptures, spanCaptures, traceIds } from '@tests/fixtures/correlated-events.ts';
import { seedHeldIssue, type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { and, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const SYNC_MS = 60_000;
const ISSUE_ONE_NODE_ID = 'I_fake_1';
const SYNC_MESSAGE_PREFIX = 'desk issue sync';

async function idOf(h: WatcherHarness, key: string): Promise<string> {
  const [row] = await h.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row.id;
}

async function stateOf(h: WatcherHarness, key: string) {
  const [row] = await h.db
    .select({ status: workflowStatuses.key, category: workflowStatuses.category, closedAt: tickets.closedAt })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row;
}

async function ticketRow(h: WatcherHarness, key: string) {
  const [row] = await h.db.select().from(tickets).where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row;
}

async function targetKeys(h: WatcherHarness): Promise<string[]> {
  return (await listSyncTargets(h.db, 100)).map((target) => target.ticketKey);
}

function ticketDeps(h: WatcherHarness) {
  return { db: h.db, clock: h.clock, ids: h.ids, events: h.ingestDeps.events };
}

async function moveTo(h: WatcherHarness, key: string, to: string): Promise<void> {
  const moved = await moveTicket(
    { ...ticketDeps(h), access: SYSTEM_ACCESS },
    { key, to, force: true, comment: null, actor: SYSTEM_JOB_ACTOR },
  );
  if (moved.status !== 'moved' && moved.status !== 'unchanged')
    throw new Error(`move ${key} to ${to}: ${moved.status}`);
}

async function group(h: WatcherHarness, key: string, under: string) {
  return attachTicket(
    { db: h.db, clock: h.clock, ids: h.ids, access: SYSTEM_ACCESS },
    {
      ticketId: await idOf(h, key),
      canonicalTicketId: await idOf(h, under),
      reason: 'manual',
      actor: SYSTEM_JOB_ACTOR,
    },
  );
}

async function ungroup(h: WatcherHarness, key: string) {
  return detachTicket(
    { db: h.db, clock: h.clock, ids: h.ids, access: SYSTEM_ACCESS },
    { ticketId: await idOf(h, key), reason: 'manual', actor: SYSTEM_JOB_ACTOR },
  );
}

function syncLogs(h: WatcherHarness) {
  return h.logs.filter((line) => line.level !== 'info' && line.msg.startsWith(SYNC_MESSAGE_PREFIX));
}

describe('sync targets', () => {
  test.concurrent('a publication stays a sync target in every status', async () => {
    await withWatcher(async (h) => {
      h.fake.seedIssue({ title: 'Reported by a person', body: 'Something broke.', labels: ['bug'] });
      await h.mirror().pass();
      expect(await ticketRow(h, 'DESK-1')).toMatchObject({ source: 'github', githubIssueNumber: 1 });

      for (const status of ['in-progress', 'closed']) {
        await moveTo(h, 'DESK-1', status);

        expect(await targetKeys(h), status).toEqual(['DESK-1']);
        expect(await findSyncTarget(h.db, SYSTEM_ACCESS, 'DESK-1'), status).toMatchObject({
          ticketKey: 'DESK-1',
          issueNumber: 1,
        });
      }
      expect((await stateOf(h, 'DESK-1')).category).toBe('done');
    });
  });

  test.concurrent('an attached or deleted ticket is not a sync target, and an ungrouped one is again', async () => {
    await withWatcher(async (h) => {
      await h.ingest([...logCaptures(traceIds('a', 1)), ...spanCaptures(traceIds('b', 1))]);
      await seedHeldIssue(h, 'DESK-1');
      await seedHeldIssue(h, 'DESK-2');
      expect(await targetKeys(h)).toEqual(['DESK-1', 'DESK-2']);

      await group(h, 'DESK-2', 'DESK-1');
      expect(await targetKeys(h)).toEqual(['DESK-1']);
      expect(await findSyncTarget(h.db, SYSTEM_ACCESS, 'DESK-2')).toBeNull();

      await ungroup(h, 'DESK-2');
      expect(await targetKeys(h)).toEqual(['DESK-1', 'DESK-2']);

      await h.db
        .update(tickets)
        .set({ deletedAt: h.clock.nowDate(), deletedBy: 'test' })
        .where(eq(tickets.key, 'DESK-1'));
      expect(await targetKeys(h)).toEqual(['DESK-2']);
      expect(await findSyncTarget(h.db, SYSTEM_ACCESS, 'DESK-1')).toBeNull();
    });
  });

  test.concurrent(
    'a target that throws does not stop the other targets or the lessons pass, is logged with its codes and goes behind the others',
    async () => {
      await withWatcher(async (h) => {
        await h.ingest([
          ...logCaptures(traceIds('a', 1)),
          ...spanCaptures(traceIds('b', 1)),
          ...logCaptures(traceIds('c', 1), { message: 'a different failure entirely' }),
        ]);
        for (const key of ['DESK-1', 'DESK-2', 'DESK-3']) await seedHeldIssue(h, key);
        const holder = await createTicket(
          { ...ticketDeps(h), access: SYSTEM_ACCESS },
          {
            source: 'error',
            fields: { title: 'Holds the node id of the first issue' },
            actor: SYSTEM_JOB_ACTOR,
          },
        );
        if (holder.status !== 'created') throw new Error(holder.status);
        await h.db.insert(githubSyncState).values({
          id: h.ids.generate(),
          ticketId: await idOf(h, holder.ticket.key),
          issueNodeId: ISSUE_ONE_NODE_ID,
          createdAt: h.clock.nowDate(),
          createdBy: 'test',
        });
        h.fake.humanSetState(2, 'closed');
        h.fake.humanSetState(3, 'closed');
        let lessonPasses = 0;
        const lessons: LessonHarvester = {
          pass: async () => {
            lessonPasses += 1;
            return { status: 'ok', harvested: 0 };
          },
        };
        const watcher = h.watcher({
          lessons,
          options: { syncIntervalMs: SYNC_MS },
          wrapTransport: (_repo, transport) => ({
            ...transport,
            getIssue: async (number, options) => {
              h.clock.advance(1_000);
              return transport.getIssue(number, options);
            },
          }),
        });
        h.clock.advance(SYNC_MS);

        await watcher.tick();

        expect((await stateOf(h, 'DESK-2')).category).toBe('done');
        expect((await stateOf(h, 'DESK-3')).category).toBe('done');
        expect((await stateOf(h, 'DESK-1')).category).not.toBe('done');
        expect(lessonPasses).toBe(1);
        const failures = syncLogs(h);
        expect(failures).toHaveLength(1);
        expect(failures[0]).toMatchObject({
          level: 'error',
          attributes: {
            'error.source': 'issue.sync',
            ticketKey: 'DESK-1',
            issueNumber: 1,
            code: 'internal_error',
            dbCode: '23505',
          },
        });
        expect(JSON.stringify(failures[0]?.attributes)).not.toMatch(/duplicate key|insert into|I_fake/i);
        expect(watcher.metrics().lastError).toBe('sync_internal_error');
        const pulledAt = async (key: string) => {
          const [row] = await h.db
            .select({ lastPulledAt: githubSyncState.lastPulledAt })
            .from(githubSyncState)
            .where(eq(githubSyncState.ticketId, await idOf(h, key)));
          return row?.lastPulledAt?.getTime() ?? null;
        };
        const failed = await pulledAt('DESK-1');
        const others = [await pulledAt('DESK-2'), await pulledAt('DESK-3')];
        expect(failed).not.toBeNull();
        expect(others.every((time) => time !== null && failed !== null && failed >= time)).toBe(true);
      });
    },
  );

  test.concurrent('a failing target is logged once per pass, with its failure count', async () => {
    await withWatcher(async (h) => {
      await h.ingest(logCaptures(traceIds('a', 1)));
      await seedHeldIssue(h, 'DESK-1');
      const holder = await createTicket(
        { ...ticketDeps(h), access: SYSTEM_ACCESS },
        {
          source: 'error',
          fields: { title: 'Holds the node id of the first issue' },
          actor: SYSTEM_JOB_ACTOR,
        },
      );
      if (holder.status !== 'created') throw new Error(holder.status);
      await h.db.insert(githubSyncState).values({
        id: h.ids.generate(),
        ticketId: await idOf(h, holder.ticket.key),
        issueNodeId: ISSUE_ONE_NODE_ID,
        createdAt: h.clock.nowDate(),
        createdBy: 'test',
      });
      const watcher = h.watcher({ options: { syncIntervalMs: SYNC_MS } });
      for (const pass of [1, 2, 3]) {
        h.clock.advance(SYNC_MS);
        await watcher.tick();
        expect(syncLogs(h)).toHaveLength(pass);
      }
      expect(syncLogs(h).map((line) => line.attributes?.failures)).toEqual([1, 2, 3]);
      const rows = await h.db
        .select({ ticketId: githubSyncState.ticketId })
        .from(githubSyncState)
        .where(and(eq(githubSyncState.issueNodeId, ISSUE_ONE_NODE_ID)));
      expect(rows).toHaveLength(1);
    });
  });
});
