import { createHash, timingSafeEqual } from 'node:crypto';
import { apiTokens } from '@desk/database/schemas/api-tokens.ts';
import { oauthAuthorizations } from '@desk/database/schemas/oauth-authorizations.ts';
import { oauthClients } from '@desk/database/schemas/oauth-clients.ts';
import { oauthGrants } from '@desk/database/schemas/oauth-grants.ts';
import { oauthRefreshTokens } from '@desk/database/schemas/oauth-refresh-tokens.ts';
import type { UserRole } from '@desk/database/schemas/users.ts';
import { users } from '@desk/database/schemas/users.ts';
import { effectiveRole, hashToken, newSecret, newTokenMaterial } from '@desk/domain/auth.ts';
import { AUTHORIZATION_CODE_PATTERN, type OAuthDeps } from '@desk/domain/oauth-authorizations.ts';
import { sameResource } from '@desk/domain/oauth-endpoints.ts';
import { revokeGrantRows } from '@desk/domain/oauth-revocation.ts';
import type { DeskTx } from '@desk/domain/ticket-context.ts';
import { and, eq, isNull, lt } from 'drizzle-orm';
import type { Temporal } from 'temporal-polyfill';

export const ACCESS_TOKEN_TTL_SECONDS = 3600;
export const GRANT_IDLE_DAYS = 30;
export const GRANT_ABSOLUTE_DAYS = 90;
export const CODE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
export const REFRESH_TOKEN_PATTERN = /^dsr_[A-Za-z0-9_-]{43}$/;
export const OAUTH_TOKEN_ACTOR = 'system:oauth-token';

export type TokenErrorCode = 'invalid_request' | 'invalid_grant' | 'invalid_client' | 'invalid_target';

export type TokenSecurityEvent = 'code_replay' | 'refresh_reuse';

export type TokenFailure = {
  status: 'error';
  error: TokenErrorCode;
  description: string;
  event: TokenSecurityEvent | null;
  grantId: string | null;
};

export type TokenIssued = {
  status: 'issued';
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope: UserRole;
  grantId: string;
};

export type TokenResult = TokenIssued | TokenFailure;

type GrantContext = {
  grantId: string;
  userId: string;
  role: UserRole;
  currentRole: UserRole;
  clientName: string;
  grantExpiresAt: Temporal.Instant;
};

export function failure(
  error: TokenErrorCode,
  description: string,
  extra: { event: TokenSecurityEvent; grantId: string } | null = null,
): TokenFailure {
  return { status: 'error', error, description, event: extra?.event ?? null, grantId: extra?.grantId ?? null };
}

const invalidGrant = (description: string) => failure('invalid_grant', description);

export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'utf8').digest('base64url');
}

