import { notifications } from '@desk/database/schemas/notifications.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { users } from '@desk/database/schemas/users.ts';
import { loadNotificationPage, NOTIFICATION_PAGE_SIZE, readAllNotifications } from '@desk/domain/notifications.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { loadQuestionFacts, loadQuestionQueue, loadTicketQuestions } from '@desk/domain/questions.ts';
import { recordDeployment } from '@desk/domain/release-rollout.ts';
import { closeUntrackedTicket } from '@desk/domain/release-tracking-close.ts';
import { addAttachment } from '@desk/domain/ticket-attachments.ts';
import { SYSTEM_JOB_ACTOR, type TicketActor } from '@desk/domain/ticket-context.ts';
import { addComment, askPerson, moveTicket, setTicketAssignees } from '@desk/domain/tickets.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope } from '@pumped-fn/lite';
import { createFakeAttachmentStore } from '@tests/fixtures/fake-attachment-store.ts';
import { RELEASE_START, type ReleaseHarness, type SeededTicket, withRelease } from '@tests/fixtures/release-harness.ts';
import { insertUser } from '@tests/foundation.ts';
import { eq, sql } from 'drizzle-orm';
import { describe, test } from 'vitest';

type Person = 'alice' | 'bob' | 'cara' | 'dana';

type Desk = {
  h: ReleaseHarness;
  id: Record<Person, string>;
  by(person: Person, via?: TicketActor['via']): TicketActor;
  ticket(assignees: readonly Person[]): Promise<SeededTicket>;
  ask(key: string, asker: Person, person: Person, question?: string): Promise<string>;
  comment(key: string, person: Person, answers?: string, via?: TicketActor['via']): Promise<void>;
  told(person: Person, read?: boolean): Promise<{ kind: string; from: string | null; environment: string | null }[]>;
  forget(): Promise<void>;
};

async function withDesk(run: (desk: Desk) => Promise<void>): Promise<void> {
  await withRelease(async (h) => {
    const id = {
      alice: await insertUser(h.auth, { login: 'alice', role: 'admin' }),
      bob: await insertUser(h.auth, { login: 'bob', role: 'member' }),
      cara: await insertUser(h.auth, { login: 'cara', role: 'member' }),
      dana: await insertUser(h.auth, { login: 'dana', role: 'member' }),
    };
    const by: Desk['by'] = (person, via = 'ui') => ({ kind: 'user', userId: id[person], via, canForce: true });
    const reads = { db: h.db, clock: h.clock, access: SYSTEM_ACCESS };
    await run({
      h,
      id,
      by,
      ticket: async (assignees) => {
        const seeded = await h.ticket({ status: 'backlog' });
        const result = await setTicketAssignees(h.ticketDeps, {
          key: seeded.key,
          assignees: assignees.map((person) => id[person]),
          actor: by('dana'),
        });
        if (result.status !== 'updated' && result.status !== 'unchanged') throw new Error(result.status);
        return seeded;
      },
      ask: async (key, asker, person, question = 'May I?') => {
        const result = await askPerson(
          { ...h.ticketDeps, accessOf: async () => SYSTEM_ACCESS },
          { key, question, person: id[person], actor: by(asker, 'mcp') },
        );
        if (result.status !== 'asked') throw new Error(result.status);
        return result.id;
      },
      comment: async (key, person, answers, via = 'ui') => {
        const result = await addComment(h.ticketDeps, {
          key,
          body: 'Marmalade sentinel in the body',
          kind: 'comment',
          answers,
          actor: by(person, via),
        });
        if (result.status !== 'created') throw new Error(result.status);
      },
      told: async (person, read = false) => {
        const page = await loadNotificationPage(reads, { userId: id[person], after: null, read });
        return page.notifications.map((item) => ({
          kind: item.kind,
          from: item.actorName,
          environment: item.environmentName,
        }));
      },
      forget: async () => {
        for (const userId of Object.values(id)) await readAllNotifications(reads, { userId });
      },
    });
  });
}

