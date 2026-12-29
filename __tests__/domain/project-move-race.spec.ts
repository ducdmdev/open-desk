import { tickets } from '@desk/database/schemas/tickets.ts';
import { hold, LOCK_WAIT, waitingLocks } from '@tests/fixtures/lock-hold.ts';
import {
  addBare,
  addShopTwin,
  adminActor,
  deployIn,
  idIn,
  moveTo,
  observed,
  ticketIn,
} from '@tests/fixtures/move-world.ts';
import { type ReleaseHarness, withRelease } from '@tests/fixtures/release-harness.ts';
import { eq } from 'drizzle-orm';
import { describe, type ExpectStatic, test } from 'vitest';

async function inThisOrder<A, B>(
  expect: ExpectStatic,
  h: ReleaseHarness,
  ticketId: string,
  first: () => Promise<A>,
  second: () => Promise<B>,
): Promise<[A, B]> {
  const blocker = hold(h.db, async (tx) => {
    await tx.select({ id: tickets.id }).from(tickets).where(eq(tickets.id, ticketId)).for('no key update');
  });
  try {
    await blocker.ready;
    const one = first();
    await expect.poll(() => waitingLocks(h.db), LOCK_WAIT).toBe(1);
    const two = second();
    await expect.poll(() => waitingLocks(h.db), LOCK_WAIT).toBe(2);
    blocker.release();
    return await Promise.all([one, two]);
  } finally {
    blocker.release();
    await blocker.done;
  }
}

async function world(h: ReleaseHarness) {
  await h.configure();
  await addBare(h);
  const twin = await addShopTwin(h);
  const actor = await adminActor(h);
  return { twin, actor };
}

describe('the release watch records a deployment while the ticket moves', () => {
  test.concurrent('the watch is first: the move starts from what it recorded', async ({ expect }) => {
    await withRelease(async (h) => {
      const { actor } = await world(h);
      const ticket = await ticketIn(h, 'fix-merged', 1);
      const before = await observed(h, ticket.key);

      const [recorded, moved] = await inThisOrder(
        expect,
        h,
        ticket.id,
        () => deployIn(h, ticket, idIn(h.environmentIds, 'dev')),
        () => moveTo(h, ticket.key, 'SAME', actor),
      );

      expect(recorded).toMatchObject({ status: 'recorded', movedTo: 'ready-on-dev' });
      expect(moved.status.key).toBe('fix-merged');
      expect((await observed(h, ticket.key)).statusMoves.slice(before.statusMoves.length)).toEqual([
        'fix-merged > ready-on-dev by system',
        'ready-on-dev > fix-merged by system',
      ]);
    });
  });

  test.concurrent.for(['SAME', 'BARE'] as const)(
    'the move to %s is first: what was deployed where it was no longer counts',
    async (target, { expect }) => {
      await withRelease(async (h) => {
        const { actor } = await world(h);
        const ticket = await ticketIn(h, 'fix-merged', 1);

        const [, recorded] = await inThisOrder(
          expect,
          h,
          ticket.id,
          () => moveTo(h, ticket.key, target, actor),
          () => deployIn(h, ticket, idIn(h.environmentIds, 'dev')),
        );

        expect(recorded).toMatchObject({ status: 'skipped', reason: 'environment_unknown' });
        expect(await h.statusOf(ticket.key)).toBe(target === 'SAME' ? 'fix-merged' : 'closed');
      });
    },
  );

  test.concurrent('the move is first: a deployment in the new project advances it from there', async ({ expect }) => {
    await withRelease(async (h) => {
      const { actor, twin } = await world(h);
      const ticket = await ticketIn(h, 'ready-on-dev', 1);
      const before = await observed(h, ticket.key);

      const [, recorded] = await inThisOrder(
        expect,
        h,
        ticket.id,
        () => moveTo(h, ticket.key, 'SAME', actor),
        () => deployIn(h, ticket, idIn(twin, 'dev')),
      );

      expect(recorded).toMatchObject({ status: 'recorded', movedTo: 'ready-on-dev' });
      expect((await observed(h, ticket.key)).statusMoves.slice(before.statusMoves.length)).toEqual([
        'ready-on-dev > fix-merged by system',
        'fix-merged > ready-on-dev by system',
      ]);
    });
  });
});
