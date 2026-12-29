import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { attachTicket, detachTicket, listGroupedUnder, lockWithGrouped } from '@desk/domain/canonical-tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { createTicket, getTicket } from '@desk/domain/tickets.ts';
import { logCaptures, spanCaptures, traceIds } from '@tests/fixtures/correlated-events.ts';
import { type WatcherHarness, withWatcher } from '@tests/github/harness.ts';
import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

async function idOf(h: WatcherHarness, key: string): Promise<string> {
  const [row] = await h.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row.id;
}

async function canonicalOf(h: WatcherHarness, key: string): Promise<string | null> {
  const [row] = await h.db.select({ id: tickets.canonicalTicketId }).from(tickets).where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row.id;
}

async function historyOf(h: WatcherHarness, key: string) {
  return h.db
    .select()
    .from(ticketHistory)
    .where(and(eq(ticketHistory.ticketId, await idOf(h, key)), eq(ticketHistory.field, 'canonical_ticket')));
}

async function threeTickets(h: WatcherHarness): Promise<void> {
  await h.ingest([
    ...logCaptures(traceIds('a', 1)),
    ...spanCaptures(traceIds('b', 1)),
    ...logCaptures(traceIds('c', 1), { message: 'a different failure entirely' }),
  ]);
}

function attach(h: WatcherHarness, ticketId: string, canonicalTicketId: string, reason = 'test reason') {
  return attachTicket(
    { db: h.db, clock: h.clock, ids: h.ids, access: SYSTEM_ACCESS },
    { ticketId, canonicalTicketId, reason, actor: SYSTEM_JOB_ACTOR },
  );
}