const kinds = (items: readonly { kind: string }[]) => items.map((item) => item.kind);

describe('who a question and its answer tell', () => {
  test.concurrent('the person asked hears asked once, and the others involved of a comment', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { key } = await desk.ticket(['bob', 'cara']);
      await desk.forget();

      await desk.ask(key, 'alice', 'bob');

      expect(kinds(await desk.told('bob'))).toEqual(['asked']);
      expect(kinds(await desk.told('cara'))).toEqual(['commented']);
      expect(await desk.told('alice')).toEqual([]);
    });
  });

  test.concurrent('the person whose own client asks hears it too', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { key } = await desk.ticket(['alice']);
      await desk.forget();

      await desk.ask(key, 'alice', 'alice');

      expect(await desk.told('alice')).toEqual([{ kind: 'asked', from: 'alice', environment: null }]);
    });
  });

  test.concurrent('an answer of somebody else tells the asker once, not also of a comment', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { key } = await desk.ticket(['alice', 'cara']);
      const question = await desk.ask(key, 'alice', 'bob');
      await desk.forget();

      await desk.comment(key, 'bob', question);

      expect(kinds(await desk.told('alice'))).toEqual(['answered']);
      expect(kinds(await desk.told('cara'))).toEqual(['commented']);
      expect(await desk.told('bob')).toEqual([]);

      await desk.forget();
      await desk.comment(key, 'bob', question);

      expect(kinds(await desk.told('alice'))).toEqual(['commented']);
    });
  });

  test.concurrent('an answer of the asker tells nobody answered', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { key } = await desk.ticket(['bob']);
      const question = await desk.ask(key, 'alice', 'bob');
      await desk.forget();

      await desk.comment(key, 'alice', question, 'mcp');

      expect(await desk.told('alice')).toEqual([]);
      expect(kinds(await desk.told('bob'))).toEqual(['commented']);
    });
  });

  test.concurrent('only the first of 2 answers is told as answered', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { key } = await desk.ticket([]);
      const question = await desk.ask(key, 'alice', 'bob');
      await desk.forget();

      await desk.comment(key, 'cara', question);
      await desk.comment(key, 'dana', question);

      expect(kinds(await desk.told('alice'))).toEqual(['answered']);
      expect(await desk.told('bob')).toEqual([]);
    });
  });
});

