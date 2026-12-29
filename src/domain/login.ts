import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { DeskDb } from '@desk/database/schema.ts';
import { oauthStates } from '@desk/database/schemas/oauth-states.ts';
import { sessions } from '@desk/database/schemas/sessions.ts';
import { users } from '@desk/database/schemas/users.ts';
import { type AuthDeps, LOGIN_ACTOR, type SessionPrincipal } from '@desk/domain/auth.ts';
import { type Asked, keepVisit } from '@desk/domain/visits.ts';
import { and, desc, eq, gt, isNotNull, isNull, lt, ne, or, sql } from 'drizzle-orm';
import type { Temporal } from 'temporal-polyfill';

type OAuthResult<T> = { status: 'ok'; data: T } | { status: 'error'; code: string; httpStatus: number | null };

export type GithubIdentity = {
  id: number;
  login: string;
  name: string | null;
  avatarUrl: string | null;
  email: string | null;
};

export type GithubOAuthPort = {
  authorizeUrl(input: { state: string; codeChallenge: string; redirectUri: string }): string;
  exchangeCode(input: {
    code: string;
    codeVerifier: string;
    redirectUri: string;
  }): Promise<OAuthResult<{ accessToken: string; expiresIn: number | null }>>;
  getUser(accessToken: string): Promise<OAuthResult<GithubIdentity>>;
  getOrgMembership(accessToken: string, org: string): Promise<OAuthResult<{ state: string } | null>>;
};

export type AccessPolicy = {
  mode: 'org' | 'org-or-list' | 'list';
  org: string | null;
  allowedLogins: string[];
};

export type SessionDeps = AuthDeps & { sessionSecret: string };

export type LoginDeps = SessionDeps & {
  oauth: GithubOAuthPort;
  access: AccessPolicy;
  publicUrl: string;
};

export const SESSION_IDLE_DAYS = 7;
export const SESSION_ABSOLUTE_DAYS = 30;
export const OAUTH_STATE_TTL_MINUTES = 10;
export const CALLBACK_PATH = '/api/auth/github/callback';

const SECRET_BYTES = 32;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const SESSION_TOUCH_THROTTLE_SECONDS = 60;
const STALE_STATE_RETENTION_HOURS = 24;
const USER_AGENT_MAX = 256;

export type LoginRefusalReason = 'state' | 'provider' | 'not_allowed' | 'account_conflict';

export type IssuedSession = {
  cookieValue: string;
  sessionId: string;
  userId: string;
  expiresAt: Temporal.Instant;
  absoluteExpiresAt: Temporal.Instant;
};

export type LoginResult =
  | { status: 'ok'; session: IssuedSession; returnTo: string; login: string }
  | { status: 'refused'; reason: LoginRefusalReason; detail: string };

export type SessionView = {
  id: string;
  userId: string;
  handle: string;
  githubLogin: string | null;
  userAgent: string | null;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  absoluteExpiresAt: string;
};

function randomSecret(deps: AuthDeps): string {
  return Buffer.from(deps.random.bytes(SECRET_BYTES)).toString('base64url');
}

function keyedHash(secret: string, purpose: 'session' | 'oauth-state', value: string): string {
  return createHmac('sha256', secret).update(`${purpose}:${value}`, 'utf8').digest('hex');
}

function sameDigest(leftHex: string, rightHex: string): boolean {
  const left = createHash('sha256').update(leftHex).digest();
  const right = createHash('sha256').update(rightHex).digest();
  return timingSafeEqual(left, right);
}

function earlierOf(left: Temporal.Instant, right: Temporal.Instant): Temporal.Instant {
  return left.epochMilliseconds <= right.epochMilliseconds ? left : right;
}

export function callbackUrl(publicUrl: string): string {
  return new URL(CALLBACK_PATH, publicUrl).toString();
}

export function sanitizeReturnTo(publicUrl: string, raw: string | null | undefined): string {
  if (raw == null || !raw.startsWith('/') || raw.startsWith('//') || raw.startsWith('/\\')) return '/';
  if ([...raw].some((char) => char === '\\' || char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)) return '/';
  const origin = new URL(publicUrl).origin;
  let resolved: URL;
  try {
    resolved = new URL(raw, origin);
  } catch {
    return '/';
  }
  const path = resolved.pathname;
  if (resolved.origin !== origin || path.startsWith('//') || path.startsWith('/\\')) return '/';
  return `${path}${resolved.search}${resolved.hash}`;
}

