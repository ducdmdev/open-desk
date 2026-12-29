import { parseArgs } from 'node:util';
import { migrateDeskDatabase } from '@desk/database/migrate.ts';
import { apiTokens } from '@desk/database/schemas/api-tokens.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { type UserRole, users } from '@desk/database/schemas/users.ts';
import {
  type AuthDeps,
  collectorHandle,
  ensureCollectorUser,
  GITHUB_LOGIN_PATTERN,
  type HumanRole,
  issueToken,
  MAX_TOKEN_TTL_DAYS,
  TOKEN_PREFIX,
} from '@desk/domain/auth.ts';
import { listCollectorTokens } from '@desk/domain/collector-tokens.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { MAX_SOURCE_TOKENS } from '@desk/domain/source-kinds.ts';
import { deskDatabaseUrl, deskDb } from '@desk/resources/drizzle.ts';
import { dateUtility } from '@desk/utilities/date.ts';
import { idUtility } from '@desk/utilities/id.ts';
import { randomUtility } from '@desk/utilities/random.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { and, asc, eq, isNull, ne, sql } from 'drizzle-orm';
import { z } from 'zod';

export type TokenCliIo = { out(line: string): void; err(line: string): void };
export type TokenCliOptions = { publicUrl: string };

const ACTOR = 'system:token-cli';
const MINT_LOCK_KEY = 'desk.token-cli.mint';
const DEFAULT_TTL_DAYS = 90;
const DEFAULT_NAME = 'cli';
const PREFIX_LENGTH = 8;
const PREFIX_PATTERN = /^dsk_[A-Za-z0-9_-]{4}$/;
const TOKEN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const USAGE = [
  'usage: task token:mint -- --login <githubLogin> [--role admin|member] [--name <name>] [--ttl-days <1-365>] [--force-admin] [--url <public url>]',
  '       task token:mint -- --list --login <githubLogin>',
  '       task token:mint -- --list --collector <errorSourceKey>',
  '       task token:mint -- --revoke <first 8 characters (dsk_xxxx) | token id> [--login <githubLogin> | --collector <errorSourceKey>]',
  '       task token:mint -- --collector <errorSourceKey> [--name <name>] [--ttl-days <1-365>]',
].join('\n');

const HumanRoleSchema = z.enum(['admin', 'member']);
const TtlSchema = z.coerce.number().int().min(1).max(MAX_TOKEN_TTL_DAYS);

type MintArgs = {
  mode: 'mint';
  login: string;
  role: HumanRole | null;
  name: string;
  ttlDays: number;
  forceAdmin: boolean;
  url: string | null;
};
type ListArgs = { mode: 'list'; login: string };
type ListCollectorArgs = { mode: 'list-collector'; errorSourceKey: string };
type TokenOwner = { kind: 'login'; login: string } | { kind: 'collector'; errorSourceKey: string };
type RevokeArgs = { mode: 'revoke'; target: string; owner: TokenOwner | null };
type CollectorArgs = { mode: 'collector'; errorSourceKey: string; name: string; ttlDays: number };
type CliArgs = MintArgs | ListArgs | ListCollectorArgs | RevokeArgs | CollectorArgs;

const OPTIONS = {
  login: { type: 'string' },
  role: { type: 'string' },
  name: { type: 'string' },
  'ttl-days': { type: 'string' },
  'force-admin': { type: 'boolean' },
  url: { type: 'string' },
  list: { type: 'boolean' },
  revoke: { type: 'string' },
  collector: { type: 'string' },
} as const;

const ERROR_SOURCE_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

class UsageError extends Error {}

const TOKEN_LIKE = /dsk_[A-Za-z0-9_-]{5,}/g;

function maskTokens(text: string): string {
  return text.replace(TOKEN_LIKE, (match) => `${match.slice(0, PREFIX_LENGTH)}…`);
}

function readValues(argv: readonly string[]) {
  try {
    return parseArgs({ args: [...argv], options: OPTIONS, strict: true, allowPositionals: false }).values;
  } catch (error) {
    throw new UsageError(maskTokens(error instanceof Error ? error.message : 'invalid arguments'));
  }
}

