import { createHash, timingSafeEqual } from 'node:crypto';
import type { DeskDb } from '@desk/database/schema.ts';
import { apiTokens } from '@desk/database/schemas/api-tokens.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { oauthClients } from '@desk/database/schemas/oauth-clients.ts';
import { oauthGrants } from '@desk/database/schemas/oauth-grants.ts';
import { sessions } from '@desk/database/schemas/sessions.ts';
import { settings } from '@desk/database/schemas/settings.ts';
import { type UserRole, userRoleEnum, users } from '@desk/database/schemas/users.ts';
import { revokeGrantRows } from '@desk/domain/oauth-revocation.ts';
import { type ProjectAccess, seesEveryProject, visibleRecords } from '@desk/domain/project-access.ts';
import type { DbExecutor } from '@desk/domain/ticket-context.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import type { IdUtility } from '@desk/utilities/id.ts';
import type { RandomUtility } from '@desk/utilities/random.ts';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, max, or, sql } from 'drizzle-orm';
import type { Temporal } from 'temporal-polyfill';
import { z } from 'zod';

export type AuthDeps = {
  db: DeskDb;
  clock: DateUtility;
  ids: IdUtility;
  random: RandomUtility;
};

type PrincipalBase = {
  userId: string;
  handle: string;
  role: UserRole;
  expiresAt: Temporal.Instant;
};

export type TokenPrincipal = PrincipalBase & { via: 'token'; tokenId: string; errorSourceId: string | null };
export type SessionPrincipal = PrincipalBase & { via: 'session'; sessionId: string };
export type Principal = TokenPrincipal | SessionPrincipal;

export type HumanRole = Exclude<UserRole, 'collector'>;

export type OAuthClientView = { id: string; name: string };

export type SignInView = { since: string; latestExpiresAt: string; project: string | null; readOnly: boolean };

export type EndedBy = 'holder' | 'other' | 'desk';

export type TokenView = {
  id: string;
  userId: string;
  name: string;
  prefix: string;
  scopes: UserRole[];
  errorSourceId: string | null;
  oauthClient: OAuthClientView | null;
  signIn: SignInView | null;
  endedBy: EndedBy | null;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
  createdBy: string;
};

export const LOGIN_ACTOR = 'system:github-login';

export type CameBy = 'invitation' | 'sign_in' | 'setup' | 'first_admin';

export type UserView = {
  id: string;
  handle: string;
  displayName: string | null;
  email: string | null;
  role: UserRole;
  githubLogin: string | null;
  avatarUrl: string | null;
  disabled: boolean;
  internalTeam: boolean;
  invitedAt: string | null;
  signedIn: boolean;
  cameBy: CameBy;
  lastSeenAt?: string | null;
  lastBrowserAt?: string | null;
  lastClientAt?: string | null;
  lastClientName?: string | null;
  lastClientSignIn?: boolean;
  createdAt: string;
};

export const HUMAN_ROLES: readonly HumanRole[] = ['admin', 'member'];
export const ALL_ROLES: readonly UserRole[] = userRoleEnum.enumValues;
export const TOKEN_PREFIX = 'dsk_';
export const MAX_TOKEN_TTL_DAYS = 365;
export const BOOTSTRAP_SETTING_KEY = 'bootstrap_used_at';
export const ENV_BOOTSTRAP_SETTING_KEY = 'bootstrap_env_admin';
export const GITHUB_LOGIN_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

const TOKEN_SECRET_BYTES = 32;
export const TOKEN_PATTERN = /^dsk_[A-Za-z0-9_-]{43}$/;
const DISPLAY_PREFIX_LENGTH = 8;
const LAST_USED_THROTTLE_SECONDS = 60;
const HUMAN_RANK: Record<HumanRole, number> = { member: 1, admin: 2 };
const ScopesSchema = z.array(z.enum(userRoleEnum.enumValues)).length(1);

const CANONICAL_BEARER = /^Bearer ([^\s,]+)$/i;

export function canonicalBearer(authorization: string | null | undefined): string | null {
  return CANONICAL_BEARER.exec(authorization ?? '')?.[1] ?? null;
}

export function hashToken(plaintext: string): string {
  return createHash('sha256').update(plaintext, 'utf8').digest('hex');
}

