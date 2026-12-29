import { ticketAssignees } from '@desk/database/schemas/ticket-assignees.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import type { AuthDeps } from '@desk/domain/auth.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { ASSIGNEE_LIMIT, listAssignableUsers, resolveAssignees } from '@desk/domain/ticket-assignees.ts';
import { createTicketEvents, type TicketActor, type TicketDeps } from '@desk/domain/ticket-context.ts';
import {
  createTicket,
  getTicket,
  listTickets,
  setTicketAssignees,
  type TicketListQuery,
  updateFields,
} from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { asc, eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

type Harness = {
  auth: AuthDeps;
  deps: TicketDeps;
  actor: TicketActor;
  ids: { alice: string; bob: string; carol: string };
};

async function withAssignees<T>(run: (harness: Harness) => Promise<T>): Promise<T> {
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
    const alice = await insertUser(auth, { login: 'alice', role: 'admin', verified: true });
    const bob = await insertUser(auth, { login: 'bob', role: 'member', verified: true });
    const carol = await insertUser(auth, { login: 'carol', role: 'member', verified: true });
    return await run({
      auth,
      deps,
      actor: { kind: 'user', userId: alice, via: 'mcp', canForce: true },
      ids: { alice, bob, carol },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function filed(deps: TicketDeps, actor: TicketActor, assigneeUserIds?: string[]) {
  const result = await createTicket(deps, {
    source: 'desk',
    fields: { title: 'Export is slow' },
    actor,
    ...(assigneeUserIds === undefined ? {} : { assigneeUserIds }),
  });
  if (result.status !== 'created') throw new Error(result.status);
  return result.ticket;
}

async function members(deps: TicketDeps, ticketId: string) {
  return deps.db
    .select({ userId: ticketAssignees.userId, deletedAt: ticketAssignees.deletedAt })
    .from(ticketAssignees)
    .where(eq(ticketAssignees.ticketId, ticketId))
    .orderBy(asc(ticketAssignees.createdAt), asc(ticketAssignees.id));
}

async function assigneesRevision(deps: TicketDeps, ticketId: string): Promise<number | undefined> {
  const [row] = await deps.db
    .select({ revision: tickets.assigneesRevision })
    .from(tickets)
    .where(eq(tickets.id, ticketId));
  return row?.revision;
}

async function history(deps: TicketDeps, ticketId: string) {
  const rows = await deps.db
    .select()
    .from(ticketHistory)
    .where(eq(ticketHistory.ticketId, ticketId))
    .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id));
  return rows.map((row) => [row.field, row.fromValue, row.toValue] as const);
}

const LIST: TicketListQuery = { sort: 'created', direction: 'asc', limit: 50, offset: 0 };

describe('a login nobody confirmed by signing in with GitHub', () => {
  test.concurrent(
    'is listed as unverified, and shows by its desk handle with no GitHub login in the directory and on the ticket',
    async () => {
      await withAssignees(async ({ auth, deps, actor, ids }) => {
        const insurance = await insertUser(auth, { login: 'B987654321', role: 'member' });
        const waiting = await insertUser(auth, { login: 'dana-waiting', role: 'member' });
        const ticket = await filed(deps, actor, [insurance, waiting, ids.alice]);

        const listed = await listAssignableUsers(auth.db);
        const viewed = await getTicket(deps, ticket.key);
        const onList = await listTickets(deps, LIST);

        const rows = listed
          .map((user) => [user.handle, user.githubLogin, user.githubLoginState])
          .sort((left, right) => String(left[0]).localeCompare(String(right[0])));
        expect(rows).toEqual([
          ['alice', 'alice', 'verified'],
          ['B987654321', null, 'unverified'],
          ['bob', 'bob', 'verified'],
          ['carol', 'carol', 'verified'],
          ['dana-waiting', null, 'unverified'],
        ]);
        expect(onList.tickets.find((row) => row.key === ticket.key)?.assignees.map((row) => row.githubLogin)).toEqual([
          null,
          null,
          'alice',
        ]);
        expect(viewed?.assignee).toEqual({ id: insurance, handle: 'B987654321' });
        expect(viewed?.assignees.map((assignee) => [assignee.handle, assignee.githubLogin])).toEqual([
          ['B987654321', null],
          ['dana-waiting', null],
          ['alice', 'alice'],
        ]);
      });
    },
  );

  test.concurrent(
    'a user without any login says so, and one who signed in keeps the login whatever it contains',
    async () => {
      await withAssignees(async ({ auth }) => {
        const none = await insertUser(auth, { login: 'erin', role: 'member', verified: true });
        await auth.db.update(users).set({ githubLogin: null }).where(eq(users.id, none));
        const odd = await insertUser(auth, { login: 'B987654321', role: 'member', verified: true });

        const listed = await listAssignableUsers(auth.db);

        expect(listed.find((user) => user.id === none)).toMatchObject({ githubLogin: null, githubLoginState: 'none' });
        expect(listed.find((user) => user.id === odd)).toMatchObject({
          handle: 'B987654321',
          githubLogin: 'B987654321',
          githubLoginState: 'verified',
        });
      });
    },
  );
});

describe('the id: selector', () => {
  test.concurrent(
    "names one user by id and never matches a handle or a login, so a person whose id is another one's login stays selectable",
    async () => {
      await withAssignees(async ({ auth, deps, actor, ids }) => {
        await auth.db.update(users).set({ githubLogin: ids.alice }).where(eq(users.id, ids.bob));
        const ticket = await filed(deps, actor);

        const bare = await resolveAssignees(auth.db, [ids.alice]);
        const explicit = await resolveAssignees(auth.db, [`id:${ids.alice}`, ` ID: ${ids.carol.toUpperCase()} `]);
        const byName = await resolveAssignees(auth.db, ['id:bob', `id:${ids.alice}`, 'id:', 'id:  ']);
        const saved = await setTicketAssignees(deps, { key: ticket.key, assignees: [`id:${ids.alice}`], actor });

        expect(bare).toEqual({ status: 'invalid', problems: [{ reason: 'ambiguous', index: 0 }] });
        expect(explicit).toEqual({ status: 'ok', userIds: [ids.alice, ids.carol] });
        expect(byName).toEqual({
          status: 'invalid',
          problems: [
            { reason: 'unknown', index: 0 },
            { reason: 'unknown', index: 2 },
            { reason: 'unknown', index: 3 },
          ],
        });
        if (saved.status !== 'updated') throw new Error(saved.status);
        expect(saved.ticket.assignees.map((assignee) => assignee.id)).toEqual([ids.alice]);
      });
    },
  );

  test.concurrent('does not take a disabled user and still keeps one entry per user', async () => {
    await withAssignees(async ({ auth, ids }) => {
      const dormant = await insertUser(auth, { login: 'dormant', role: 'member', disabled: true });

      const resolved = await resolveAssignees(auth.db, [`id:${dormant}`, `id:${ids.bob}`, 'bob', ids.bob]);

      expect(resolved).toEqual({ status: 'invalid', problems: [{ reason: 'unknown', index: 0 }] });
      expect(await resolveAssignees(auth.db, [`id:${ids.bob}`, 'bob', ids.bob])).toEqual({
        status: 'ok',
        userIds: [ids.bob],
      });
    });
  });
});

describe('resolveAssignees', () => {
  test.concurrent('reads a user id, a handle or a GitHub login in any case and keeps one entry per user', async () => {
    await withAssignees(async ({ auth, ids }) => {
      await auth.db.update(users).set({ githubLogin: 'bob-on-github' }).where(eq(users.id, ids.bob));

      const resolved = await resolveAssignees(auth.db, [ids.alice, 'BOB-on-GitHub', 'Bob', 'carol', ids.carol]);

      expect(resolved).toEqual({ status: 'ok', userIds: [ids.alice, ids.bob, ids.carol] });
    });
  });

  test.concurrent(
    'names the position of every selector that is unknown, disabled, deleted or a collector, and never repeats the selector',
    async () => {
      await withAssignees(async ({ auth, ids }) => {
        await insertUser(auth, { login: 'dormant', role: 'member', disabled: true });
        await insertUser(auth, { login: 'collector-dev', role: 'collector' });
        const gone = await insertUser(auth, { login: 'gone', role: 'member' });
        await auth.db.update(users).set({ deletedAt: auth.clock.nowDate() }).where(eq(users.id, gone));

        const resolved = await resolveAssignees(auth.db, [
          'secret-person',
          ids.bob,
          'dormant',
          'collector-dev',
          'gone',
        ]);

        expect(resolved).toEqual({
          status: 'invalid',
          problems: [
            { reason: 'unknown', index: 0 },
            { reason: 'unknown', index: 2 },
            { reason: 'unknown', index: 3 },
            { reason: 'unknown', index: 4 },
          ],
        });
        expect(JSON.stringify(resolved)).not.toContain('secret-person');
      });
    },
  );

  test.concurrent('refuses a selector that is the handle of one user and the GitHub login of another', async () => {
    await withAssignees(async ({ auth, ids }) => {
      await auth.db.update(users).set({ githubLogin: 'robin' }).where(eq(users.id, ids.bob));
      await auth.db.update(users).set({ handle: 'robin', githubLogin: 'carol-gh' }).where(eq(users.id, ids.carol));

      const resolved = await resolveAssignees(auth.db, ['alice', 'robin']);

      expect(resolved).toEqual({ status: 'invalid', problems: [{ reason: 'ambiguous', index: 1 }] });
    });
  });

  test.concurrent('refuses more than the limit', async () => {
    await withAssignees(async ({ auth, ids }) => {
      const selectors = Array.from({ length: ASSIGNEE_LIMIT + 1 }, () => ids.alice);

      expect(await resolveAssignees(auth.db, selectors)).toEqual({
        status: 'invalid',
        problems: [{ reason: 'too_many', index: ASSIGNEE_LIMIT }],
      });
    });
  });
});

describe('createTicket with assignees', () => {
  test.concurrent(
    'keeps every assignee as a member, the first one as the primary, and writes no history for them',
    async () => {
      await withAssignees(async ({ deps, actor, ids }) => {
        const ticket = await filed(deps, actor, [ids.bob, ids.carol, ids.bob]);

        expect(ticket.assignee).toEqual({ id: ids.bob, handle: 'bob' });
        expect(ticket.assignees).toEqual([
          { id: ids.bob, handle: 'bob', githubLogin: 'bob' },
          { id: ids.carol, handle: 'carol', githubLogin: 'carol' },
        ]);
        expect((await members(deps, ticket.id)).map((row) => row.userId)).toEqual([ids.bob, ids.carol]);
        expect((await history(deps, ticket.id)).map(([field]) => field)).toEqual(['created']);
      });
    },
  );

  test.concurrent(
    'refuses a list together with the singular field, and a user who cannot be assigned, writing nothing',
    async () => {
      await withAssignees(async ({ auth, deps, actor, ids }) => {
        const disabled = await insertUser(auth, { login: 'dormant', role: 'member', disabled: true });

        const both = await createTicket(deps, {
          source: 'desk',
          fields: { title: 'x', assigneeUserId: ids.bob },
          assigneeUserIds: [ids.carol],
          actor,
        });
        const refused = await createTicket(deps, {
          source: 'desk',
          fields: { title: 'x' },
          assigneeUserIds: [ids.carol, disabled],
          actor,
        });

        expect(both).toEqual({ status: 'assignee_invalid', problems: [{ reason: 'both_fields', index: null }] });
        expect(refused).toEqual({ status: 'assignee_invalid' });
        expect(await deps.db.select().from(tickets)).toEqual([]);
        expect(await deps.db.select().from(ticketAssignees)).toEqual([]);
      });
    },
  );
});

describe('setTicketAssignees', () => {
  test.concurrent(
    'adds several users: primary first, one assignees history row, the projection follows the primary',
    async () => {
      await withAssignees(async ({ deps, actor, ids }) => {
        const ticket = await filed(deps, actor);

        const result = await setTicketAssignees(deps, { key: ticket.key, assignees: ['carol', ids.bob], actor });

        if (result.status !== 'updated') throw new Error(result.status);
        expect(result.ticket.assignee).toEqual({ id: ids.carol, handle: 'carol' });
        expect(result.ticket.assignees.map((assignee) => assignee.handle)).toEqual(['carol', 'bob']);
        expect(result).not.toHaveProperty('githubCopy');
        expect(await history(deps, ticket.id)).toEqual([
          ['created', null, { status: 'backlog', title: 'Export is slow' }],
          ['assignees', [], [ids.carol, ids.bob]],
        ]);
      });
    },
  );

  test.concurrent(
    'the order of the list decides the primary, so the same people in another order is a change that moves the primary',
    async () => {
      await withAssignees(async ({ deps, actor, ids }) => {
        const ticket = await filed(deps, actor);

        const first = await setTicketAssignees(deps, { key: ticket.key, assignees: ['bob', 'alice'], actor });
        const revisionBefore = await assigneesRevision(deps, ticket.id);
        const reordered = await setTicketAssignees(deps, { key: ticket.key, assignees: ['alice', 'bob'], actor });

        expect([first.status, reordered.status]).toEqual(['updated', 'updated']);
        if (first.status !== 'updated' || reordered.status !== 'updated') throw new Error('not updated');
        expect(first.ticket.assignee).toEqual({ id: ids.bob, handle: 'bob' });
        expect(reordered.ticket.assignee).toEqual({ id: ids.alice, handle: 'alice' });
        expect(reordered.ticket.assignees.map((assignee) => assignee.id)).toEqual([ids.alice, ids.bob]);
        const [stored] = await deps.db
          .select({ primary: tickets.assigneeUserId })
          .from(tickets)
          .where(eq(tickets.id, ticket.id));
        expect(stored?.primary).toBe(ids.alice);
        expect(await assigneesRevision(deps, ticket.id)).toBe((revisionBefore ?? 0) + 1);
        expect((await getTicket(deps, ticket.key))?.assignees.map((assignee) => assignee.id)).toEqual([
          ids.alice,
          ids.bob,
        ]);
        expect(await history(deps, ticket.id)).toEqual([
          ['created', null, { status: 'backlog', title: 'Export is slow' }],
          ['assignees', [], [ids.bob, ids.alice]],
          ['assignees', [ids.bob, ids.alice], [ids.alice, ids.bob]],
        ]);
      });
    },
  );

  test.concurrent('the same list in the same order writes nothing', async () => {
    await withAssignees(async ({ deps, actor, ids }) => {
      const ticket = await filed(deps, actor, [ids.bob, ids.carol]);
      const before = await deps.db.select().from(tickets);
      const rowsBefore = await members(deps, ticket.id);

      const result = await setTicketAssignees(deps, { key: ticket.key, assignees: ['bob', 'carol'], actor });

      expect(result.status).toBe('unchanged');
      expect(await deps.db.select().from(tickets)).toEqual(before);
      expect((await history(deps, ticket.id)).map(([field]) => field)).toEqual(['created']);
      expect(await members(deps, ticket.id)).toEqual(rowsBefore);
    });
  });

  test.concurrent(
    'a person named first becomes the primary, and when the primary is removed the first entry of the new list is',
    async () => {
      await withAssignees(async ({ auth, deps, actor, ids }) => {
        const dave = await insertUser(auth, { login: 'dave', role: 'member', verified: true });
        const ticket = await filed(deps, actor, [ids.bob, ids.carol]);
        const primaryOf = async () => (await getTicket(deps, ticket.key))?.assignee?.id;

        const newcomerFirst = await setTicketAssignees(deps, {
          key: ticket.key,
          assignees: ['dave', 'carol', 'bob'],
          actor,
        });
        const primaryDropped = await setTicketAssignees(deps, { key: ticket.key, assignees: ['carol', 'bob'], actor });
        const primaryDroppedAgain = await setTicketAssignees(deps, {
          key: ticket.key,
          assignees: ['bob', 'dave'],
          actor,
        });

        expect([newcomerFirst.status, primaryDropped.status, primaryDroppedAgain.status]).toEqual([
          'updated',
          'updated',
          'updated',
        ]);
        if (
          newcomerFirst.status !== 'updated' ||
          primaryDropped.status !== 'updated' ||
          primaryDroppedAgain.status !== 'updated'
        ) {
          throw new Error('not updated');
        }
        expect(newcomerFirst.ticket.assignee).toEqual({ id: dave, handle: 'dave' });
        expect(newcomerFirst.ticket.assignees.map((assignee) => assignee.handle)).toEqual(['dave', 'carol', 'bob']);
        expect(primaryDropped.ticket.assignee).toEqual({ id: ids.carol, handle: 'carol' });
        expect(primaryDropped.ticket.assignees.map((assignee) => assignee.handle)).toEqual(['carol', 'bob']);
        expect(primaryDroppedAgain.ticket.assignee).toEqual({ id: ids.bob, handle: 'bob' });
        expect(primaryDroppedAgain.ticket.assignees.map((assignee) => assignee.handle)).toEqual(['bob', 'dave']);
        expect(await primaryOf()).toBe(ids.bob);
        const rows = await members(deps, ticket.id);
        expect(rows.filter((row) => row.deletedAt === null).map((row) => row.userId)).toEqual([ids.bob, dave]);
        expect(rows.filter((row) => row.deletedAt !== null).map((row) => row.userId)).toContain(ids.carol);
      });
    },
  );

  test.concurrent(
    'the order of everyone after the primary is kept too, so a reorder behind the primary is a change and a second identical call is not',
    async () => {
      await withAssignees(async ({ deps, actor, ids }) => {
        const ticket = await filed(deps, actor, [ids.bob, ids.carol, ids.alice]);
        const handlesOf = async () => (await getTicket(deps, ticket.key))?.assignees.map((assignee) => assignee.handle);

        const swapped = await setTicketAssignees(deps, {
          key: ticket.key,
          assignees: ['bob', 'alice', 'carol'],
          actor,
        });
        const swappedView = await handlesOf();
        const reversed = await setTicketAssignees(deps, {
          key: ticket.key,
          assignees: ['alice', 'carol', 'bob'],
          actor,
        });
        const reversedView = await handlesOf();
        const repeated = await setTicketAssignees(deps, {
          key: ticket.key,
          assignees: ['alice', 'carol', 'bob'],
          actor,
        });

        expect([swapped.status, reversed.status, repeated.status]).toEqual(['updated', 'updated', 'unchanged']);
        expect(swappedView).toEqual(['bob', 'alice', 'carol']);
        expect(reversedView).toEqual(['alice', 'carol', 'bob']);
        const live = (await members(deps, ticket.id)).filter((row) => row.deletedAt === null);
        expect(new Set(live.map((row) => row.userId))).toEqual(new Set([ids.alice, ids.bob, ids.carol]));
        expect(live).toHaveLength(3);
        expect((await history(deps, ticket.id)).slice(1)).toEqual([
          ['assignees', [ids.bob, ids.carol, ids.alice], [ids.bob, ids.alice, ids.carol]],
          ['assignees', [ids.bob, ids.alice, ids.carol], [ids.alice, ids.carol, ids.bob]],
        ]);
      });
    },
  );

  test.concurrent('soft-deletes a removed member and keeps the rows of the people who stay', async () => {
    await withAssignees(async ({ auth, deps, actor, ids }) => {
      const dave = await insertUser(auth, { login: 'dave', role: 'member', verified: true });
      const ticket = await filed(deps, actor, [ids.bob, ids.carol]);
      const [bobRow] = await members(deps, ticket.id);

      await setTicketAssignees(deps, { key: ticket.key, assignees: ['bob', 'carol', 'dave'], actor });
      const dropped = await setTicketAssignees(deps, { key: ticket.key, assignees: ['bob', 'dave'], actor });

      if (dropped.status !== 'updated') throw new Error(dropped.status);
      expect(dropped.ticket.assignees.map((assignee) => assignee.handle)).toEqual(['bob', 'dave']);
      const rows = await members(deps, ticket.id);
      expect(rows.filter((row) => row.deletedAt === null).map((row) => row.userId)).toEqual([ids.bob, dave]);
      expect(rows.filter((row) => row.deletedAt !== null).map((row) => row.userId)).toEqual([ids.carol]);
      expect(rows[0]).toEqual(bobRow);
    });
  });

  test.concurrent('clears with an empty list and takes a removed user back as a new live row', async () => {
    await withAssignees(async ({ deps, actor, ids }) => {
      const ticket = await filed(deps, actor, [ids.bob]);

      const cleared = await setTicketAssignees(deps, { key: ticket.key, assignees: [], actor });
      const again = await setTicketAssignees(deps, { key: ticket.key, assignees: ['bob'], actor });

      if (cleared.status !== 'updated' || again.status !== 'updated') throw new Error('not updated');
      expect(cleared.ticket.assignee).toBeNull();
      expect(cleared.ticket.assignees).toEqual([]);
      expect(again.ticket.assignee).toEqual({ id: ids.bob, handle: 'bob' });
      expect((await members(deps, ticket.id)).map((row) => row.deletedAt === null)).toEqual([false, true]);
    });
  });

  test.concurrent(
    'refuses an invalid selector with its position and writes nothing; an unknown key is not found',
    async () => {
      await withAssignees(async ({ deps, actor, ids }) => {
        const ticket = await filed(deps, actor, [ids.bob]);
        const before = await deps.db.select().from(tickets);

        const invalid = await setTicketAssignees(deps, { key: ticket.key, assignees: ['carol', 'nobody'], actor });
        const missing = await setTicketAssignees(deps, { key: 'DESK-9999', assignees: ['carol'], actor });

        expect(invalid).toEqual({ status: 'assignee_invalid', problems: [{ reason: 'unknown', index: 1 }] });
        expect(missing).toEqual({ status: 'not_found' });
        expect(await deps.db.select().from(tickets)).toEqual(before);
        expect((await history(deps, ticket.id)).map(([field]) => field)).toEqual(['created']);
      });
    },
  );

  test.concurrent('a disabled assignee keeps the row; naming the ticket again without them drops it', async () => {
    await withAssignees(async ({ deps, actor, ids }) => {
      const ticket = await filed(deps, actor, [ids.bob, ids.carol]);
      await deps.db.update(users).set({ disabled: true }).where(eq(users.id, ids.carol));

      const view = await getTicket(deps, ticket.key);
      const result = await setTicketAssignees(deps, { key: ticket.key, assignees: ['bob'], actor });

      expect(view?.assignees.map((assignee) => assignee.handle)).toEqual(['bob', 'carol']);
      if (result.status !== 'updated') throw new Error(result.status);
      expect(result.ticket.assignees.map((assignee) => assignee.handle)).toEqual(['bob']);
    });
  });
});

describe('the revision of the assignee list', () => {
  test.concurrent(
    'moves with every change to the members or their order, from any path, and stays where it is when nothing changed',
    async () => {
      await withAssignees(async ({ deps, actor, ids }) => {
        const ticket = await filed(deps, actor, [ids.alice]);
        const revision = () => assigneesRevision(deps, ticket.id);
        const seen: (number | undefined)[] = [await revision()];
        const set = async (assignees: string[]) => {
          await setTicketAssignees(deps, { key: ticket.key, assignees, actor });
          seen.push(await revision());
        };

        await set(['alice']);
        await set(['alice', 'bob']);
        await set(['bob', 'alice']);
        await set(['bob']);
        await updateFields(deps, { key: ticket.key, patch: { assigneeUserId: ids.carol }, actor });
        seen.push(await revision());
        await set([]);

        expect(seen).toEqual([1, 1, 2, 3, 4, 5, 6]);
      });
    },
  );
});

describe('the singular assignee through updateFields', () => {
  test.concurrent(
    'on a ticket with nobody it sets one member, with the legacy history row and no assignees row',
    async () => {
      await withAssignees(async ({ deps, actor, ids }) => {
        const ticket = await filed(deps, actor);

        const result = await updateFields(deps, { key: ticket.key, patch: { assigneeUserId: ids.bob }, actor });

        if (result.status !== 'updated') throw new Error(result.status);
        expect(result.changed).toEqual(['assigneeUserId']);
        expect(result.ticket.assignees.map((assignee) => assignee.id)).toEqual([ids.bob]);
        expect(await history(deps, ticket.id)).toEqual([
          ['created', null, { status: 'backlog', title: 'Export is slow' }],
          ['assigneeUserId', null, ids.bob],
        ]);
      });
    },
  );

  test.concurrent('on a ticket with one assignee it replaces them, and null clears', async () => {
    await withAssignees(async ({ deps, actor, ids }) => {
      const ticket = await filed(deps, actor, [ids.bob]);

      const replaced = await updateFields(deps, { key: ticket.key, patch: { assigneeUserId: ids.carol }, actor });
      const cleared = await updateFields(deps, { key: ticket.key, patch: { assigneeUserId: null }, actor });

      if (replaced.status !== 'updated' || cleared.status !== 'updated') throw new Error('not updated');
      expect(replaced.ticket.assignees.map((assignee) => assignee.id)).toEqual([ids.carol]);
      expect(cleared.ticket.assignees).toEqual([]);
      expect(cleared.ticket.assignee).toBeNull();
      expect((await members(deps, ticket.id)).map((row) => [row.userId, row.deletedAt === null])).toEqual([
        [ids.bob, false],
        [ids.carol, false],
      ]);
    });
  });

  test.concurrent(
    'on a ticket with several assignees the current primary is unchanged, and any other change is a conflict that writes nothing',
    async () => {
      await withAssignees(async ({ deps, actor, ids }) => {
        const ticket = await filed(deps, actor, [ids.bob, ids.carol]);

        const same = await updateFields(deps, {
          key: ticket.key,
          patch: { assigneeUserId: ids.bob, priority: 'P2' },
          actor,
        });
        const other = await updateFields(deps, {
          key: ticket.key,
          patch: { assigneeUserId: ids.alice, priority: 'P1' },
          actor,
        });
        const clear = await updateFields(deps, { key: ticket.key, patch: { assigneeUserId: null }, actor });

        if (same.status !== 'updated') throw new Error(same.status);
        expect(same.changed).toEqual(['priority']);
        expect(same.ticket.assignees.map((assignee) => assignee.id)).toEqual([ids.bob, ids.carol]);
        expect(other).toEqual({ status: 'assignee_conflict' });
        expect(clear).toEqual({ status: 'assignee_conflict' });
        const stored = await getTicket(deps, ticket.key);
        expect(stored?.priority).toBe('P2');
        expect(stored?.assignees.map((assignee) => assignee.id)).toEqual([ids.bob, ids.carol]);
        expect((await history(deps, ticket.id)).map(([field]) => field)).toEqual(['created', 'priority']);
      });
    },
  );
});

describe('listing by assignee', () => {
  test.concurrent(
    'a user matches every ticket they are one of the assignees of, and none matches only unassigned tickets',
    async () => {
      await withAssignees(async ({ deps, actor, ids }) => {
        const both = await filed(deps, actor, [ids.bob, ids.carol]);
        const bobOnly = await filed(deps, actor, [ids.bob]);
        const nobody = await filed(deps, actor);
        const keys = async (query: Partial<TicketListQuery>) =>
          (await listTickets(deps, { ...LIST, ...query })).tickets.map((ticket) => ticket.key);

        expect(await keys({ assigneeUserId: ids.carol })).toEqual([both.key]);
        expect(await keys({ assigneeUserId: ids.bob })).toEqual([both.key, bobOnly.key]);
        expect(await keys({ assigneeUserId: null })).toEqual([nobody.key]);
        await setTicketAssignees(deps, { key: both.key, assignees: [], actor });
        expect(await keys({ assigneeUserId: null })).toEqual([both.key, nobody.key]);
        const listed = (await listTickets(deps, { ...LIST, assigneeUserId: ids.bob })).tickets;
        expect(listed.map((ticket) => ticket.assignees.map((assignee) => assignee.handle))).toEqual([['bob']]);
      });
    },
  );
});
