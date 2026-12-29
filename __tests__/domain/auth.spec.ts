import { apiTokens } from '@desk/database/schemas/api-tokens.ts';
import { settings } from '@desk/database/schemas/settings.ts';
import { users } from '@desk/database/schemas/users.ts';
import {
  type AuthDeps,
  applyBootstrapAdminFromEnv,
  BOOTSTRAP_SETTING_KEY,
  bootstrapAdmin,
  bootstrapTokenMatches,
  effectiveRole,
  ensureCollectorUser,
  getUser,
  hashToken,
  inviteUser,
  issueToken,
  listUsers,
  type Principal,
  revokeToken,
  touchLastUsed,
  type UserPatch,
  updateUser,
  verifyToken,
} from '@desk/domain/auth.ts';
import { githubDetailsVisible } from '@desk/domain/github-visibility.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import {
  clockAt,
  createTestDatabase,
  insertErrorSource,
  insertUser,
  mintTokenFor,
  resolveAuthDeps,
} from '@tests/foundation.ts';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

async function withAuth<T>(run: (deps: AuthDeps) => Promise<T>): Promise<T> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    return await run(await resolveAuthDeps(scope));
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

describe('effectiveRole', () => {
  test.concurrent('caps a token scope at the owner role and keeps collectors apart', () => {
    expect(effectiveRole('admin', 'admin')).toBe('admin');
    expect(effectiveRole('admin', 'member')).toBe('member');
    expect(effectiveRole('member', 'admin')).toBe('member');
    expect(effectiveRole('member', 'member')).toBe('member');
    expect(effectiveRole('collector', 'collector')).toBe('collector');
    expect(effectiveRole('admin', 'collector')).toBeNull();
    expect(effectiveRole('collector', 'member')).toBeNull();
  });
});

describe('bootstrapTokenMatches', () => {
  test.concurrent('accepts only the exact token, whatever the lengths', () => {
    expect(bootstrapTokenMatches('s3cret-bootstrap', 's3cret-bootstrap')).toBe(true);
    expect(bootstrapTokenMatches('s3cret-bootstrap', 's3cret-bootstrap ')).toBe(false);
    expect(bootstrapTokenMatches('s3cret-bootstrap', 'x')).toBe(false);
  });
});