export function newSecret(random: RandomUtility, prefix: string): { plaintext: string; hash: string } {
  const plaintext = `${prefix}${Buffer.from(random.bytes(TOKEN_SECRET_BYTES)).toString('base64url')}`;
  return { plaintext, hash: hashToken(plaintext) };
}

export function newTokenMaterial(random: RandomUtility): { plaintext: string; hash: string; prefix: string } {
  const secret = newSecret(random, TOKEN_PREFIX);
  return { ...secret, prefix: secret.plaintext.slice(0, DISPLAY_PREFIX_LENGTH) };
}

export function digestsEqual(leftHex: string, rightHex: string): boolean {
  const left = Buffer.from(leftHex, 'hex');
  const right = Buffer.from(rightHex, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

export function bootstrapTokenMatches(expected: string, provided: string): boolean {
  return digestsEqual(hashToken(expected), hashToken(provided));
}

export function effectiveRole(userRole: UserRole, tokenScope: UserRole): UserRole | null {
  if (userRole === 'collector' || tokenScope === 'collector') return userRole === tokenScope ? 'collector' : null;
  return HUMAN_RANK[tokenScope] <= HUMAN_RANK[userRole] ? tokenScope : userRole;
}

function iso(clock: DateUtility, value: Date): string {
  return clock.fromDate(value).toString();
}

function isoOrNull(clock: DateUtility, value: Date | null): string | null {
  return value === null ? null : iso(clock, value);
}

type ApiTokenRow = typeof apiTokens.$inferSelect;
type UserRow = typeof users.$inferSelect;

function revokerOf(holderId: string, revokedBy: string | null): EndedBy {
  return revokedBy === holderId ? 'holder' : 'other';
}

function toTokenView(clock: DateUtility, row: ApiTokenRow): TokenView {
  const scopes = ScopesSchema.safeParse(row.scopes);
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    prefix: row.prefix,
    scopes: scopes.success ? scopes.data : [],
    errorSourceId: row.errorSourceId,
    oauthClient: null,
    signIn: null,
    endedBy: row.revokedAt === null ? null : revokerOf(row.userId, row.updatedBy),
    expiresAt: iso(clock, row.expiresAt),
    lastUsedAt: isoOrNull(clock, row.lastUsedAt),
    revokedAt: isoOrNull(clock, row.revokedAt),
    createdAt: iso(clock, row.createdAt),
    createdBy: row.createdBy,
  };
}

function cameBy(row: UserRow): CameBy {
  if (row.invitedAt !== null) return 'invitation';
  return row.createdBy === LOGIN_ACTOR ? 'sign_in' : 'setup';
}

const SetupMarker = z.union([
  z.object({ githubLogin: z.string() }).transform((marker) => marker.githubLogin),
  z.object({ logins: z.array(z.string()) }).transform((marker) => marker.logins[0] ?? null),
]);

async function firstAdminId(db: DbExecutor): Promise<string | null> {
  const [marker] = await db
    .select({ value: settings.value })
    .from(settings)
    .where(inArray(settings.key, [BOOTSTRAP_SETTING_KEY, ENV_BOOTSTRAP_SETTING_KEY]))
    .orderBy(asc(settings.createdAt))
    .limit(1);
  const login = SetupMarker.safeParse(marker?.value).data ?? null;
  if (login === null) return null;
  const [found] = await db
    .select({ id: users.id })
    .from(users)
    .where(sql`lower(coalesce(${users.githubLogin}, ${users.handle})) = lower(${login})`)
    .limit(1);
  return found?.id ?? null;
}

function toUserView(clock: DateUtility, row: UserRow, firstAdmin: string | null): UserView {
  return {
    id: row.id,
    handle: row.handle,
    displayName: row.displayName,
    email: row.email,
    role: row.role,
    githubLogin: row.githubLogin,
    avatarUrl: row.avatarUrl,
    disabled: row.disabled,
    internalTeam: row.internalTeam,
    invitedAt: row.invitedAt === null ? null : iso(clock, row.invitedAt),
    signedIn: row.githubId !== null,
    cameBy: row.id === firstAdmin ? 'first_admin' : cameBy(row),
    createdAt: iso(clock, row.createdAt),
  };
}

export type IssueTokenInput = {
  userId: string;
  name: string;
  scope: UserRole;
  ttlDays: number;
  errorSourceId: string | null;
  actor: string;
};

export async function issueToken(
  deps: AuthDeps,
  input: IssueTokenInput,
): Promise<{ plaintext: string; row: TokenView }> {
  if (!Number.isInteger(input.ttlDays) || input.ttlDays < 1 || input.ttlDays > MAX_TOKEN_TTL_DAYS) {
    throw new RangeError(`ttlDays must be an integer between 1 and ${MAX_TOKEN_TTL_DAYS}`);
  }
  const { ttlDays, ...token } = input;
  const now = deps.clock.now();
  const expiresAt = deps.clock.toDate(now.add({ hours: 24 * ttlDays }));
  return insertToken(deps.db, deps, { ...token, createdAt: deps.clock.toDate(now), expiresAt });
}

export async function insertToken(
  db: DbExecutor,
  deps: Pick<AuthDeps, 'clock' | 'ids' | 'random'>,
  input: Omit<IssueTokenInput, 'ttlDays'> & { createdAt: Date; expiresAt: Date },
): Promise<{ plaintext: string; row: TokenView }> {
  const material = newTokenMaterial(deps.random);
  const [row] = await db
    .insert(apiTokens)
    .values({
      id: deps.ids.generate(),
      userId: input.userId,
      name: input.name,
      tokenHash: material.hash,
      prefix: material.prefix,
      scopes: [input.scope],
      errorSourceId: input.errorSourceId,
      expiresAt: input.expiresAt,
      createdAt: input.createdAt,
      createdBy: input.actor,
    })
    .returning();
  if (row === undefined) throw new Error('api token insert returned no row');
  return { plaintext: material.plaintext, row: toTokenView(deps.clock, row) };
}

export type VerifyTokenOptions = { oauthSignIn: boolean };

export const PERSONAL_TOKENS_ONLY: VerifyTokenOptions = { oauthSignIn: false };

export async function verifyToken(
  deps: AuthDeps,
  plaintext: string,
  options: VerifyTokenOptions = PERSONAL_TOKENS_ONLY,
): Promise<TokenPrincipal | null> {
  if (!TOKEN_PATTERN.test(plaintext)) return null;
  const digest = hashToken(plaintext);
  const [found] = await deps.db
    .select({ token: apiTokens, user: users })
    .from(apiTokens)
    .innerJoin(users, eq(users.id, apiTokens.userId))
    .where(and(eq(apiTokens.tokenHash, digest), isNull(apiTokens.deletedAt)))
    .limit(1);
  if (found === undefined) return null;
  const { token, user } = found;
  if (!digestsEqual(token.tokenHash, digest)) return null;
  if (token.revokedAt !== null) return null;
  if (token.oauthGrantId !== null && !options.oauthSignIn) return null;
  const expiresAt = deps.clock.fromDate(token.expiresAt);
  if (expiresAt.epochMilliseconds <= deps.clock.nowMs()) return null;
  if (user.disabled || user.deletedAt !== null) return null;
  const scopes = ScopesSchema.safeParse(token.scopes);
  if (!scopes.success) return null;
  const [scope] = scopes.data;
  const role = scope === undefined ? null : effectiveRole(user.role, scope);
  if (role === null) return null;
  return {
    via: 'token',
    userId: user.id,
    handle: user.handle,
    role,
    expiresAt,
    tokenId: token.id,
    errorSourceId: token.errorSourceId,
  };
}

export async function touchLastUsed(deps: AuthDeps, tokenId: string): Promise<void> {
  const now = deps.clock.now();
  const threshold = deps.clock.toDate(now.subtract({ seconds: LAST_USED_THROTTLE_SECONDS }));
  await deps.db
    .update(apiTokens)
    .set({ lastUsedAt: deps.clock.toDate(now) })
    .where(and(eq(apiTokens.id, tokenId), or(isNull(apiTokens.lastUsedAt), lt(apiTokens.lastUsedAt, threshold))));
}

type GrantInfo = {
  grantId: string;
  client: OAuthClientView;
  since: Date;
  expiresAt: Date;
  latestExpiresAt: Date;
  project: string | null;
  readOnly: boolean;
  revokedAt: Date | null;
  revokedReason: string | null;
  updatedBy: string | null;
};

async function loadGrantInfo(db: DeskDb, grantIds: readonly string[]): Promise<Map<string, GrantInfo>> {
  if (grantIds.length === 0) return new Map();
  const rows = await db
    .select({
      grantId: oauthGrants.id,
      clientId: oauthClients.id,
      clientName: oauthClients.name,
      since: oauthGrants.createdAt,
      expiresAt: oauthGrants.expiresAt,
      latestExpiresAt: oauthGrants.absoluteExpiresAt,
      project: oauthGrants.askedProject,
      readOnly: oauthGrants.askedReadOnly,
      revokedAt: oauthGrants.revokedAt,
      revokedReason: oauthGrants.revokedReason,
      updatedBy: oauthGrants.updatedBy,
    })
    .from(oauthGrants)
    .innerJoin(oauthClients, eq(oauthClients.id, oauthGrants.clientId))
    .where(inArray(oauthGrants.id, [...grantIds]));
  return new Map(
    rows.map(({ clientId, clientName, ...row }) => [
      row.grantId,
      { ...row, client: { id: clientId, name: clientName } },
    ]),
  );
}

function latestOf(rows: readonly ApiTokenRow[]): ApiTokenRow | null {
  return rows.reduce<ApiTokenRow | null>((newest, row) => {
    if (newest === null) return row;
    const newer =
      row.createdAt.getTime() > newest.createdAt.getTime() ||
      (row.createdAt.getTime() === newest.createdAt.getTime() && row.id > newest.id);
    return newer ? row : newest;
  }, null);
}

function grantEndedBy(row: ApiTokenRow, grant: GrantInfo): EndedBy | null {
  if (grant.revokedAt === null) return row.revokedAt === null ? null : revokerOf(row.userId, row.updatedBy);
  return grant.revokedReason === 'revoked_by_user' ? revokerOf(row.userId, grant.updatedBy) : 'desk';
}

function grantView(
  clock: DateUtility,
  row: ApiTokenRow,
  siblings: readonly ApiTokenRow[],
  grant: GrantInfo,
): TokenView {
  const base = toTokenView(clock, row);
  const lastUsed = siblings.reduce<Date | null>((latest, sibling) => {
    if (sibling.lastUsedAt === null) return latest;
    return latest === null || sibling.lastUsedAt.getTime() > latest.getTime() ? sibling.lastUsedAt : latest;
  }, null);
  const revokedAt = grant.revokedAt ?? row.revokedAt;
  return {
    ...base,
    oauthClient: grant.client,
    signIn: {
      since: iso(clock, grant.since),
      latestExpiresAt: iso(clock, grant.latestExpiresAt),
      project: grant.project,
      readOnly: grant.readOnly,
    },
    endedBy: grantEndedBy(row, grant),
    expiresAt: iso(clock, grant.expiresAt),
    lastUsedAt: isoOrNull(clock, lastUsed),
    revokedAt: isoOrNull(clock, revokedAt),
  };
}

async function viewsOf(deps: AuthDeps, rows: readonly ApiTokenRow[]): Promise<TokenView[]> {
  const grantIds = [...new Set(rows.flatMap((row) => (row.oauthGrantId === null ? [] : [row.oauthGrantId])))];
  const grants = await loadGrantInfo(deps.db, grantIds);
  const emitted = new Set<string>();
  const views: TokenView[] = [];
  for (const row of rows) {
    if (row.oauthGrantId === null) {
      views.push(toTokenView(deps.clock, row));
      continue;
    }
    const grant = grants.get(row.oauthGrantId);
    if (grant === undefined || emitted.has(row.oauthGrantId)) continue;
    emitted.add(row.oauthGrantId);
    const siblings = rows.filter((candidate) => candidate.oauthGrantId === row.oauthGrantId);
    const newest = latestOf(siblings);
    if (newest !== null) views.push(grantView(deps.clock, newest, siblings, grant));
  }
  return views;
}

type CollectorVisibility = {
  showsSource(errorSourceId: string | null): boolean;
  showsUser(user: { role: UserRole; handle: string }): boolean;
};

async function collectorVisibility(db: DbExecutor, access: ProjectAccess): Promise<CollectorVisibility> {
  if (seesEveryProject(access)) return { showsSource: () => true, showsUser: () => true };
  const sources = await db
    .select({ id: errorSources.id, key: errorSources.key })
    .from(errorSources)
    .where(visibleRecords(access));
  const ids = new Set(sources.map((source) => source.id));
  const handles = new Set(sources.map((source) => collectorHandle(source.key).toLowerCase()));
  return {
    showsSource: (errorSourceId) => errorSourceId === null || ids.has(errorSourceId),
    showsUser: (user) => user.role !== 'collector' || handles.has(user.handle.toLowerCase()),
  };
}

export async function listTokens(
  deps: AuthDeps & { access: ProjectAccess },
  principal: Principal,
): Promise<TokenView[]> {
  const rows = await deps.db
    .select()
    .from(apiTokens)
    .where(
      and(
        isNull(apiTokens.deletedAt),
        or(eq(apiTokens.userId, principal.userId), eq(apiTokens.createdBy, principal.userId)),
      ),
    )
    .orderBy(asc(apiTokens.createdAt));
  const visibility = await collectorVisibility(deps.db, deps.access);
  const views = await viewsOf(
    deps,
    rows.filter((row) => visibility.showsSource(row.errorSourceId)),
  );
  return views.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export async function revokeToken(
  deps: AuthDeps & { access: ProjectAccess },
  input: { tokenId: string; principal: Principal },
): Promise<{ status: 'revoked'; token: TokenView } | { status: 'not_found' }> {
  const { principal } = input;
  const visibility =
    principal.role === 'admin'
      ? undefined
      : or(eq(apiTokens.userId, principal.userId), eq(apiTokens.createdBy, principal.userId));
  const [existing] = await deps.db
    .select()
    .from(apiTokens)
    .where(and(eq(apiTokens.id, input.tokenId), isNull(apiTokens.deletedAt), visibility))
    .limit(1);
  if (existing === undefined) return { status: 'not_found' };
  if (!(await collectorVisibility(deps.db, deps.access)).showsSource(existing.errorSourceId)) {
    return { status: 'not_found' };
  }
  if (existing.oauthGrantId !== null) {
    const grantId = existing.oauthGrantId;
    await deps.db.transaction((tx) =>
      revokeGrantRows(tx, deps.clock, { grantId, reason: 'revoked_by_user', actor: principal.userId }),
    );
    const rows = await deps.db
      .select()
      .from(apiTokens)
      .where(and(eq(apiTokens.oauthGrantId, existing.oauthGrantId), isNull(apiTokens.deletedAt)));
    const [view] = await viewsOf(deps, rows);
    return view === undefined ? { status: 'not_found' } : { status: 'revoked', token: view };
  }
  if (existing.revokedAt !== null) return { status: 'revoked', token: toTokenView(deps.clock, existing) };
  const now = deps.clock.nowDate();
  const [updated] = await deps.db
    .update(apiTokens)
    .set({ revokedAt: now, updatedAt: now, updatedBy: principal.userId })
    .where(eq(apiTokens.id, existing.id))
    .returning();
  if (updated === undefined) return { status: 'not_found' };
  return { status: 'revoked', token: toTokenView(deps.clock, updated) };
}

export async function getUser(deps: AuthDeps, userId: string): Promise<UserView | null> {
  const [row] = await deps.db
    .select()
    .from(users)
    .where(and(eq(users.id, userId), isNull(users.deletedAt)))
    .limit(1);
  return row === undefined ? null : toUserView(deps.clock, row, await firstAdminId(deps.db));
}

type LastUse = { browser: Date | null; client: { at: Date; name: string; signIn: boolean } | null };

async function lastUseByUser(db: DbExecutor): Promise<(userId: string) => LastUse> {
  const signedIn = await db
    .select({ userId: sessions.userId, at: max(sessions.lastSeenAt) })
    .from(sessions)
    .groupBy(sessions.userId);
  const used = await db
    .selectDistinctOn([apiTokens.userId], {
      userId: apiTokens.userId,
      name: apiTokens.name,
      grant: apiTokens.oauthGrantId,
      at: apiTokens.lastUsedAt,
    })
    .from(apiTokens)
    .where(isNotNull(apiTokens.lastUsedAt))
    .orderBy(asc(apiTokens.userId), desc(apiTokens.lastUsedAt), desc(apiTokens.id));
  const browsers = new Map(signedIn.map((row) => [row.userId, row.at]));
  const clients = new Map(
    used.flatMap(({ userId, name, grant, at }) =>
      at === null ? [] : [[userId, { at, name, signIn: grant !== null }] as const],
    ),
  );
  return (userId) => ({ browser: browsers.get(userId) ?? null, client: clients.get(userId) ?? null });
}

function lastUseView(clock: DateUtility, { browser, client }: LastUse) {
  const clientAt = client?.at ?? null;
  const later = browser === null || (clientAt !== null && clientAt > browser) ? clientAt : browser;
  return {
    lastSeenAt: isoOrNull(clock, later),
    lastBrowserAt: isoOrNull(clock, browser),
    lastClientAt: isoOrNull(clock, clientAt),
    lastClientName: client?.name ?? null,
    lastClientSignIn: client?.signIn ?? false,
  };
}

export async function listUsers(deps: AuthDeps & { access: ProjectAccess }): Promise<UserView[]> {
  const rows = await deps.db.select().from(users).where(isNull(users.deletedAt)).orderBy(asc(users.handle));
  const visibility = await collectorVisibility(deps.db, deps.access);
  const lastUse = await lastUseByUser(deps.db);
  const first = await firstAdminId(deps.db);
  return rows
    .filter((row) => visibility.showsUser(row))
    .map((row) => ({ ...toUserView(deps.clock, row, first), ...lastUseView(deps.clock, lastUse(row.id)) }));
}

export type UserPatch = {
  role?: HumanRole | null | undefined;
  disabled?: boolean | null | undefined;
  internalTeam?: boolean | null | undefined;
};

export type UpdateUserResult =
  | { status: 'updated'; user: UserView }
  | { status: 'not_found' }
  | { status: 'collector_user' }
  | { status: 'last_admin' };

export async function updateUser(
  deps: AuthDeps & { access: ProjectAccess },
  input: { userId: string; patch: UserPatch; actor: string },
): Promise<UpdateUserResult> {
  const { patch } = input;
  const visibility = await collectorVisibility(deps.db, deps.access);
  return deps.db.transaction(async (tx) => {
    const activeAdmins = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.role, 'admin'), eq(users.disabled, false), isNull(users.deletedAt)))
      .for('update');
    const [target] = await tx
      .select()
      .from(users)
      .where(and(eq(users.id, input.userId), isNull(users.deletedAt)))
      .limit(1)
      .for('update');
    if (target === undefined || !visibility.showsUser(target)) return { status: 'not_found' };
    const requestedRole = patch.role ?? null;
    const marksTeam = patch.internalTeam === true;
    if (target.role === 'collector' && (requestedRole !== null || marksTeam)) return { status: 'collector_user' };
    const nextRole = requestedRole ?? target.role;
    const nextDisabled = patch.disabled ?? target.disabled;
    const staysActiveAdmin = nextRole === 'admin' && !nextDisabled;
    const isActiveAdmin = activeAdmins.some((admin) => admin.id === target.id);
    if (isActiveAdmin && !staysActiveAdmin && activeAdmins.length <= 1) return { status: 'last_admin' };
    const [updated] = await tx
      .update(users)
      .set({
        role: nextRole,
        disabled: nextDisabled,
        internalTeam: patch.internalTeam ?? target.internalTeam,
        updatedAt: deps.clock.nowDate(),
        updatedBy: input.actor,
      })
      .where(eq(users.id, target.id))
      .returning();
    if (updated === undefined) return { status: 'not_found' };
    return { status: 'updated', user: toUserView(deps.clock, updated, await firstAdminId(tx)) };
  });
}