function tokenOwner(login: string | null, errorSourceKey: string | null): TokenOwner | null {
  if (login !== null) return { kind: 'login', login };
  if (errorSourceKey !== null) return { kind: 'collector', errorSourceKey };
  return null;
}

function parseCli(argv: readonly string[]): CliArgs {
  const values = readValues(argv);
  const login = values.login?.trim() ?? null;
  if (login !== null && !GITHUB_LOGIN_PATTERN.test(login)) throw new UsageError('--login is not a GitHub login');
  const errorSourceKey = values.collector?.trim() ?? null;
  if (errorSourceKey !== null && !ERROR_SOURCE_KEY_PATTERN.test(errorSourceKey))
    throw new UsageError('--collector takes an error source key');
  if (values.revoke !== undefined) {
    const target = values.revoke.trim();
    if (target.startsWith(TOKEN_PREFIX) && target.length > PREFIX_LENGTH) {
      throw new UsageError('--revoke takes the first 8 characters of the token (dsk_xxxx), never the whole token');
    }
    if (!PREFIX_PATTERN.test(target) && !TOKEN_ID_PATTERN.test(target)) {
      throw new UsageError('--revoke takes a token prefix (dsk_xxxx) or a token id');
    }
    if (login !== null && errorSourceKey !== null)
      throw new UsageError('--revoke takes --login or --collector, not both');
    return { mode: 'revoke', target, owner: tokenOwner(login, errorSourceKey) };
  }
  if (values.list === true && errorSourceKey !== null) {
    if (login !== null) throw new UsageError('--list takes --login or --collector, not both');
    return { mode: 'list-collector', errorSourceKey };
  }
  if (errorSourceKey !== null) {
    const ttl = TtlSchema.safeParse(values['ttl-days'] ?? DEFAULT_TTL_DAYS);
    if (!ttl.success) throw new UsageError(`--ttl-days must be an integer between 1 and ${MAX_TOKEN_TTL_DAYS}`);
    return {
      mode: 'collector',
      errorSourceKey,
      name: values.name?.trim() || `collector ${errorSourceKey}`,
      ttlDays: ttl.data,
    };
  }
  if (login === null) throw new UsageError('--login is required');
  if (values.list === true) return { mode: 'list', login };
  const role = values.role === undefined ? null : HumanRoleSchema.safeParse(values.role);
  if (role !== null && !role.success) throw new UsageError('--role must be admin or member');
  const ttl = TtlSchema.safeParse(values['ttl-days'] ?? DEFAULT_TTL_DAYS);
  if (!ttl.success) throw new UsageError(`--ttl-days must be an integer between 1 and ${MAX_TOKEN_TTL_DAYS}`);
  const name = values.name?.trim() ?? DEFAULT_NAME;
  if (name === '' || name.length > 80) throw new UsageError('--name must be 1 to 80 characters');
  return {
    mode: 'mint',
    login,
    role: role === null ? null : role.data,
    name,
    ttlDays: ttl.data,
    forceAdmin: values['force-admin'] === true,
    url: values.url ?? null,
  };
}

type Refusal = { status: 'refused'; code: string };
type Prepared = { status: 'ok'; userId: string; handle: string; scope: HumanRole; note: string };

const activeUserByLogin = (login: string) =>
  and(sql`lower(${users.githubLogin}) = lower(${login})`, isNull(users.deletedAt));

