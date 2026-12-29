import { migrateDeskDatabase } from '@desk/database/migrate.ts';
import { apiTokens } from '@desk/database/schemas/api-tokens.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { type UserRole, users } from '@desk/database/schemas/users.ts';
import { seedDefaultProject, seedWorkflow } from '@desk/database/seed.ts';
import { type AuthDeps, issueToken } from '@desk/domain/auth.ts';
import type { PayloadProfile, SourceKind } from '@desk/domain/source-kinds.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import { deskDb } from '@desk/resources/drizzle.ts';
import type { PullSource } from '@desk/scan/adapters/adapter.ts';
import { SOURCE_KINDS } from '@desk/scan/adapters/kinds.ts';
import { type DateUtility, dateUtility } from '@desk/utilities/date.ts';
import { idUtility } from '@desk/utilities/id.ts';
import { randomUtility } from '@desk/utilities/random.ts';
import type { PrivacyProfile } from '@desk/utilities/redact.ts';
import { createScope, type Lite } from '@pumped-fn/lite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import type { Temporal } from 'temporal-polyfill';
import type { StartedTestContainer } from 'testcontainers';
import { inject } from 'vitest';

declare module 'vitest' {
  interface ProvidedContext {
    deskAdminUrl: string;
  }
}

export type TestDatabaseState = 'empty' | 'migrated' | 'seeded';

export type TestDatabase = {
  name: string;
  url: string;
  dispose(): Promise<void>;
};

const TEMPLATES: Record<Exclude<TestDatabaseState, 'empty'>, string> = {
  migrated: 'desk_template_migrated',
  seeded: 'desk_template_seeded',
};

const STOP_TIMEOUT = 10_000;

function databaseUrl(adminUrl: string, name: string): string {
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

function adminClient(adminUrl: string): postgres.Sql {
  return postgres(adminUrl, { max: 1, onnotice: () => undefined });
}

function quoteIdent(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`refusing database name ${name}`);
  return `"${name}"`;
}

async function createDatabase(adminUrl: string, name: string, template: string | null): Promise<void> {
  const admin = adminClient(adminUrl);
  try {
    const from = template === null ? '' : ` TEMPLATE ${quoteIdent(template)}`;
    await admin.unsafe(`CREATE DATABASE ${quoteIdent(name)}${from}`);
  } finally {
    await admin.end();
  }
}