describe('the questions of a person and of a ticket', () => {
  test.concurrent('a row shows the oldest open one for its reader, else the oldest open one', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { id: ticketId, key } = await desk.ticket([]);
      const forBob = await desk.ask(key, 'alice', 'bob', 'For Bob?');
      desk.h.clock.advance(1_000);
      const forAlice = await desk.ask(key, 'alice', 'alice', 'For Alice?');
      const shownTo = async (person: Person) => {
        const facts = await loadQuestionFacts(
          { db: desk.h.db, clock: desk.h.clock, access: SYSTEM_ACCESS },
          [ticketId],
          desk.id[person],
        );
        return [facts.get(ticketId)?.question?.id, facts.get(ticketId)?.openQuestions];
      };

      expect([await shownTo('alice'), await shownTo('bob'), await shownTo('cara')]).toEqual([
        [forAlice, 2],
        [forBob, 2],
        [forBob, 2],
      ]);
    });
  });

  test.concurrent('a row counts a question for nobody as the own one of whoever has the ticket', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { id: ticketId, key } = await desk.ticket(['cara']);
      const forBob = await desk.ask(key, 'alice', 'bob', 'For Bob?');
      desk.h.clock.advance(1_000);
      const forNobody = await desk.ask(key, 'dana', 'dana', 'For Dana, who leaves?');
      await desk.h.db.update(users).set({ disabled: true }).where(eq(users.id, desk.id.dana));
      const shownTo = async (person: Person) => {
        const facts = await loadQuestionFacts(
          { db: desk.h.db, clock: desk.h.clock, access: SYSTEM_ACCESS },
          [ticketId],
          desk.id[person],
        );
        return [facts.get(ticketId)?.question?.id, facts.get(ticketId)?.question?.for?.userId ?? null];
      };

      expect([await shownTo('cara'), await shownTo('alice'), await shownTo('bob')]).toEqual([
        [forNobody, null],
        [forBob, desk.id.bob],
        [forBob, desk.id.bob],
      ]);
    });
  });

  test.concurrent('a question that names nobody asks whose client asked it', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { id: ticketId, key } = await desk.ticket([]);
      await desk.h.db.insert(ticketComments).values({
        id: desk.h.auth.ids.generate(),
        ticketId,
        authorKind: 'user',
        authorUserId: desk.id.alice,
        body: 'May I?',
        kind: 'question',
        createdAt: desk.h.clock.nowDate(),
        createdBy: desk.id.alice,
      });
      const reads = { db: desk.h.db, clock: desk.h.clock, access: SYSTEM_ACCESS };

      const ticket = await loadTicketQuestions(reads, ticketId);
      const queue = await loadQuestionQueue(reads, { userId: desk.id.alice, limit: 25 });

      expect(ticket.open.map((question) => question.for?.userId)).toEqual([desk.id.alice]);
      expect(queue.forYou.questions.map((question) => question.key)).toEqual([key]);
    });
  });

  test.concurrent('a ticket lists the 5 answered last, the newest answer first', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { id: ticketId, key } = await desk.ticket([]);
      const asked: string[] = [];
      for (let index = 0; index < 6; index += 1) {
        desk.h.clock.advance(1_000);
        asked.push(await desk.ask(key, 'alice', 'alice', `Question ${index}?`));
        desk.h.clock.advance(1_000);
        await desk.comment(key, 'bob', asked[index]);
      }
      desk.h.clock.advance(1_000);
      await desk.comment(key, 'cara', asked[0]);

      const questions = await loadTicketQuestions(
        { db: desk.h.db, clock: desk.h.clock, access: SYSTEM_ACCESS },
        ticketId,
      );

      expect(questions.open).toEqual([]);
      expect(questions.answered.map((question) => question.id)).toEqual(asked.slice(1).reverse());
    });
  });

  test.concurrent('the queue holds what waits for them, and their answers of 14 days', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { key } = await desk.ticket([]);
      const other = await desk.ticket([]);
      const old = await desk.ask(key, 'alice', 'bob', 'Old?');
      await desk.comment(key, 'bob', old);
      desk.h.clock.advance(14 * 24 * 3_600_000 + 1_000);
      const recent = await desk.ask(key, 'alice', 'bob', 'Recent?');
      await desk.comment(key, 'bob', recent);
      const done = await desk.ask(other.key, 'alice', 'bob', 'On a ticket that closes?');
      await desk.comment(other.key, 'bob', done);
      await moveTicket(desk.h.ticketDeps, {
        key: other.key,
        to: 'closed',
        force: true,
        comment: null,
        actor: desk.by('alice'),
      });
      desk.h.clock.advance(1_000);
      const first = await desk.ask(key, 'bob', 'alice', 'First?');
      desk.h.clock.advance(1_000);
      await desk.ask(key, 'bob', 'alice', 'Second?');
      const queueOf = (person: Person, limit = 25) =>
        loadQuestionQueue(
          { db: desk.h.db, clock: desk.h.clock, access: SYSTEM_ACCESS },
          { userId: desk.id[person], limit },
        );

      const alice = await queueOf('alice', 1);

      expect([alice.forYou.total, alice.forYou.questions.map((question) => question.id)]).toEqual([2, [first]]);
      expect([alice.answered.total, alice.answered.questions.map((question) => question.id)]).toEqual([1, [recent]]);
      expect((await queueOf('bob')).forYou.total).toBe(0);
    });
  });
});