describe('canonical tickets: attachTicket', () => {
  test.concurrent('attaches, records the reason in history and is idempotent', async () => {
    await withWatcher(async (h) => {
      await threeTickets(h);
      const [one, two] = [await idOf(h, 'DESK-1'), await idOf(h, 'DESK-2')];

      const first = await attach(h, one, two, 'same failure');
      expect(first).toMatchObject({ status: 'attached', ticketKey: 'DESK-1', canonicalKey: 'DESK-2' });
      expect(await canonicalOf(h, 'DESK-1')).toBe(two);
      const rows = await historyOf(h, 'DESK-1');
      expect(rows).toHaveLength(1);
      expect(rows[0]?.fromValue).toBeNull();
      expect(rows[0]?.toValue).toEqual({ ticket: 'DESK-2', reason: 'same failure' });

      const again = await attach(h, one, two, 'same failure');
      expect(again.status).toBe('unchanged');
      expect(await historyOf(h, 'DESK-1')).toHaveLength(1);
    });
  });

  test.concurrent('refuses itself, an unknown ticket and a deleted canonical', async () => {
    await withWatcher(async (h) => {
      await threeTickets(h);
      const [one, two] = [await idOf(h, 'DESK-1'), await idOf(h, 'DESK-2')];
      expect((await attach(h, one, one)).status).toBe('self');
      expect((await attach(h, 'missing', two)).status).toBe('not_found');
      expect((await attach(h, one, 'missing')).status).toBe('canonical_not_found');
      await h.db.update(tickets).set({ deletedAt: h.clock.nowDate(), deletedBy: 'test' }).where(eq(tickets.id, two));
      expect((await attach(h, one, two)).status).toBe('canonical_not_found');
      expect(await canonicalOf(h, 'DESK-1')).toBeNull();
    });
  });

  test.concurrent('refuses a cycle and a canonical that is itself attached', async () => {
    await withWatcher(async (h) => {
      await threeTickets(h);
      const [one, two, three] = [await idOf(h, 'DESK-1'), await idOf(h, 'DESK-2'), await idOf(h, 'DESK-3')];
      expect((await attach(h, one, two)).status).toBe('attached');
      expect((await attach(h, two, one)).status).toBe('cycle');
      const chained = await attach(h, three, one);
      expect(chained).toEqual({ status: 'canonical_attached', rootTicketId: two });
      expect(await canonicalOf(h, 'DESK-2')).toBeNull();
      expect(await canonicalOf(h, 'DESK-3')).toBeNull();
    });
  });

  test.concurrent('refuses to move an attached ticket to a second canonical', async () => {
    await withWatcher(async (h) => {
      await threeTickets(h);
      const [one, two, three] = [await idOf(h, 'DESK-1'), await idOf(h, 'DESK-2'), await idOf(h, 'DESK-3')];
      await attach(h, one, two);
      expect(await attach(h, one, three)).toEqual({ status: 'already_attached', canonicalTicketId: two });
      expect(await canonicalOf(h, 'DESK-1')).toBe(two);
    });
  });

  test.concurrent('moves the tickets attached to a ticket along when it is attached', async () => {
    await withWatcher(async (h) => {
      await threeTickets(h);
      const [one, two, three] = [await idOf(h, 'DESK-1'), await idOf(h, 'DESK-2'), await idOf(h, 'DESK-3')];
      await attach(h, one, two);
      const moved = await attach(h, two, three, 'root changed');
      expect(moved).toMatchObject({ status: 'attached', canonicalKey: 'DESK-3', movedKeys: ['DESK-1'] });
      expect(await canonicalOf(h, 'DESK-1')).toBe(three);
      expect(await canonicalOf(h, 'DESK-2')).toBe(three);
      expect((await historyOf(h, 'DESK-1')).map((row) => row.toValue)).toEqual([
        { ticket: 'DESK-2', reason: 'test reason' },
        { ticket: 'DESK-3', reason: 'root changed' },
      ]);
    });
  });

  test.concurrent('detach clears the reference and records it', async () => {
    await withWatcher(async (h) => {
      await threeTickets(h);
      const [one, two] = [await idOf(h, 'DESK-1'), await idOf(h, 'DESK-2')];
      expect(
        (
          await detachTicket(
            { db: h.db, clock: h.clock, ids: h.ids, access: SYSTEM_ACCESS },
            { ticketId: one, reason: 'wrong', actor: SYSTEM_JOB_ACTOR },
          )
        ).status,
      ).toBe('not_attached');
      await attach(h, one, two);
      const result = await detachTicket(
        { db: h.db, clock: h.clock, ids: h.ids, access: SYSTEM_ACCESS },
        { ticketId: one, reason: 'wrong', actor: SYSTEM_JOB_ACTOR },
      );
      expect(result.status).toBe('detached');
      expect(await canonicalOf(h, 'DESK-1')).toBeNull();
      const rows = await historyOf(h, 'DESK-1');
      expect(rows.at(-1)?.fromValue).toEqual({ ticket: 'DESK-2' });
      expect(rows.at(-1)?.toValue).toEqual({ ticket: null, reason: 'wrong' });
    });
  });
});

describe('canonical tickets: the ticket view', () => {
  test.concurrent('shows the canonical ticket id and key, and null for an unattached ticket', async () => {
    await withWatcher(async (h) => {
      await threeTickets(h);
      const [one, two] = [await idOf(h, 'DESK-1'), await idOf(h, 'DESK-2')];
      await attach(h, one, two);

      const attached = await getTicket(h.ingestDeps, 'DESK-1');
      expect(attached).toMatchObject({ canonicalTicketId: two, canonicalKey: 'DESK-2' });
      const root = await getTicket(h.ingestDeps, 'DESK-2');
      expect(root).toMatchObject({ canonicalTicketId: null, canonicalKey: null });

      await detachTicket(
        { db: h.db, clock: h.clock, ids: h.ids, access: SYSTEM_ACCESS },
        { ticketId: one, reason: 'test', actor: SYSTEM_JOB_ACTOR },
      );
      expect(await getTicket(h.ingestDeps, 'DESK-1')).toMatchObject({ canonicalTicketId: null, canonicalKey: null });
    });
  });
});