async function dropDatabase(adminUrl: string, name: string): Promise<void> {
  const admin = adminClient(adminUrl);
  try {
    await admin.unsafe(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`);
  } finally {
    await admin.end();
  }
}

export async function startPostgres(): Promise<{ adminUrl: string; stop(): Promise<void> }> {
  const [{ Wait }, { PostgreSqlContainer }] = await Promise.all([
    import('testcontainers'),
    import('@testcontainers/postgresql'),
  ]);
  const container: StartedTestContainer = await new PostgreSqlContainer('postgres:18-trixie')
    .withUsername('postgres')
    .withPassword('test')
    .withDatabase('postgres')
    .withEnvironment({ POSTGRES_INITDB_ARGS: '--no-sync --locale=C.UTF-8' })
    .withCommand(['-c', 'fsync=off', '-c', 'full_page_writes=off', '-c', 'max_connections=300'])
    .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
    .withStartupTimeout(120_000)
    .start();
  const adminUrl = `postgres://postgres:test@${container.getHost()}:${container.getMappedPort(5432)}/postgres`;
  return {
    adminUrl,
    stop: async () => {
      await container.stop({ remove: true, timeout: STOP_TIMEOUT });
    },
  };
}

export async function prepareTemplates(adminUrl: string): Promise<void> {
  await createDatabase(adminUrl, TEMPLATES.migrated, null);
  await migrateDeskDatabase(databaseUrl(adminUrl, TEMPLATES.migrated));
  await createDatabase(adminUrl, TEMPLATES.seeded, TEMPLATES.migrated);

  const scope = createScope();
  const client = postgres(databaseUrl(adminUrl, TEMPLATES.seeded), { max: 1, onnotice: () => undefined });
  try {
    const ids = await scope.resolve(idUtility);
    const clock = await scope.resolve(dateUtility);
    const db = drizzle(client);
    const deps = { ids, now: clock.nowDate(), actor: 'system' };
    await seedWorkflow(db, deps);
    await seedDefaultProject(db, deps);
  } finally {
    await client.end();
    await scope.dispose();
  }
}

async function setEveryProjectPrivacy(url: string, profile: PrivacyProfile): Promise<void> {
  const client = postgres(url, { max: 1, onnotice: () => undefined });
  try {
    await drizzle(client).update(projects).set({ privacy: profile });
  } finally {
    await client.end();
  }
}

let counter = 0;

export async function createTestDatabase(state: TestDatabaseState, privacy?: PrivacyProfile): Promise<TestDatabase> {
  const adminUrl = inject('deskAdminUrl');
  counter += 1;
  const suffix = `${process.pid}_${process.hrtime.bigint()}_${counter}`;
  const name = `desk_test_${suffix}`;
  await createDatabase(adminUrl, name, state === 'empty' ? null : TEMPLATES[state]);
  const url = databaseUrl(adminUrl, name);
  if (privacy !== undefined) await setEveryProjectPrivacy(url, privacy);
  return { name, url, dispose: () => dropDatabase(adminUrl, name) };
}

export type TestDeps = AuthDeps & { sourceKinds: readonly SourceKind<PullSource>[] };

export async function resolveAuthDeps(scope: Lite.Scope): Promise<TestDeps> {
  const [db, clock, ids, random] = await Promise.all([
    scope.resolve(deskDb),
    scope.resolve(dateUtility),
    scope.resolve(idUtility),
    scope.resolve(randomUtility),
  ]);
  return { db, clock, ids, random, sourceKinds: SOURCE_KINDS };
}

export function clockAt(base: DateUtility, instant: Temporal.Instant): DateUtility {
  return {
    ...base,
    now: () => instant,
    nowMs: () => instant.epochMilliseconds,
    nowIso: () => instant.toString(),
    nowDate: () => base.toDate(instant),
  };
}

export type TestUserInput = {
  login: string;
  role: UserRole;
  disabled?: boolean;
  internalTeam?: boolean;
  verified?: boolean;
};

const VERIFIED_GITHUB_ID_BASE = 4_000_000;
let verifiedCount = 0;

export async function insertUser(deps: AuthDeps, input: TestUserInput): Promise<string> {
  const id = deps.ids.generate();
  verifiedCount += 1;
  await deps.db.insert(users).values({
    id,
    handle: input.login,
    githubLogin: input.role === 'collector' ? null : input.login,
    githubId: input.verified === true ? VERIFIED_GITHUB_ID_BASE + verifiedCount : null,
    role: input.role,
    disabled: input.disabled ?? false,
    internalTeam: input.internalTeam ?? false,
    createdAt: deps.clock.nowDate(),
    createdBy: 'test',
  });
  return id;
}

export type SourceEnvironment = { environmentTag?: string; environment?: string };
export type ErrorSourceOptions = SourceEnvironment & {
  project?: string;
  payload?: PayloadProfile | null;
  enabled?: boolean;
  services?: string[];
  kind?: 'victoria' | 'collector';
  settings?: Record<string, unknown>;
};

export const TEST_LOGS_URL = 'http://victoria-logs.test';
export const TEST_TRACES_URL = 'http://victoria-traces.test';

export function testSourceColumns(key: string, options: ErrorSourceOptions = {}) {
  const environmentTag = options.environmentTag ?? key;
  const kind = options.kind ?? 'collector';
  const ofKind =
    kind === 'victoria'
      ? { logsUrl: TEST_LOGS_URL, tracesUrl: TEST_TRACES_URL }
      : { payload: options.payload ?? 'redacted' };
  return {
    kind,
    settings: { environmentTag, ...ofKind, ...options.settings },
    environment: options.environment ?? environmentTag,
    services: options.services ?? [],
    enabled: options.enabled ?? true,
  };
}

export async function changeSourceSettings(
  db: DbExecutor,
  key: string,
  changes: Record<string, unknown>,
): Promise<void> {
  const [row] = await db
    .select({ settings: errorSources.settings })
    .from(errorSources)
    .where(eq(errorSources.key, key));
  if (row === undefined) throw new Error(`no error source ${key}`);
  const merged = Object.entries({ ...row.settings, ...changes }).filter(([, value]) => value !== null);
  await db
    .update(errorSources)
    .set({ settings: Object.fromEntries(merged) })
    .where(eq(errorSources.key, key));
}

export async function insertErrorSource(
  deps: Pick<AuthDeps, 'clock' | 'ids'> & { db: DbExecutor },
  key: string,
  options: ErrorSourceOptions = {},
): Promise<string> {
  const id = deps.ids.generate();
  const [project] = await deps.db
    .select({ id: projects.id })
    .from(projects)
    .where(options.project === undefined ? eq(projects.isDefault, true) : eq(projects.key, options.project))
    .limit(1);
  if (project === undefined) throw new Error(`no project for error source ${key}`);
  await deps.db.insert(errorSources).values({
    id,
    projectId: project.id,
    key,
    displayName: key,
    ...testSourceColumns(key, options),
    createdAt: deps.clock.nowDate(),
    createdBy: 'test',
  });
  return id;
}

const BEYOND_EVERY_CLOCK = new Date('2100-01-01T00:00:00Z');

export type MintTokenOptions = {
  scope?: UserRole;
  ttlDays?: number;
  errorSourceId?: string | null;
  name?: string;
};

export async function mintTokenFor(deps: AuthDeps, userId: string, options: MintTokenOptions = {}): Promise<string> {
  const [user] = await deps.db.select({ role: users.role }).from(users).where(eq(users.id, userId));
  if (user === undefined) throw new Error(`mintTokenFor: no user ${userId}`);
  const issued = await issueToken(deps, {
    userId,
    name: options.name ?? 'test token',
    scope: options.scope ?? user.role,
    ttlDays: options.ttlDays ?? 30,
    errorSourceId: options.errorSourceId ?? null,
    actor: 'test',
  });
  if (options.ttlDays === undefined) {
    await deps.db.update(apiTokens).set({ expiresAt: BEYOND_EVERY_CLOCK }).where(eq(apiTokens.id, issued.row.id));
  }
  return issued.plaintext;
}