export async function startLogin(
  deps: LoginDeps,
  input: { returnTo: string | null | undefined },
): Promise<{ redirect: string; state: string; stateRow: { id: string; expiresAt: Temporal.Instant } }> {
  const now = deps.clock.now();
  const state = randomSecret(deps);
  const codeVerifier = randomSecret(deps);
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
  const expiresAt = now.add({ minutes: OAUTH_STATE_TTL_MINUTES });
  const id = deps.ids.generate();
  await deps.db
    .update(oauthStates)
    .set({ deletedAt: deps.clock.toDate(now), deletedBy: LOGIN_ACTOR })
    .where(
      and(
        isNull(oauthStates.deletedAt),
        lt(oauthStates.expiresAt, deps.clock.toDate(now.subtract({ hours: STALE_STATE_RETENTION_HOURS }))),
      ),
    );
  await deps.db.insert(oauthStates).values({
    id,
    stateHash: keyedHash(deps.sessionSecret, 'oauth-state', state),
    codeVerifier,
    returnTo: sanitizeReturnTo(deps.publicUrl, input.returnTo),
    expiresAt: deps.clock.toDate(expiresAt),
    createdAt: deps.clock.toDate(now),
    createdBy: LOGIN_ACTOR,
  });
  const redirect = deps.oauth.authorizeUrl({ state, codeChallenge, redirectUri: callbackUrl(deps.publicUrl) });
  return { redirect, state, stateRow: { id, expiresAt } };
}

function refused(reason: LoginRefusalReason, detail: string): LoginResult {
  return { status: 'refused', reason, detail };
}

async function consumeState(deps: LoginDeps, state: string) {
  const now = deps.clock.nowDate();
  const [row] = await deps.db
    .update(oauthStates)
    .set({ consumedAt: now, updatedAt: now, updatedBy: LOGIN_ACTOR })
    .where(
      and(
        eq(oauthStates.stateHash, keyedHash(deps.sessionSecret, 'oauth-state', state)),
        isNull(oauthStates.consumedAt),
        isNull(oauthStates.deletedAt),
        gt(oauthStates.expiresAt, now),
      ),
    )
    .returning();
  return row ?? null;
}

async function isInvited(deps: LoginDeps, identity: GithubIdentity): Promise<boolean> {
  const [invited] = await deps.db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        isNotNull(users.invitedAt),
        isNull(users.deletedAt),
        eq(users.disabled, false),
        ne(users.role, 'collector'),
        or(
          eq(users.githubId, identity.id),
          and(isNull(users.githubId), sql`lower(${users.githubLogin}) = lower(${identity.login})`),
        ),
      ),
    )
    .limit(1);
  return invited !== undefined;
}

export type SignInRule = 'invitation' | 'organization-or-invitation';

export function signInRule({ mode, org }: AccessPolicy): SignInRule {
  return mode === 'list' || org === null ? 'invitation' : 'organization-or-invitation';
}

async function isAllowed(
  deps: LoginDeps,
  accessToken: string,
  identity: GithubIdentity,
): Promise<{ status: 'allowed' | 'denied'; detail: string } | { status: 'error'; detail: string }> {
  const { mode, org, allowedLogins } = deps.access;
  const login = identity.login;
  const listed = allowedLogins.some((allowed) => allowed.toLowerCase() === login.toLowerCase());
  if (mode !== 'org' && listed) return { status: 'allowed', detail: 'listed login' };
  if (await isInvited(deps, identity)) return { status: 'allowed', detail: 'invited by an admin' };
  if (mode === 'list' || org === null) return { status: 'denied', detail: 'login not in the allow-list' };
  const membership = await deps.oauth.getOrgMembership(accessToken, org);
  if (membership.status === 'error') {
    return { status: 'error', detail: `membership read failed (${membership.code} ${membership.httpStatus})` };
  }
  if (membership.data === null) return { status: 'denied', detail: `not a member of ${org}` };
  if (membership.data.state !== 'active') {
    return { status: 'denied', detail: `membership of ${org} is ${membership.data.state}` };
  }
  return { status: 'allowed', detail: `active member of ${org}` };
}

type Transaction = Parameters<Parameters<DeskDb['transaction']>[0]>[0];
type UserRow = typeof users.$inferSelect;

type LinkedUser = { status: 'ok'; user: UserRow } | { status: 'not_allowed' | 'account_conflict'; detail: string };