describe('issueToken / verifyToken', () => {
  test.concurrent('stores only the SHA-256 hash and a display prefix, never the plaintext', async () => {
    await withAuth(async (deps) => {
      const userId = await insertUser(deps, { login: 'alice', role: 'admin' });
      const { plaintext, row } = await issueToken(deps, {
        userId,
        name: 'laptop',
        scope: 'admin',
        ttlDays: 30,
        errorSourceId: null,
        actor: userId,
      });

      expect(plaintext).toMatch(/^dsk_[A-Za-z0-9_-]{43}$/);
      expect(row.prefix).toBe(plaintext.slice(0, 8));
      expect(JSON.stringify(row)).not.toContain(plaintext);
      const [stored] = await deps.db.execute<Record<string, unknown>>(
        sql`select * from api_tokens where id = ${row.id}`,
      );
      expect(stored?.token_hash).toBe(hashToken(plaintext));
      expect(JSON.stringify(stored)).not.toContain(plaintext.slice(8));
    });
  });

  test.concurrent('a valid token resolves to its owner with via token', async () => {
    await withAuth(async (deps) => {
      const userId = await insertUser(deps, { login: 'alice', role: 'admin' });
      const plaintext = await mintTokenFor(deps, userId);

      const principal = await verifyToken(deps, plaintext);

      expect(principal).toMatchObject({ via: 'token', userId, handle: 'alice', role: 'admin', errorSourceId: null });
    });
  });

  test.concurrent('unknown and malformed tokens resolve to null', async () => {
    await withAuth(async (deps) => {
      const userId = await insertUser(deps, { login: 'alice', role: 'member' });
      const plaintext = await mintTokenFor(deps, userId);
      const unknown = `dsk_${'A'.repeat(43)}`;

      expect(await verifyToken(deps, unknown)).toBeNull();
      expect(await verifyToken(deps, plaintext.slice(0, -1))).toBeNull();
      expect(await verifyToken(deps, hashToken(plaintext))).toBeNull();
      expect(await verifyToken(deps, '')).toBeNull();
    });
  });

  test.concurrent('a token stops working at its expiry instant', async () => {
    await withAuth(async (deps) => {
      const userId = await insertUser(deps, { login: 'alice', role: 'member' });
      const issuedAt = deps.clock.parseIso('2026-01-01T00:00:00Z');
      const plaintext = await mintTokenFor({ ...deps, clock: clockAt(deps.clock, issuedAt) }, userId, { ttlDays: 1 });

      const justBefore = clockAt(deps.clock, issuedAt.add({ hours: 24 }).subtract({ milliseconds: 1 }));
      const atExpiry = clockAt(deps.clock, issuedAt.add({ hours: 24 }));

      expect(await verifyToken({ ...deps, clock: justBefore }, plaintext)).not.toBeNull();
      expect(await verifyToken({ ...deps, clock: atExpiry }, plaintext)).toBeNull();
    });
  });

  test.concurrent('a revoked token fails on the next verification', async () => {
    await withAuth(async (deps) => {
      const userId = await insertUser(deps, { login: 'alice', role: 'member' });
      const plaintext = await mintTokenFor(deps, userId);
      const principal = await verifyToken(deps, plaintext);
      if (principal === null) throw new Error('expected a principal');

      const result = await revokeToken({ ...deps, access: SYSTEM_ACCESS }, { tokenId: principal.tokenId, principal });

      expect(result.status).toBe('revoked');
      expect(await verifyToken(deps, plaintext)).toBeNull();
    });
  });

  test.concurrent('a disabled owner invalidates every token they hold', async () => {
    await withAuth(async (deps) => {
      const userId = await insertUser(deps, { login: 'bob', role: 'member' });
      const plaintext = await mintTokenFor(deps, userId);
      await deps.db.update(users).set({ disabled: true }).where(eq(users.id, userId));

      expect(await verifyToken(deps, plaintext)).toBeNull();
    });
  });

  test.concurrent('an admin token acts as member after its owner is demoted', async () => {
    await withAuth(async (deps) => {
      const userId = await insertUser(deps, { login: 'carol', role: 'admin' });
      const plaintext = await mintTokenFor(deps, userId, { scope: 'admin' });
      await deps.db.update(users).set({ role: 'member' }).where(eq(users.id, userId));

      expect((await verifyToken(deps, plaintext))?.role).toBe('member');
    });
  });

  test.concurrent('rejects a lifetime above one year', async () => {
    await withAuth(async (deps) => {
      const userId = await insertUser(deps, { login: 'alice', role: 'member' });

      await expect(
        issueToken(deps, { userId, name: 'x', scope: 'member', ttlDays: 366, errorSourceId: null, actor: userId }),
      ).rejects.toThrow(RangeError);
    });
  });
});

describe('touchLastUsed', () => {
  test.concurrent('records use at most once per minute', async () => {
    await withAuth(async (deps) => {
      const userId = await insertUser(deps, { login: 'alice', role: 'member' });
      const plaintext = await mintTokenFor(deps, userId);
      const principal = await verifyToken(deps, plaintext);
      if (principal === null) throw new Error('expected a principal');
      const first = deps.clock.parseIso('2026-03-01T10:00:00Z');

      await touchLastUsed({ ...deps, clock: clockAt(deps.clock, first) }, principal.tokenId);
      await touchLastUsed({ ...deps, clock: clockAt(deps.clock, first.add({ seconds: 30 })) }, principal.tokenId);
      const [afterThrottle] = await deps.db.select().from(apiTokens).where(eq(apiTokens.id, principal.tokenId));
      await touchLastUsed({ ...deps, clock: clockAt(deps.clock, first.add({ seconds: 61 })) }, principal.tokenId);
      const [afterWindow] = await deps.db.select().from(apiTokens).where(eq(apiTokens.id, principal.tokenId));

      expect(afterThrottle?.lastUsedAt?.toISOString()).toBe('2026-03-01T10:00:00.000Z');
      expect(afterWindow?.lastUsedAt?.toISOString()).toBe('2026-03-01T10:01:01.000Z');
    });
  });
});

