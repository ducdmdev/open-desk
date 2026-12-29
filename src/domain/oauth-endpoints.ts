import { mcpQuery, parseMcpAddress } from '@desk/domain/mcp-address.ts';

export const OAUTH_AUTHORIZE_PATH = '/oauth/authorize';
export const OAUTH_TOKEN_PATH = '/oauth/token';
export const OAUTH_REGISTER_PATH = '/oauth/register';
export const OAUTH_CONSENT_PATH = '/connect/authorize';
export const OAUTH_AUTHORIZATION_SERVER_PATH = '/.well-known/oauth-authorization-server';
export const OAUTH_PROTECTED_RESOURCE_PATH = '/.well-known/oauth-protected-resource';
export const MCP_RESOURCE_PATH = '/mcp';

export type OAuthEndpoints = {
  issuer: string;
  resource: string;
  resourceMetadataUrl: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string;
};

export type AuthorizationServerMetadata = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
  response_types_supported: string[];
  grant_types_supported: string[];
  code_challenge_methods_supported: string[];
  token_endpoint_auth_methods_supported: string[];
  authorization_response_iss_parameter_supported: boolean;
};

export type ProtectedResourceMetadata = {
  resource: string;
  authorization_servers: string[];
  bearer_methods_supported: string[];
  resource_name: string;
};

export type AuthorizationResponse =
  | { kind: 'code'; code: string; state: string | null }
  | { kind: 'error'; error: string; description: string | null; state: string | null };

export function oauthEndpoints(publicUrl: string): OAuthEndpoints {
  const { origin } = new URL(publicUrl);
  return {
    issuer: origin,
    resource: `${origin}${MCP_RESOURCE_PATH}`,
    resourceMetadataUrl: `${origin}${OAUTH_PROTECTED_RESOURCE_PATH}${MCP_RESOURCE_PATH}`,
    authorizationEndpoint: `${origin}${OAUTH_AUTHORIZE_PATH}`,
    tokenEndpoint: `${origin}${OAUTH_TOKEN_PATH}`,
    registrationEndpoint: `${origin}${OAUTH_REGISTER_PATH}`,
  };
}

export function authorizationServerMetadata(endpoints: OAuthEndpoints): AuthorizationServerMetadata {
  return {
    issuer: endpoints.issuer,
    authorization_endpoint: endpoints.authorizationEndpoint,
    token_endpoint: endpoints.tokenEndpoint,
    registration_endpoint: endpoints.registrationEndpoint,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    authorization_response_iss_parameter_supported: true,
  };
}

export function protectedResourceMetadata(
  endpoints: OAuthEndpoints,
  name: string,
  search: string,
): ProtectedResourceMetadata {
  return {
    resource: `${endpoints.resource}${mcpQuery(search)}`,
    authorization_servers: [endpoints.issuer],
    bearer_methods_supported: ['header'],
    resource_name: `${name} MCP`,
  };
}

function canonicalResource(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.hash !== '' || url.search !== mcpQuery(url.search)) return null;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

export type AskedAddress = { project: string | null; readOnly: boolean };

export function askedAddress(resource: string): AskedAddress {
  const nothing = { project: null, readOnly: false };
  if (!URL.canParse(resource)) return nothing;
  const parsed = parseMcpAddress(mcpQuery(new URL(resource).search));
  if (parsed.status === 'refused') return nothing;
  return { project: parsed.address.project?.toUpperCase() ?? null, readOnly: parsed.address.readOnly };
}

export function sameResource(endpoints: OAuthEndpoints, value: string): boolean {
  const candidate = canonicalResource(value);
  return candidate !== null && candidate === canonicalResource(endpoints.resource);
}

export function authorizationResponseUrl(
  endpoints: OAuthEndpoints,
  redirectUri: string,
  response: AuthorizationResponse,
): string {
  const url = new URL(redirectUri);
  if (response.kind === 'code') {
    url.searchParams.set('code', response.code);
  } else {
    url.searchParams.set('error', response.error);
    if (response.description !== null) url.searchParams.set('error_description', response.description);
  }
  if (response.state !== null) url.searchParams.set('state', response.state);
  url.searchParams.set('iss', endpoints.issuer);
  return url.toString();
}

export function consentLocation(requestToken: string): string {
  return `${OAUTH_CONSENT_PATH}?request=${encodeURIComponent(requestToken)}`;
}