async function nonErrorTicket(h: WatcherHarness, source: 'github' | 'desk', title: string): Promise<string> {
  const created = await createTicket(h.ingestDeps, {
    source,
    fields: { title },
    actor: SYSTEM_JOB_ACTOR,
    ...(source === 'github'
      ? {
          github: {
            repo: 'acme/shop',
            issueNumber: 501,
            issueUrl: 'https://github.com/acme/shop/issues/501',
            labels: ['bug'],
            updatedAt: h.clock.nowDate(),
          },
        }
      : {}),
  });
  if (created.status !== 'created') throw new Error(created.status);
  return created.ticket.id;
}

describe('canonical tickets: only errors are grouped', () => {
  test.concurrent(
    'a mirrored or desk ticket is refused as the ticket and as the canonical, each with its own code, and nothing is written',
    async () => {
      await withWatcher(async (h) => {
        await threeTickets(h);
        const one = await idOf(h, 'DESK-1');
        const mirrored = await nonErrorTicket(h, 'github', 'Mirrored issue');
        const filed = await nonErrorTicket(h, 'desk', 'Filed by hand');

        for (const other of [mirrored, filed]) {
          expect(await attach(h, one, other)).toEqual({ status: 'canonical_not_an_error_ticket' });
          expect(await attach(h, other, one)).toEqual({ status: 'not_an_error_ticket' });
        }
        expect(await attach(h, mirrored, filed)).toEqual({ status: 'not_an_error_ticket' });

        expect(await canonicalOf(h, 'DESK-1')).toBeNull();
        const rows = await h.db.select().from(ticketHistory).where(eq(ticketHistory.field, 'canonical_ticket'));
        expect(rows).toEqual([]);
      });
    },
  );

  test.concurrent('a missing ticket is still not_found before the source is looked at', async () => {
    await withWatcher(async (h) => {
      await threeTickets(h);
      const mirrored = await nonErrorTicket(h, 'github', 'Mirrored issue');

      expect(await attach(h, 'missing', mirrored)).toEqual({ status: 'not_found' });
      expect(await attach(h, mirrored, 'missing')).toEqual({ status: 'canonical_not_found' });
    });
  });
});

describe('canonical tickets: locking a group', () => {
  test.concurrent('locks a ticket with more grouped under it than one statement takes values for', async () => {
    await withWatcher(async (h) => {
      await threeTickets(h);
      const root = await idOf(h, 'DESK-1');
      await h.db.execute(sql`
        insert into tickets (id, number, key, title, status_id, status_since, source, project_id, canonical_ticket_id,
          created_at, created_by)
        select 'grouped-' || n, 1000 + n, 'DESK-' || (1000 + n), 'the same failure', status_id, status_since, source,
          project_id, id, created_at, 'test'
        from tickets cross join generate_series(1, 66000) as n where id = ${root}`);

      await expect(h.db.transaction((tx) => lockWithGrouped(tx, root))).resolves.toBeUndefined();
    });
  });
});

describe('canonical tickets: what stands under one', () => {
  test.concurrent('lists the newest 1,000 of the grouped tickets, oldest first', async () => {
    await withWatcher(async (h) => {
      await threeTickets(h);
      const root = await idOf(h, 'DESK-1');
      await h.db.execute(sql`
        insert into tickets (id, number, key, title, status_id, status_since, source, project_id, canonical_ticket_id,
          created_at, created_by)
        select 'grouped-' || n, 1000 + n, 'DESK-' || (1000 + n), 'the same failure', status_id, status_since, source,
          project_id, id, created_at + n * interval '1 second', 'test'
        from tickets cross join generate_series(1, 1005) as n where id = ${root}`);

      const listed = await listGroupedUnder({ db: h.db, clock: h.clock, access: SYSTEM_ACCESS }, root);

      expect(listed).toHaveLength(1_000);
      expect([listed[0]?.key, listed.at(-1)?.key]).toEqual(['DESK-1006', 'DESK-2005']);
    });
  });
});