describe('bootstrapAdmin', () => {
  test.concurrent('creates a pre-authorised admin row once, then refuses', async () => {
    await withAuth(async (deps) => {
      const first = await bootstrapAdmin(deps, { githubLogin: 'ducdosilen', actor: 'system:test' });
      const second = await bootstrapAdmin(deps, { githubLogin: 'mallory', actor: 'system:test' });

      expect(first).toMatchObject({
        status: 'created',
        user: { handle: 'ducdosilen', role: 'admin', internalTeam: true },
      });
      expect(second).toEqual({ status: 'already_used' });
      const mallory = await deps.db.select().from(users).where(eq(users.handle, 'mallory'));
      expect(mallory).toHaveLength(0);
      const [marker] = await deps.db.select().from(settings).where(eq(settings.key, BOOTSTRAP_SETTING_KEY));
      expect(marker?.value).toMatchObject({ githubLogin: 'ducdosilen' });
    });
  });

  test.concurrent('promotes an existing member matched case-insensitively', async () => {
    await withAuth(async (deps) => {
      const userId = await insertUser(deps, { login: 'Alice', role: 'member' });

      const result = await bootstrapAdmin(deps, { githubLogin: 'alice', actor: 'system:test' });

      expect(result).toMatchObject({ status: 'promoted', user: { id: userId, role: 'admin', internalTeam: true } });
    });
  });

  test.concurrent('two concurrent bootstraps produce exactly one admin', async () => {
    await withAuth(async (deps) => {
      const results = await Promise.all([
        bootstrapAdmin(deps, { githubLogin: 'alice', actor: 'system:test' }),
        bootstrapAdmin(deps, { githubLogin: 'bob', actor: 'system:test' }),
      ]);

      expect(results.map((result) => result.status).sort()).toEqual(['already_used', 'created']);
      const admins = await deps.db.select().from(users).where(eq(users.role, 'admin'));
      expect(admins).toHaveLength(1);
    });
  });

  test.concurrent('refuses a login GitHub could not issue without consuming the one shot', async () => {
    await withAuth(async (deps) => {
      const invalid = await Promise.all(
        ['-bad', 'bad-', 'alice--ops', 'bad login', 'a'.repeat(40)].map((githubLogin) =>
          bootstrapAdmin(deps, { githubLogin, actor: 'system:test' }),
        ),
      );
      const valid = await bootstrapAdmin(deps, { githubLogin: 'alice-ops', actor: 'system:test' });

      expect(invalid.map((result) => result.status)).toEqual(Array(5).fill('invalid_login'));
      expect(valid.status).toBe('created');
    });
  });
});

describe('an invite whose login looks like an identity number', () => {
  test.concurrent('is taken, the login pattern alone decides', async () => {
    await withAuth(async (deps) => {
      const base = { role: 'member' as const, internalTeam: true, actor: 'system:test' };
      const invited = await inviteUser(deps, { ...base, githubLogin: 'B987654321' });
      const fine = await inviteUser(deps, { ...base, githubLogin: 'dev-2024' });

      expect(invited.status).toBe('invited');
      expect(fine.status).toBe('invited');
      const stored = await deps.db.select({ login: users.githubLogin }).from(users);
      expect(stored.map((row) => row.login).sort()).toEqual(['B987654321', 'dev-2024']);
    });
  });
});

describe('whether an invited person sees GitHub links', () => {
  test.concurrent('is the choice of the invitation, also for a person who is there already', async () => {
    await withAuth(async (deps) => {
      const bobId = await insertUser(deps, { login: 'bob', role: 'member', internalTeam: true });
      const invite = (githubLogin: string, internalTeam: boolean) =>
        inviteUser(deps, { githubLogin, internalTeam, role: 'member', actor: 'system:test' });

      const inside = await invite('carol', true);
      const outside = await invite('customer', false);
      const known = await invite('bob', false);

      expect(inside).toMatchObject({ status: 'invited', user: { internalTeam: true } });
      expect(outside).toMatchObject({ status: 'invited', user: { internalTeam: false } });
      expect(known).toMatchObject({ status: 'invited', user: { id: bobId, internalTeam: false } });
    });
  });
});

