import { oauthAuthorizations } from '@desk/database/schemas/oauth-authorizations.ts';
import { oauthClients } from '@desk/database/schemas/oauth-clients.ts';
import { type AuthDeps, digestsEqual, hashToken, newSecret, type SessionPrincipal } from '@desk/domain/auth.ts';
import {
  describeRedirect,
  findClient,
  OAUTH_REGISTRATION_ACTOR,
  type RedirectDisplay,
  redirectUriMatches,
} from '@desk/domain/oauth-clients.ts';
import {
  type AuthorizationResponse,
  askedAddress,
  authorizationResponseUrl,
  type OAuthEndpoints,
  sameResource,
} from '@desk/domain/oauth-endpoints.ts';
import { and, eq, isNull } from 'drizzle-orm';

export type OAuthDeps = AuthDeps & { endpoints: OAuthEndpoints };

export const AUTHORIZATION_REQUEST_TTL_MINUTES = 10;
export const AUTHORIZATION_CODE_TTL_SECONDS = 60;
export const OAUTH_STATE_MAX = 512;
export const REQUEST_TOKEN_PATTERN = /^oar_[A-Za-z0-9_-]{43}$/;
export const BINDING_TOKEN_PATTERN = /^oab_[A-Za-z0-9_-]{43}$/;
export const CODE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const AUTHORIZATION_CODE_PATTERN = /^oac_[A-Za-z0-9_-]{43}$/;

export type AuthorizationRequest = {
  clientId: string | null;
  redirectUri: string | null;
  responseType: string | null;
  codeChallenge: string | null;
  codeChallengeMethod: string | null;
  state: string | null;
  resource: string | null;
  repeated?: readonly string[];
  sessionId?: string | null;
};

export type RedirectedAuthorizationError = 'invalid_request' | 'unsupported_response_type' | 'invalid_target';

export type StartAuthorizationResult =
  | { status: 'started'; requestToken: string; bindingToken: string; cookieName: string; maxAgeSeconds: number }
  | { status: 'invalid_client' }
  | { status: 'invalid_redirect_uri' }
  | {
      status: 'redirect_error';
      location: string;
      automatic: boolean;
      error: RedirectedAuthorizationError;
      description: string;
    };

export type PendingAuthorization = {
  client: { id: string; name: string };
  redirectUri: string;
  redirect: RedirectDisplay;
  project: string | null;
  readOnly: boolean;
  expiresAt: string;
};

export type DescribeAuthorizationResult =
  | { status: 'pending'; authorization: PendingAuthorization }
  | { status: 'not_found' }
  | { status: 'expired' }
  | { status: 'decided' }
  | { status: 'session_mismatch' };

export type AuthorizationDecision = 'approve' | 'deny';

export type DecideAuthorizationResult =
  | { status: 'decided'; decision: AuthorizationDecision; redirectTo: string; clientId: string }
  | { status: 'not_found' }
  | { status: 'expired' }
  | { status: 'decided_already' }
  | { status: 'session_mismatch' };

export function bindingCookieName(requestToken: string): string {
  return `desk_oauth_${hashToken(requestToken).slice(0, 16)}`;
}

const ERROR_DESCRIPTIONS: Record<RedirectedAuthorizationError, string> = {
  invalid_request: 'The sign-in request is malformed',
  unsupported_response_type: 'Only response_type=code is supported',
  invalid_target: 'The resource parameter does not name this MCP server',
};

function redirectError(
  endpoints: OAuthEndpoints,
  redirectUri: string,
  state: string | null,
  error: RedirectedAuthorizationError,
  description: string = ERROR_DESCRIPTIONS[error],
): StartAuthorizationResult {
  return {
    status: 'redirect_error',
    location: authorizationResponseUrl(endpoints, redirectUri, { kind: 'error', error, description, state }),
    automatic: describeRedirect(redirectUri).kind === 'loopback',
    error,
    description,
  };
}

