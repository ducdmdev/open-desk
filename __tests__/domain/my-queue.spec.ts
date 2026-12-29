import { loadMyQueue, MY_QUEUE_DEFAULT_LIMIT } from '@desk/domain/my-queue.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import {
  createTicketEvents,
  GITHUB_MIRROR_ACTOR,
  SYSTEM_JOB_ACTOR,
  type TicketActor,
  type TicketDeps,
} from '@desk/domain/ticket-context.ts';
import {
  addComment,
  createTicket,
  listTickets,
  moveTicket,
  setTicketAssignees,
  updateFields,
} from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { clockAt, createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { Temporal } from 'temporal-polyfill';
import { describe, expect, test } from 'vitest';

type Harness = { deps: TicketDeps; alice: TicketActor; bob: TicketActor; carol: TicketActor };

async function withQueue<T>(run: (harness: Harness) => Promise<T>): Promise<T> {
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
    const aliceId = await insertUser(auth, { login: 'alice', role: 'admin', verified: true });
    const bobId = await insertUser(auth, { login: 'bob', role: 'member', verified: true });
    const carolId = await insertUser(auth, { login: 'carol', role: 'member', verified: true });
    return await run({
      deps,
      alice: { kind: 'user', userId: aliceId, via: 'mcp', canForce: true },
      bob: { kind: 'user', userId: bobId, via: 'mcp', canForce: false },
      carol: { kind: 'user', userId: carolId, via: 'mcp', canForce: false },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function fileTicket(
  harness: Harness,
  title: string,
  filedBy: TicketActor,
  assignee: TicketActor | null,
  deps: TicketDeps = harness.deps,
): Promise<string> {
  const created = await createTicket(deps, {
    source: 'desk',
    actor: filedBy,
    fields: { title, assigneeUserId: assignee?.userId ?? null },
  });
  if (created.status !== 'created') throw new Error(created.status);
  return created.ticket.key;
}

async function fileTicketForMany(
  harness: Harness,
  title: string,
  filedBy: TicketActor,
  assignees: readonly TicketActor[],
): Promise<string> {
  const created = await createTicket(harness.deps, {
    source: 'desk',
    actor: filedBy,
    fields: { title },
    assigneeUserIds: assignees.map((assignee) => assignee.userId ?? ''),
  });
  if (created.status !== 'created') throw new Error(created.status);
  return created.ticket.key;
}

const keys = (list: { tickets: { key: string }[] }): string[] => list.tickets.map((ticket) => ticket.key);

const aliceQueue = (harness: Harness, limit = MY_QUEUE_DEFAULT_LIMIT) =>
  loadMyQueue(harness.deps, { userId: harness.alice.userId ?? '', limit });

describe('loadMyQueue', () => {
  test.concurrent(
    'assigned holds my open tickets and filedByMe the open ones I filed that I am not an assignee of, never both, never recentlyMoved',
    async () => {
      await withQueue(async (harness) => {
        const mineAssignedToMe = await fileTicket(harness, 'I filed it and took it', harness.alice, harness.alice);
        const bobsForMe = await fileTicket(harness, 'Bob filed it for me', harness.bob, harness.alice);
        const mineForBob = await fileTicket(harness, 'I filed it for Bob', harness.alice, harness.bob);
        const mineForNobody = await fileTicket(harness, 'I filed it for nobody', harness.alice, null);
        await fileTicket(harness, 'Bob filed it for himself', harness.bob, harness.bob);
        await fileTicket(harness, 'Nobody filed it for nobody', harness.bob, null);

        const queue = await aliceQueue(harness);

        expect(Object.keys(queue).sort()).toEqual(['assigned', 'filedByMe', 'limit', 'questions']);
        expect(keys(queue.assigned).sort()).toEqual([mineAssignedToMe, bobsForMe].sort());
        expect(queue.assigned.total).toBe(2);
        expect(keys(queue.filedByMe).sort()).toEqual([mineForBob, mineForNobody].sort());
        expect(queue.filedByMe.total).toBe(2);
        expect(queue.limit).toBe(MY_QUEUE_DEFAULT_LIMIT);
        expect(queue.assigned.tickets[0]).toMatchObject({
          title: expect.any(String),
          status: { key: 'backlog', category: 'open' },
          assignee: { handle: 'alice' },
          assignees: [{ handle: 'alice' }],
        });
      });
    },
  );

  test.concurrent(
    'a ticket with several assignees is assigned to each of them and is filedByMe only for the filer who is not one of them',
    async () => {
      await withQueue(async (harness) => {
        const { alice, bob, carol } = harness;
        const sharedWithMe = await fileTicketForMany(harness, 'Bob and Alice', alice, [bob, alice]);
        const sharedWithoutMe = await fileTicketForMany(harness, 'Bob and Carol', alice, [bob, carol]);
        const bobsFiledSharedWithMe = await fileTicketForMany(harness, 'Carol and Alice', bob, [carol, alice]);

        const aliceQueueNow = await aliceQueue(harness);
        const bobQueue = await loadMyQueue(harness.deps, { userId: bob.userId ?? '', limit: MY_QUEUE_DEFAULT_LIMIT });
        const carolQueue = await loadMyQueue(harness.deps, {
          userId: carol.userId ?? '',
          limit: MY_QUEUE_DEFAULT_LIMIT,
        });

        expect(keys(aliceQueueNow.assigned).sort()).toEqual([sharedWithMe, bobsFiledSharedWithMe].sort());
        expect(keys(aliceQueueNow.filedByMe)).toEqual([sharedWithoutMe]);
        expect(keys(bobQueue.assigned).sort()).toEqual([sharedWithMe, sharedWithoutMe].sort());
        expect(keys(bobQueue.filedByMe)).toEqual([bobsFiledSharedWithMe]);
        expect(keys(carolQueue.assigned).sort()).toEqual([sharedWithoutMe, bobsFiledSharedWithMe].sort());
        expect(carolQueue.filedByMe.total).toBe(0);
        expect(aliceQueueNow.assigned.tickets.find((ticket) => ticket.key === sharedWithMe)).toMatchObject({
          assignee: { handle: 'bob' },
          assignees: [{ handle: 'bob' }, { handle: 'alice' }],
        });
      });
    },
  );

  test.concurrent(
    'dropping me from the assignees moves a ticket I filed from assigned to filedByMe, the same as the assignee filter of search',
    async () => {
      await withQueue(async (harness) => {
        const { alice, bob } = harness;
        const key = await fileTicketForMany(harness, 'Shared at first', alice, [bob, alice]);
        const before = await aliceQueue(harness);
        const set = await setTicketAssignees(harness.deps, { key, assignees: [bob.userId ?? ''], actor: alice });
        const after = await aliceQueue(harness);
        const searched = await listTickets(harness.deps, {
          state: 'open',
          assigneeUserId: alice.userId,
          sort: 'updated',
          direction: 'desc',
          limit: 50,
          offset: 0,
        });

        expect(set.status).toBe('updated');
        expect([keys(before.assigned), keys(before.filedByMe)]).toEqual([[key], []]);
        expect([keys(after.assigned), keys(after.filedByMe)]).toEqual([[], [key]]);
        expect(searched.tickets).toEqual([]);
      });
    },
  );

  test.concurrent(
    'a ticket I did not file as a person is never filedByMe: errors, GitHub mirrors and system jobs file as themselves',
    async () => {
      await withQueue(async (harness) => {
        const systemMade = await createTicket(harness.deps, {
          source: 'error',
          actor: SYSTEM_JOB_ACTOR,
          fields: { title: 'An error', assigneeUserId: harness.bob.userId },
        });
        const githubMade = await createTicket(harness.deps, {
          source: 'github',
          actor: GITHUB_MIRROR_ACTOR,
          fields: { title: 'A mirrored issue' },
        });
        if (systemMade.status !== 'created' || githubMade.status !== 'created') throw new Error('seed failed');

        const queue = await aliceQueue(harness);

        expect([queue.assigned.total, queue.filedByMe.total]).toEqual([0, 0]);
      });
    },
  );

  test.concurrent('open is the state "open" of search: done and resolved tickets drop out of both lists', async () => {
    await withQueue(async (harness) => {
      const stillOpen = await fileTicket(harness, 'Still open', harness.alice, harness.alice);
      const inProgress = await fileTicket(harness, 'In progress', harness.alice, harness.bob);
      const merged = await fileTicket(harness, 'Fix merged', harness.alice, harness.alice);
      const closed = await fileTicket(harness, 'Closed', harness.alice, harness.bob);
      await moveTicket(harness.deps, {
        key: inProgress,
        to: 'in-progress',
        force: true,
        comment: null,
        actor: harness.alice,
      });
      await moveTicket(harness.deps, {
        key: merged,
        to: 'fix-merged',
        force: true,
        comment: null,
        actor: harness.alice,
      });
      await moveTicket(harness.deps, { key: closed, to: 'closed', force: true, comment: null, actor: harness.alice });

      const queue = await aliceQueue(harness);
      const searched = await listTickets(harness.deps, {
        state: 'open',
        assigneeUserId: harness.alice.userId,
        sort: 'updated',
        direction: 'desc',
        limit: 50,
        offset: 0,
      });

      expect(keys(queue.assigned)).toEqual([stillOpen]);
      expect(keys(queue.filedByMe)).toEqual([inProgress]);
      expect(keys(queue.assigned)).toEqual(searched.tickets.map((ticket) => ticket.key));
    });
  });

  test.concurrent('each list is newest update first, so a comment moves a ticket to the front', async () => {
    await withQueue(async (harness) => {
      const at = (minute: number): TicketDeps => ({
        ...harness.deps,
        clock: clockAt(harness.deps.clock, Temporal.Instant.from('2026-12-01T10:00:00Z').add({ minutes: minute })),
      });
      const first = await fileTicket(harness, 'First', harness.alice, harness.alice, at(0));
      const second = await fileTicket(harness, 'Second', harness.alice, harness.alice, at(1));
      const third = await fileTicket(harness, 'Third', harness.alice, harness.bob, at(2));
      const fourth = await fileTicket(harness, 'Fourth', harness.alice, harness.bob, at(3));

      const before = await aliceQueue(harness);
      await addComment(at(10), { key: first, body: 'Bump', kind: 'comment', actor: harness.bob });
      await updateFields(at(11), { key: third, patch: { priority: 'P1' }, actor: harness.alice });
      const after = await aliceQueue(harness);

      expect([keys(before.assigned), keys(before.filedByMe)]).toEqual([
        [second, first],
        [fourth, third],
      ]);
      expect([keys(after.assigned), keys(after.filedByMe)]).toEqual([
        [first, second],
        [third, fourth],
      ]);
    });
  });

  test.concurrent('limit applies to each list on its own while total counts every open ticket', async () => {
    await withQueue(async (harness) => {
      for (const title of ['a1', 'a2', 'a3']) await fileTicket(harness, title, harness.bob, harness.alice);
      for (const title of ['f1', 'f2', 'f3', 'f4']) await fileTicket(harness, title, harness.alice, harness.bob);

      const queue = await aliceQueue(harness, 2);

      expect([queue.assigned.tickets.length, queue.assigned.total]).toEqual([2, 3]);
      expect([queue.filedByMe.tickets.length, queue.filedByMe.total]).toEqual([2, 4]);
      expect(queue.limit).toBe(2);
    });
  });
});
