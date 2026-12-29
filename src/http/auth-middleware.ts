import type { UserRole } from '@desk/database/schemas/users.ts';
import type { Principal, SessionPrincipal, TokenPrincipal } from '@desk/domain/auth.ts';
import type { ProjectAccess, ProjectAccessPort } from '@desk/domain/project-access.ts';
import type { Asked } from '@desk/domain/visits.ts';
import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { createMiddleware } from 'hono/factory';

export const SESSION_COOKIE = 'desk_session';

export const AWAY_HEADER = 'x-desk-away';

export type SessionResolver = (cookieValue: string, asked?: Asked) => Promise<SessionPrincipal | null>;

export const noSession: SessionResolver = async () => null;

export type TokenAuthenticator = {
  verify(plaintext: string): Promise<TokenPrincipal | null>;
  touch(tokenId: string): Promise<void>;
};

export type PrincipalMiddlewareDeps = {
  tokens: TokenAuthenticator;
  resolveSession: SessionResolver;
  projectAccess: ProjectAccessPort;
  publicUrl: string;
};

export type PrincipalVariables = { optionalPrincipal: Principal | null; optionalAccess: ProjectAccess | null };
export type AuthedVariables = PrincipalVariables & { principal: Principal; access: ProjectAccess };
export type PrincipalEnv = { Variables: PrincipalVariables };
export type AuthedEnv = { Variables: AuthedVariables };

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const BEARER_PATTERN = /^Bearer[ \t]+(\S+)[ \t]*$/i;

function unauthenticated(c: Context, error: 'unauthenticated' | 'invalid_token'): Response {
  const challenge = error === 'invalid_token' ? 'Bearer error="invalid_token"' : 'Bearer';
  c.header('WWW-Authenticate', challenge);
  return c.json({ error }, 401);
}

export function principalMiddleware(deps: PrincipalMiddlewareDeps) {
  const expectedOrigin = new URL(deps.publicUrl).origin;
  const remember = async (c: Context<PrincipalEnv>, principal: Principal | null): Promise<void> => {
    c.set('optionalPrincipal', principal);
    c.set('optionalAccess', principal === null ? null : await deps.projectAccess(principal));
  };
  return createMiddleware<PrincipalEnv>(async (c, next) => {
    const authorization = c.req.header('authorization');
    if (authorization !== undefined) {
      const plaintext = BEARER_PATTERN.exec(authorization)?.[1];
      const principal = plaintext === undefined ? null : await deps.tokens.verify(plaintext);
      if (principal === null) return unauthenticated(c, 'invalid_token');
      await deps.tokens.touch(principal.tokenId);
      await remember(c, principal);
      await next();
      return;
    }
    const cookie = getCookie(c, SESSION_COOKIE);
    const asked = { byPerson: c.req.header(AWAY_HEADER) === undefined };
    const principal = cookie === undefined || cookie === '' ? null : await deps.resolveSession(cookie, asked);
    if (principal !== null && !SAFE_METHODS.has(c.req.method) && c.req.header('origin') !== expectedOrigin) {
      return c.json({ error: 'origin_mismatch' }, 403);
    }
    await remember(c, principal);
    await next();
  });
}

function guard(roles: readonly UserRole[], sessionOnly: boolean) {
  const allowed = new Set(roles);
  return createMiddleware<AuthedEnv>(async (c, next) => {
    const principal = c.get('optionalPrincipal') ?? null;
    const access = c.get('optionalAccess') ?? null;
    if (principal === null || access === null) return unauthenticated(c, 'unauthenticated');
    if (!allowed.has(principal.role)) return c.json({ error: 'forbidden' }, 403);
    if (sessionOnly && principal.via !== 'session') return c.json({ error: 'session_required' }, 403);
    c.set('principal', principal);
    c.set('access', access);
    await next();
  });
}

export function scoped<T>(c: Context<AuthedEnv>, ports: T): T & { access: ProjectAccess } {
  return { ...ports, access: c.var.access };
}

export function requireRole(...roles: readonly UserRole[]) {
  return guard(roles, false);
}

export function requireSessionRole(...roles: readonly UserRole[]) {
  return guard(roles, true);
}