export async function startAuthorization(
  deps: OAuthDeps,
  input: AuthorizationRequest,
): Promise<StartAuthorizationResult> {
  const repeated = input.repeated ?? [];
  if (input.clientId === null || repeated.includes('client_id')) return { status: 'invalid_client' };
  const client = await findClient(deps.db, input.clientId);
  if (client === null) return { status: 'invalid_client' };
  if (repeated.includes('redirect_uri')) return { status: 'invalid_redirect_uri' };
  const [onlyUri] = client.redirectUris;
  const redirectUri = input.redirectUri ?? (client.redirectUris.length === 1 ? (onlyUri ?? null) : null);
  if (redirectUri === null || !redirectUriMatches(client.redirectUris, redirectUri)) {
    return { status: 'invalid_redirect_uri' };
  }
  if (repeated.length > 0) {
    return redirectError(deps.endpoints, redirectUri, null, 'invalid_request', 'A request parameter is repeated');
  }
  const state = input.state;
  if (state !== null && state.length > OAUTH_STATE_MAX) {
    return redirectError(deps.endpoints, redirectUri, null, 'invalid_request', 'state is too long');
  }
  if (input.responseType !== 'code') {
    return redirectError(deps.endpoints, redirectUri, state, 'unsupported_response_type');
  }
  if (input.codeChallenge === null || !CODE_CHALLENGE_PATTERN.test(input.codeChallenge)) {
    return redirectError(deps.endpoints, redirectUri, state, 'invalid_request', 'code_challenge is required');
  }
  if (input.codeChallengeMethod !== 'S256') {
    return redirectError(deps.endpoints, redirectUri, state, 'invalid_request', 'code_challenge_method must be S256');
  }
  if (input.resource !== null && !sameResource(deps.endpoints, input.resource)) {
    return redirectError(deps.endpoints, redirectUri, state, 'invalid_target');
  }
  const asked = input.resource === null ? null : askedAddress(input.resource);
  const request = newSecret(deps.random, 'oar_');
  const binding = newSecret(deps.random, 'oab_');
  const now = deps.clock.now();
  await deps.db.insert(oauthAuthorizations).values({
    id: deps.ids.generate(),
    requestHash: request.hash,
    bindingHash: binding.hash,
    sessionId: input.sessionId ?? null,
    clientId: client.id,
    redirectUri,
    state,
    askedProject: asked?.project ?? null,
    askedReadOnly: asked?.readOnly ?? false,
    codeChallenge: input.codeChallenge,
    requestExpiresAt: deps.clock.toDate(now.add({ minutes: AUTHORIZATION_REQUEST_TTL_MINUTES })),
    createdAt: deps.clock.toDate(now),
    createdBy: OAUTH_REGISTRATION_ACTOR,
  });
  return {
    status: 'started',
    requestToken: request.plaintext,
    bindingToken: binding.plaintext,
    cookieName: bindingCookieName(request.plaintext),
    maxAgeSeconds: AUTHORIZATION_REQUEST_TTL_MINUTES * 60,
  };
}

async function findBoundRequest(
  executor: AuthDeps['db'],
  input: { requestToken: string; bindingToken: string | null },
): Promise<{ row: typeof oauthAuthorizations.$inferSelect; clientName: string } | null> {
  if (!REQUEST_TOKEN_PATTERN.test(input.requestToken)) return null;
  if (input.bindingToken === null || !BINDING_TOKEN_PATTERN.test(input.bindingToken)) return null;
  const [found] = await executor
    .select({ row: oauthAuthorizations, clientName: oauthClients.name })
    .from(oauthAuthorizations)
    .innerJoin(oauthClients, eq(oauthClients.id, oauthAuthorizations.clientId))
    .where(
      and(eq(oauthAuthorizations.requestHash, hashToken(input.requestToken)), isNull(oauthAuthorizations.deletedAt)),
    )
    .limit(1);
  if (found === undefined) return null;
  if (!digestsEqual(hashToken(input.bindingToken), found.row.bindingHash)) return null;
  return found;
}

async function isAnswered(executor: AuthDeps['db'], requestToken: string): Promise<boolean> {
  if (!REQUEST_TOKEN_PATTERN.test(requestToken)) return false;
  const [found] = await executor
    .select({ decision: oauthAuthorizations.decision })
    .from(oauthAuthorizations)
    .where(and(eq(oauthAuthorizations.requestHash, hashToken(requestToken)), isNull(oauthAuthorizations.deletedAt)))
    .limit(1);
  return found !== undefined && found.decision !== null;
}

