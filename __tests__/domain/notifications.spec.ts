import { AGENT_ACTOR } from '@desk/agent/run.ts';
import { notifications } from '@desk/database/schemas/notifications.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { loadNotificationPage, readAllNotifications } from '@desk/domain/notifications.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { closeOnTrackingInputsChanged } from '@desk/domain/release-tracking-close.ts';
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
  getTicket,
  moveTicket,
  setTicketAssignees,
  updateFields,
} from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

type Person = 'alice' | 'ben' | 'cara' | 'dana';

type Harness = {
  deps: TicketDeps;
  id: Record<Person, string>;
  as: Record<Person, TicketActor>;
  clock: MutableClock;
};

const TITLE = 'Queue stalls after a restart';

async function withPeople(run: (harness: Harness) => Promise<void>, stopped = false): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const events = createTicketEvents({ onListenerError: () => undefined });
    const clock = mutableClock(auth.clock, auth.clock.now());
    const deps: TicketDeps = {
      db: auth.db,
      clock: stopped ? clock : auth.clock,
      ids: auth.ids,
      events,
      access: SYSTEM_ACCESS,
    };
    const id = {
      alice: await insertUser(auth, { login: 'alice', role: 'admin' }),
      ben: await insertUser(auth, { login: 'ben', role: 'member' }),
      cara: await insertUser(auth, { login: 'cara', role: 'member' }),
      dana: await insertUser(auth, { login: 'dana', role: 'member' }),
    };
    await auth.db.update(users).set({ displayName: 'Cara Miller' }).where(eq(users.id, id.cara));
    const actor = (userId: string): TicketActor => ({ kind: 'user', userId, via: 'ui', canForce: false });
    const as = { alice: actor(id.alice), ben: actor(id.ben), cara: actor(id.cara), dana: actor(id.dana) };
    await run({ deps, id, as, clock });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function fileTicket(deps: TicketDeps, actor: TicketActor, assigneeUserIds: readonly string[] = []) {
  const result = await createTicket(deps, { source: 'desk', fields: { title: TITLE }, assigneeUserIds, actor });
  if (result.status !== 'created') throw new Error(`createTicket: ${result.status}`);
  return result.ticket;
}

async function comment(deps: TicketDeps, key: string, actor: TicketActor, body: string): Promise<void> {
  const result = await addComment(deps, { key, body, kind: 'comment', actor });
  if (result.status !== 'created') throw new Error(`addComment: ${result.status}`);
}

async function move(deps: TicketDeps, key: string, actor: TicketActor, to: string, note: string | null = null) {
  const result = await moveTicket(deps, { key, to, force: false, comment: note, actor });
  if (result.status !== 'moved' && result.status !== 'unchanged') throw new Error(`moveTicket: ${result.status}`);
  return result.status;
}

async function assign(deps: TicketDeps, key: string, actor: TicketActor, assignees: readonly string[]) {
  return (await setTicketAssignees(deps, { key, assignees, actor })).status;
}

async function unread(deps: TicketDeps, userId: string) {
  const page = await loadNotificationPage(deps, { userId, after: null });
  return page.notifications.map((item) => ({ kind: item.kind, from: item.actorName, status: item.statusName }));
}

async function readEverything({ deps, id }: Harness): Promise<void> {
  for (const userId of Object.values(id)) await readAllNotifications(deps, { userId });
}

async function storedCount(deps: TicketDeps): Promise<number> {
  return (await deps.db.select({ id: notifications.id }).from(notifications)).length;
}

