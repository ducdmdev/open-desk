import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { addTicketRelation } from '@desk/domain/ticket-relations.ts';
import { createTicket, setTicketAssignees, updateFields } from '@desk/domain/tickets.ts';
import { type DeskPair, withDeskPair } from '@tests/fixtures/desk-pair.ts';
import { insertUser } from '@tests/foundation.ts';
import { desc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const PEERS = z.array(z.object({ key: z.string(), count: z.number(), lastSeenAt: z.string(), muted: z.boolean() }));

const Page = z.looseObject({
  ticket: z.looseObject({ key: z.string(), history: z.array(z.unknown()) }),
  errorPlace: z.object({ service: z.string(), operation: z.string().nullable() }).nullish(),
  historyTotal: z.number().nullish(),
  peerErrors: PEERS.nullish(),
  lockedOut: z.array(z.object({ id: z.string().nonempty(), name: z.string() })).nullish(),
  projectLabels: z.array(z.string()).nullish(),
  peerHeadlines: z.array(z.object({ key: z.string(), headline: z.string() })).nullish(),
});

async function page(desk: DeskPair, key: string) {
  const answer = await desk.json(`/api/tickets/${key}`, { bearer: desk.memberToken });
  expect(answer.status).toBe(200);
  return Page.parse(answer.body);
}

async function failing(desk: DeskPair, naturalKey: string, operation: string | null): Promise<string> {
  await desk.h.addErrorSource('production');
  return desk.h.occurrence('production', '2026-11-25T07:00:00Z', naturalKey, {
    service: 'shop-web',
    operation,
    message: `${naturalKey} failed`,
  });
}

async function filed(desk: DeskPair, title: string): Promise<string> {
  const created = await createTicket(desk.h.ticketDeps, {
    source: 'desk',
    fields: { title },
    actor: SYSTEM_JOB_ACTOR,
  });
  if (created.status !== 'created') throw new Error(created.status);
  return created.ticket.key;
}

describe.concurrent('what the page of a ticket needs besides the ticket', () => {
  test('the service and the operation that fail, nothing for work somebody filed', async () => {
    await withDeskPair(async (desk) => {
      const error = await failing(desk, 'checkout', 'POST /checkout');
      const work = await filed(desk, 'Write the release notes');

      expect((await page(desk, error)).errorPlace).toEqual({ service: 'shop-web', operation: 'POST /checkout' });
      expect((await page(desk, work)).errorPlace ?? null).toBeNull();
    });
  });

  test('how many history entries there are when the answer holds only the newest', async () => {
    await withDeskPair(async (desk) => {
      const key = await filed(desk, 'Write the release notes');
      for (let index = 0; index < 12; index += 1) {
        await updateFields(desk.h.ticketDeps, { key, patch: { priority: 'P1' }, actor: SYSTEM_JOB_ACTOR });
        await updateFields(desk.h.ticketDeps, { key, patch: { priority: 'P2' }, actor: SYSTEM_JOB_ACTOR });
      }

      const found = await page(desk, key);

      expect(found.ticket.history).toHaveLength(20);
      expect(found.historyTotal).toBe(25);
    });
  });

  test('who of its people is locked out, by name', async () => {
    await withDeskPair(async (desk) => {
      const emil = await insertUser(desk.h.auth, { login: 'emil', role: 'member' });
      await desk.h.db.update(users).set({ displayName: 'Emil Hoffmann' }).where(eq(users.id, emil));
      const key = await filed(desk, 'Write the release notes');
      await setTicketAssignees(desk.h.ticketDeps, {
        key,
        assignees: [`id:${emil}`, `id:${desk.memberId}`],
        actor: SYSTEM_JOB_ACTOR,
      });
      await desk.h.db.update(users).set({ disabled: true }).where(eq(users.id, emil));

      expect((await page(desk, key)).lockedOut).toEqual([{ id: emil, name: 'Emil Hoffmann' }]);
    });
  });

  test('the labels its project uses, each once, to tick one of them', async () => {
    await withDeskPair(async (desk) => {
      const key = await filed(desk, 'Write the release notes');
      const other = await filed(desk, 'Write the upgrade notes');
      await updateFields(desk.h.ticketDeps, { key, patch: { labels: ['docs', 'release'] }, actor: SYSTEM_JOB_ACTOR });
      await updateFields(desk.h.ticketDeps, {
        key: other,
        patch: { labels: ['cart', 'docs'] },
        actor: SYSTEM_JOB_ACTOR,
      });

      expect((await page(desk, key)).projectLabels).toEqual(['cart', 'docs', 'release']);
    });
  });

  test('the headlines of the tickets beside it where their page says another title', async () => {
    await withDeskPair(async (desk) => {
      const part = await failing(desk, 'payment', 'POST /pay');
      await desk.h.occurrence('production', '2026-11-25T07:01:00Z', 'refund', {
        service: 'shop-web',
        operation: 'POST /refund',
        message: 'refund failed',
      });
      const [newest] = await desk.h.db.select({ key: tickets.key }).from(tickets).orderBy(desc(tickets.id)).limit(1);
      const twin = newest?.key ?? '';
      const parent = await filed(desk, 'Payments are flaky');
      await addTicketRelation(desk.h.ticketDeps, {
        key: part,
        kind: 'parent',
        relatedKey: parent,
        actor: SYSTEM_JOB_ACTOR,
      });
      const grouped = await desk.json(`/api/tickets/${twin}/group`, {
        method: 'PUT',
        bearer: desk.memberToken,
        body: { under: part },
      });
      expect(grouped.status).toBe(200);

      expect((await page(desk, parent)).peerHeadlines).toEqual([{ key: part, headline: 'payment failed' }]);
      expect((await page(desk, part)).peerHeadlines).toEqual([{ key: twin, headline: 'refund failed' }]);
    });
  });

  test('the errors of the tickets beside it, and nothing for those without errors', async () => {
    await withDeskPair(async (desk) => {
      const part = await failing(desk, 'payment', 'POST /pay');
      const parent = await filed(desk, 'Payments are flaky');
      const other = await filed(desk, 'Write the release notes');
      for (const [key, relatedKey] of [
        [part, parent],
        [other, parent],
      ] as const) {
        await addTicketRelation(desk.h.ticketDeps, { key, kind: 'parent', relatedKey, actor: SYSTEM_JOB_ACTOR });
      }

      expect((await page(desk, parent)).peerErrors).toEqual([
        { key: part, count: 1, lastSeenAt: '2026-11-25T07:00:00Z', muted: false },
      ]);
      expect((await page(desk, part)).peerErrors).toEqual([]);
    });
  });
});
