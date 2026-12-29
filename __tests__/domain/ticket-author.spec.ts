import { users } from '@desk/database/schemas/users.ts';
import type { AuthDeps } from '@desk/domain/auth.ts';
import { loadAuthorViews, type TicketAuthor } from '@desk/domain/ticket-author.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

async function withAuthors<T>(run: (auth: AuthDeps) => Promise<T>): Promise<T> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    return await run(await resolveAuthDeps(scope));
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function authorOf(
  auth: AuthDeps,
  createdBy: string,
  githubAuthorLogin: string | null = null,
): Promise<TicketAuthor | undefined> {
  const views = await loadAuthorViews(auth.db, [{ id: 'ticket-1', createdBy, githubAuthorLogin }]);
  return views.get('ticket-1');
}

describe('the author of a ticket a person filed', () => {
  test.concurrent('is the person, with the GitHub login they confirmed by signing in', async () => {
    await withAuthors(async (auth) => {
      const carol = await insertUser(auth, { login: 'carol', role: 'member', verified: true });

      expect(await authorOf(auth, carol)).toEqual({
        kind: 'user',
        userId: carol,
        handle: 'carol',
        githubLogin: 'carol',
      });
    });
  });

  test.concurrent('is shown by the desk handle and no GitHub login while nobody confirmed the login', async () => {
    await withAuthors(async (auth) => {
      const dana = await insertUser(auth, { login: 'dana-waiting', role: 'member' });

      expect(await authorOf(auth, dana)).toEqual({
        kind: 'user',
        userId: dana,
        handle: 'dana-waiting',
        githubLogin: null,
      });
    });
  });

  test.concurrent(
    'stays the person after they are disabled or deleted, and has no name when the row is gone',
    async () => {
      await withAuthors(async (auth) => {
        const disabled = await insertUser(auth, { login: 'erin', role: 'member', verified: true, disabled: true });
        const deleted = await insertUser(auth, { login: 'frank', role: 'member', verified: true });
        await auth.db.update(users).set({ deletedAt: auth.clock.nowDate() }).where(eq(users.id, deleted));

        expect(await authorOf(auth, disabled)).toMatchObject({ kind: 'user', userId: disabled, handle: 'erin' });
        expect(await authorOf(auth, deleted)).toMatchObject({ kind: 'user', userId: deleted, handle: 'frank' });
        expect(await authorOf(auth, 'no-such-user')).toEqual({
          kind: 'user',
          userId: 'no-such-user',
          handle: null,
          githubLogin: null,
        });
      });
    },
  );

  test.concurrent('ignores a GitHub author login stored on the ticket', async () => {
    await withAuthors(async (auth) => {
      const carol = await insertUser(auth, { login: 'carol', role: 'member', verified: true });

      expect(await authorOf(auth, carol, 'someone-else')).toEqual({
        kind: 'user',
        userId: carol,
        handle: 'carol',
        githubLogin: 'carol',
      });
    });
  });
});

describe('the author of a ticket the desk made', () => {
  test.concurrent.each([['system'], ['agent']] as const)('the %s has no handle, no login and no user', async (kind) => {
    await withAuthors(async (auth) => {
      expect(await authorOf(auth, kind, 'carol')).toEqual({ kind, userId: null, handle: null, githubLogin: null });
    });
  });
});

