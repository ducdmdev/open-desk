import type { DeskDb } from '@desk/database/schema.ts';
import { oauthAuthorizations } from '@desk/database/schemas/oauth-authorizations.ts';
import { oauthClients } from '@desk/database/schemas/oauth-clients.ts';
import { oauthGrants } from '@desk/database/schemas/oauth-grants.ts';
import type { AuthDeps } from '@desk/domain/auth.ts';
import { and, count, eq, gte, isNull, lt, notExists, or, sql } from 'drizzle-orm';

export const OAUTH_CLIENT_NAME_MAX = 100;
export const OAUTH_MAX_REDIRECT_URIS = 10;
export const OAUTH_REDIRECT_URI_MAX = 2048;
export const OAUTH_MAX_LIVE_CLIENTS = 2000;
export const OAUTH_MAX_UNVERIFIED_CLIENTS_PER_SOURCE = 50;
export const OAUTH_UNUSED_CLIENT_RETENTION_HOURS = 24;
export const OAUTH_SWEEP_ACTOR = 'system:oauth-sweep';
export const OAUTH_REGISTRATION_ACTOR = 'system:oauth-registration';

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const LOOPBACK_PORT = /^(http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])):\d+(?=[/?]|$)/;
const CLIENT_REGISTRATION_LOCK = 'desk.oauth-client-registration';
export const UNNAMED_CLIENT = 'MCP client';

export type OAuthClient = { id: string; name: string; redirectUris: string[] };

export type RedirectDisplay = { kind: 'loopback' | 'web' | 'app'; host: string };

export type RegisterClientInput = {
  clientName: string | null | undefined;
  redirectUris: readonly string[];
  source?: string | null;
};

export type RegisterClientResult =
  | { status: 'registered'; client: OAuthClient; issuedAtMs: number }
  | { status: 'invalid_redirect_uri' }
  | { status: 'source_limited' }
  | { status: 'unavailable' };

function hasControlCharacter(value: string): boolean {
  return [...value].some((char) => char.charCodeAt(0) <= 0x20 || char.charCodeAt(0) === 0x7f);
}

export function isLoopbackRedirect(url: URL): boolean {
  return url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname);
}

export function parseRedirectUri(value: string): URL | null {
  if (value.length > OAUTH_REDIRECT_URI_MAX || value.includes('#') || hasControlCharacter(value)) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username !== '' || url.password !== '') return null;
  if (url.protocol === 'https:') return url.hostname === '' ? null : url;
  if (url.protocol === 'http:') return isLoopbackRedirect(url) ? url : null;
  const scheme = url.protocol.slice(0, -1);
  return /^[a-z][a-z0-9+.-]*$/.test(scheme) && scheme.includes('.') ? url : null;
}

function withoutLoopbackPort(uri: string): string {
  return uri.replace(LOOPBACK_PORT, '$1');
}

export function redirectUriMatches(registered: readonly string[], candidate: string): boolean {
  const wanted = parseRedirectUri(candidate);
  if (wanted === null) return false;
  return registered.some((uri) => {
    const known = parseRedirectUri(uri);
    if (known === null) return false;
    if (uri === candidate) return true;
    if (!isLoopbackRedirect(known) || !isLoopbackRedirect(wanted)) return false;
    return withoutLoopbackPort(uri) === withoutLoopbackPort(candidate);
  });
}

export function describeRedirect(redirectUri: string): RedirectDisplay {
  const url = parseRedirectUri(redirectUri);
  if (url === null) return { kind: 'app', host: 'unknown' };
  if (isLoopbackRedirect(url)) return { kind: 'loopback', host: url.hostname };
  if (url.protocol === 'https:') return { kind: 'web', host: url.host };
  return { kind: 'app', host: url.protocol.slice(0, -1) };
}

const UNSHOWN =
  /[\p{C}\p{Quotation_Mark}\u0060\u00b4\u02ba\u02dd\u02ee\u2032-\u2037\u2057\u275b-\u2760\u3003\u{1f676}-\u{1f678}]/gu;

const SHOWS_NOTHING = /[\p{Default_Ignorable_Code_Point}\u2800\s]/gu;

function tidied(name: string): string {
  return name.replace(/\s+/g, ' ').replace(UNSHOWN, '').replace(/ {2,}/g, ' ').trim();
}

