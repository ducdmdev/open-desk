import {
  type AuthDeps,
  type HumanRole,
  PERSONAL_TOKENS_ONLY,
  type TokenPrincipal,
  touchLastUsed,
  type VerifyTokenOptions,
  verifyToken,
} from '@desk/domain/auth.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { type AuthInfo, OAuthError, OAuthErrorCode, type OAuthTokenVerifier } from '@modelcontextprotocol/server';
import { z } from 'zod';

const MCP_ROLES = ['admin', 'member'] as const satisfies readonly HumanRole[];

const DeskPrincipalExtra = z.object({
  desk: z.object({
    userId: z.string().nonempty(),
    handle: z.string().nonempty(),
    role: z.enum(MCP_ROLES),
    tokenId: z.string().nonempty(),
    errorSourceId: z.string().nonempty().nullish(),
    expiresAt: z.iso.datetime({ offset: true }),
  }),
});

export function toAuthInfo(token: string, principal: TokenPrincipal): AuthInfo {
  return {
    token,
    clientId: principal.handle,
    scopes: [principal.role],
    expiresAt: Math.floor(principal.expiresAt.epochMilliseconds / 1000),
    extra: {
      desk: {
        userId: principal.userId,
        handle: principal.handle,
        role: principal.role,
        tokenId: principal.tokenId,
        errorSourceId: principal.errorSourceId,
        expiresAt: principal.expiresAt.toString(),
      },
    },
  };
}

export function createTokenVerifier(
  deps: AuthDeps,
  options: VerifyTokenOptions = PERSONAL_TOKENS_ONLY,
): OAuthTokenVerifier {
  return {
    async verifyAccessToken(token) {
      const principal = await verifyToken(deps, token, options);
      if (principal === null) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Unknown, expired or revoked token');
      if (principal.role === 'collector') {
        throw new OAuthError(OAuthErrorCode.InsufficientScope, 'Collector tokens cannot use the MCP server');
      }
      await touchLastUsed(deps, principal.tokenId);
      return toAuthInfo(token, principal);
    },
  };
}

export function principalFromAuthInfo(clock: DateUtility, authInfo: AuthInfo | undefined): TokenPrincipal | null {
  const parsed = DeskPrincipalExtra.safeParse(authInfo?.extra);
  if (!parsed.success) return null;
  const { desk } = parsed.data;
  return {
    via: 'token',
    userId: desk.userId,
    handle: desk.handle,
    role: desk.role,
    tokenId: desk.tokenId,
    errorSourceId: desk.errorSourceId ?? null,
    expiresAt: clock.parseIso(desk.expiresAt),
  };
}
