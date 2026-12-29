import { projects } from '@desk/database/schemas/projects.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { type TicketRelationKind, ticketRelations } from '@desk/database/schemas/ticket-relations.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createProject } from '@desk/domain/projects.ts';
import { createTicketEvents, type TicketActor, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { addTicketRelation, type RelationChange, removeTicketRelation } from '@desk/domain/ticket-relations.ts';
import { createTicket, getTicket, moveTicket } from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { asc, eq, isNull } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

type Harness = { deps: TicketDeps; admin: TicketActor; member: TicketActor };

async function withRelations<T>(run: (harness: Harness) => Promise<T>): Promise<T> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const deps: TicketDeps = {
      db: auth.db,
      clock: auth.clock,
      ids: auth.ids,
      events: createTicketEvents({ onListenerError: () => undefined }),
      access: SYSTEM_ACCESS,
    };
    const adminId = await insertUser(auth, { login: 'alice', role: 'admin' });
    const memberId = await insertUser(auth, { login: 'bob', role: 'member' });
    return await run({
      deps,
      admin: { kind: 'user', userId: adminId, via: 'api', canForce: true },
      member: { kind: 'user', userId: memberId, via: 'mcp', canForce: false },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function filed(deps: TicketDeps, actor: TicketActor, title: string) {
  const result = await createTicket(deps, { source: 'desk', fields: { title }, actor });
  if (result.status !== 'created') throw new Error(`createTicket: ${result.status}`);
  return result.ticket;
}

async function filedFour(deps: TicketDeps, actor: TicketActor) {
  const a = await filed(deps, actor, 'Ticket A');
  const b = await filed(deps, actor, 'Ticket B');
  const c = await filed(deps, actor, 'Ticket C');
  const d = await filed(deps, actor, 'Ticket D');
  return { a, b, c, d };
}

function change(
  actor: TicketActor,
  kind: TicketRelationKind,
  dependent: { key: string },
  related: { key: string },
): RelationChange {
  return { key: dependent.key, kind, relatedKey: related.key, actor };
}

async function relationsOf(deps: TicketDeps, key: string) {
  const detail = await getTicket(deps, key);
  if (detail === null) throw new Error(`no ticket ${key}`);
  return detail.relations;
}

async function relationRows(deps: TicketDeps, ticketId: string) {
  const rows = await deps.db
    .select()
    .from(ticketHistory)
    .where(eq(ticketHistory.ticketId, ticketId))
    .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id));
  return rows.filter((row) => row.field === 'relation');
}

async function relationChanges(deps: TicketDeps, ticketId: string) {
  return (await relationRows(deps, ticketId)).map((row) => [row.fromValue, row.toValue] as const);
}

async function everyHistoryRow(deps: TicketDeps) {
  return (await deps.db.select({ id: ticketHistory.id }).from(ticketHistory).orderBy(asc(ticketHistory.id))).map(
    (row) => row.id,
  );
}

async function liveEdges(deps: TicketDeps) {
  const rows = await deps.db
    .select({ kind: ticketRelations.kind, from: ticketRelations.ticketId, to: ticketRelations.relatedTicketId })
    .from(ticketRelations)
    .where(isNull(ticketRelations.deletedAt))
    .orderBy(asc(ticketRelations.id));
  return rows.map((row) => `${row.kind}:${row.from}>${row.to}`).sort();
}

async function finish(deps: TicketDeps, actor: TicketActor, key: string, to: string, force = false) {
  const result = await moveTicket(deps, { key, to, force, comment: null, actor });
  if (result.status !== 'moved') throw new Error(`moveTicket ${key} to ${to}: ${result.status}`);
}

describe('a parent relation', () => {
  test.concurrent(
    'shows the parent on the child and the sub-ticket with the open count on the parent, one history row each',
    async () => {
      await withRelations(async ({ deps, member }) => {
        const { a, b } = await filedFour(deps, member);

        const result = await addTicketRelation(deps, change(member, 'parent', b, a));

        expect(result).toEqual({ status: 'added' });
        const child = await relationsOf(deps, b.key);
        const parent = await relationsOf(deps, a.key);
        expect(child.parent).toEqual({
          key: a.key,
          title: 'Ticket A',
          status: { key: 'backlog', name: 'Backlog', category: 'open', color: '#64748b' },
        });
        expect(child.subTickets).toEqual([]);
        expect(parent.parent).toBeNull();
        expect(parent.subTickets).toEqual([
          {
            key: b.key,
            title: 'Ticket B',
            status: { key: 'backlog', name: 'Backlog', category: 'open', color: '#64748b' },
          },
        ]);
        expect(parent.openSubTicketCount).toBe(1);
        expect(await relationChanges(deps, b.id)).toEqual([
          [null, { kind: 'parent', direction: 'outgoing', key: a.key }],
        ]);
        expect(await relationChanges(deps, a.id)).toEqual([
          [null, { kind: 'parent', direction: 'incoming', key: b.key }],
        ]);
        const [childRow] = await relationRows(deps, b.id);
        const [parentRow] = await relationRows(deps, a.id);
        for (const row of [childRow, parentRow]) {
          expect(row).toMatchObject({ actorKind: 'user', actorUserId: member.userId, via: 'mcp', forced: false });
        }
      });
    },
  );

  test.concurrent(
    'counts the direct sub-tickets that are not resolved and follows a child that finishes or reopens',
    async () => {
      await withRelations(async ({ deps, admin, member }) => {
        const { a, b, c, d } = await filedFour(deps, member);
        await addTicketRelation(deps, change(member, 'parent', b, a));
        await addTicketRelation(deps, change(member, 'parent', c, a));
        await addTicketRelation(deps, change(member, 'parent', d, c));

        expect((await relationsOf(deps, a.key)).openSubTicketCount).toBe(2);
        expect((await relationsOf(deps, c.key)).openSubTicketCount).toBe(1);

        await finish(deps, member, b.key, 'closed');
        const afterDone = await relationsOf(deps, a.key);
        expect(afterDone.openSubTicketCount).toBe(1);
        expect(afterDone.subTickets.map((sub) => [sub.key, sub.status.key, sub.status.category])).toEqual([
          [b.key, 'closed', 'done'],
          [c.key, 'backlog', 'open'],
        ]);

        await finish(deps, member, b.key, 'backlog');
        expect((await relationsOf(deps, a.key)).openSubTicketCount).toBe(2);

        await finish(deps, admin, c.key, 'fix-merged', true);
        const afterFixMerged = await relationsOf(deps, a.key);
        expect(afterFixMerged.subTickets.map((sub) => sub.status.key)).toEqual(['backlog', 'fix-merged']);
        expect(afterFixMerged.openSubTicketCount).toBe(1);
      });
    },
  );

  test.concurrent('adds a relation once and records the key of the related ticket', async () => {
    await withRelations(async ({ deps, member }) => {
      const { a, b } = await filedFour(deps, member);
      const added = await addTicketRelation(deps, { key: b.key, kind: 'parent', relatedKey: a.key, actor: member });
      const again = await addTicketRelation(deps, {
        key: b.key,
        kind: 'parent',
        relatedKey: a.key,
        actor: member,
      });

      expect(added).toEqual({ status: 'added' });
      expect(again).toEqual({ status: 'unchanged' });
      expect((await relationsOf(deps, b.key)).parent?.key).toBe(a.key);
      expect(await relationChanges(deps, b.id)).toEqual([
        [null, { kind: 'parent', direction: 'outgoing', key: a.key }],
      ]);
    });
  });
});

describe('a blocked-by relation', () => {
  test.concurrent(
    'shows the blocker on the blocked ticket and the blocked ticket on the blocker, one history row each',
    async () => {
      await withRelations(async ({ deps, member }) => {
        const { a, b, c } = await filedFour(deps, member);

        expect(await addTicketRelation(deps, change(member, 'blocked_by', b, a))).toEqual({ status: 'added' });
        expect(await addTicketRelation(deps, change(member, 'blocked_by', b, c))).toEqual({ status: 'added' });

        const blocked = await relationsOf(deps, b.key);
        expect(blocked.blockedBy.map((peer) => [peer.key, peer.status.key])).toEqual([
          [a.key, 'backlog'],
          [c.key, 'backlog'],
        ]);
        expect(blocked.blocks).toEqual([]);
        expect(blocked.parent).toBeNull();
        expect(blocked.openSubTicketCount).toBe(0);
        const blocker = await relationsOf(deps, a.key);
        expect(blocker.blocks.map((peer) => [peer.key, peer.title])).toEqual([[b.key, 'Ticket B']]);
        expect(blocker.blockedBy).toEqual([]);
        expect(await relationChanges(deps, b.id)).toEqual([
          [null, { kind: 'blocked_by', direction: 'outgoing', key: a.key }],
          [null, { kind: 'blocked_by', direction: 'outgoing', key: c.key }],
        ]);
        expect(await relationChanges(deps, a.id)).toEqual([
          [null, { kind: 'blocked_by', direction: 'incoming', key: b.key }],
        ]);
      });
    },
  );

  test.concurrent(
    'keeps listing a blocker that is done, marked by its live status, and changes neither ticket',
    async () => {
      await withRelations(async ({ deps, member }) => {
        const { a, b } = await filedFour(deps, member);
        await addTicketRelation(deps, change(member, 'blocked_by', b, a));
        const beforeA = await relationChanges(deps, a.id);

        await finish(deps, member, a.key, 'closed');

        const blocked = await relationsOf(deps, b.key);
        expect(blocked.blockedBy).toEqual([
          {
            key: a.key,
            title: 'Ticket A',
            status: { key: 'closed', name: 'Closed', category: 'done', color: '#16a34a' },
          },
        ]);
        expect((await relationsOf(deps, a.key)).blocks.map((peer) => peer.key)).toEqual([b.key]);
        expect((await getTicket(deps, b.key))?.status.key).toBe('backlog');
        expect(await relationChanges(deps, a.id)).toEqual(beforeA);
        expect(await liveEdges(deps)).toHaveLength(1);

        await finish(deps, member, a.key, 'backlog');
        expect((await relationsOf(deps, b.key)).blockedBy[0]?.status.category).toBe('open');
      });
    },
  );

  test.concurrent(
    'lets a ticket be both the parent and a blocker of another and keeps parents and blockers apart',
    async () => {
      await withRelations(async ({ deps, member }) => {
        const { a, b } = await filedFour(deps, member);

        expect(await addTicketRelation(deps, change(member, 'parent', b, a))).toEqual({ status: 'added' });
        expect(await addTicketRelation(deps, change(member, 'blocked_by', b, a))).toEqual({ status: 'added' });
        expect(await addTicketRelation(deps, change(member, 'blocked_by', a, b))).toEqual({ status: 'relation_cycle' });

        const child = await relationsOf(deps, b.key);
        expect(child.parent?.key).toBe(a.key);
        expect(child.blockedBy.map((peer) => peer.key)).toEqual([a.key]);
      });
    },
  );
});

describe('a refused relation', () => {
  test.concurrent('a ticket cannot be its own parent or blocker, by either spelling of its key', async () => {
    await withRelations(async ({ deps, member }) => {
      const { a } = await filedFour(deps, member);
      const before = await everyHistoryRow(deps);

      const parent = await addTicketRelation(deps, change(member, 'parent', a, a));
      const blocker = await addTicketRelation(deps, change(member, 'blocked_by', a, a));
      const spelled = await addTicketRelation(deps, {
        key: a.key,
        kind: 'parent',
        relatedKey: a.key,
        actor: member,
      });
      const removal = await removeTicketRelation(deps, change(member, 'parent', a, a));

      expect([parent, blocker, spelled, removal]).toEqual([
        { status: 'relation_self' },
        { status: 'relation_self' },
        { status: 'relation_self' },
        { status: 'relation_self' },
      ]);
      expect(await liveEdges(deps)).toEqual([]);
      expect(await everyHistoryRow(deps)).toEqual(before);
    });
  });

  test.concurrent(
    'the parent of a ticket cannot become its child, however long the chain, and nothing is written',
    async () => {
      await withRelations(async ({ deps, member }) => {
        const { a, b, c, d } = await filedFour(deps, member);
        await addTicketRelation(deps, change(member, 'parent', b, a));
        const direct = await addTicketRelation(deps, change(member, 'parent', a, b));
        await addTicketRelation(deps, change(member, 'parent', c, b));
        await addTicketRelation(deps, change(member, 'parent', d, c));
        const edges = await liveEdges(deps);
        const history = await everyHistoryRow(deps);

        const long = await addTicketRelation(deps, change(member, 'parent', a, d));

        expect(direct).toEqual({ status: 'relation_cycle' });
        expect(long).toEqual({ status: 'relation_cycle' });
        expect(await liveEdges(deps)).toEqual(edges);
        expect(await everyHistoryRow(deps)).toEqual(history);
        expect((await relationsOf(deps, a.key)).parent).toBeNull();
      });
    },
  );

  test.concurrent(
    'a ticket with a parent cannot take a second one; the same parent again is a no-op, not a refusal',
    async () => {
      await withRelations(async ({ deps, member }) => {
        const { a, b, c } = await filedFour(deps, member);
        await addTicketRelation(deps, change(member, 'parent', b, a));
        const edges = await liveEdges(deps);
        const history = await everyHistoryRow(deps);

        const again = await addTicketRelation(deps, change(member, 'parent', b, a));
        const second = await addTicketRelation(deps, change(member, 'parent', b, c));

        expect(again).toEqual({ status: 'unchanged' });
        expect(second).toEqual({ status: 'parent_exists' });
        expect(await liveEdges(deps)).toEqual(edges);
        expect(await everyHistoryRow(deps)).toEqual(history);
        expect((await relationsOf(deps, b.key)).parent?.key).toBe(a.key);
        expect((await relationsOf(deps, c.key)).subTickets).toEqual([]);
      });
    },
  );

  test.concurrent('a blocker cannot be blocked by what it blocks, directly or through a longer chain', async () => {
    await withRelations(async ({ deps, member }) => {
      const { a, b, c } = await filedFour(deps, member);
      await addTicketRelation(deps, change(member, 'blocked_by', a, b));
      await addTicketRelation(deps, change(member, 'blocked_by', b, c));
      const edges = await liveEdges(deps);
      const history = await everyHistoryRow(deps);

      const direct = await addTicketRelation(deps, change(member, 'blocked_by', b, a));
      const long = await addTicketRelation(deps, change(member, 'blocked_by', c, a));
      const again = await addTicketRelation(deps, change(member, 'blocked_by', a, b));

      expect(direct).toEqual({ status: 'relation_cycle' });
      expect(long).toEqual({ status: 'relation_cycle' });
      expect(again).toEqual({ status: 'unchanged' });
      expect(await liveEdges(deps)).toEqual(edges);
      expect(await everyHistoryRow(deps)).toEqual(history);
    });
  });

  test.concurrent('a missing, malformed or deleted ticket on either side is not found and writes nothing', async () => {
    await withRelations(async ({ deps, member }) => {
      const { a, b } = await filedFour(deps, member);
      await deps.db
        .update(tickets)
        .set({ deletedAt: deps.clock.nowDate(), deletedBy: 'test' })
        .where(eq(tickets.id, b.id));
      const history = await everyHistoryRow(deps);
      const ghost = { key: 'DESK-99999' };

      const outcomes = [
        await addTicketRelation(deps, change(member, 'parent', a, ghost)),
        await addTicketRelation(deps, change(member, 'parent', ghost, a)),
        await addTicketRelation(deps, change(member, 'blocked_by', a, b)),
        await addTicketRelation(deps, change(member, 'blocked_by', b, a)),
        await addTicketRelation(deps, { key: 'not-a-key', kind: 'parent', relatedKey: a.key, actor: member }),
        await addTicketRelation(deps, { key: a.key, kind: 'parent', relatedKey: 'desk-1', actor: member }),
        await removeTicketRelation(deps, change(member, 'parent', a, ghost)),
      ];

      expect(outcomes.map((outcome) => outcome.status)).toEqual(Array(7).fill('not_found'));
      expect(await liveEdges(deps)).toEqual([]);
      expect(await everyHistoryRow(deps)).toEqual(history);
    });
  });

  test.concurrent('two requests whose own tickets are different cannot together close a cycle', async () => {
    await withRelations(async ({ deps, member }) => {
      const rounds = await Promise.all(
        Array.from({ length: 6 }, async () => {
          const { a, b, c, d } = await filedFour(deps, member);
          await addTicketRelation(deps, change(member, 'blocked_by', b, c));
          await addTicketRelation(deps, change(member, 'blocked_by', d, a));
          const [first, second] = await Promise.all([
            addTicketRelation(deps, change(member, 'blocked_by', a, b)),
            addTicketRelation(deps, change(member, 'blocked_by', c, d)),
          ]);
          return { a, b, c, d, outcomes: [first.status, second.status].sort() };
        }),
      );

      for (const { a, b, c, d, outcomes } of rounds) {
        expect(outcomes).toEqual(['added', 'relation_cycle']);
        const written = (await Promise.all([a, b, c, d].map((ticket) => relationChanges(deps, ticket.id)))).flat();
        expect(written).toHaveLength(2 * 3);
      }
    });
  });

  test.concurrent(
    'two requests for different parents of one child leave exactly one parent and one audit pair',
    async () => {
      await withRelations(async ({ deps, member }) => {
        const rounds = await Promise.all(
          Array.from({ length: 6 }, async () => {
            const { a, b, c } = await filedFour(deps, member);
            const [first, second] = await Promise.all([
              addTicketRelation(deps, change(member, 'parent', c, a)),
              addTicketRelation(deps, change(member, 'parent', c, b)),
            ]);
            return { a, b, c, outcomes: [first.status, second.status].sort() };
          }),
        );

        for (const { a, b, c, outcomes } of rounds) {
          expect(outcomes).toEqual(['added', 'parent_exists']);
          const parent = (await relationsOf(deps, c.key)).parent?.key;
          expect([a.key, b.key]).toContain(parent);
          expect(await relationChanges(deps, c.id)).toHaveLength(1);
          const loser = parent === a.key ? b : a;
          expect(await relationChanges(deps, loser.id)).toEqual([]);
        }
      });
    },
  );
});

describe('removing a relation', () => {
  test.concurrent('a parent leaves both pages with one removal row each, and can be set again', async () => {
    await withRelations(async ({ deps, member }) => {
      const { a, b } = await filedFour(deps, member);
      await addTicketRelation(deps, change(member, 'parent', b, a));

      const removed = await removeTicketRelation(deps, change(member, 'parent', b, a));

      expect(removed).toEqual({ status: 'removed' });
      expect((await relationsOf(deps, b.key)).parent).toBeNull();
      expect((await relationsOf(deps, a.key)).subTickets).toEqual([]);
      expect((await relationsOf(deps, a.key)).openSubTicketCount).toBe(0);
      expect(await relationChanges(deps, b.id)).toEqual([
        [null, { kind: 'parent', direction: 'outgoing', key: a.key }],
        [{ kind: 'parent', direction: 'outgoing', key: a.key }, null],
      ]);
      expect(await relationChanges(deps, a.id)).toEqual([
        [null, { kind: 'parent', direction: 'incoming', key: b.key }],
        [{ kind: 'parent', direction: 'incoming', key: b.key }, null],
      ]);

      const again = await removeTicketRelation(deps, change(member, 'parent', b, a));
      expect(again).toEqual({ status: 'unchanged' });
      expect(await relationChanges(deps, b.id)).toHaveLength(2);

      expect(await addTicketRelation(deps, change(member, 'parent', b, a))).toEqual({ status: 'added' });
      expect((await relationsOf(deps, b.key)).parent?.key).toBe(a.key);
      expect(await relationChanges(deps, b.id)).toHaveLength(3);
      expect(await liveEdges(deps)).toHaveLength(1);
    });
  });

  test.concurrent('a blocker leaves both pages with one removal row each and the other blocker stays', async () => {
    await withRelations(async ({ deps, member }) => {
      const { a, b, c } = await filedFour(deps, member);
      await addTicketRelation(deps, change(member, 'blocked_by', b, a));
      await addTicketRelation(deps, change(member, 'blocked_by', b, c));

      const removed = await removeTicketRelation(deps, change(member, 'blocked_by', b, a));

      expect(removed).toEqual({ status: 'removed' });
      expect((await relationsOf(deps, b.key)).blockedBy.map((peer) => peer.key)).toEqual([c.key]);
      expect((await relationsOf(deps, a.key)).blocks).toEqual([]);
      expect((await relationChanges(deps, a.id)).at(-1)).toEqual([
        { kind: 'blocked_by', direction: 'incoming', key: b.key },
        null,
      ]);
      expect((await relationChanges(deps, b.id)).at(-1)).toEqual([
        { kind: 'blocked_by', direction: 'outgoing', key: a.key },
        null,
      ]);
      expect(await relationChanges(deps, c.id)).toHaveLength(1);
    });
  });

  test.concurrent(
    'removing the other direction, the other kind or a relation that was never set changes nothing',
    async () => {
      await withRelations(async ({ deps, member }) => {
        const { a, b } = await filedFour(deps, member);
        await addTicketRelation(deps, change(member, 'parent', b, a));
        const edges = await liveEdges(deps);
        const history = await everyHistoryRow(deps);

        const reversed = await removeTicketRelation(deps, change(member, 'parent', a, b));
        const otherKind = await removeTicketRelation(deps, change(member, 'blocked_by', b, a));

        expect([reversed, otherKind]).toEqual([{ status: 'unchanged' }, { status: 'unchanged' }]);
        expect(await liveEdges(deps)).toEqual(edges);
        expect(await everyHistoryRow(deps)).toEqual(history);
      });
    },
  );
});

describe('a parent replaced in one step', () => {
  const replacing = (actor: TicketActor, child: { key: string }, parent: { key: string }): RelationChange => ({
    ...change(actor, 'parent', child, parent),
    replace: true,
  });

  test.concurrent('takes the old one away and sets the new one, with both changes in the history', async () => {
    await withRelations(async ({ deps, member }) => {
      const { a, b, c } = await filedFour(deps, member);
      await addTicketRelation(deps, change(member, 'parent', b, a));

      expect(await addTicketRelation(deps, replacing(member, b, c))).toEqual({ status: 'added' });

      expect((await relationsOf(deps, b.key)).parent?.key).toBe(c.key);
      expect((await relationsOf(deps, a.key)).subTickets).toEqual([]);
      expect((await relationsOf(deps, c.key)).subTickets.map((peer) => peer.key)).toEqual([b.key]);
      expect(await liveEdges(deps)).toEqual([`parent:${b.id}>${c.id}`]);
      expect(await relationChanges(deps, b.id)).toEqual([
        [null, { kind: 'parent', direction: 'outgoing', key: a.key }],
        [{ kind: 'parent', direction: 'outgoing', key: a.key }, null],
        [null, { kind: 'parent', direction: 'outgoing', key: c.key }],
      ]);
      expect((await relationChanges(deps, a.id)).at(-1)).toEqual([
        { kind: 'parent', direction: 'incoming', key: b.key },
        null,
      ]);
      expect(await relationChanges(deps, c.id)).toEqual([
        [null, { kind: 'parent', direction: 'incoming', key: b.key }],
      ]);
      const [, removed, added] = await relationRows(deps, b.id);
      expect([removed?.createdAt, removed?.actorUserId]).toEqual([added?.createdAt, member.userId]);
    });
  });

  test.concurrent('adds where there is none, and changes nothing where it is the same one', async () => {
    await withRelations(async ({ deps, member }) => {
      const { a, b } = await filedFour(deps, member);

      expect(await addTicketRelation(deps, replacing(member, b, a))).toEqual({ status: 'added' });
      const history = await everyHistoryRow(deps);
      expect(await addTicketRelation(deps, replacing(member, b, a))).toEqual({ status: 'unchanged' });

      expect(await everyHistoryRow(deps)).toEqual(history);
      expect(await liveEdges(deps)).toEqual([`parent:${b.id}>${a.id}`]);
    });
  });

  test.concurrent('refuses a circle and keeps the old parent', async () => {
    await withRelations(async ({ deps, member }) => {
      const { a, b, c, d } = await filedFour(deps, member);
      await addTicketRelation(deps, change(member, 'parent', b, a));
      await addTicketRelation(deps, change(member, 'parent', c, b));
      await addTicketRelation(deps, change(member, 'parent', d, c));
      const edges = await liveEdges(deps);
      const history = await everyHistoryRow(deps);

      expect(await addTicketRelation(deps, replacing(member, b, d))).toEqual({ status: 'relation_cycle' });
      expect(await addTicketRelation(deps, replacing(member, b, b))).toEqual({ status: 'relation_self' });

      expect(await liveEdges(deps)).toEqual(edges);
      expect(await everyHistoryRow(deps)).toEqual(history);
    });
  });

  test.concurrent('is for a parent only', async () => {
    await withRelations(async ({ deps, member }) => {
      const { a, b, c } = await filedFour(deps, member);
      await addTicketRelation(deps, change(member, 'blocked_by', b, a));

      const result = await addTicketRelation(deps, { ...change(member, 'blocked_by', b, c), replace: true });

      expect(result).toEqual({ status: 'replace_needs_parent' });
      expect((await relationsOf(deps, b.key)).blockedBy.map((peer) => peer.key)).toEqual([a.key]);
    });
  });

  test.concurrent('does not take away a parent in a project the person does not see', async () => {
    await withRelations(async ({ deps, admin, member }) => {
      const hidden = await createProject(deps, { key: 'SHOP', name: 'shop' }, admin);
      if (hidden.status !== 'created') throw new Error(hidden.status);
      const { a, b } = await filedFour(deps, member);
      const elsewhere = await createTicket(deps, {
        source: 'desk',
        fields: { title: 'In a hidden project' },
        project: { key: 'SHOP' },
        actor: admin,
      });
      if (elsewhere.status !== 'created') throw new Error(elsewhere.status);
      await addTicketRelation(deps, change(admin, 'parent', a, elsewhere.ticket));
      const [desk] = await deps.db.select({ id: projects.id }).from(projects).where(eq(projects.key, 'DESK'));
      if (desk === undefined) throw new Error('no DESK project');
      const limited: TicketDeps = { ...deps, access: { kind: 'projects', projectIds: new Set([desk.id]) } };
      const history = await everyHistoryRow(deps);

      expect(await addTicketRelation(limited, replacing(member, a, b))).toEqual({ status: 'parent_exists' });

      expect((await relationsOf(deps, a.key)).parent?.key).toBe(elsewhere.ticket.key);
      expect(await everyHistoryRow(deps)).toEqual(history);
    });
  });

  test.concurrent('two replacements at once leave one parent', async () => {
    await withRelations(async ({ deps, member }) => {
      const { a, b, c, d } = await filedFour(deps, member);
      await addTicketRelation(deps, change(member, 'parent', d, a));

      const outcomes = await Promise.all([
        addTicketRelation(deps, replacing(member, d, b)),
        addTicketRelation(deps, replacing(member, d, c)),
      ]);

      expect(outcomes).toEqual([{ status: 'added' }, { status: 'added' }]);
      expect(await liveEdges(deps)).toHaveLength(1);
      expect([b.key, c.key]).toContain((await relationsOf(deps, d.key)).parent?.key);
    });
  });
});

describe('the relations of a ticket in its detail', () => {
  test.concurrent('are empty for a ticket without any and leave out a peer that was deleted', async () => {
    await withRelations(async ({ deps, member }) => {
      const { a, b, c } = await filedFour(deps, member);
      expect(await relationsOf(deps, a.key)).toEqual({
        parent: null,
        subTickets: [],
        openSubTicketCount: 0,
        blockedBy: [],
        blocks: [],
      });
      await addTicketRelation(deps, change(member, 'parent', b, a));
      await addTicketRelation(deps, change(member, 'parent', c, a));
      await addTicketRelation(deps, change(member, 'blocked_by', a, c));
      await deps.db
        .update(tickets)
        .set({ deletedAt: deps.clock.nowDate(), deletedBy: 'test' })
        .where(eq(tickets.id, c.id));

      const shown = await relationsOf(deps, a.key);

      expect(shown.subTickets.map((peer) => peer.key)).toEqual([b.key]);
      expect(shown.openSubTicketCount).toBe(1);
      expect(shown.blockedBy).toEqual([]);
    });
  });

  test.concurrent('list peers in ticket order whatever order they were related in', async () => {
    await withRelations(async ({ deps, member }) => {
      const { a, b, c, d } = await filedFour(deps, member);
      await addTicketRelation(deps, change(member, 'parent', d, a));
      await addTicketRelation(deps, change(member, 'parent', b, a));
      await addTicketRelation(deps, change(member, 'parent', c, a));

      expect((await relationsOf(deps, a.key)).subTickets.map((peer) => peer.key)).toEqual([b.key, c.key, d.key]);
    });
  });
});
