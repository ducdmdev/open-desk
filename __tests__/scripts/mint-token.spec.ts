import { apiTokens } from '@desk/database/schemas/api-tokens.ts';
import { users } from '@desk/database/schemas/users.ts';
import { type AuthDeps, hashToken, verifyToken } from '@desk/domain/auth.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { runTokenCli, type TokenCliIo } from '@scripts/mint-token.ts';
import { createTestDatabase, insertErrorSource, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

type Captured = TokenCliIo & { stdout: string[]; stderr: string[] };

function capture(): Captured {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { stdout, stderr, out: (line) => stdout.push(line), err: (line) => stderr.push(line) };
}

const OPTIONS = { publicUrl: 'https://desk.example.com' };

async function withDatabase(run: (deps: AuthDeps) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    await run(await resolveAuthDeps(scope));
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function mint(deps: AuthDeps, argv: string[]): Promise<Captured & { code: number }> {
  const io = capture();
  const code = await runTokenCli(deps, argv, io, OPTIONS);
  return { ...io, code };
}

function tokenLine(result: Captured): string {
  const lines = result.stdout.filter((line) => line.startsWith('dsk_'));
  expect(lines).toHaveLength(1);
  return lines[0] ?? '';
}

describe('token:mint CLI', () => {
  test.concurrent('creates the user and prints the plaintext once, storing only its hash', async () => {
    await withDatabase(async (deps) => {
      const result = await mint(deps, ['--login', 'alice', '--role', 'admin', '--name', 'verify']);

      expect(result.code).toBe(0);
      const plaintext = tokenLine(result);
      expect(plaintext).toMatch(/^dsk_[A-Za-z0-9_-]{43}$/);
      expect(result.stdout).toEqual([
        plaintext,
        `claude mcp add --transport http desk https://desk.example.com/mcp --header "Authorization: Bearer ${'$'}{DESK_MCP_TOKEN}"`,
      ]);
      expect(result.stderr.join('\n')).not.toContain(plaintext);
      const [user] = await deps.db.select().from(users).where(eq(users.handle, 'alice'));
      expect(user).toMatchObject({
        handle: 'alice',
        githubLogin: 'alice',
        role: 'admin',
        internalTeam: true,
        createdBy: 'system:token-cli',
      });
      const rows = await deps.db.select().from(apiTokens);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ name: 'verify', tokenHash: hashToken(plaintext), scopes: ['admin'] });
      expect(JSON.stringify(rows)).not.toContain(plaintext);
      expect(await verifyToken(deps, plaintext)).toMatchObject({ handle: 'alice', role: 'admin', via: 'token' });
    });
  });

  test.concurrent('defaults to a member token for a new login with a 90-day life', async () => {
    await withDatabase(async (deps) => {
      const result = await mint(deps, ['--login', 'bob']);

      expect(result.code).toBe(0);
      const principal = await verifyToken(deps, tokenLine(result));
      expect(principal?.role).toBe('member');
      const days = ((principal?.expiresAt.epochMilliseconds ?? 0) - deps.clock.nowMs()) / 86_400_000;
      expect(Math.round(days)).toBe(90);
    });
  });

  test.concurrent('reuses an existing user and gives an existing admin an admin token', async () => {
    await withDatabase(async (deps) => {
      const userId = await insertUser(deps, { login: 'Alice', role: 'admin' });

      const result = await mint(deps, ['--login', 'alice', '--ttl-days', '7']);

      expect(result.code).toBe(0);
      expect(await verifyToken(deps, tokenLine(result))).toMatchObject({ userId, role: 'admin' });
      expect(await deps.db.select().from(users)).toHaveLength(1);
    });
  });

  test.concurrent('refuses --role admin for another login when an admin exists, unless --force-admin', async () => {
    await withDatabase(async (deps) => {
      expect((await mint(deps, ['--login', 'alice', '--role', 'admin'])).code).toBe(0);

      const refused = await mint(deps, ['--login', 'bob', '--role', 'admin']);
      const [bobAfterRefusal] = await deps.db.select().from(users).where(eq(users.handle, 'bob'));
      const forced = await mint(deps, ['--login', 'bob', '--role', 'admin', '--force-admin']);
      const again = await mint(deps, ['--login', 'alice', '--role', 'admin']);

      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain('error: admin_exists');
      expect(refused.stdout).toEqual([]);
      expect(bobAfterRefusal).toBeUndefined();
      expect(forced.code).toBe(0);
      expect(await verifyToken(deps, tokenLine(forced))).toMatchObject({ handle: 'bob', role: 'admin' });
      expect(again.code).toBe(0);
    });
  });

  test.concurrent('refuses to promote an existing member to admin while an admin exists', async () => {
    await withDatabase(async (deps) => {
      await insertUser(deps, { login: 'alice', role: 'admin' });
      await insertUser(deps, { login: 'bob', role: 'member' });

      const refused = await mint(deps, ['--login', 'bob', '--role', 'admin']);
      const [bob] = await deps.db.select().from(users).where(eq(users.handle, 'bob'));

      expect(refused.stderr).toContain('error: admin_exists');
      expect(bob?.role).toBe('member');
      expect(await deps.db.select().from(apiTokens)).toEqual([]);
    });
  });

  test.concurrent('lets two concurrent first-admin mints produce exactly one admin', async () => {
    await withDatabase(async (deps) => {
      const results = await Promise.all([
        mint(deps, ['--login', 'alice', '--role', 'admin']),
        mint(deps, ['--login', 'bob', '--role', 'admin']),
      ]);

      expect(results.map((result) => result.code).sort()).toEqual([0, 1]);
      expect(await deps.db.select().from(users).where(eq(users.role, 'admin'))).toHaveLength(1);
    });
  });

  test.concurrent('gives an admin who asks for --role member a member token and keeps the user admin', async () => {
    await withDatabase(async (deps) => {
      await insertUser(deps, { login: 'alice', role: 'admin' });

      const result = await mint(deps, ['--login', 'alice', '--role', 'member']);
      const [alice] = await deps.db.select().from(users).where(eq(users.handle, 'alice'));

      expect(await verifyToken(deps, tokenLine(result))).toMatchObject({ role: 'member' });
      expect(alice?.role).toBe('admin');
    });
  });

  test.concurrent.each([
    ['a disabled user', { login: 'carol', role: 'member', disabled: true } as const, 'user_disabled'],
    ['a collector user', { login: 'collector-dev', role: 'collector' } as const, 'collector_user'],
  ])('refuses %s', async (_case, user, code) => {
    await withDatabase(async (deps) => {
      await insertUser(deps, user);

      const result = await mint(deps, ['--login', user.login]);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`error: ${code}`);
      expect(await deps.db.select().from(apiTokens)).toEqual([]);
    });
  });

  test.concurrent.each([
    ['no --login', []],
    ['an invalid login', ['--login', 'not a login']],
    ['an unknown role', ['--login', 'alice', '--role', 'collector']],
    ['a ttl out of range', ['--login', 'alice', '--ttl-days', '366']],
    ['a non-numeric ttl', ['--login', 'alice', '--ttl-days', 'soon']],
    ['an unknown flag', ['--login', 'alice', '--admin']],
    ['a whole token to --revoke', ['--revoke', `dsk_${'a'.repeat(43)}`]],
    ['--list with --login and --collector', ['--list', '--login', 'alice', '--collector', 'dev']],
    ['--revoke with --login and --collector', ['--revoke', 'dsk_abcd', '--login', 'alice', '--collector', 'dev']],
    ['--list --collector with a bad error source key', ['--list', '--collector', 'Not A Key']],
    ['--revoke --collector with a bad error source key', ['--revoke', 'dsk_abcd', '--collector', 'Not A Key']],
  ])('exits 2 with usage for %s', async (_case, argv) => {
    await withDatabase(async (deps) => {
      const result = await mint(deps, argv);

      expect(result.code).toBe(2);
      expect(result.stdout).toEqual([]);
      expect(result.stderr.join('\n')).toContain('usage:');
      expect(await deps.db.select().from(users)).toEqual([]);
    });
  });

  test.concurrent('never echoes a whole token from a rejected argument', async () => {
    await withDatabase(async (deps) => {
      const plaintext = `dsk_${'Q'.repeat(43)}`;

      const positional = await mint(deps, [plaintext]);
      const asFlag = await mint(deps, ['--login', 'alice', `--${plaintext}`]);

      expect(positional.code).toBe(2);
      expect(asFlag.code).toBe(2);
      expect([...positional.stderr, ...asFlag.stderr].join('\n')).not.toContain(plaintext);
      expect(positional.stderr.join('\n')).toContain('dsk_QQQQ…');
    });
  });

  test.concurrent('--revoke <prefix> revokes the token so it no longer verifies', async () => {
    await withDatabase(async (deps) => {
      const plaintext = tokenLine(await mint(deps, ['--login', 'alice', '--role', 'admin']));

      const result = await mint(deps, ['--revoke', plaintext.slice(0, 8)]);
      const repeat = await mint(deps, ['--revoke', plaintext.slice(0, 8)]);

      expect(result.code).toBe(0);
      expect(result.stdout.join('\n')).toContain(`revoked ${plaintext.slice(0, 8)}`);
      expect(result.stdout.join('\n')).not.toContain(plaintext);
      expect(await verifyToken(deps, plaintext)).toBeNull();
      const [row] = await deps.db.select().from(apiTokens);
      expect(row?.updatedBy).toBe('system:token-cli');
      expect(repeat.code).toBe(1);
      expect(repeat.stderr).toContain('error: token_not_found');
    });
  });

  test.concurrent('--revoke refuses an ambiguous prefix and accepts a token id instead', async () => {
    await withDatabase(async (deps) => {
      const first = tokenLine(await mint(deps, ['--login', 'alice']));
      const second = tokenLine(await mint(deps, ['--login', 'alice', '--name', 'second']));
      const shared = first.slice(0, 8);
      await deps.db.update(apiTokens).set({ prefix: shared });
      const [target] = await deps.db
        .select()
        .from(apiTokens)
        .where(eq(apiTokens.tokenHash, hashToken(second)));

      const ambiguous = await mint(deps, ['--revoke', shared]);
      const byId = await mint(deps, ['--revoke', target?.id ?? '']);

      expect(ambiguous.code).toBe(1);
      expect(ambiguous.stderr).toContain('error: ambiguous_prefix');
      expect(byId.code).toBe(0);
      expect(await verifyToken(deps, second)).toBeNull();
      expect(await verifyToken(deps, first)).not.toBeNull();
    });
  });

  test.concurrent('--list --login shows prefixes and states but never a plaintext or hash', async () => {
    await withDatabase(async (deps) => {
      const active = tokenLine(await mint(deps, ['--login', 'alice', '--name', 'laptop']));
      const revoked = tokenLine(await mint(deps, ['--login', 'alice', '--name', 'old']));
      await mint(deps, ['--revoke', revoked.slice(0, 8)]);

      const result = await mint(deps, ['--list', '--login', 'alice']);
      const output = result.stdout.join('\n');

      expect(result.code).toBe(0);
      expect(output).toContain(active.slice(0, 8));
      expect(output).toMatch(/laptop\s+member\s+active/);
      expect(output).toMatch(/old\s+member\s+revoked/);
      expect(output).not.toContain(active);
      expect(output).not.toContain(hashToken(active));
    });
  });

  test.concurrent('--list for an unknown login exits 1 user_not_found', async () => {
    await withDatabase(async (deps) => {
      const result = await mint(deps, ['--list', '--login', 'nobody']);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain('error: user_not_found');
    });
  });

  test.concurrent(
    '--collector mints a collector token for an existing error source, and refuses an unknown one',
    async () => {
      await withDatabase(async (deps) => {
        await insertErrorSource(deps, 'dev');

        const minted = await mint(deps, ['--collector', 'dev']);
        const missing = await mint(deps, ['--collector', 'nowhere']);

        expect(minted.code).toBe(0);
        const token = tokenLine(minted);
        const [row] = await deps.db
          .select()
          .from(apiTokens)
          .where(eq(apiTokens.prefix, token.slice(0, 8)));
        expect(row?.scopes).toEqual(['collector']);
        expect(minted.stderr.join('\n')).not.toContain(token);
        expect(missing.code).toBe(1);
        expect(missing.stderr).toContain('error: error_source_not_found');
      });
    },
  );

  test.concurrent('--collector keeps minting past the two of a source and says so', async () => {
    await withDatabase(async (deps) => {
      await insertErrorSource(deps, 'dev');

      const first = await mint(deps, ['--collector', 'dev']);
      const second = await mint(deps, ['--collector', 'dev']);
      const third = await mint(deps, ['--collector', 'dev']);

      expect([first.code, second.code, third.code]).toEqual([0, 0, 0]);
      expect(tokenLine(third)).toMatch(/^dsk_/);
      expect([...first.stderr, ...second.stderr].join('\n')).not.toContain('at most 2');
      expect(third.stderr).toContain(
        'note: 3 collector tokens of this source work; a source is meant to have at most 2: revoke those no collector uses (--revoke)',
      );
    });
  });

  test.concurrent(
    '--list --collector shows the error source collector tokens, mints nothing and never prints a plaintext or hash',
    async () => {
      await withDatabase(async (deps) => {
        await insertErrorSource(deps, 'staging');
        await insertErrorSource(deps, 'production');
        const active = tokenLine(
          await mint(deps, ['--collector', 'staging', '--name', 'current', '--ttl-days', '365']),
        );
        const old = tokenLine(await mint(deps, ['--collector', 'staging', '--name', 'old']));
        const other = tokenLine(await mint(deps, ['--collector', 'production']));
        await mint(deps, ['--revoke', old.slice(0, 8), '--collector', 'staging']);
        const before = await deps.db.select().from(apiTokens);

        const result = await mint(deps, ['--list', '--collector', 'staging']);
        const output = result.stdout.join('\n');
        const after = await deps.db.select().from(apiTokens);

        expect(result.code).toBe(0);
        expect(result.stdout[0]).toBe('collector-staging (collector): 2 token(s)');
        expect(output).toMatch(/current\s+collector\s+active\s+expires \S+\s+last used never\s+id [0-9a-f-]{36}/);
        expect(output).toMatch(/old\s+collector\s+revoked/);
        expect(output).toContain(active.slice(0, 8));
        expect(output).toContain(old.slice(0, 8));
        expect(output).not.toContain(other.slice(0, 8));
        for (const plaintext of [active, old, other]) {
          expect(output).not.toContain(plaintext);
          expect(output).not.toContain(hashToken(plaintext));
        }
        expect(result.stdout.filter((line) => /^dsk_[A-Za-z0-9_-]{43}$/.test(line))).toEqual([]);
        expect(after).toEqual(before);
      });
    },
  );

  test.concurrent('--list --collector for an error source with no token exits 0 with an empty list', async () => {
    await withDatabase(async (deps) => {
      await insertErrorSource(deps, 'staging');

      const result = await mint(deps, ['--list', '--collector', 'staging']);

      expect(result.code).toBe(0);
      expect(result.stdout).toEqual(['collector-staging (collector): 0 token(s)']);
      expect(await deps.db.select().from(users)).toEqual([]);
      expect(await deps.db.select().from(apiTokens)).toEqual([]);
    });
  });

  test.concurrent('--list --collector for an unknown error source exits 1 error_source_not_found', async () => {
    await withDatabase(async (deps) => {
      const result = await mint(deps, ['--list', '--collector', 'nowhere']);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain('error: error_source_not_found');
      expect(result.stdout).toEqual([]);
    });
  });

  test.concurrent(
    '--list --login collector-<key> still finds no user: a collector user has no github login',
    async () => {
      await withDatabase(async (deps) => {
        await insertErrorSource(deps, 'staging');
        await mint(deps, ['--collector', 'staging']);

        const result = await mint(deps, ['--list', '--login', 'collector-staging']);

        expect(result.code).toBe(1);
        expect(result.stderr).toContain('error: user_not_found');
      });
    },
  );

  test.concurrent(
    '--revoke --collector revokes a token of that error source and nothing of another error source',
    async () => {
      await withDatabase(async (deps) => {
        await insertErrorSource(deps, 'staging');
        await insertErrorSource(deps, 'production');
        const staging = tokenLine(await mint(deps, ['--collector', 'staging']));
        const production = tokenLine(await mint(deps, ['--collector', 'production']));

        const crossed = await mint(deps, ['--revoke', production.slice(0, 8), '--collector', 'staging']);
        const revoked = await mint(deps, ['--revoke', staging.slice(0, 8), '--collector', 'staging']);
        const repeat = await mint(deps, ['--revoke', staging.slice(0, 8), '--collector', 'staging']);

        expect(crossed.code).toBe(1);
        expect(crossed.stderr).toContain('error: token_not_found');
        expect(await verifyToken(deps, production)).not.toBeNull();
        expect(revoked.code).toBe(0);
        expect(revoked.stdout.join('\n')).toContain(`revoked ${staging.slice(0, 8)}`);
        expect(revoked.stdout.join('\n')).toContain('collector-staging');
        expect(revoked.stdout.join('\n')).not.toContain(staging);
        expect(await verifyToken(deps, staging)).toBeNull();
        expect(repeat.code).toBe(1);
        expect(repeat.stderr).toContain('error: token_not_found');
      });
    },
  );

  test.concurrent('--revoke --collector narrows an ambiguous prefix to the one error source', async () => {
    await withDatabase(async (deps) => {
      await insertErrorSource(deps, 'staging');
      await insertErrorSource(deps, 'production');
      const staging = tokenLine(await mint(deps, ['--collector', 'staging']));
      const production = tokenLine(await mint(deps, ['--collector', 'production']));
      const shared = staging.slice(0, 8);
      await deps.db.update(apiTokens).set({ prefix: shared });

      const ambiguous = await mint(deps, ['--revoke', shared]);
      const narrowed = await mint(deps, ['--revoke', shared, '--collector', 'staging']);

      expect(ambiguous.code).toBe(1);
      expect(ambiguous.stderr).toContain('error: ambiguous_prefix');
      expect(narrowed.code).toBe(0);
      expect(await verifyToken(deps, staging)).toBeNull();
      expect(await verifyToken(deps, production)).not.toBeNull();
    });
  });

  test.concurrent('--revoke --collector never touches a human token and an unknown error source exits 1', async () => {
    await withDatabase(async (deps) => {
      await insertErrorSource(deps, 'staging');
      const human = tokenLine(await mint(deps, ['--login', 'alice']));

      const crossHuman = await mint(deps, ['--revoke', human.slice(0, 8), '--collector', 'staging']);
      const unknown = await mint(deps, ['--revoke', human.slice(0, 8), '--collector', 'nowhere']);

      expect(crossHuman.code).toBe(1);
      expect(crossHuman.stderr).toContain('error: token_not_found');
      expect(unknown.code).toBe(1);
      expect(unknown.stderr).toContain('error: error_source_not_found');
      expect(await verifyToken(deps, human)).not.toBeNull();
    });
  });
});
