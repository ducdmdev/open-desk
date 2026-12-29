import { releaseTrackingRules } from '@desk/database/schemas/release-tracking-rules.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { moveTicket } from '@desk/domain/tickets.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { githubWrites, seedHeldIssue, type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { and, asc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const INTERVAL_MS = 60_000;
const LABEL = 'internal-tooling';
const DESK_LABELS = ['desk', 'bug'];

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

async function forceMove(h: WatcherHarness, key: string, to: string): Promise<void> {
  const result = await moveTicket(
    {
      db: h.db,
      clock: h.clock,
      ids: h.ids,
      events: createTicketEvents({ onListenerError: () => undefined }),
      access: SYSTEM_ACCESS,
    },
    { key, to, force: true, comment: null, actor: SYSTEM_JOB_ACTOR },
  );
  if (result.status !== 'moved') throw new Error(`move ${key} to ${to}: ${result.status}`);
}

async function ticketOf(h: WatcherHarness, source: 'error' | 'github') {
  const [row] = await h.db
    .select({
      id: tickets.id,
      key: tickets.key,
      status: workflowStatuses.key,
      closedAt: tickets.closedAt,
      githubLabels: tickets.githubLabels,
    })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .where(eq(tickets.source, source));
  if (row === undefined) throw new Error(`no ${source} ticket`);
  return row;
}

async function historyOf(h: WatcherHarness, ticketId: string, field: string) {
  return h.db
    .select({ from: ticketHistory.fromValue, to: ticketHistory.toValue, actorKind: ticketHistory.actorKind })
    .from(ticketHistory)
    .where(and(eq(ticketHistory.ticketId, ticketId), eq(ticketHistory.field, field)))
    .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id));
}

async function mirroredPair(h: WatcherHarness) {
  await untrackLabel(h);
  await h.ingest([erroredSpanEvent()]);
  const issue = await seedHeldIssue(h, 'DESK-1', { labels: DESK_LABELS });
  const watcher = h.watcher({ mirror: h.mirror(), options: { mirrorIntervalMs: INTERVAL_MS } });
  await watcher.tick();
  const created = await ticketOf(h, 'error');
  await forceMove(h, created.key, 'fix-merged');
  return { watcher, created, issue };
}

describe('the list mirror enforces release tracking on a held issue', () => {
  test.concurrent(
    'a label that makes the ticket untracked, read from the issue list, closes a ticket in fix merged with no issue state',
    async () => {
      await withWatcher(async (h) => {
        const { watcher, created, issue } = await mirroredPair(h);

        h.clock.advance(INTERVAL_MS);
        h.fake.humanUpdateIssue(issue.number, { labels: [...DESK_LABELS, LABEL] });
        await watcher.tick();

        expect(await ticketOf(h, 'error')).toMatchObject({
          status: 'closed',
          githubLabels: [...DESK_LABELS, LABEL].sort(),
        });
        expect(await historyOf(h, created.id, 'release_tracking_close')).toEqual([
          {
            from: 'fix-merged',
            to: { status: 'closed', by: 'rule', rulePosition: 1, issueState: null },
            actorKind: 'system',
          },
        ]);
        expect(githubWrites(h)).toEqual([]);
      });
    },
  );

  test.concurrent('a label change that leaves the ticket tracked moves nothing', async () => {
    await withWatcher(async (h) => {
      const { watcher, created, issue } = await mirroredPair(h);

      h.clock.advance(INTERVAL_MS);
      h.fake.humanUpdateIssue(issue.number, { labels: [...DESK_LABELS, 'needs-design'] });
      await watcher.tick();

      expect(await ticketOf(h, 'error')).toMatchObject({ status: 'fix-merged', closedAt: null });
      expect(await historyOf(h, created.id, 'release_tracking_close')).toEqual([]);
    });
  });

  test.concurrent('an issue the mirror took in from a person closes its ticket the same way', async () => {
    await withWatcher(async (h) => {
      await untrackLabel(h);
      const person = h.fake.seedIssue({ title: 'Reported by a person', body: 'Something broke.', labels: DESK_LABELS });
      const watcher = h.watcher({ mirror: h.mirror(), options: { mirrorIntervalMs: INTERVAL_MS } });
      await watcher.tick();
      const held = await ticketOf(h, 'github');
      await forceMove(h, held.key, 'fix-merged');

      h.clock.advance(INTERVAL_MS);
      h.fake.humanUpdateIssue(person.number, { labels: [...DESK_LABELS, LABEL] });
      await watcher.tick();

      expect(await ticketOf(h, 'github')).toMatchObject({ status: 'closed' });
      expect(await historyOf(h, held.id, 'release_tracking_close')).toHaveLength(1);
    });
  });
});