describe('who a ticket change tells', () => {
  test.concurrent('a notice names the ticket as its page does, also by the message of its error', async () => {
    await withPeople(async ({ deps, id, as }) => {
      const made = await createTicket(deps, {
        source: 'error',
        fields: {
          title: 'cart.read: CART_FAILED',
          evidence: {
            excerpt: 'The basket could not be read',
            errorCode: 'CART_FAILED',
            exceptionType: null,
            traceIds: [],
          },
        },
        actor: SYSTEM_JOB_ACTOR,
      });
      if (made.status !== 'created') throw new Error(`createTicket: ${made.status}`);
      await assign(deps, made.ticket.key, as.alice, [id.ben]);

      const page = await loadNotificationPage(deps, { userId: id.ben, after: null });

      expect(page.notifications).toEqual([
        expect.objectContaining({ ticketTitle: 'cart.read: CART_FAILED', headline: 'The basket could not be read' }),
      ]);
    });
  });

  test.concurrent('a person added as assignee gets one unread item naming the ticket and who added them', async () => {
    await withPeople(async (harness) => {
      const { deps, id, as } = harness;
      const ticket = await fileTicket(deps, as.alice, [id.ben]);
      const atFiling = await unread(deps, id.ben);
      const filer = await unread(deps, id.alice);
      await readEverything(harness);

      await assign(deps, ticket.key, as.cara, [id.ben, id.dana]);
      const added = await loadNotificationPage(deps, { userId: id.dana, after: null });

      expect(atFiling).toEqual([{ kind: 'assigned', from: 'alice', status: null }]);
      expect(filer).toEqual([]);
      expect(added).toEqual({
        notifications: [
          {
            id: expect.any(String),
            kind: 'assigned',
            ticketKey: ticket.key,
            ticketTitle: TITLE,
            headline: TITLE,
            actorName: 'Cara Miller',
            byYou: false,
            statusName: null,
            environmentName: null,
            via: 'ui',
            createdAt: expect.any(String),
          },
        ],
        unreadCount: 1,
        nextCursor: null,
      });
      expect(await unread(deps, id.ben)).toEqual([]);
      expect(await unread(deps, id.alice)).toEqual([]);
      expect(await unread(deps, id.cara)).toEqual([]);
    });
  });

  test.concurrent('a comment tells the assignees and the filer, and no item holds its text', async () => {
    await withPeople(async (harness) => {
      const { deps, id, as } = harness;
      const ticket = await fileTicket(deps, as.alice, [id.ben]);
      await readEverything(harness);

      await comment(deps, ticket.key, as.cara, 'Marmalade sentinel in the comment body');

      const told = [{ kind: 'commented', from: 'Cara Miller', status: null }];
      expect(await unread(deps, id.alice)).toEqual(told);
      expect(await unread(deps, id.ben)).toEqual(told);
      expect(await unread(deps, id.cara)).toEqual([]);
      expect(await unread(deps, id.dana)).toEqual([]);
      expect(JSON.stringify(await deps.db.select().from(notifications))).not.toContain('Marmalade');
    });
  });

  test.concurrent('a status move tells the assignees and the filer the name of the new status', async () => {
    await withPeople(async (harness) => {
      const { deps, id, as } = harness;
      const ticket = await fileTicket(deps, as.alice, [id.ben]);
      await readEverything(harness);

      await move(deps, ticket.key, as.cara, 'ready');

      const told = [{ kind: 'moved', from: 'Cara Miller', status: 'To do' }];
      expect(await unread(deps, id.alice)).toEqual(told);
      expect(await unread(deps, id.ben)).toEqual(told);
      expect(await unread(deps, id.cara)).toEqual([]);
    });
  });

  test.concurrent(
    'a move with a note is a comment and a move, and a note that moves nothing is a comment',
    async () => {
      await withPeople(async (harness) => {
        const { deps, id, as } = harness;
        const ticket = await fileTicket(deps, as.alice, [id.ben]);
        await readEverything(harness);

        await move(deps, ticket.key, as.cara, 'ready', 'Picked for this week');
        const withNote = (await unread(deps, id.ben)).map((item) => item.kind).sort();
        await readEverything(harness);
        const noted = await move(deps, ticket.key, as.cara, 'ready', 'Still on it');
        const noteOnly = (await unread(deps, id.ben)).map((item) => item.kind);
        await readEverything(harness);
        await move(deps, ticket.key, as.cara, 'ready');

        expect(withNote).toEqual(['commented', 'moved']);
        expect(noted).toBe('unchanged');
        expect(noteOnly).toEqual(['commented']);
        expect(await unread(deps, id.ben)).toEqual([]);
      });
    },
  );

  test.concurrent('a person hears nothing about their own comment, move or assignment', async () => {
    await withPeople(async (harness) => {
      const { deps, id, as } = harness;
      const ticket = await fileTicket(deps, as.alice, [id.ben]);
      await readEverything(harness);

      await comment(deps, ticket.key, as.ben, 'On it');
      await move(deps, ticket.key, as.ben, 'ready');
      const own = await unread(deps, id.ben);
      const filer = (await unread(deps, id.alice)).map((item) => item.kind).sort();
      await assign(deps, ticket.key, as.cara, [id.ben, id.cara, id.dana]);

      expect(own).toEqual([]);
      expect(filer).toEqual(['commented', 'moved']);
      expect(await unread(deps, id.cara)).toEqual([]);
      expect(await unread(deps, id.dana)).toEqual([{ kind: 'assigned', from: 'Cara Miller', status: null }]);
    });
  });

  test.concurrent('a filer who is also an assignee hears about one change once', async () => {
    await withPeople(async (harness) => {
      const { deps, id, as } = harness;
      const ticket = await fileTicket(deps, as.alice, [id.alice, id.ben]);
      await readEverything(harness);

      await comment(deps, ticket.key, as.cara, 'One change');

      expect(await unread(deps, id.alice)).toHaveLength(1);
      expect(await unread(deps, id.ben)).toHaveLength(1);
    });
  });

  test.concurrent('reordering, removing, repeating or refusing an assignment tells nobody', async () => {
    await withPeople(async (harness) => {
      const { deps, id, as } = harness;
      const ticket = await fileTicket(deps, as.alice, [id.ben, id.dana]);
      await readEverything(harness);
      const before = await storedCount(deps);

      const outcomes = [
        await assign(deps, ticket.key, as.cara, [id.dana, id.ben]),
        await assign(deps, ticket.key, as.cara, [id.dana]),
        await assign(deps, ticket.key, as.cara, [id.dana]),
        await assign(deps, ticket.key, as.cara, [id.dana, 'nobody-at-all']),
      ];

      expect(outcomes).toEqual(['updated', 'updated', 'unchanged', 'assignee_invalid']);
      expect(await storedCount(deps)).toBe(before);
    });
  });

  test.concurrent('the single assignee field of an edit tells only a newly named person', async () => {
    await withPeople(async (harness) => {
      const { deps, id, as } = harness;
      const ticket = await fileTicket(deps, as.alice);

      await updateFields(deps, { key: ticket.key, patch: { assigneeUserId: id.dana }, actor: as.cara });
      const named = await unread(deps, id.dana);
      await readEverything(harness);
      await updateFields(deps, { key: ticket.key, patch: { assigneeUserId: id.dana }, actor: as.cara });

      expect(named).toEqual([{ kind: 'assigned', from: 'Cara Miller', status: null }]);
      expect(await unread(deps, id.dana)).toEqual([]);
    });
  });

  test.concurrent('an assignee recorded without a membership row still hears about a comment', async () => {
    await withPeople(async ({ deps, id, as }) => {
      const ticket = await fileTicket(deps, as.alice);
      await deps.db.update(tickets).set({ assigneeUserId: id.dana }).where(eq(tickets.id, ticket.id));

      await comment(deps, ticket.key, as.cara, 'Older row');

      expect(await unread(deps, id.dana)).toEqual([{ kind: 'commented', from: 'Cara Miller', status: null }]);
    });
  });

  test.concurrent('a person whose account is switched off gets nothing new', async () => {
    await withPeople(async (harness) => {
      const { deps, id, as } = harness;
      const ticket = await fileTicket(deps, as.alice, [id.ben]);
      await readEverything(harness);
      await deps.db.update(users).set({ disabled: true }).where(eq(users.id, id.ben));

      await comment(deps, ticket.key, as.cara, 'After the switch off');

      expect(await unread(deps, id.ben)).toEqual([]);
      expect(await unread(deps, id.alice)).toHaveLength(1);
    });
  });
});