describe('a file somebody added', () => {
  test.concurrent('is a notice for the others involved, like a comment', async ({ expect }) => {
    await withDesk(async (desk) => {
      const scope = createScope();
      try {
        const { key } = await desk.ticket(['bob', 'cara']);
        await desk.forget();
        const added = await addAttachment(
          {
            db: desk.h.db,
            clock: desk.h.clock,
            ids: desk.h.auth.ids,
            store: createFakeAttachmentStore(),
            limits: { maxBytes: 1_048_576, perTicket: 5 },
            redact: await scope.resolve(redactUtility),
            access: SYSTEM_ACCESS,
          },
          {
            key,
            fileName: 'log.md',
            contentType: 'text/markdown',
            bytes: new TextEncoder().encode('# log'),
            confirmNoPersonalData: true,
            actor: desk.by('cara'),
          },
        );

        expect(added.status).toBe('created');
        expect(await desk.told('bob')).toEqual([{ kind: 'attached', from: 'cara', environment: null }]);
        expect(await desk.told('cara')).toEqual([]);
      } finally {
        await scope.dispose();
      }
    });
  });
});

describe('what the desk itself tells', () => {
  test.concurrent('the assignees hear that an error came back and the desk opened it again', async ({ expect }) => {
    await withDesk(async (desk) => {
      await desk.h.addErrorSource('dev');
      const key = await desk.h.occurrence('dev', RELEASE_START.toString(), 'first');
      await setTicketAssignees(desk.h.ticketDeps, { key, assignees: [desk.id.bob], actor: desk.by('dana') });
      const closed = await moveTicket(desk.h.ticketDeps, {
        key,
        to: 'closed',
        force: true,
        comment: null,
        actor: desk.by('alice'),
      });
      expect(closed.status).toBe('moved');
      await desk.forget();
      desk.h.clock.advance(60_000);

      await desk.h.occurrence('dev', desk.h.clock.nowIso(), 'again');

      expect(await desk.h.statusOf(key)).toBe('backlog');
      expect(await desk.told('bob')).toEqual([{ kind: 'reopened', from: null, environment: null }]);
      expect(await desk.told('alice')).toEqual([]);
      expect(await desk.told('dana')).toEqual([]);
    });
  });

  test.concurrent('the assignees hear that the desk closed it once the fix is live', async ({ expect }) => {
    await withDesk(async (desk) => {
      await desk.h.configure();
      const ticket = await desk.h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 101 }] });
      await setTicketAssignees(desk.h.ticketDeps, {
        key: ticket.key,
        assignees: [desk.id.bob, desk.id.cara],
        actor: desk.by('dana'),
      });
      await desk.forget();
      const deploy = (environment: string) =>
        recordDeployment(
          { db: desk.h.db, clock: desk.h.clock, ids: desk.h.auth.ids, access: SYSTEM_ACCESS },
          {
            ticketId: ticket.id,
            environmentId: desk.h.environmentIds[environment] ?? '',
            version: '1.2.0',
            deployedAt: desk.h.clock.nowDate(),
            fixIds: ticket.fixIds,
            mode: 'apply',
          },
        );

      await deploy('dev');
      await deploy('staging');

      expect(await desk.told('bob')).toEqual([]);

      await deploy('production');

      expect(await desk.h.statusOf(ticket.key)).toBe('closed');
      const released = [{ kind: 'released', from: null, environment: 'Production' }];
      expect(await desk.told('bob')).toEqual(released);
      expect(await desk.told('cara')).toEqual(released);
      expect(await desk.told('dana')).toEqual([]);
    });
  });

  test.concurrent('an environment named after a secret is told without it', async ({ expect }) => {
    await withDesk(async (desk) => {
      await desk.h.configure({ production: { name: 'Live ghp_abcdefghijklmnopqrstuvwxyz0123456789' } });
      const ticket = await desk.h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 101 }] });
      await setTicketAssignees(desk.h.ticketDeps, {
        key: ticket.key,
        assignees: [desk.id.bob],
        actor: desk.by('dana'),
      });
      await desk.forget();

      await recordDeployment(
        { db: desk.h.db, clock: desk.h.clock, ids: desk.h.auth.ids, access: SYSTEM_ACCESS },
        {
          ticketId: ticket.id,
          environmentId: desk.h.environmentIds.production ?? '',
          version: '1.2.0',
          deployedAt: desk.h.clock.nowDate(),
          fixIds: ticket.fixIds,
          mode: 'apply',
        },
      );

      expect(await desk.told('bob')).toEqual([{ kind: 'released', from: null, environment: 'Live <secret>' }]);
    });
  });

  test.concurrent('a close for another reason is no notice', async ({ expect }) => {
    await withDesk(async (desk) => {
      await desk.h.configure();
      const ticket = await desk.h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 7 }] });
      await setTicketAssignees(desk.h.ticketDeps, {
        key: ticket.key,
        assignees: [desk.id.bob],
        actor: desk.by('dana'),
      });
      await desk.forget();
      await desk.h.db.update(tickets).set({ releaseTracking: 'untracked' }).where(eq(tickets.id, ticket.id));

      const closed = await closeUntrackedTicket(desk.h.ticketDeps, { ticketId: ticket.id, actor: SYSTEM_JOB_ACTOR });

      expect(closed.status).toBe('closed');
      expect(await desk.told('bob')).toEqual([]);
    });
  });
});

