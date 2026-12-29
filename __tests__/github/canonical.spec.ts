import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { attachTicket } from '@desk/domain/canonical-tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { logCaptures, spanCaptures, traceIds } from '@tests/fixtures/correlated-events.ts';
import { type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { and, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

async function idOf(h: WatcherHarness, key: string): Promise<string> {
  const [row] = await h.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row.id;
}

async function canonicalKeyOf(h: WatcherHarness, key: string): Promise<string | null> {
  const [row] = await h.db.select({ canonical: tickets.canonicalTicketId }).from(tickets).where(eq(tickets.key, key));
  if (row === undefined || row.canonical === null) return null;
  const [canonical] = await h.db.select({ key: tickets.key }).from(tickets).where(eq(tickets.id, row.canonical));
  return canonical?.key ?? null;
}

function mutations(h: WatcherHarness) {
  return [h.fake, h.kiosk].flatMap((fake) =>
    fake.calls.filter((call) => call.method !== 'GET' && !call.path.endsWith('/access_tokens')),
  );
}

describe('canonical tickets in the watcher', () => {
  test.concurrent(
    'a log ticket and a span ticket of the same traces are grouped by a desk sweep tick, with no issue and no write on GitHub',
    async () => {
      await withWatcher(async (h) => {
        const ids = traceIds('a', 4);
        await h.ingest([...logCaptures(ids), ...spanCaptures(ids)]);
        expect(await canonicalKeyOf(h, 'DESK-1')).toBeNull();
        expect(await canonicalKeyOf(h, 'DESK-2')).toBeNull();

        await h.deskSweep().tick();

        expect(await canonicalKeyOf(h, 'DESK-1')).toBe('DESK-2');
        expect(await canonicalKeyOf(h, 'DESK-2')).toBeNull();
        const [reference] = await h.db
          .select({ to: ticketHistory.toValue })
          .from(ticketHistory)
          .where(and(eq(ticketHistory.ticketId, await idOf(h, 'DESK-1')), eq(ticketHistory.field, 'canonical_ticket')));
        expect(JSON.stringify(reference?.to)).toContain('trace-correlation');
        expect(h.issueCreates()).toEqual([]);
        expect(mutations(h)).toEqual([]);
        expect(await h.db.select().from(issuePublications)).toEqual([]);
        expect(JSON.stringify(h.fake.calls)).not.toContain(ids[0] ?? 'no-trace');
      });
    },
  );

  test.concurrent(
    'grouping an error under a mirror ticket is refused, so the human issue is only read and never written',
    async () => {
      await withWatcher(async (h) => {
        const human = h.fake.seedIssue({ title: 'Reported by a person', body: 'body', labels: ['bug'] });
        await h.mirror().pass();
        await h.ingest(logCaptures(traceIds('a', 1)));
        const mirrored = await idOf(h, 'DESK-1');
        const error = await idOf(h, 'DESK-2');
        const deps = { db: h.db, clock: h.clock, ids: h.ids, access: SYSTEM_ACCESS };

        const under = await attachTicket(deps, {
          ticketId: error,
          canonicalTicketId: mirrored,
          reason: 'manual',
          actor: SYSTEM_JOB_ACTOR,
        });
        const over = await attachTicket(deps, {
          ticketId: mirrored,
          canonicalTicketId: error,
          reason: 'manual',
          actor: SYSTEM_JOB_ACTOR,
        });
        await h.watcher().tick();
        await h.deskSweep().tick();

        expect(under).toEqual({ status: 'canonical_not_an_error_ticket' });
        expect(over).toEqual({ status: 'not_an_error_ticket' });
        expect(h.issueCreates()).toEqual([]);
        expect(mutations(h)).toEqual([]);
        expect(h.fake.issues.get(human.number)?.labels).toEqual(['bug']);
        expect(await canonicalKeyOf(h, 'DESK-1')).toBeNull();
        expect(await canonicalKeyOf(h, 'DESK-2')).toBeNull();
        const [errorRow] = await h.db.select().from(tickets).where(eq(tickets.id, error));
        expect(errorRow).toMatchObject({ githubRepo: null, githubIssueNumber: null });
      });
    },
  );
});