describe('changes the desk makes by itself', () => {
  test.concurrent('system, mirror and triage agent actors tell nobody, even about assignments', async () => {
    await withPeople(async (harness) => {
      const { deps, id, as } = harness;
      const ticket = await fileTicket(deps, as.alice, [id.ben]);
      await readEverything(harness);
      const before = await storedCount(deps);

      await move(deps, ticket.key, SYSTEM_JOB_ACTOR, 'ready', 'Moved by a job');
      await comment(deps, ticket.key, GITHUB_MIRROR_ACTOR, 'Mirrored from the issue');
      await comment(deps, ticket.key, AGENT_ACTOR, 'Triage note');
      const patched = await updateFields(deps, {
        key: ticket.key,
        patch: { assigneeUserId: id.cara },
        actor: GITHUB_MIRROR_ACTOR,
      });
      const assigned = await assign(deps, ticket.key, SYSTEM_JOB_ACTOR, [id.cara, id.dana]);
      await fileTicket(deps, AGENT_ACTOR, [id.ben]);
      const changed = await getTicket(deps, ticket.key);

      expect([patched.status, assigned]).toEqual(['updated', 'updated']);
      expect(changed?.status.key).toBe('ready');
      expect(changed?.comments).toHaveLength(3);
      expect(changed?.assignees.map((assignee) => assignee.id)).toEqual([id.cara, id.dana]);
      expect(await storedCount(deps)).toBe(before);
    });
  });

  test.concurrent('a ticket the desk filed has no filer to tell', async () => {
    await withPeople(async (harness) => {
      const { deps, id, as } = harness;
      const ticket = await fileTicket(deps, SYSTEM_JOB_ACTOR, [id.ben]);

      await comment(deps, ticket.key, as.cara, 'Looking');

      expect(await unread(deps, id.ben)).toEqual([{ kind: 'commented', from: 'Cara Miller', status: null }]);
      expect(await storedCount(deps)).toBe(1);
    });
  });

  test.concurrent(
    'closing a ticket that left release tracking tells nobody, though a person asked for it',
    async () => {
      await withPeople(async (harness) => {
        const { deps, id, as } = harness;
        deps.events.onTrackingInputsChanged(closeOnTrackingInputsChanged(deps));
        const ticket = await fileTicket(deps, as.alice, [id.ben]);
        await moveTicket(deps, {
          key: ticket.key,
          to: 'fix-merged',
          force: true,
          comment: null,
          actor: SYSTEM_JOB_ACTOR,
        });
        await readEverything(harness);
        const before = await storedCount(deps);

        await updateFields(deps, { key: ticket.key, patch: { releaseTracking: 'untracked' }, actor: as.cara });
        const closed = await getTicket(deps, ticket.key);

        expect(closed?.status.key).toBe('closed');
        expect(await storedCount(deps)).toBe(before);
      });
    },
  );
});