export function cleanClientName(raw: string | null | undefined): string {
  const cleaned = tidied(tidied(raw ?? '').slice(0, OAUTH_CLIENT_NAME_MAX));
  return cleaned.replace(SHOWS_NOTHING, '') === '' ? UNNAMED_CLIENT : cleaned;
}

export async function findClient(db: Pick<DeskDb, 'select'>, clientId: string): Promise<OAuthClient | null> {
  const [row] = await db
    .select({ id: oauthClients.id, name: oauthClients.name, redirectUris: oauthClients.redirectUris })
    .from(oauthClients)
    .where(and(eq(oauthClients.id, clientId), isNull(oauthClients.deletedAt)))
    .limit(1);
  return row ?? null;
}

export async function registerClient(deps: AuthDeps, input: RegisterClientInput): Promise<RegisterClientResult> {
  const uris = [...new Set(input.redirectUris)];
  const valid =
    uris.length >= 1 && uris.length <= OAUTH_MAX_REDIRECT_URIS && uris.every((uri) => parseRedirectUri(uri) !== null);
  if (!valid) return { status: 'invalid_redirect_uri' };
  const now = deps.clock.now();
  const nowDate = deps.clock.toDate(now);
  const cutoff = deps.clock.toDate(now.subtract({ hours: OAUTH_UNUSED_CLIENT_RETENTION_HOURS }));
  const source = input.source ?? null;
  return deps.db.transaction(async (tx): Promise<RegisterClientResult> => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${CLIENT_REGISTRATION_LOCK}))`);
    await tx
      .update(oauthAuthorizations)
      .set({ deletedAt: nowDate, deletedBy: OAUTH_SWEEP_ACTOR })
      .where(
        and(
          isNull(oauthAuthorizations.deletedAt),
          isNull(oauthAuthorizations.grantId),
          lt(oauthAuthorizations.createdAt, cutoff),
        ),
      );
    await tx
      .update(oauthClients)
      .set({ deletedAt: nowDate, deletedBy: OAUTH_SWEEP_ACTOR })
      .where(
        and(
          isNull(oauthClients.deletedAt),
          lt(oauthClients.createdAt, cutoff),
          notExists(
            tx
              .select({ one: sql`1` })
              .from(oauthGrants)
              .where(
                and(
                  eq(oauthGrants.clientId, oauthClients.id),
                  or(isNull(oauthGrants.revokedAt), gte(oauthGrants.revokedAt, cutoff)),
                  gte(oauthGrants.expiresAt, cutoff),
                  gte(oauthGrants.absoluteExpiresAt, cutoff),
                ),
              ),
          ),
          notExists(
            tx
              .select({ one: sql`1` })
              .from(oauthAuthorizations)
              .where(
                and(eq(oauthAuthorizations.clientId, oauthClients.id), gte(oauthAuthorizations.createdAt, cutoff)),
              ),
          ),
        ),
      );
    const [live] = await tx.select({ total: count() }).from(oauthClients).where(isNull(oauthClients.deletedAt));
    if ((live?.total ?? 0) >= OAUTH_MAX_LIVE_CLIENTS) return { status: 'unavailable' };
    if (source !== null) {
      const [unverified] = await tx
        .select({ total: count() })
        .from(oauthClients)
        .where(
          and(
            eq(oauthClients.registeredFrom, source),
            isNull(oauthClients.deletedAt),
            notExists(tx.select({ one: sql`1` }).from(oauthGrants).where(eq(oauthGrants.clientId, oauthClients.id))),
          ),
        );
      if ((unverified?.total ?? 0) >= OAUTH_MAX_UNVERIFIED_CLIENTS_PER_SOURCE) return { status: 'source_limited' };
    }
    const client: OAuthClient = {
      id: deps.ids.generate(),
      name: cleanClientName(input.clientName),
      redirectUris: uris,
    };
    await tx.insert(oauthClients).values({
      id: client.id,
      name: client.name,
      redirectUris: client.redirectUris,
      registeredFrom: source,
      createdAt: nowDate,
      createdBy: OAUTH_REGISTRATION_ACTOR,
    });
    return { status: 'registered', client, issuedAtMs: now.epochMilliseconds };
  });
}