describe('inviting somebody the desk already knows', () => {
  const invite = (deps: AuthDeps, githubLogin: string, role: 'admin' | 'member') =>
    inviteUser(deps, { githubLogin, role, internalTeam: true, actor: 'system:test' });
  const storedRow = async (deps: AuthDeps, id: string) => {
    const [row] = await deps.db.select().from(users).where(eq(users.id, id));
    return row;
  };

  test.concurrent('raises a member who is invited as an admin and never lowers an admin', async () => {
    await withAuth(async (deps) => {
      const bobId = await insertUser(deps, { login: 'bob', role: 'member' });
      const aliceId = await insertUser(deps, { login: 'alice', role: 'admin' });
      const carolId = await insertUser(deps, { login: 'carol', role: 'member' });

      const raised = await invite(deps, 'bob', 'admin');
      const kept = await invite(deps, 'alice', 'member');
      const same = await invite(deps, 'carol', 'member');

      expect(raised).toMatchObject({ status: 'invited', created: false, user: { id: bobId, role: 'admin' } });
      expect(kept).toMatchObject({ status: 'invited', created: false, user: { id: aliceId, role: 'admin' } });
      expect(same).toMatchObject({ status: 'invited', created: false, user: { id: carolId, role: 'member' } });
      expect((await storedRow(deps, bobId))?.role).toBe('admin');
      expect((await storedRow(deps, aliceId))?.role).toBe('admin');
      expect((await storedRow(deps, carolId))?.role).toBe('member');
    });
  });

  test.concurrent('rewrites nothing of somebody who has been here, signed in or with a used token', async () => {
    await withAuth(async (deps) => {
      const bobId = await insertUser(deps, { login: 'bob', role: 'member', internalTeam: true, verified: true });
      const emilId = await insertUser(deps, { login: 'emil', role: 'member' });
      await mintTokenFor(deps, emilId);
      await deps.db.update(apiTokens).set({ lastUsedAt: deps.clock.nowDate() }).where(eq(apiTokens.userId, emilId));
      const before = [await storedRow(deps, bobId), await storedRow(deps, emilId)];

      const again = await invite(deps, 'Bob', 'member');
      const asAdmin = await invite(deps, 'bob', 'admin');
      const outside = await inviteUser(deps, {
        githubLogin: 'bob',
        role: 'member',
        internalTeam: false,
        actor: 'system:test',
      });
      const tokenOnly = await invite(deps, 'emil', 'admin');

      expect(again).toMatchObject({ status: 'here', user: { id: bobId, cameBy: 'setup', invitedAt: null } });
      expect(asAdmin).toMatchObject({ status: 'here', user: { role: 'member' } });
      expect(outside).toMatchObject({ status: 'here', user: { internalTeam: true } });
      expect(tokenOnly).toMatchObject({ status: 'here', user: { id: emilId, role: 'member' } });
      expect([await storedRow(deps, bobId), await storedRow(deps, emilId)]).toEqual(before);
    });
  });

  test.concurrent('says of somebody who came by invitation and has been here that they are here', async () => {
    await withAuth(async (deps) => {
      await invite(deps, 'dana', 'member');
      await invite(deps, 'emil', 'member');
      const before = await invite(deps, 'dana', 'admin');
      const ids = new Map((await deps.db.select().from(users)).map((row) => [row.githubLogin, row.id]));
      const danaId = ids.get('dana') ?? '';
      const emilId = ids.get('emil') ?? '';
      await deps.db.update(users).set({ githubId: 4_242 }).where(eq(users.id, danaId));
      await mintTokenFor(deps, emilId);
      await deps.db.update(apiTokens).set({ lastUsedAt: deps.clock.nowDate() }).where(eq(apiTokens.userId, emilId));
      const stored = [await storedRow(deps, danaId), await storedRow(deps, emilId)];

      const signedIn = await invite(deps, 'Dana', 'admin');
      const usedToken = await invite(deps, 'emil', 'admin');

      expect(before).toMatchObject({ status: 'already_invited', user: { id: danaId, role: 'member' } });
      expect(signedIn).toMatchObject({ status: 'here', user: { id: danaId, role: 'member', signedIn: true } });
      expect(usedToken).toMatchObject({ status: 'here', user: { id: emilId, role: 'member' } });
      expect([await storedRow(deps, danaId), await storedRow(deps, emilId)]).toEqual(stored);
    });
  });

  test.concurrent('refuses somebody who has been here and is locked out, as before', async () => {
    await withAuth(async (deps) => {
      await invite(deps, 'dana', 'member');
      await deps.db.update(users).set({ githubId: 4_243, disabled: true }).where(eq(users.githubLogin, 'dana'));

      const answer = await invite(deps, 'dana', 'admin');

      expect(answer).toMatchObject({ status: 'already_invited', user: { disabled: true } });
    });
  });

  test.concurrent('leaves somebody who is locked out as they are', async () => {
    await withAuth(async (deps) => {
      const bobId = await insertUser(deps, { login: 'bob', role: 'member', disabled: true });
      const before = await storedRow(deps, bobId);

      const answer = await invite(deps, 'Bob', 'admin');

      expect(answer).toMatchObject({ status: 'locked_out', user: { id: bobId, role: 'member', disabled: true } });
      expect(await storedRow(deps, bobId)).toEqual(before);
    });
  });

  test.concurrent('answers for a removed person first, and for an earlier invitation before a lock', async () => {
    await withAuth(async (deps) => {
      const goneId = await insertUser(deps, { login: 'gone', role: 'member', disabled: true });
      await deps.db.update(users).set({ deletedAt: deps.clock.nowDate() }).where(eq(users.id, goneId));
      await invite(deps, 'dana', 'member');
      await deps.db.update(users).set({ disabled: true }).where(eq(users.githubLogin, 'dana'));

      const removed = await invite(deps, 'gone', 'admin');
      const invited = await invite(deps, 'dana', 'admin');

      expect(removed).toEqual({ status: 'login_taken' });
      expect(invited).toMatchObject({ status: 'already_invited', user: { role: 'member', disabled: true } });
    });
  });
});