async function prepareUser(deps: AuthDeps, args: MintArgs): Promise<Prepared | Refusal> {
  return deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${MINT_LOCK_KEY}))`);
    const [existing] = await tx.select().from(users).where(activeUserByLogin(args.login)).limit(1).for('update');
    if (existing?.disabled) return { status: 'refused', code: 'user_disabled' };
    if (existing !== undefined && existing.role === 'collector') return { status: 'refused', code: 'collector_user' };
    const currentRole: HumanRole | null =
      existing === undefined || existing.role === 'collector' ? null : existing.role;
    const wanted: HumanRole = args.role ?? currentRole ?? 'member';
    const escalates = wanted === 'admin' && currentRole !== 'admin';
    if (escalates && !args.forceAdmin) {
      const [admin] = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.role, 'admin'), eq(users.disabled, false), isNull(users.deletedAt)))
        .limit(1);
      if (admin !== undefined) return { status: 'refused', code: 'admin_exists' };
    }
    const now = deps.clock.nowDate();
    if (existing === undefined) {
      const [handleTaken] = await tx
        .select({ role: users.role })
        .from(users)
        .where(sql`lower(${users.handle}) = lower(${args.login})`)
        .limit(1);
      if (handleTaken !== undefined) {
        return { status: 'refused', code: handleTaken.role === 'collector' ? 'collector_user' : 'handle_taken' };
      }
      const id = deps.ids.generate();
      await tx.insert(users).values({
        id,
        handle: args.login,
        githubLogin: args.login,
        role: wanted,
        internalTeam: true,
        createdAt: now,
        createdBy: ACTOR,
      });
      return {
        status: 'ok',
        userId: id,
        handle: args.login,
        scope: wanted,
        note: `created user ${args.login} (${wanted})`,
      };
    }
    if (escalates) {
      await tx
        .update(users)
        .set({ role: 'admin', updatedAt: now, updatedBy: ACTOR })
        .where(and(eq(users.id, existing.id), ne(users.role, 'collector')));
      return {
        status: 'ok',
        userId: existing.id,
        handle: existing.handle,
        scope: 'admin',
        note: `promoted ${existing.handle} to admin`,
      };
    }
    return {
      status: 'ok',
      userId: existing.id,
      handle: existing.handle,
      scope: wanted,
      note: `existing user ${existing.handle} (${currentRole ?? wanted})`,
    };
  });
}

async function mint(deps: AuthDeps, args: MintArgs, io: TokenCliIo, options: TokenCliOptions): Promise<number> {
  const prepared = await prepareUser(deps, args);
  if (prepared.status === 'refused') {
    io.err(`error: ${prepared.code}`);
    if (prepared.code === 'admin_exists') {
      io.err('an admin already exists; pass --force-admin to make another one, or mint a member token');
    }
    return 1;
  }
  const issued = await issueToken(deps, {
    userId: prepared.userId,
    name: args.name,
    scope: prepared.scope,
    ttlDays: args.ttlDays,
    errorSourceId: null,
    actor: ACTOR,
  });
  const base = (args.url ?? options.publicUrl).replace(/\/+$/, '');
  io.err(
    `${prepared.note}; token ${issued.row.prefix} "${issued.row.name}" role ${prepared.scope}, expires ${issued.row.expiresAt}`,
  );
  io.err('the token is shown once, on the next line; store it in DESK_MCP_TOKEN (never in a committed file)');
  io.out(issued.plaintext);
  io.out(`claude mcp add --transport http desk ${base}/mcp --header "Authorization: Bearer \${DESK_MCP_TOKEN}"`);
  return 0;
}

async function mintCollector(deps: AuthDeps, args: CollectorArgs, io: TokenCliIo): Promise<number> {
  const user = await ensureCollectorUser(
    { ...deps, access: SYSTEM_ACCESS },
    { errorSourceKey: args.errorSourceKey, actor: ACTOR },
  );
  if (user.status !== 'ok') {
    io.err(`error: ${user.status}`);
    return 1;
  }
  const issued = await issueToken(deps, {
    userId: user.userId,
    name: args.name,
    scope: 'collector',
    ttlDays: args.ttlDays,
    errorSourceId: user.errorSourceId,
    actor: ACTOR,
  });
  io.err(
    `collector token ${issued.row.prefix} for error source ${args.errorSourceKey}, expires ${issued.row.expiresAt}`,
  );
  io.err("the token is shown once, on the next line; give it only to that error source's collector");
  const held = await listCollectorTokens({ ...deps, access: SYSTEM_ACCESS }, [user.errorSourceId]);
  const now = deps.clock.nowMs();
  const working = (held.get(user.errorSourceId) ?? []).filter(
    (token) => token.expiresAt === null || deps.clock.parseIso(token.expiresAt).epochMilliseconds > now,
  );
  if (working.length > MAX_SOURCE_TOKENS) {
    io.err(
      `note: ${working.length} collector tokens of this source work; a source is meant to have at most ${MAX_SOURCE_TOKENS}: revoke those no collector uses (--revoke)`,
    );
  }
  io.out(issued.plaintext);
  return 0;
}

function tokenState(deps: AuthDeps, row: typeof apiTokens.$inferSelect): 'active' | 'revoked' | 'expired' {
  if (row.revokedAt !== null) return 'revoked';
  return deps.clock.fromDate(row.expiresAt).epochMilliseconds <= deps.clock.nowMs() ? 'expired' : 'active';
}

function scopeOf(row: typeof apiTokens.$inferSelect): UserRole | 'unknown' {
  const parsed = z
    .array(z.enum(['admin', 'member', 'collector']))
    .length(1)
    .safeParse(row.scopes);
  return parsed.success ? (parsed.data[0] ?? 'unknown') : 'unknown';
}

function printTokens(deps: AuthDeps, io: TokenCliIo, header: string, rows: readonly (typeof apiTokens.$inferSelect)[]) {
  io.out(header);
  for (const row of rows) {
    const lastUsed = row.lastUsedAt === null ? 'never' : deps.clock.fromDate(row.lastUsedAt).toString();
    io.out(
      [
        row.prefix,
        row.name,
        scopeOf(row),
        tokenState(deps, row),
        `expires ${deps.clock.fromDate(row.expiresAt).toString()}`,
        `last used ${lastUsed}`,
        `id ${row.id}`,
      ].join('  '),
    );
  }
}

const collectorUserOf = (errorSourceKey: string) =>
  and(
    sql`lower(${users.handle}) = lower(${collectorHandle(errorSourceKey)})`,
    eq(users.role, 'collector'),
    isNull(users.deletedAt),
  );

async function errorSourceExists(deps: AuthDeps, errorSourceKey: string): Promise<boolean> {
  const [errorSource] = await deps.db
    .select({ id: errorSources.id })
    .from(errorSources)
    .where(and(eq(errorSources.key, errorSourceKey), isNull(errorSources.deletedAt)))
    .limit(1);
  return errorSource !== undefined;
}

async function list(deps: AuthDeps, args: ListArgs, io: TokenCliIo): Promise<number> {
  const [user] = await deps.db.select().from(users).where(activeUserByLogin(args.login)).limit(1);
  if (user === undefined) {
    io.err('error: user_not_found');
    return 1;
  }
  const rows = await deps.db
    .select()
    .from(apiTokens)
    .where(and(eq(apiTokens.userId, user.id), isNull(apiTokens.deletedAt)))
    .orderBy(asc(apiTokens.createdAt));
  printTokens(
    deps,
    io,
    `${user.handle} (${user.role}${user.disabled ? ', disabled' : ''}): ${rows.length} token(s)`,
    rows,
  );
  return 0;
}

async function listCollector(deps: AuthDeps, args: ListCollectorArgs, io: TokenCliIo): Promise<number> {
  if (!(await errorSourceExists(deps, args.errorSourceKey))) {
    io.err('error: error_source_not_found');
    return 1;
  }
  const found = await deps.db
    .select({ token: apiTokens })
    .from(apiTokens)
    .innerJoin(users, eq(users.id, apiTokens.userId))
    .where(and(collectorUserOf(args.errorSourceKey), isNull(apiTokens.deletedAt)))
    .orderBy(asc(apiTokens.createdAt));
  printTokens(
    deps,
    io,
    `${collectorHandle(args.errorSourceKey)} (collector): ${found.length} token(s)`,
    found.map((row) => row.token),
  );
  return 0;
}

function ownerCondition(owner: TokenOwner | null) {
  if (owner === null) return undefined;
  return owner.kind === 'login' ? activeUserByLogin(owner.login) : collectorUserOf(owner.errorSourceKey);
}

async function revoke(deps: AuthDeps, args: RevokeArgs, io: TokenCliIo): Promise<number> {
  const byTarget = PREFIX_PATTERN.test(args.target) ? eq(apiTokens.prefix, args.target) : eq(apiTokens.id, args.target);
  if (args.owner?.kind === 'collector' && !(await errorSourceExists(deps, args.owner.errorSourceKey))) {
    io.err('error: error_source_not_found');
    return 1;
  }
  const owner = ownerCondition(args.owner);
  const candidates = await deps.db
    .select({ token: apiTokens, handle: users.handle })
    .from(apiTokens)
    .innerJoin(users, eq(users.id, apiTokens.userId))
    .where(and(byTarget, isNull(apiTokens.deletedAt), isNull(apiTokens.revokedAt), owner));
  if (candidates.length === 0) {
    io.err('error: token_not_found');
    return 1;
  }
  if (candidates.length > 1) {
    io.err('error: ambiguous_prefix');
    for (const candidate of candidates) {
      io.err(`  ${candidate.token.prefix}  ${candidate.token.name}  ${candidate.handle}  id ${candidate.token.id}`);
    }
    io.err('revoke one of them by id: task token:mint -- --revoke <id>');
    return 1;
  }
  const [candidate] = candidates;
  if (candidate === undefined) return 1;
  const now = deps.clock.nowDate();
  await deps.db
    .update(apiTokens)
    .set({ revokedAt: now, updatedAt: now, updatedBy: ACTOR })
    .where(and(eq(apiTokens.id, candidate.token.id), isNull(apiTokens.revokedAt)));
  io.out(
    `revoked ${candidate.token.prefix} "${candidate.token.name}" of ${candidate.handle} (id ${candidate.token.id})`,
  );
  return 0;
}

function usageProblem(argv: readonly string[]): string | null {
  try {
    parseCli(argv);
    return null;
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    return error.message;
  }
}

export async function runTokenCli(
  deps: AuthDeps,
  argv: readonly string[],
  io: TokenCliIo,
  options: TokenCliOptions,
): Promise<number> {
  let args: CliArgs;
  try {
    args = parseCli(argv);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    io.err(`error: ${error.message}`);
    io.err(USAGE);
    return 2;
  }
  if (args.mode === 'list') return list(deps, args, io);
  if (args.mode === 'list-collector') return listCollector(deps, args, io);
  if (args.mode === 'revoke') return revoke(deps, args, io);
  if (args.mode === 'collector') return mintCollector(deps, args, io);
  return mint(deps, args, io, options);
}

const CliEnv = z.object({
  DESK_DATABASE_URL: z.string().nonempty(),
  DESK_PUBLIC_URL: z.string().nullish(),
  DESK_PORT: z.string().nullish(),
});

async function main(): Promise<number> {
  const env = CliEnv.safeParse(process.env);
  if (!env.success) {
    console.error('error: DESK_DATABASE_URL is required');
    return 2;
  }
  const publicUrl =
    env.data.DESK_PUBLIC_URL && env.data.DESK_PUBLIC_URL.trim() !== ''
      ? env.data.DESK_PUBLIC_URL
      : `http://localhost:${env.data.DESK_PORT ?? '3600'}`;
  const problem = usageProblem(process.argv.slice(2));
  if (problem !== null) {
    console.error(`error: ${problem}`);
    console.error(USAGE);
    return 2;
  }
  await migrateDeskDatabase(env.data.DESK_DATABASE_URL);
  const scope = createScope({ presets: [preset(deskDatabaseUrl, env.data.DESK_DATABASE_URL)] });
  try {
    const [db, clock, ids, random] = await Promise.all([
      scope.resolve(deskDb),
      scope.resolve(dateUtility),
      scope.resolve(idUtility),
      scope.resolve(randomUtility),
    ]);
    return await runTokenCli(
      { db, clock, ids, random },
      process.argv.slice(2),
      { out: (line) => process.stdout.write(`${line}\n`), err: (line) => process.stderr.write(`${line}\n`) },
      { publicUrl },
    );
  } finally {
    await scope.dispose();
  }
}

if (import.meta.main) process.exit(await main());