function pkceMatches(verifier: string, challenge: string): boolean {
  const computed = Buffer.from(pkceChallenge(verifier));
  const expected = Buffer.from(challenge);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

function earlier(left: Temporal.Instant, right: Temporal.Instant): Temporal.Instant {
  return left.epochMilliseconds <= right.epochMilliseconds ? left : right;
}

async function activeUserRole(tx: DeskTx, userId: string): Promise<UserRole | null> {
  const [user] = await tx
    .select({ role: users.role, disabled: users.disabled, deletedAt: users.deletedAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (user === undefined || user.disabled || user.deletedAt !== null || user.role === 'collector') return null;
  return user.role;
}

async function issuePair(tx: DeskTx, deps: OAuthDeps, context: GrantContext): Promise<TokenIssued> {
  const now = deps.clock.now();
  const nowDate = deps.clock.toDate(now);
  const access = newTokenMaterial(deps.random);
  const refresh = newSecret(deps.random, 'dsr_');
  const accessExpiresAt = earlier(now.add({ seconds: ACCESS_TOKEN_TTL_SECONDS }), context.grantExpiresAt);
  await tx
    .update(apiTokens)
    .set({ deletedAt: nowDate, deletedBy: OAUTH_TOKEN_ACTOR })
    .where(
      and(isNull(apiTokens.deletedAt), eq(apiTokens.oauthGrantId, context.grantId), lt(apiTokens.expiresAt, nowDate)),
    );
  await tx.insert(apiTokens).values({
    id: deps.ids.generate(),
    userId: context.userId,
    name: context.clientName,
    tokenHash: access.hash,
    prefix: access.prefix,
    scopes: [context.role],
    errorSourceId: null,
    oauthGrantId: context.grantId,
    expiresAt: deps.clock.toDate(accessExpiresAt),
    createdAt: nowDate,
    createdBy: context.userId,
  });
  await tx.insert(oauthRefreshTokens).values({
    id: deps.ids.generate(),
    grantId: context.grantId,
    tokenHash: refresh.hash,
    expiresAt: deps.clock.toDate(context.grantExpiresAt),
    createdAt: nowDate,
    createdBy: context.userId,
  });
  return {
    status: 'issued',
    accessToken: access.plaintext,
    refreshToken: refresh.plaintext,
    expiresIn: Math.max(1, Math.floor((accessExpiresAt.epochMilliseconds - now.epochMilliseconds) / 1000)),
    scope: effectiveRole(context.currentRole, context.role) ?? context.role,
    grantId: context.grantId,
  };
}

export async function exchangeCode(
  deps: OAuthDeps,
  input: {
    clientId: string;
    code: string;
    codeVerifier: string;
    redirectUri: string | null;
    resource: string | null;
  },
): Promise<TokenResult> {
  if (!AUTHORIZATION_CODE_PATTERN.test(input.code)) return invalidGrant('The authorization code is not valid');
  if (!CODE_VERIFIER_PATTERN.test(input.codeVerifier)) return failure('invalid_request', 'code_verifier is malformed');
  if (input.resource !== null && !sameResource(deps.endpoints, input.resource)) {
    return failure('invalid_target', 'The resource parameter does not name this MCP server');
  }
  const codeHash = hashToken(input.code);
  return deps.db.transaction(async (tx): Promise<TokenResult> => {
    const [found] = await tx
      .select({ row: oauthAuthorizations, clientName: oauthClients.name })
      .from(oauthAuthorizations)
      .innerJoin(oauthClients, eq(oauthClients.id, oauthAuthorizations.clientId))
      .where(and(eq(oauthAuthorizations.codeHash, codeHash), isNull(oauthAuthorizations.deletedAt)))
      .limit(1)
      .for('update', { of: oauthAuthorizations });
    if (found === undefined || found.row.clientId !== input.clientId) {
      return invalidGrant('The authorization code is not valid');
    }
    const { row } = found;
    const now = deps.clock.now();
    if (input.redirectUri !== null && input.redirectUri !== row.redirectUri) {
      return invalidGrant('redirect_uri does not match the authorization request');
    }
    if (!pkceMatches(input.codeVerifier, row.codeChallenge)) return invalidGrant('code_verifier does not match');
    if (row.codeConsumedAt !== null) {
      if (row.grantId === null) return invalidGrant('The authorization code is not valid');
      await revokeGrantRows(tx, deps.clock, { grantId: row.grantId, reason: 'code_replay', actor: OAUTH_TOKEN_ACTOR });
      return failure('invalid_grant', 'The authorization code was already used', {
        event: 'code_replay',
        grantId: row.grantId,
      });
    }
    if (row.codeExpiresAt === null || row.codeExpiresAt.getTime() <= now.epochMilliseconds) {
      return invalidGrant('The authorization code has expired');
    }
    if (row.userId === null || row.role === null) return invalidGrant('The authorization code is not valid');
    const currentRole = await activeUserRole(tx, row.userId);
    if (currentRole === null) return invalidGrant('The account can no longer sign in');
    const grantId = deps.ids.generate();
    const absoluteExpiresAt = now.add({ hours: 24 * GRANT_ABSOLUTE_DAYS });
    const grantExpiresAt = earlier(now.add({ hours: 24 * GRANT_IDLE_DAYS }), absoluteExpiresAt);
    await tx.insert(oauthGrants).values({
      id: grantId,
      clientId: row.clientId,
      userId: row.userId,
      role: row.role,
      askedProject: row.askedProject,
      askedReadOnly: row.askedReadOnly,
      expiresAt: deps.clock.toDate(grantExpiresAt),
      absoluteExpiresAt: deps.clock.toDate(absoluteExpiresAt),
      createdAt: deps.clock.toDate(now),
      createdBy: row.userId,
    });
    await tx
      .update(oauthAuthorizations)
      .set({
        grantId,
        codeConsumedAt: deps.clock.toDate(now),
        updatedAt: deps.clock.toDate(now),
        updatedBy: OAUTH_TOKEN_ACTOR,
      })
      .where(eq(oauthAuthorizations.id, row.id));
    return issuePair(tx, deps, {
      grantId,
      userId: row.userId,
      role: row.role,
      currentRole,
      clientName: found.clientName,
      grantExpiresAt,
    });
  });
}

export async function refreshGrant(
  deps: OAuthDeps,
  input: { clientId: string; refreshToken: string; resource: string | null },
): Promise<TokenResult> {
  if (!REFRESH_TOKEN_PATTERN.test(input.refreshToken)) return invalidGrant('The refresh token is not valid');
  if (input.resource !== null && !sameResource(deps.endpoints, input.resource)) {
    return failure('invalid_target', 'The resource parameter does not name this MCP server');
  }
  const tokenHash = hashToken(input.refreshToken);
  return deps.db.transaction(async (tx): Promise<TokenResult> => {
    const [found] = await tx
      .select({ token: oauthRefreshTokens, grant: oauthGrants, clientName: oauthClients.name })
      .from(oauthRefreshTokens)
      .innerJoin(oauthGrants, eq(oauthGrants.id, oauthRefreshTokens.grantId))
      .innerJoin(oauthClients, eq(oauthClients.id, oauthGrants.clientId))
      .where(and(eq(oauthRefreshTokens.tokenHash, tokenHash), isNull(oauthRefreshTokens.deletedAt)))
      .limit(1)
      .for('update', { of: [oauthRefreshTokens, oauthGrants] });
    if (found === undefined || found.grant.clientId !== input.clientId) {
      return invalidGrant('The refresh token is not valid');
    }
    const { token, grant } = found;
    const now = deps.clock.now();
    if (grant.revokedAt !== null) return invalidGrant('The sign-in was revoked');
    if (token.usedAt !== null) {
      await revokeGrantRows(tx, deps.clock, { grantId: grant.id, reason: 'refresh_reuse', actor: OAUTH_TOKEN_ACTOR });
      return failure('invalid_grant', 'The refresh token was already used', {
        event: 'refresh_reuse',
        grantId: grant.id,
      });
    }
    const expired = [token.expiresAt, grant.expiresAt, grant.absoluteExpiresAt].some(
      (limit) => limit.getTime() <= now.epochMilliseconds,
    );
    if (expired) return invalidGrant('The sign-in expired');
    const currentRole = await activeUserRole(tx, grant.userId);
    if (currentRole === null) return invalidGrant('The account can no longer sign in');
    await tx
      .update(oauthRefreshTokens)
      .set({ usedAt: deps.clock.toDate(now), updatedAt: deps.clock.toDate(now), updatedBy: OAUTH_TOKEN_ACTOR })
      .where(eq(oauthRefreshTokens.id, token.id));
    const grantExpiresAt = earlier(
      now.add({ hours: 24 * GRANT_IDLE_DAYS }),
      deps.clock.fromDate(grant.absoluteExpiresAt),
    );
    await tx
      .update(oauthGrants)
      .set({
        expiresAt: deps.clock.toDate(grantExpiresAt),
        updatedAt: deps.clock.toDate(now),
        updatedBy: OAUTH_TOKEN_ACTOR,
      })
      .where(eq(oauthGrants.id, grant.id));
    return issuePair(tx, deps, {
      grantId: grant.id,
      userId: grant.userId,
      role: grant.role,
      currentRole,
      clientName: found.clientName,
      grantExpiresAt,
    });
  });
}