describe('who set up the desk', () => {
  const on = (deps: AuthDeps, day: number): AuthDeps => ({
    ...deps,
    clock: clockAt(deps.clock, deps.clock.parseIso(`2026-10-0${day}T08:00:00Z`)),
  });
  const cameBy = async (deps: AuthDeps) => {
    const all = await listUsers({ ...deps, access: SYSTEM_ACCESS });
    return Object.fromEntries(all.map((user) => [user.handle, user.cameBy]));
  };

  test.concurrent('is the first login the desk was set up with, whatever anybody is now', async () => {
    await withAuth(async (deps) => {
      await applyBootstrapAdminFromEnv(on(deps, 1), 'dana');
      await applyBootstrapAdminFromEnv(on(deps, 2), 'farah');
      await insertUser(deps, { login: 'bob', role: 'member' });
      const daveId = await insertUser(deps, { login: 'dave', role: 'member' });
      const made = await updateUser(
        { ...deps, access: SYSTEM_ACCESS },
        { userId: daveId, patch: { role: 'admin' }, actor: daveId },
      );

      expect(await cameBy(deps)).toEqual({ dana: 'first_admin', farah: 'setup', bob: 'setup', dave: 'setup' });
      expect(made).toMatchObject({ user: { cameBy: 'setup' } });
    });
  });

  test.concurrent('is the one who used the bootstrap token, when that came first', async () => {
    await withAuth(async (deps) => {
      const carolId = await insertUser(deps, { login: 'Carol', role: 'member' });
      await bootstrapAdmin(on(deps, 1), { githubLogin: 'carol', actor: 'system:bootstrap-api' });
      await applyBootstrapAdminFromEnv(on(deps, 2), 'alice');
      const demoted = await updateUser(
        { ...deps, access: SYSTEM_ACCESS },
        { userId: carolId, patch: { role: 'member' }, actor: carolId },
      );

      expect(await cameBy(deps)).toEqual({ Carol: 'first_admin', alice: 'setup' });
      expect(demoted).toMatchObject({ user: { role: 'member', cameBy: 'first_admin' } });
      expect((await getUser(deps, carolId))?.cameBy).toBe('first_admin');
    });
  });
});