describe('a notification is part of the change that caused it', () => {
  test.concurrent('rolling the change back leaves no item behind', async () => {
    await withPeople(async (harness) => {
      const { deps, id, as } = harness;
      const ticket = await fileTicket(deps, as.alice, [id.ben]);
      await readEverything(harness);

      await expect(
        deps.db.transaction(async (tx) => {
          await comment({ ...deps, db: tx }, ticket.key, as.cara, 'Never committed');
          throw new Error('caller rolls back');
        }),
      ).rejects.toThrow('caller rolls back');

      expect(await unread(deps, id.ben)).toEqual([]);
    });
  });

  test.concurrent('a change whose item cannot be stored is not made', async () => {
    await withPeople(async ({ deps, id, as }) => {
      const ticket = await fileTicket(deps, as.alice, [id.ben]);
      await deps.db.execute(sql`alter table notifications rename to notifications_gone`);

      await expect(comment(deps, ticket.key, as.cara, 'Lost')).rejects.toThrow();
      await expect(move(deps, ticket.key, as.cara, 'ready')).rejects.toThrow();
      const after = await getTicket(deps, ticket.key);

      expect(after?.status.key).toBe('backlog');
      expect(after?.comments).toEqual([]);
    });
  });
});

describe('a move that is taken back within 10 seconds', () => {
  const movedTo = (status: string) => ({ kind: 'moved', from: 'alice', status });

  async function watched(harness: Harness) {
    const ticket = await fileTicket(harness.deps, harness.as.alice, [harness.id.ben]);
    await readEverything(harness);
    return ticket.key;
  }

  async function held(deps: TicketDeps, userId: string) {
    const page = await loadNotificationPage(deps, { userId, after: null, read: true });
    return page.notifications.filter((item) => item.kind === 'moved').map((item) => item.statusName);
  }

  test.concurrent('tells nobody, and takes back what was not read yet', async () => {
    await withPeople(async (harness) => {
      const { deps, id, as, clock } = harness;
      const key = await watched(harness);

      await move(deps, key, as.alice, 'ready');
      const told = await unread(deps, id.ben);
      clock.advance(10_000);
      await move(deps, key, as.alice, 'backlog');

      expect(told).toEqual([movedTo('To do')]);
      expect(await unread(deps, id.ben)).toEqual([]);
      expect(await held(deps, id.ben)).toEqual([]);
    }, true);
  });

  test.concurrent('tells whoever read the first notice that the ticket is back', async () => {
    await withPeople(async (harness) => {
      const { deps, id, as, clock } = harness;
      const key = await watched(harness);

      await move(deps, key, as.alice, 'ready');
      await readEverything(harness);
      clock.advance(3_000);
      await move(deps, key, as.alice, 'backlog');

      expect(await unread(deps, id.ben)).toEqual([movedTo('Backlog')]);
      expect(await held(deps, id.ben)).toEqual(['To do']);
    }, true);
  });

  test.concurrent('is a second move after 10 seconds, and both are told', async () => {
    await withPeople(async (harness) => {
      const { deps, id, as, clock } = harness;
      const key = await watched(harness);

      await move(deps, key, as.alice, 'ready');
      clock.advance(10_001);
      await move(deps, key, as.alice, 'backlog');

      expect(await unread(deps, id.ben)).toEqual([movedTo('Backlog'), movedTo('To do')]);
    }, true);
  });

  test.concurrent('tells again when the same move is made once more', async () => {
    await withPeople(async (harness) => {
      const { deps, id, as, clock } = harness;
      const key = await watched(harness);

      for (const to of ['ready', 'backlog', 'ready']) {
        await move(deps, key, as.alice, to);
        clock.advance(2_000);
      }

      expect(await unread(deps, id.ben)).toEqual([movedTo('To do')]);
    }, true);
  });

  test.concurrent('is only a move of the same person, straight back', async () => {
    await withPeople(async (harness) => {
      const { deps, id, as, clock } = harness;
      const key = await watched(harness);

      await move(deps, key, as.alice, 'ready');
      clock.advance(1_000);
      await move(deps, key, as.cara, 'backlog');
      const byAnother = await unread(deps, id.ben);
      await readEverything(harness);
      clock.advance(1_000);
      await move(deps, key, as.alice, 'ready');
      clock.advance(1_000);
      await move(deps, key, as.alice, 'in-progress');

      expect(byAnother).toEqual([{ kind: 'moved', from: 'Cara Miller', status: 'Backlog' }, movedTo('To do')]);
      expect(await unread(deps, id.ben)).toEqual([movedTo('In progress'), movedTo('To do')]);
    }, true);
  });

  test.concurrent('still tells the comment that goes with it', async () => {
    await withPeople(async (harness) => {
      const { deps, id, as, clock } = harness;
      const key = await watched(harness);

      await move(deps, key, as.alice, 'ready');
      clock.advance(1_000);
      await move(deps, key, as.alice, 'backlog', 'Not yet');

      expect(await unread(deps, id.ben)).toEqual([{ kind: 'commented', from: 'alice', status: null }]);
    }, true);
  });
});