describe('the notices somebody has read', () => {
  test.concurrent('are listed newest first, 35 days back, page by page', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { key } = await desk.ticket(['bob']);
      for (let index = 0; index < NOTIFICATION_PAGE_SIZE + 2; index += 1) {
        desk.h.clock.advance(1_000);
        await desk.comment(key, 'cara');
      }
      await desk.forget();
      desk.h.clock.advance(1_000);
      await desk.comment(key, 'alice');
      const reads = { db: desk.h.db, clock: desk.h.clock, access: SYSTEM_ACCESS };

      const first = await loadNotificationPage(reads, { userId: desk.id.bob, after: null, read: true });
      const cursor = first.nextCursor?.split('_') ?? [];
      const rest = await loadNotificationPage(reads, {
        userId: desk.id.bob,
        after: { createdAt: cursor[0] ?? '', id: cursor[1] ?? '' },
        read: true,
      });

      expect([first.notifications.length, rest.notifications.length, rest.nextCursor]).toEqual([
        NOTIFICATION_PAGE_SIZE,
        3,
        null,
      ]);
      expect(first.unreadCount).toBe(1);
      const times = [...first.notifications, ...rest.notifications].map((item) => item.createdAt);
      expect(times).toEqual([...times].sort().reverse());
      expect(kinds(await desk.told('bob'))).toEqual(['commented']);

      desk.h.clock.advance(35 * 24 * 3_600_000);

      expect(await desk.told('bob', true)).toEqual([]);
      expect((await desk.h.db.select().from(notifications)).length).toBeGreaterThan(NOTIFICATION_PAGE_SIZE);
    });
  });
});

describe('a ticket with more questions than one statement takes values for', () => {
  test.concurrent('still lists them', async ({ expect }) => {
    await withDesk(async ({ h, id, ticket }) => {
      const seeded = await ticket([]);
      await h.db.execute(sql`
        insert into ticket_comments (id, ticket_id, author_kind, author_user_id, body, kind, asked_user_id, created_at,
          created_by)
        select 'q-' || n, ${seeded.id}, 'user', ${id.bob}, 'May I?', 'question', ${id.alice}, now(), 'test'
        from generate_series(1, 66000) as n`);

      const found = await loadTicketQuestions({ db: h.db, clock: h.clock, access: SYSTEM_ACCESS }, seeded.id);

      expect(found.open).toHaveLength(66_000);
    });
  });
});