describe('applyBootstrapAdminFromEnv', () => {
  test.concurrent('seeds the configured login once; a later demotion survives the next boot', async () => {
    await withAuth(async (deps) => {
      const firstBoot = await applyBootstrapAdminFromEnv(deps, 'ducdosilen');
      if (firstBoot.status !== 'created') throw new Error(`expected created, got ${firstBoot.status}`);
      const otherAdmin = await insertUser(deps, { login: 'alice', role: 'admin' });
      await updateUser(
        { ...deps, access: SYSTEM_ACCESS },
        { userId: firstBoot.user.id, patch: { role: 'member' }, actor: otherAdmin },
      );

      const secondBoot = await applyBootstrapAdminFromEnv(deps, 'DucDoSilen');
      const unset = await applyBootstrapAdminFromEnv(deps, null);

      expect(firstBoot.user).toMatchObject({ githubLogin: 'ducdosilen', role: 'admin', internalTeam: true });
      expect(secondBoot).toEqual({ status: 'already_applied' });
      expect(unset).toEqual({ status: 'not_configured' });
      const [after] = await deps.db.select().from(users).where(eq(users.id, firstBoot.user.id));
      expect(after?.role).toBe('member');
    });
  });

  test.concurrent('promotes an existing member and leaves the API one-shot unused', async () => {
    await withAuth(async (deps) => {
      const aliceId = await insertUser(deps, { login: 'alice', role: 'member' });

      const boot = await applyBootstrapAdminFromEnv(deps, 'alice');
      const api = await bootstrapAdmin(deps, { githubLogin: 'alice', actor: 'system:test' });

      expect(boot).toMatchObject({ status: 'promoted', user: { id: aliceId, role: 'admin' } });
      expect(api).toMatchObject({ status: 'promoted', user: { id: aliceId } });
    });
  });

  test.concurrent('switching the configured login back does not re-grant a revoked admin', async () => {
    await withAuth(async (deps) => {
      const alice = await applyBootstrapAdminFromEnv(deps, 'alice');
      if (alice.status !== 'created') throw new Error(`expected created, got ${alice.status}`);
      const bob = await applyBootstrapAdminFromEnv(deps, 'bob');
      if (bob.status !== 'created') throw new Error(`expected created, got ${bob.status}`);
      await updateUser(
        { ...deps, access: SYSTEM_ACCESS },
        { userId: alice.user.id, patch: { disabled: true }, actor: bob.user.id },
      );

      const backToAlice = await applyBootstrapAdminFromEnv(deps, 'Alice');

      expect(backToAlice).toEqual({ status: 'already_applied' });
      const [after] = await deps.db.select().from(users).where(eq(users.id, alice.user.id));
      expect(after?.disabled).toBe(true);
    });
  });

  test.concurrent('changing the configured login seeds the new one on the next boot', async () => {
    await withAuth(async (deps) => {
      await applyBootstrapAdminFromEnv(deps, 'alice');

      const changed = await applyBootstrapAdminFromEnv(deps, 'bob');

      expect(changed).toMatchObject({ status: 'created', user: { handle: 'bob', role: 'admin' } });
    });
  });
});