async function findLinkedUser(tx: Transaction, identity: GithubIdentity): Promise<UserRow | null> {
  const [byId] = await tx.select().from(users).where(eq(users.githubId, identity.id)).limit(1).for('update');
  if (byId !== undefined) return byId;
  const [preAuthorised] = await tx
    .select()
    .from(users)
    .where(and(sql`lower(${users.githubLogin}) = lower(${identity.login})`, isNull(users.githubId)))
    .limit(1)
    .for('update');
  return preAuthorised ?? null;
}

async function upsertGithubUser(deps: LoginDeps, identity: GithubIdentity): Promise<LinkedUser> {
  const now = deps.clock.nowDate();
  return deps.db.transaction(async (tx): Promise<LinkedUser> => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`github-login:${identity.id}`}))`);
    const existing = await findLinkedUser(tx, identity);
    if (existing !== null) {
      if (existing.deletedAt !== null || existing.disabled) return { status: 'not_allowed', detail: 'user disabled' };
      if (existing.role === 'collector') return { status: 'account_conflict', detail: 'login belongs to a collector' };
      const [conflict] = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(sql`lower(${users.githubLogin}) = lower(${identity.login})`, sql`${users.id} <> ${existing.id}`))
        .limit(1);
      if (conflict !== undefined) return { status: 'account_conflict', detail: 'login held by another user row' };
      const [updated] = await tx
        .update(users)
        .set({
          githubId: identity.id,
          githubLogin: identity.login,
          displayName: identity.name ?? existing.displayName,
          avatarUrl: identity.avatarUrl,
          email: identity.email ?? existing.email,
          updatedAt: now,
          updatedBy: LOGIN_ACTOR,
        })
        .where(eq(users.id, existing.id))
        .returning();
      if (updated === undefined) throw new Error('github user update returned no row');
      return { status: 'ok', user: updated };
    }
    const [created] = await tx
      .insert(users)
      .values({
        id: deps.ids.generate(),
        handle: identity.login,
        displayName: identity.name,
        email: identity.email,
        role: 'member',
        internalTeam: true,
        githubLogin: identity.login,
        githubId: identity.id,
        avatarUrl: identity.avatarUrl,
        createdAt: now,
        createdBy: LOGIN_ACTOR,
      })
      .onConflictDoNothing()
      .returning();
    if (created === undefined) return { status: 'account_conflict', detail: 'handle or login already taken' };
    return { status: 'ok', user: created };
  });
}

async function createSession(deps: LoginDeps, userId: string, userAgent: string | null): Promise<IssuedSession> {
  const now = deps.clock.now();
  const cookieValue = randomSecret(deps);
  const absoluteExpiresAt = now.add({ hours: 24 * SESSION_ABSOLUTE_DAYS });
  const expiresAt = earlierOf(now.add({ hours: 24 * SESSION_IDLE_DAYS }), absoluteExpiresAt);
  const sessionId = deps.ids.generate();
  await deps.db.insert(sessions).values({
    id: sessionId,
    userId,
    secretHash: keyedHash(deps.sessionSecret, 'session', cookieValue),
    lastSeenAt: deps.clock.toDate(now),
    expiresAt: deps.clock.toDate(expiresAt),
    absoluteExpiresAt: deps.clock.toDate(absoluteExpiresAt),
    userAgent: userAgent === null ? null : userAgent.slice(0, USER_AGENT_MAX),
    createdAt: deps.clock.toDate(now),
    createdBy: userId,
  });
  return { cookieValue, sessionId, userId, expiresAt, absoluteExpiresAt };
}

export async function completeLogin(
  deps: LoginDeps,
  input: { state: string | null; expectedState: string | null; code: string | null; userAgent: string | null },
): Promise<LoginResult> {
  const { state, expectedState, code } = input;
  if (state === null || state === '' || expectedState === null || expectedState === '') {
    return refused('state', 'state or browser binding missing');
  }
  const stateHash = keyedHash(deps.sessionSecret, 'oauth-state', state);
  if (!sameDigest(stateHash, keyedHash(deps.sessionSecret, 'oauth-state', expectedState))) {
    return refused('state', 'state does not match the browser binding');
  }
  const stateRow = await consumeState(deps, state);
  if (stateRow === null) return refused('state', 'state unknown, expired or already used');
  if (code === null || code === '') return refused('provider', 'no authorization code');

  const redirectUri = callbackUrl(deps.publicUrl);
  const grant = await deps.oauth.exchangeCode({ code, codeVerifier: stateRow.codeVerifier, redirectUri });
  if (grant.status === 'error') return refused('provider', `code exchange failed (${grant.code})`);
  const identity = await deps.oauth.getUser(grant.data.accessToken);
  if (identity.status === 'error') return refused('provider', `user read failed (${identity.code})`);
  const login = identity.data.login;

  const access = await isAllowed(deps, grant.data.accessToken, identity.data);
  if (access.status === 'error') return refused('provider', `${login}: ${access.detail}`);
  if (access.status === 'denied') return refused('not_allowed', `${login}: ${access.detail}`);

  const linked = await upsertGithubUser(deps, identity.data);
  if (linked.status !== 'ok') return refused(linked.status, `${login}: ${linked.detail}`);
  const session = await createSession(deps, linked.user.id, input.userAgent);
  return { status: 'ok', session, returnTo: stateRow.returnTo, login };
}

export async function resolveSession(
  deps: SessionDeps,
  cookieValue: string,
  asked: Asked = { byPerson: true },
): Promise<SessionPrincipal | null> {
  if (!SECRET_PATTERN.test(cookieValue)) return null;
  const now = deps.clock.now();
  const nowDate = deps.clock.toDate(now);
  const [found] = await deps.db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(
      and(
        eq(sessions.secretHash, keyedHash(deps.sessionSecret, 'session', cookieValue)),
        isNull(sessions.revokedAt),
        isNull(sessions.deletedAt),
        gt(sessions.expiresAt, nowDate),
        gt(sessions.absoluteExpiresAt, nowDate),
      ),
    )
    .limit(1);
  if (found === undefined) return null;
  const { session, user } = found;
  if (user.disabled || user.deletedAt !== null || user.role === 'collector') return null;

  const absoluteExpiresAt = deps.clock.fromDate(session.absoluteExpiresAt);
  let expiresAt = deps.clock.fromDate(session.expiresAt);
  const sinceSeen = now.since(deps.clock.fromDate(session.lastSeenAt)).total('seconds');
  if (sinceSeen >= SESSION_TOUCH_THROTTLE_SECONDS) {
    expiresAt = earlierOf(now.add({ hours: 24 * SESSION_IDLE_DAYS }), absoluteExpiresAt);
    await deps.db
      .update(sessions)
      .set({ lastSeenAt: nowDate, expiresAt: deps.clock.toDate(expiresAt) })
      .where(eq(sessions.id, session.id));
  }
  if (asked.byPerson) await keepVisit(deps, user.id, user);
  return {
    via: 'session',
    sessionId: session.id,
    userId: user.id,
    handle: user.handle,
    role: user.role,
    expiresAt,
  };
}

export async function revokeSession(
  deps: AuthDeps,
  input: { sessionId: string; actor: string },
): Promise<'revoked' | 'not_found'> {
  const now = deps.clock.nowDate();
  const [updated] = await deps.db
    .update(sessions)
    .set({ revokedAt: now, updatedAt: now, updatedBy: input.actor })
    .where(and(eq(sessions.id, input.sessionId), isNull(sessions.revokedAt), isNull(sessions.deletedAt)))
    .returning({ id: sessions.id });
  return updated === undefined ? 'not_found' : 'revoked';
}

export async function listSessions(deps: AuthDeps, input: { userId: string | null }): Promise<SessionView[]> {
  const now = deps.clock.nowDate();
  const rows = await deps.db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(
      and(
        isNull(sessions.revokedAt),
        isNull(sessions.deletedAt),
        gt(sessions.expiresAt, now),
        gt(sessions.absoluteExpiresAt, now),
        input.userId === null ? undefined : eq(sessions.userId, input.userId),
        eq(users.disabled, false),
        isNull(users.deletedAt),
      ),
    )
    .orderBy(desc(sessions.lastSeenAt));
  const iso = (value: Date): string => deps.clock.fromDate(value).toString();
  return rows.map(({ session, user }) => ({
    id: session.id,
    userId: session.userId,
    handle: user.handle,
    githubLogin: user.githubLogin,
    userAgent: session.userAgent,
    createdAt: iso(session.createdAt),
    lastSeenAt: iso(session.lastSeenAt),
    expiresAt: iso(session.expiresAt),
    absoluteExpiresAt: iso(session.absoluteExpiresAt),
  }));
}