async function bindSession(deps: OAuthDeps, row: typeof oauthAuthorizations.$inferSelect, principal: SessionPrincipal) {
  if (row.sessionId !== null) return row.sessionId === principal.sessionId;
  const at = deps.clock.nowDate();
  const [bound] = await deps.db
    .update(oauthAuthorizations)
    .set({ sessionId: principal.sessionId, updatedAt: at, updatedBy: principal.userId })
    .where(
      and(
        eq(oauthAuthorizations.id, row.id),
        isNull(oauthAuthorizations.sessionId),
        isNull(oauthAuthorizations.decision),
      ),
    )
    .returning({ id: oauthAuthorizations.id });
  if (bound !== undefined) return true;
  const [current] = await deps.db
    .select({ sessionId: oauthAuthorizations.sessionId })
    .from(oauthAuthorizations)
    .where(eq(oauthAuthorizations.id, row.id))
    .limit(1);
  return current?.sessionId === principal.sessionId;
}

export async function describeAuthorization(
  deps: OAuthDeps,
  input: { requestToken: string; bindingToken: string | null; principal: SessionPrincipal },
): Promise<DescribeAuthorizationResult> {
  const found = await findBoundRequest(deps.db, input);
  if (found === null) {
    return { status: (await isAnswered(deps.db, input.requestToken)) ? 'decided' : 'not_found' };
  }
  const { row, clientName } = found;
  if (row.decision !== null) return { status: 'decided' };
  if (row.requestExpiresAt.getTime() <= deps.clock.nowMs()) return { status: 'expired' };
  if (!(await bindSession(deps, row, input.principal))) return { status: 'session_mismatch' };
  return {
    status: 'pending',
    authorization: {
      client: { id: row.clientId, name: clientName },
      redirectUri: row.redirectUri,
      redirect: describeRedirect(row.redirectUri),
      project: row.askedProject,
      readOnly: row.askedReadOnly,
      expiresAt: deps.clock.fromDate(row.requestExpiresAt).toString(),
    },
  };
}

export async function decideAuthorization(
  deps: OAuthDeps,
  input: {
    requestToken: string;
    bindingToken: string | null;
    decision: AuthorizationDecision;
    principal: SessionPrincipal;
  },
): Promise<DecideAuthorizationResult> {
  const found = await findBoundRequest(deps.db, input);
  if (found === null) {
    return { status: (await isAnswered(deps.db, input.requestToken)) ? 'decided_already' : 'not_found' };
  }
  const { row } = found;
  const now = deps.clock.now();
  if (row.decision !== null) return { status: 'decided_already' };
  if (row.requestExpiresAt.getTime() <= now.epochMilliseconds) return { status: 'expired' };
  if (row.sessionId === null || row.sessionId !== input.principal.sessionId) return { status: 'session_mismatch' };
  const actor = input.principal.userId;
  const decidedAt = deps.clock.toDate(now);
  const code = newSecret(deps.random, 'oac_');
  const decision =
    input.decision === 'approve'
      ? {
          decision: 'approved',
          role: input.principal.role,
          codeHash: code.hash,
          codeExpiresAt: deps.clock.toDate(now.add({ seconds: AUTHORIZATION_CODE_TTL_SECONDS })),
        }
      : { decision: 'denied' };
  const [claimed] = await deps.db
    .update(oauthAuthorizations)
    .set({ ...decision, decidedAt, userId: actor, updatedAt: decidedAt, updatedBy: actor })
    .where(
      and(
        eq(oauthAuthorizations.id, row.id),
        isNull(oauthAuthorizations.decision),
        eq(oauthAuthorizations.sessionId, input.principal.sessionId),
      ),
    )
    .returning({ id: oauthAuthorizations.id });
  if (claimed === undefined) return { status: 'decided_already' };
  const response: AuthorizationResponse =
    input.decision === 'approve'
      ? { kind: 'code', code: code.plaintext, state: row.state }
      : { kind: 'error', error: 'access_denied', description: 'The person denied the request', state: row.state };
  return {
    status: 'decided',
    decision: input.decision,
    clientId: row.clientId,
    redirectTo: authorizationResponseUrl(deps.endpoints, row.redirectUri, response),
  };
}
