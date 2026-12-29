import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { BRIEF_COMMENT_LIMIT, getImplementationBrief } from '@desk/domain/implementation-brief.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, type TicketActor, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { addComment, addLink, createTicket, editComment, setTicketAssignees } from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { clockAt, createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { Temporal } from 'temporal-polyfill';
import { describe, expect, test } from 'vitest';

type Harness = { deps: TicketDeps; alice: TicketActor; bob: TicketActor };

async function withBrief<T>(run: (harness: Harness) => Promise<T>): Promise<T> {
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
    return await run({
      deps,
      alice: { kind: 'user', userId: aliceId, via: 'mcp', canForce: true },
      bob: { kind: 'user', userId: bobId, via: 'mcp', canForce: false },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function featureTicket(harness: Harness): Promise<string> {
  const created = await createTicket(harness.deps, {
    source: 'desk',
    actor: harness.alice,
    fields: {
      title: 'Export the order list',
      type: 'feature',
      summary: 'Front desk staff copy rows by hand',
      expectedResult: 'The list can be exported',
      acceptanceCriteria: '- The export has all rows',
      priority: 'P2',
      assigneeUserId: harness.bob.userId,
    },
  });
  if (created.status !== 'created') throw new Error(created.status);
  return created.ticket.key;
}

async function briefOf(harness: Harness, key: string, commentsSince: Temporal.Instant | null = null) {
  const result = await getImplementationBrief(harness.deps, { key, commentsSince });
  if (result.status !== 'ok') throw new Error(result.status);
  return result.brief;
}

describe('getImplementationBrief', () => {
  test.concurrent(
    'composes the ticket, its template sections in registry order, links by kind, the work context and the comments',
    async () => {
      await withBrief(async (harness) => {
        const key = await featureTicket(harness);
        const link = (kind: 'pr' | 'issue' | 'commit' | 'trace', url: string) =>
          addLink(harness.deps, { key, kind, url, number: null, state: null, actor: harness.alice });
        await link('pr', 'https://github.com/acme/shop/pull/701');
        await link('issue', 'https://github.com/acme/shop/issues/12');
        await link('commit', 'https://github.com/acme/shop/commit/abc123');
        await link('trace', 'https://traces.example.test/trace/1');
        await link('issue', 'https://github.com/acme/shop/issues/13');
        await addComment(harness.deps, { key, body: 'Questions in the thread', kind: 'comment', actor: harness.bob });

        const brief = await briefOf(harness, key);

        expect(brief.ticket).toMatchObject({
          key,
          title: 'Export the order list',
          type: 'feature',
          source: 'desk',
          status: { key: 'backlog' },
          priority: 'P2',
          assignee: { handle: 'bob' },
          assignees: [{ handle: 'bob' }],
          acceptanceCriteria: '- The export has all rows',
        });
        expect(brief.sections.map((section) => [section.id, section.field, section.required, section.value])).toEqual([
          ['problem', 'summary', true, 'Front desk staff copy rows by hand'],
          ['desired_outcome', 'expectedResult', true, 'The list can be exported'],
          ['acceptance_criteria', 'acceptanceCriteria', true, '- The export has all rows'],
          ['component', 'component', false, null],
        ]);
        expect(
          Object.fromEntries(Object.entries(brief.links).map(([kind, links]) => [kind, links.map((l) => l.url)])),
        ).toEqual({
          pr: ['https://github.com/acme/shop/pull/701'],
          issue: ['https://github.com/acme/shop/issues/12', 'https://github.com/acme/shop/issues/13'],
          commit: ['https://github.com/acme/shop/commit/abc123'],
          trace: ['https://traces.example.test/trace/1'],
        });
        expect(brief.workContext).toMatchObject({
          key,
          source: 'desk',
          pullRequests: [{ url: 'https://github.com/acme/shop/pull/701' }],
        });
        expect(brief.comments).toMatchObject([
          { body: 'Questions in the thread', author: { handle: 'bob' }, editedAt: null },
        ]);
        expect(brief.omittedComments).toBe(0);
      });
    },
  );

  test.concurrent(
    'a ticket with several assignees carries the first of the list as assignee and all of them as assignees',
    async () => {
      await withBrief(async (harness) => {
        const key = await featureTicket(harness);
        const set = await setTicketAssignees(harness.deps, {
          key,
          assignees: [harness.alice.userId ?? '', harness.bob.userId ?? ''],
          actor: harness.alice,
        });

        const brief = await briefOf(harness, key);

        expect(set.status).toBe('updated');
        expect(brief.ticket.assignee).toMatchObject({ handle: 'alice' });
        expect(brief.ticket.assignees).toMatchObject([{ handle: 'alice' }, { handle: 'bob' }]);
      });
    },
  );

  test.concurrent('a ticket without a type has no template sections and still carries its fields', async () => {
    await withBrief(async (harness) => {
      const created = await createTicket(harness.deps, {
        source: 'error',
        actor: harness.alice,
        fields: { title: 'Login fails', summary: 'Seen on production', suspectedRootCause: 'A missing guard' },
      });
      if (created.status !== 'created') throw new Error(created.status);

      const brief = await briefOf(harness, created.ticket.key);

      expect(brief.sections).toEqual([]);
      expect(brief.ticket).toMatchObject({
        type: null,
        summary: 'Seen on production',
        suspectedRootCause: 'A missing guard',
      });
      expect(brief.links).toEqual({ pr: [], issue: [], commit: [], trace: [] });
    });
  });

  test.concurrent('every comment carries editedAt, set only for the one that was edited', async () => {
    await withBrief(async (harness) => {
      const key = await featureTicket(harness);
      const first = await addComment(harness.deps, { key, body: 'First draft', kind: 'comment', actor: harness.bob });
      await addComment(harness.deps, { key, body: 'Second', kind: 'comment', actor: harness.bob });
      if (first.status !== 'created') throw new Error(first.status);
      await editComment(harness.deps, { key, commentId: first.comment.id, body: 'First, fixed', actor: harness.bob });

      const brief = await briefOf(harness, key);

      expect(brief.comments.map((comment) => [comment.body, comment.editedAt === null])).toEqual([
        ['First, fixed', false],
        ['Second', true],
      ]);
    });
  });

  test.concurrent('returns the newest 50 comments oldest first with the count of the older ones left out', async () => {
    await withBrief(async (harness) => {
      const key = await featureTicket(harness);
      for (let number = 1; number <= BRIEF_COMMENT_LIMIT + 5; number += 1) {
        await addComment(harness.deps, {
          key,
          body: `comment ${String(number).padStart(2, '0')}`,
          kind: 'comment',
          actor: harness.bob,
        });
      }

      const brief = await briefOf(harness, key);

      expect(brief.comments).toHaveLength(BRIEF_COMMENT_LIMIT);
      expect(brief.comments[0]?.body).toBe('comment 06');
      expect(brief.comments.at(-1)?.body).toBe('comment 55');
      expect(brief.omittedComments).toBe(5);
    });
  });

  test.concurrent('exactly 50 comments omit none, and a deleted comment is not counted', async () => {
    await withBrief(async (harness) => {
      const key = await featureTicket(harness);
      const ids: string[] = [];
      for (let number = 1; number <= BRIEF_COMMENT_LIMIT + 1; number += 1) {
        const added = await addComment(harness.deps, {
          key,
          body: `comment ${number}`,
          kind: 'comment',
          actor: harness.bob,
        });
        if (added.status !== 'created') throw new Error(added.status);
        ids.push(added.comment.id);
      }
      const [oldest] = ids;
      if (oldest === undefined) throw new Error('no comment');
      await harness.deps.db
        .update(ticketComments)
        .set({ deletedAt: harness.deps.clock.nowDate(), deletedBy: 'test' })
        .where(eq(ticketComments.id, oldest));

      const brief = await briefOf(harness, key);

      expect(brief.comments).toHaveLength(BRIEF_COMMENT_LIMIT);
      expect(brief.comments[0]?.body).toBe('comment 2');
      expect(brief.omittedComments).toBe(0);
    });
  });

  test.concurrent(
    'commentsSince keeps only the comments created after that instant, and the 50 cap applies to them',
    async () => {
      await withBrief(async (harness) => {
        const key = await featureTicket(harness);
        const at = (minute: number): TicketDeps => ({
          ...harness.deps,
          clock: clockAt(harness.deps.clock, Temporal.Instant.from('2026-12-01T10:00:00Z').add({ minutes: minute })),
        });
        for (let minute = 0; minute < 5; minute += 1) {
          await addComment(at(minute), { key, body: `at ${minute}`, kind: 'comment', actor: harness.bob });
        }

        const some = await briefOf(harness, key, Temporal.Instant.from('2026-12-01T10:02:00Z'));
        const none = await briefOf(harness, key, Temporal.Instant.from('2026-12-01T10:04:00Z'));
        const all = await briefOf(harness, key, Temporal.Instant.from('2026-12-01T09:59:59Z'));

        expect(some.comments.map((comment) => comment.body)).toEqual(['at 3', 'at 4']);
        expect(some.omittedComments).toBe(0);
        expect(none.comments).toEqual([]);
        expect(all.comments).toHaveLength(5);

        for (let number = 0; number < BRIEF_COMMENT_LIMIT + 3; number += 1) {
          await addComment(at(10), { key, body: `late ${number}`, kind: 'comment', actor: harness.bob });
        }
        const capped = await briefOf(harness, key, Temporal.Instant.from('2026-12-01T10:05:00Z'));
        expect(capped.comments).toHaveLength(BRIEF_COMMENT_LIMIT);
        expect(capped.omittedComments).toBe(3);
      });
    },
  );

  test.concurrent('an unknown, a malformed and a lower-case key are not found', async () => {
    await withBrief(async (harness) => {
      const key = await featureTicket(harness);

      const outcomes = await Promise.all(
        ['DESK-9999', 'nope', key.toLowerCase()].map((candidate) =>
          getImplementationBrief(harness.deps, { key: candidate, commentsSince: null }),
        ),
      );

      expect(outcomes).toEqual([{ status: 'not_found' }, { status: 'not_found' }, { status: 'not_found' }]);
    });
  });
});
