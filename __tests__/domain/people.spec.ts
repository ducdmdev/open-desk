import { users } from '@desk/database/schemas/users.ts';
import type { AuthDeps } from '@desk/domain/auth.ts';
import { listPeople, PEOPLE_DEFAULT_LIMIT, PEOPLE_MAX_LIMIT } from '@desk/domain/people.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

async function withPeople<T>(run: (auth: AuthDeps) => Promise<T>): Promise<T> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    return await run(await resolveAuthDeps(scope));
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function person(
  auth: AuthDeps,
  login: string,
  extra: Partial<typeof users.$inferInsert> & { role?: 'admin' | 'member' | 'collector'; disabled?: boolean } = {},
): Promise<string> {
  const id = await insertUser(auth, { login, role: extra.role ?? 'member', disabled: extra.disabled ?? false });
  const { role: _role, disabled: _disabled, ...columns } = extra;
  if (Object.keys(columns).length > 0) await auth.db.update(users).set(columns).where(eq(users.id, id));
  return id;
}

describe('listPeople', () => {
  test.concurrent(
    'lists id, handle, displayName and role of enabled people by handle, with nothing else about them',
    async () => {
      await withPeople(async (auth) => {
        const carol = await person(auth, 'carol', { displayName: 'Carol Example' });
        const alice = await person(auth, 'Alice', {
          role: 'admin',
          displayName: null,
          email: 'alice@example.test',
          githubId: 4242,
          avatarUrl: 'https://avatars.example.test/alice',
          invitedAt: auth.clock.nowDate(),
          invitedBy: 'someone',
        });
        const bob = await person(auth, 'bob', { email: 'bob@example.test' });

        const page = await listPeople(auth, { text: null, limit: PEOPLE_DEFAULT_LIMIT });

        expect(page).toEqual({
          people: [
            { id: alice, handle: 'Alice', displayName: null, role: 'admin' },
            { id: bob, handle: 'bob', displayName: null, role: 'member' },
            { id: carol, handle: 'carol', displayName: 'Carol Example', role: 'member' },
          ],
          total: 3,
          limit: PEOPLE_DEFAULT_LIMIT,
        });
        const wire = JSON.stringify(page);
        expect(
          ['@example.test', '4242', 'avatars', 'someone', 'githubLogin', 'email'].filter((word) => wire.includes(word)),
        ).toEqual([]);
      });
    },
  );

  test.concurrent(
    'leaves out disabled people, deleted people and the collector accounts of error sources',
    async () => {
      await withPeople(async (auth) => {
        const live = await person(auth, 'live');
        await person(auth, 'sleeper', { disabled: true });
        await person(auth, 'gone', { deletedAt: auth.clock.nowDate(), deletedBy: 'test' });
        await person(auth, 'collector-dev', { role: 'collector' });

        const page = await listPeople(auth, { text: null, limit: 10 });

        expect(page.people.map((entry) => entry.id)).toEqual([live]);
        expect(page.total).toBe(1);
      });
    },
  );

  test.concurrent('with the locked out, lists them too, last and marked, and still leaves the others out', async () => {
    await withPeople(async (auth) => {
      const sleeper = await person(auth, 'aaron', { disabled: true, displayName: 'Aaron Asleep' });
      const live = await person(auth, 'live');
      await person(auth, 'gone', { deletedAt: auth.clock.nowDate(), deletedBy: 'test' });
      await person(auth, 'collector-dev', { role: 'collector' });

      const page = await listPeople(auth, { text: null, limit: 10, withLockedOut: true });
      const capped = await listPeople(auth, { text: null, limit: 1, withLockedOut: true });

      expect(page.people).toEqual([
        { id: live, handle: 'live', displayName: null, role: 'member' },
        { id: sleeper, handle: 'aaron', displayName: 'Aaron Asleep', role: 'member', lockedOut: true },
      ]);
      expect(page.total).toBe(2);
      expect(capped.people.map((entry) => entry.id)).toEqual([live]);
    });
  });

  test.concurrent(
    'text matches the handle and the display name in any letter case, never the e-mail address or the GitHub login',
    async () => {
      await withPeople(async (auth) => {
        const dana = await person(auth, 'dana', { displayName: 'Dana Scully', email: 'secret-agent@example.test' });
        const erik = await person(auth, 'erik', { displayName: 'Erik Example', githubLogin: 'hidden-login' });

        const outcomes = await Promise.all(
          ['DAN', 'scully', 'ERIK', 'secret', 'example.test', 'hidden-login'].map((text) =>
            listPeople(auth, { text, limit: 10 }).then((page) => page.people.map((entry) => entry.id)),
          ),
        );

        expect(outcomes).toEqual([[dana], [dana], [erik], [], [], []]);
      });
    },
  );

  test.concurrent('text is matched literally: a percent sign or an underscore is not a wildcard', async () => {
    await withPeople(async (auth) => {
      await person(auth, 'plain');
      const odd = await person(auth, 'a_b', { displayName: '100% sure' });

      const percent = await listPeople(auth, { text: '%', limit: 10 });
      const underscore = await listPeople(auth, { text: '_', limit: 10 });

      expect(percent.people.map((entry) => entry.id)).toEqual([odd]);
      expect(underscore.people.map((entry) => entry.id)).toEqual([odd]);
    });
  });

  test.concurrent(
    'limit caps the page, total counts every match, and the limit is clamped to the maximum',
    async () => {
      await withPeople(async (auth) => {
        for (const login of ['p1', 'p2', 'p3']) await person(auth, login);

        const capped = await listPeople(auth, { text: null, limit: 2 });
        const searched = await listPeople(auth, { text: 'p', limit: 1 });
        const clamped = await listPeople(auth, { text: null, limit: PEOPLE_MAX_LIMIT * 10 });

        expect([capped.people.map((entry) => entry.handle), capped.total, capped.limit]).toEqual([['p1', 'p2'], 3, 2]);
        expect([searched.people.length, searched.total]).toEqual([1, 3]);
        expect(clamped.limit).toBe(PEOPLE_MAX_LIMIT);
      });
    },
  );
});
