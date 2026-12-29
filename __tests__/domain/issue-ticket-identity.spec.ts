import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { attachTicket, detachTicket } from '@desk/domain/canonical-tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { logCaptures, spanCaptures, traceIds } from '@tests/fixtures/correlated-events.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { holdIssue } from '@tests/fixtures/held-issue.ts';
import { type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const DEFAULT_REPO = 'acme/shop';

async function idOf(h: WatcherHarness, key: string): Promise<string> {
  const [row] = await h.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row.id;
}

async function identityOf(h: WatcherHarness, key: string) {
  const [row] = await h.db
    .select({
      source: tickets.source,
      githubRepo: tickets.githubRepo,
      githubIssueNumber: tickets.githubIssueNumber,
      canonicalTicketId: tickets.canonicalTicketId,
    })
    .from(tickets)
    .where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row;
}

function deps(h: WatcherHarness) {
  return { db: h.db, clock: h.clock, ids: h.ids };
}

function detach(h: WatcherHarness, ticketId: string) {
  return detachTicket(
    { ...deps(h), access: SYSTEM_ACCESS },
    { ticketId, reason: 'wrong group', actor: SYSTEM_JOB_ACTOR },
  );
}

function attach(h: WatcherHarness, ticketId: string, canonicalTicketId: string) {
  return attachTicket(
    { ...deps(h), access: SYSTEM_ACCESS },
    { ticketId, canonicalTicketId, reason: 'manual', actor: SYSTEM_JOB_ACTOR },
  );
}

async function twoTicketsWithTheirOwnIssue(h: WatcherHarness): Promise<void> {
  await h.ingest([erroredSpanEvent(), erroredSpanEvent({ naturalKey: 'n2', operation: 'flow.other-get' })]);
  await holdIssue(h, { key: 'DESK-1', number: 1 });
  await holdIssue(h, { key: 'DESK-2', number: 2 });
}

describe('issue identity of a ticket: writers', () => {
  test.concurrent('an ingested ticket is an error ticket with no issue, and no tick gives it one', async () => {
    await withWatcher(async (h) => {
      await h.ingest([erroredSpanEvent()]);
      const watcher = h.watcher();

      await watcher.tick();
      h.clock.advance(11 * 60_000);
      await watcher.tick();

      expect(await identityOf(h, 'DESK-1')).toMatchObject({
        source: 'error',
        githubRepo: null,
        githubIssueNumber: null,
      });
      expect(await h.db.select().from(issuePublications)).toEqual([]);
    });
  });

  test.concurrent('grouping two errors gives the attached one no issue either', async () => {
    await withWatcher(async (h) => {
      const ids = traceIds('a', 4);
      await h.ingest([...logCaptures(ids), ...spanCaptures(ids)]);

      await h.deskSweep().tick();

      const attached = await identityOf(h, 'DESK-1');
      expect(attached.canonicalTicketId).not.toBeNull();
      expect(attached).toMatchObject({ githubRepo: null, githubIssueNumber: null });
      expect(await identityOf(h, 'DESK-2')).toMatchObject({ githubRepo: null, githubIssueNumber: null });
    });
  });

  test.concurrent('ungrouping a ticket that still holds its own issue keeps its repository', async () => {
    await withWatcher(async (h) => {
      await twoTicketsWithTheirOwnIssue(h);
      await attach(h, await idOf(h, 'DESK-1'), await idOf(h, 'DESK-2'));

      const result = await detach(h, await idOf(h, 'DESK-1'));

      expect(result.status).toBe('detached');
      expect(await identityOf(h, 'DESK-1')).toMatchObject({
        canonicalTicketId: null,
        githubRepo: DEFAULT_REPO,
        githubIssueNumber: 1,
      });
    });
  });
});