export type InviteUserResult =
  | { status: 'invited'; created: boolean; user: UserView }
  | { status: 'here'; user: UserView }
  | { status: 'already_invited'; user: UserView }
  | { status: 'locked_out'; user: UserView }
  | { status: 'invalid_login' }
  | { status: 'login_taken' };

export async function inviteUser(
  deps: AuthDeps,
  input: { githubLogin: string; role: HumanRole; internalTeam: boolean; actor: string },
): Promise<InviteUserResult> {
  const login = input.githubLogin.trim();
  if (!GITHUB_LOGIN_PATTERN.test(login)) return { status: 'invalid_login' };
  const now = deps.clock.nowDate();
  return deps.db.transaction(async (tx): Promise<InviteUserResult> => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`github-invite:${login.toLowerCase()}`}))`);
    const [existing] = await tx
      .select()
      .from(users)
      .where(sql`lower(${users.githubLogin}) = lower(${login})`)
      .limit(1)
      .for('update');
    if (existing !== undefined) {
      if (existing.deletedAt !== null) return { status: 'login_taken' };
      const first = await firstAdminId(tx);
      const known = () => toUserView(deps.clock, existing, first);
      if (!existing.disabled && (await hasBeenHere(tx, existing))) return { status: 'here', user: known() };
      if (existing.invitedAt !== null) return { status: 'already_invited', user: known() };
      if (existing.disabled) return { status: 'locked_out', user: known() };
      const role = input.role === 'admin' && existing.role === 'member' ? input.role : existing.role;
      const [invited] = await tx
        .update(users)
        .set({
          role,
          invitedAt: now,
          invitedBy: input.actor,
          internalTeam: input.internalTeam,
          updatedAt: now,
          updatedBy: input.actor,
        })
        .where(eq(users.id, existing.id))
        .returning();
      if (invited === undefined) throw new Error('user invite update returned no row');
      return { status: 'invited', created: false, user: toUserView(deps.clock, invited, first) };
    }
    const [created] = await tx
      .insert(users)
      .values({
        id: deps.ids.generate(),
        handle: login,
        githubLogin: login,
        role: input.role,
        internalTeam: input.internalTeam,
        invitedAt: now,
        invitedBy: input.actor,
        createdAt: now,
        createdBy: input.actor,
      })
      .onConflictDoNothing()
      .returning();
    if (created === undefined) return { status: 'login_taken' };
    return { status: 'invited', created: true, user: toUserView(deps.clock, created, null) };
  });
}

type Transaction = Parameters<Parameters<DeskDb['transaction']>[0]>[0];

async function hasBeenHere(tx: Transaction, row: UserRow): Promise<boolean> {
  if (row.githubId !== null) return true;
  const used = await tx
    .select({ id: apiTokens.id })
    .from(apiTokens)
    .where(and(eq(apiTokens.userId, row.id), isNotNull(apiTokens.lastUsedAt)))
    .limit(1);
  return used.length > 0;
}

export type AdminGrant = { status: 'created' | 'promoted'; user: UserView };

async function grantAdmin(
  tx: Transaction,
  deps: AuthDeps,
  input: { login: string; actor: string; now: Date },
): Promise<AdminGrant> {
  const { login, actor, now } = input;
  const [existing] = await tx
    .select()
    .from(users)
    .where(and(sql`lower(${users.githubLogin}) = lower(${login})`, isNull(users.deletedAt)))
    .limit(1)
    .for('update');
  if (existing !== undefined) {
    const [promoted] = await tx
      .update(users)
      .set({ role: 'admin', disabled: false, internalTeam: true, updatedAt: now, updatedBy: actor })
      .where(eq(users.id, existing.id))
      .returning();
    if (promoted === undefined) throw new Error('admin promotion returned no row');
    return { status: 'promoted', user: toUserView(deps.clock, promoted, null) };
  }
  const [created] = await tx
    .insert(users)
    .values({
      id: deps.ids.generate(),
      handle: login,
      githubLogin: login,
      role: 'admin',
      internalTeam: true,
      createdAt: now,
      createdBy: actor,
    })
    .returning();
  if (created === undefined) throw new Error('admin insert returned no row');
  return { status: 'created', user: toUserView(deps.clock, created, null) };
}

export type BootstrapResult = AdminGrant | { status: 'already_used' } | { status: 'invalid_login' };

export async function bootstrapAdmin(
  deps: AuthDeps,
  input: { githubLogin: string; actor: string },
): Promise<BootstrapResult> {
  const login = input.githubLogin.trim();
  if (!GITHUB_LOGIN_PATTERN.test(login)) return { status: 'invalid_login' };
  const now = deps.clock.nowDate();
  return deps.db.transaction(async (tx) => {
    const claimed = await tx
      .insert(settings)
      .values({
        key: BOOTSTRAP_SETTING_KEY,
        value: { at: iso(deps.clock, now), githubLogin: login, by: input.actor },
        createdAt: now,
        createdBy: input.actor,
      })
      .onConflictDoNothing({ target: settings.key })
      .returning({ key: settings.key });
    if (claimed.length === 0) return { status: 'already_used' };
    return grantAdmin(tx, deps, { login, actor: input.actor, now });
  });
}

const EnvBootstrapMarker = z.object({ logins: z.array(z.string()) });

export type EnvBootstrapResult =
  | AdminGrant
  | { status: 'already_applied' }
  | { status: 'invalid_login' }
  | { status: 'not_configured' };

export async function applyBootstrapAdminFromEnv(
  deps: AuthDeps,
  adminLogin: string | null,
): Promise<EnvBootstrapResult> {
  if (adminLogin === null) return { status: 'not_configured' };
  const login = adminLogin.trim();
  if (!GITHUB_LOGIN_PATTERN.test(login)) return { status: 'invalid_login' };
  const actor = 'system:bootstrap-env';
  const now = deps.clock.nowDate();
  return deps.db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${ENV_BOOTSTRAP_SETTING_KEY}))`);
    const [marker] = await tx.select().from(settings).where(eq(settings.key, ENV_BOOTSTRAP_SETTING_KEY)).limit(1);
    const previous = EnvBootstrapMarker.safeParse(marker?.value);
    const applied = previous.success ? previous.data.logins : [];
    const normalized = login.toLowerCase();
    if (applied.includes(normalized)) return { status: 'already_applied' };
    const granted = await grantAdmin(tx, deps, { login, actor, now });
    const value = { logins: [...applied, normalized], lastAppliedAt: iso(deps.clock, now) };
    await tx
      .insert(settings)
      .values({ key: ENV_BOOTSTRAP_SETTING_KEY, value, createdAt: now, createdBy: actor })
      .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: now, updatedBy: actor } });
    return granted;
  });
}