describe('the author of a mirrored GitHub issue', () => {
  test.concurrent(
    'is the login stored on the ticket, with the live desk user whose confirmed login it is',
    async () => {
      await withAuthors(async (auth) => {
        const carol = await insertUser(auth, { login: 'carol', role: 'member', verified: true });

        expect(await authorOf(auth, 'github', 'carol')).toEqual({
          kind: 'github',
          userId: carol,
          handle: 'carol',
          githubLogin: 'carol',
        });
      });
    },
  );

  test.concurrent('matches the desk login in any letter case and keeps the login as GitHub wrote it', async () => {
    await withAuthors(async (auth) => {
      const carol = await insertUser(auth, { login: 'carol', role: 'member', verified: true });
      await auth.db.update(users).set({ githubLogin: 'Carol-GH' }).where(eq(users.id, carol));

      expect(await authorOf(auth, 'github', 'carol-gh')).toEqual({
        kind: 'github',
        userId: carol,
        handle: 'carol',
        githubLogin: 'carol-gh',
      });
      expect(await authorOf(auth, 'github', 'CAROL-GH')).toMatchObject({ userId: carol, githubLogin: 'CAROL-GH' });
    });
  });

  test.concurrent('stays the person who is locked out now, so that their name is not lost', async () => {
    await withAuthors(async (auth) => {
      const erin = await insertUser(auth, { login: 'erin', role: 'member', verified: true, disabled: true });

      expect(await authorOf(auth, 'github', 'erin')).toEqual({
        kind: 'github',
        userId: erin,
        handle: 'erin',
        githubLogin: 'erin',
      });
    });
  });

  test.concurrent.each([
    ['nobody on the desk has that login', 'stranger'],
    ['the desk user has not confirmed the login', 'dana-waiting'],
    ['the desk user is deleted', 'frank'],
  ] as const)('has no handle and no desk id when %s, and still shows the login', async (_name, login) => {
    await withAuthors(async (auth) => {
      await insertUser(auth, { login: 'dana-waiting', role: 'member' });
      const frank = await insertUser(auth, { login: 'frank', role: 'member', verified: true });
      await auth.db.update(users).set({ deletedAt: auth.clock.nowDate() }).where(eq(users.id, frank));

      expect(await authorOf(auth, 'github', login)).toEqual({
        kind: 'github',
        userId: null,
        handle: null,
        githubLogin: login,
      });
    });
  });

  test.concurrent('has no login and no handle when none was ever stored', async () => {
    await withAuthors(async (auth) => {
      await insertUser(auth, { login: 'carol', role: 'member', verified: true });

      expect(await authorOf(auth, 'github', null)).toEqual({
        kind: 'github',
        userId: null,
        handle: null,
        githubLogin: null,
      });
    });
  });

  test.concurrent.each([
    ['a login with a space', 'not a login'],
    ['a login that starts with a dash', '-carol'],
    ['a login of 40 characters', 'a'.repeat(40)],
    ['an empty login', ''],
  ] as const)('shows no login for %s, so nothing odd reaches a reader', async (_name, stored) => {
    await withAuthors(async (auth) => {
      expect(await authorOf(auth, 'github', stored)).toEqual({
        kind: 'github',
        userId: null,
        handle: null,
        githubLogin: null,
      });
    });
  });

  test.concurrent('shows a login of 39 characters, the longest GitHub allows', async () => {
    await withAuthors(async (auth) => {
      const longest = 'a'.repeat(39);

      expect(longest).toHaveLength(39);
      expect(await authorOf(auth, 'github', longest)).toMatchObject({ kind: 'github', githubLogin: longest });
    });
  });
});

describe('loadAuthorViews', () => {
  test.concurrent('answers every ticket of a batch under its own id, and nothing for an empty batch', async () => {
    await withAuthors(async (auth) => {
      const carol = await insertUser(auth, { login: 'carol', role: 'member', verified: true });

      const views = await loadAuthorViews(auth.db, [
        { id: 't-user', createdBy: carol, githubAuthorLogin: null },
        { id: 't-system', createdBy: 'system', githubAuthorLogin: null },
        { id: 't-mirror', createdBy: 'github', githubAuthorLogin: 'carol' },
        { id: 't-agent', createdBy: 'agent', githubAuthorLogin: null },
      ]);

      expect([...views.keys()].sort()).toEqual(['t-agent', 't-mirror', 't-system', 't-user']);
      expect(views.get('t-user')).toMatchObject({ kind: 'user', handle: 'carol' });
      expect(views.get('t-system')).toMatchObject({ kind: 'system' });
      expect(views.get('t-mirror')).toMatchObject({ kind: 'github', userId: carol, handle: 'carol' });
      expect(views.get('t-agent')).toMatchObject({ kind: 'agent' });
      expect((await loadAuthorViews(auth.db, [])).size).toBe(0);
    });
  });
});