describe('updateUser', () => {
  test.concurrent('refuses to demote or disable the last active admin', async () => {
    await withAuth(async (deps) => {
      const adminId = await insertUser(deps, { login: 'alice', role: 'admin' });

      const demote = await updateUser(
        { ...deps, access: SYSTEM_ACCESS },
        { userId: adminId, patch: { role: 'member' }, actor: adminId },
      );
      const disable = await updateUser(
        { ...deps, access: SYSTEM_ACCESS },
        { userId: adminId, patch: { disabled: true }, actor: adminId },
      );

      expect(demote).toEqual({ status: 'last_admin' });
      expect(disable).toEqual({ status: 'last_admin' });
    });
  });

  test.concurrent('keeps both changes when 2 admins change the same person at once', async ({ expect }) => {
    await withAuth(async (deps) => {
      const aliceId = await insertUser(deps, { login: 'alice', role: 'admin' });
      const farahId = await insertUser(deps, { login: 'farah', role: 'admin' });
      const bobId = await insertUser(deps, { login: 'bob', role: 'member' });
      const access = { ...deps, access: SYSTEM_ACCESS };

      await Promise.all([
        updateUser(access, { userId: bobId, patch: { role: 'admin' }, actor: aliceId }),
        updateUser(access, { userId: bobId, patch: { disabled: true }, actor: farahId }),
      ]);

      const [bob] = await deps.db.select().from(users).where(eq(users.id, bobId));
      expect(bob).toMatchObject({ role: 'admin', disabled: true });
    });
  });

  test.concurrent('leaves 1 admin when 2 admins take the role from each other at once', async ({ expect }) => {
    await withAuth(async (deps) => {
      const aliceId = await insertUser(deps, { login: 'alice', role: 'admin' });
      const farahId = await insertUser(deps, { login: 'farah', role: 'admin' });
      const access = { ...deps, access: SYSTEM_ACCESS };

      const answers = await Promise.all([
        updateUser(access, { userId: farahId, patch: { role: 'member' }, actor: aliceId }),
        updateUser(access, { userId: aliceId, patch: { role: 'member' }, actor: farahId }),
      ]);

      expect(answers.map((answer) => answer.status).sort()).toEqual(['last_admin', 'updated']);
      const admins = await deps.db.select({ id: users.id }).from(users).where(eq(users.role, 'admin'));
      expect(admins).toHaveLength(1);
    });
  });

  test.concurrent('promotes, demotes and disables when another admin remains', async () => {
    await withAuth(async (deps) => {
      const adminId = await insertUser(deps, { login: 'alice', role: 'admin' });
      const bobId = await insertUser(deps, { login: 'bob', role: 'member' });

      const promoted = await updateUser(
        { ...deps, access: SYSTEM_ACCESS },
        { userId: bobId, patch: { role: 'admin' }, actor: adminId },
      );
      const demoted = await updateUser(
        { ...deps, access: SYSTEM_ACCESS },
        { userId: adminId, patch: { role: 'member' }, actor: bobId },
      );
      const disabled = await updateUser(
        { ...deps, access: SYSTEM_ACCESS },
        { userId: adminId, patch: { disabled: true }, actor: bobId },
      );

      expect(promoted).toMatchObject({ status: 'updated', user: { role: 'admin' } });
      expect(demoted).toMatchObject({ status: 'updated', user: { role: 'member' } });
      expect(disabled).toMatchObject({ status: 'updated', user: { disabled: true } });
    });
  });

  test.concurrent('only an account marked as team and not disabled sees GitHub details', async () => {
    await withAuth(async (deps) => {
      const adminId = await insertUser(deps, { login: 'alice', role: 'admin' });
      const bobId = await insertUser(deps, { login: 'bob', role: 'member' });
      const bob: Principal = {
        via: 'token',
        userId: bobId,
        handle: 'bob',
        role: 'member',
        tokenId: 'token',
        errorSourceId: null,
        expiresAt: deps.clock.now().add({ hours: 1 }),
      };
      const mark = (patch: UserPatch) =>
        updateUser({ ...deps, access: SYSTEM_ACCESS }, { userId: bobId, patch, actor: adminId });

      const before = await githubDetailsVisible(deps, bob);
      await mark({ internalTeam: true });
      const marked = await githubDetailsVisible(deps, bob);
      await mark({ disabled: true });
      const disabled = await githubDetailsVisible(deps, bob);

      expect([before, marked, disabled]).toEqual([false, true, false]);
    });
  });
});

describe('ensureCollectorUser', () => {
  test.concurrent('creates one collector user per error source and refuses unknown error sources', async () => {
    await withAuth(async (deps) => {
      const errorSourceId = await insertErrorSource(deps, 'staging');

      const first = await ensureCollectorUser(
        { ...deps, access: SYSTEM_ACCESS },
        { errorSourceKey: 'staging', actor: 'test' },
      );
      const again = await ensureCollectorUser(
        { ...deps, access: SYSTEM_ACCESS },
        { errorSourceKey: 'staging', actor: 'test' },
      );
      const unknown = await ensureCollectorUser(
        { ...deps, access: SYSTEM_ACCESS },
        { errorSourceKey: 'nowhere', actor: 'test' },
      );

      expect(first).toMatchObject({ status: 'ok', errorSourceId });
      expect(again).toEqual(first);
      expect(unknown).toEqual({ status: 'error_source_not_found' });
      if (first.status !== 'ok') throw new Error('expected a collector');
      const token = await mintTokenFor(deps, first.userId, { errorSourceId });
      expect(await verifyToken(deps, token)).toMatchObject({
        role: 'collector',
        errorSourceId,
        handle: 'collector-staging',
      });
    });
  });
});