export async function findAdmin(db: DbExecutor, login: string | null): Promise<{ id: string; handle: string } | null> {
  const [found] = await db
    .select({ id: users.id, handle: users.handle })
    .from(users)
    .where(
      and(
        eq(users.role, 'admin'),
        eq(users.disabled, false),
        isNull(users.deletedAt),
        login === null ? undefined : sql`lower(coalesce(${users.githubLogin}, ${users.handle})) = lower(${login})`,
      ),
    )
    .orderBy(asc(users.createdAt), asc(users.id))
    .limit(1);
  return found ?? null;
}

export function collectorHandle(errorSourceKey: string): string {
  return `collector-${errorSourceKey}`;
}

export type CollectorUserResult =
  | { status: 'ok'; userId: string; errorSourceId: string }
  | { status: 'error_source_not_found' }
  | { status: 'collector_unavailable' };

export async function ensureCollectorUser(
  deps: Pick<AuthDeps, 'clock' | 'ids'> & { db: DbExecutor; access: ProjectAccess },
  input: { errorSourceKey: string; actor: string },
): Promise<CollectorUserResult> {
  const [errorSource] = await deps.db
    .select({ id: errorSources.id, key: errorSources.key })
    .from(errorSources)
    .where(and(eq(errorSources.key, input.errorSourceKey), isNull(errorSources.deletedAt), visibleRecords(deps.access)))
    .limit(1);
  if (errorSource === undefined) return { status: 'error_source_not_found' };
  const handle = collectorHandle(errorSource.key);
  await deps.db
    .insert(users)
    .values({
      id: deps.ids.generate(),
      handle,
      displayName: `Collector ${errorSource.key}`,
      role: 'collector',
      createdAt: deps.clock.nowDate(),
      createdBy: input.actor,
    })
    .onConflictDoNothing();
  const [user] = await deps.db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        sql`lower(${users.handle}) = lower(${handle})`,
        eq(users.role, 'collector'),
        eq(users.disabled, false),
        isNull(users.deletedAt),
      ),
    )
    .limit(1);
  if (user === undefined) return { status: 'collector_unavailable' };
  return { status: 'ok', userId: user.id, errorSourceId: errorSource.id };
}
