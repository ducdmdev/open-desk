import { apiTokens } from '@desk/database/schemas/api-tokens.ts';
import { oauthAuthorizations } from '@desk/database/schemas/oauth-authorizations.ts';
import { oauthClients } from '@desk/database/schemas/oauth-clients.ts';
import { oauthGrants } from '@desk/database/schemas/oauth-grants.ts';
import { oauthRefreshTokens } from '@desk/database/schemas/oauth-refresh-tokens.ts';
import { users } from '@desk/database/schemas/users.ts';
import {
  hashToken,
  issueToken,
  listTokens,
  revokeToken,
  type SessionPrincipal,
  verifyToken,
} from '@desk/domain/auth.ts';
import {
  AUTHORIZATION_REQUEST_TTL_MINUTES,
  bindingCookieName,
  decideAuthorization,
  describeAuthorization,
  startAuthorization,
} from '@desk/domain/oauth-authorizations.ts';
import {
  cleanClientName,
  findClient,
  OAUTH_MAX_LIVE_CLIENTS,
  OAUTH_MAX_REDIRECT_URIS,
  OAUTH_MAX_UNVERIFIED_CLIENTS_PER_SOURCE,
  parseRedirectUri,
  redirectUriMatches,
  registerClient,
} from '@desk/domain/oauth-clients.ts';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  exchangeCode,
  GRANT_ABSOLUTE_DAYS,
  GRANT_IDLE_DAYS,
  pkceChallenge,
  refreshGrant,
  type TokenIssued,
  type TokenResult,
} from '@desk/domain/oauth-tokens.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import {
  approveAuthorization,
  type OAuthContext,
  pkcePair,
  registerTestClient,
  sessionOf,
  TEST_REDIRECT_URI,
  type TestPerson,
  withOAuth,
} from '@tests/fixtures/oauth-harness.ts';
import { and, count, eq, isNull, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const MCP_SIGN_IN = { oauthSignIn: true };

function issued(result: TokenResult): TokenIssued {
  if (result.status !== 'issued') throw new Error(`expected tokens, got ${result.error}: ${result.description}`);
  return result;
}

async function signIn(context: OAuthContext, label = 'verifier'): Promise<{ tokens: TokenIssued; clientId: string }> {
  const { deps, alice } = context;
  const clientId = await registerTestClient(deps);
  const approved = await approveAuthorization(deps, { clientId, person: alice, label });
  const tokens = issued(
    await exchangeCode(deps, {
      clientId,
      code: approved.code,
      codeVerifier: approved.verifier,
      redirectUri: approved.redirectUri,
      resource: deps.endpoints.resource,
    }),
  );
  return { tokens, clientId };
}

describe('redirect URIs', () => {
  test.each([
    'http://localhost:8080/callback',
    'http://127.0.0.1/callback',
    'http://[::1]:9/cb',
    'https://client.example.test/cb',
    'com.example.client:/oauth',
  ])('accepts %s', (uri) => {
    expect(parseRedirectUri(uri)).not.toBeNull();
  });

  test.each([
    ['plain http outside loopback', 'http://client.example.test/cb'],
    ['a private-use scheme without a reverse-domain dot', 'myapp://callback'],
    ['a script scheme', 'javascript:alert(1)'],
    ['a fragment', 'https://client.example.test/cb#fragment'],
    ['credentials', 'https://user:secret@client.example.test/cb'],
    ['a relative path', '/callback'],
    ['whitespace', 'https://client.example.test/cb now'],
    ['a value over 2048 characters', `https://client.example.test/${'a'.repeat(2100)}`],
  ])('refuses %s', (_reason, uri) => {
    expect(parseRedirectUri(uri)).toBeNull();
  });

  test.each([
    ['the identical loopback URI', [TEST_REDIRECT_URI], TEST_REDIRECT_URI, true],
    ['another loopback port (RFC 8252 7.3)', [TEST_REDIRECT_URI], 'http://127.0.0.1:60000/callback', true],
    ['another loopback host name', [TEST_REDIRECT_URI], 'http://localhost:53682/callback', false],
    ['another loopback path', [TEST_REDIRECT_URI], 'http://127.0.0.1:53682/other', false],
    ['another loopback query', [TEST_REDIRECT_URI], 'http://127.0.0.1:53682/callback?x=1', false],
    ['the identical https URI', ['https://a.example.test/cb'], 'https://a.example.test/cb', true],
    ['another https port', ['https://a.example.test/cb'], 'https://a.example.test:8443/cb', false],
    ['a URI that is not valid at all', [TEST_REDIRECT_URI], 'not a uri', false],
    [
      'a dot segment that parses onto the registered path',
      ['https://a.example.test/callback'],
      'https://a.example.test/a/../callback',
      false,
    ],
    [
      'an upper-case host that parses onto the registered one',
      ['https://a.example.test/cb'],
      'https://A.EXAMPLE.TEST/cb',
      false,
    ],
    ['a default port spelled out', ['https://a.example.test/cb'], 'https://a.example.test:443/cb', false],
    ['an empty query marker', ['https://a.example.test/cb'], 'https://a.example.test/cb?', false],
    ['an encoded dot segment', ['https://a.example.test/cb'], 'https://a.example.test/x/%2e%2e/cb', false],
    ['a loopback dot segment on another port', [TEST_REDIRECT_URI], 'http://127.0.0.1:60000/a/../callback', false],
    ['a loopback URI with no port at all', [TEST_REDIRECT_URI], 'http://127.0.0.1/callback', true],
    [
      'a loopback registration with no port, a port in the request',
      ['http://127.0.0.1/callback'],
      'http://127.0.0.1:7/callback',
      true,
    ],
    ['an upper-case loopback scheme', [TEST_REDIRECT_URI], 'HTTP://127.0.0.1:60000/callback', false],
    ['the identical app scheme URI', ['com.example.app:/cb'], 'com.example.app:/cb', true],
    ['another app scheme path', ['com.example.app:/cb'], 'com.example.app:/other', false],
  ])('matches %s', (_label, registered, candidate, expected) => {
    expect(redirectUriMatches(registered, candidate)).toBe(expected);
  });
});

describe('client registration', () => {
  test.concurrent('stores a cleaned, capped name and falls back when it is empty', async () => {
    await withOAuth(async ({ deps }) => {
      const long = await registerClient(deps, {
        clientName: `  Evil\nClient\u0000 ${'x'.repeat(300)}`,
        redirectUris: [TEST_REDIRECT_URI],
      });
      const blank = await registerClient(deps, { clientName: '  ', redirectUris: [TEST_REDIRECT_URI] });

      if (long.status !== 'registered' || blank.status !== 'registered') throw new Error('registration failed');
      expect(long.client.name).toHaveLength(100);
      expect([...long.client.name].some((char) => char.charCodeAt(0) < 0x20)).toBe(false);
      expect(blank.client.name).toBe('MCP client');
      expect(cleanClientName(null)).toBe('MCP client');
    });
  });

  test.concurrent('keeps no quote and no hidden character of a name, so it cannot speak as the desk', async () => {
    await withOAuth(async ({ deps }) => {
      const register = async (clientName: string) => {
        const result = await registerClient(deps, { clientName, redirectUris: [TEST_REDIRECT_URI] });
        if (result.status !== 'registered') throw new Error('registration failed');
        return result.client.name;
      };
      const spoof = 'Claude Code”.\u2028Your admin has\u200b checked\u202e it as “Claude Code';

      expect(await register(spoof)).toBe('Claude Code. Your admin has checked it as Claude Code');
      expect(await register('"a" \'b\' «c» „d“ 「e」 ″f″ ＂g＂ `h´')).toBe('a b c d e f g h');
      expect(await register('  Claude\t\n  \u00a0Code \u0000 ')).toBe('Claude Code');
      expect(await register('”“"\u200b \u202e')).toBe('MCP client');
      expect(await register(`${'x'.repeat(99)}\u{1f916} and more`)).toBe('x'.repeat(99));
    });
  });

  test.concurrent('refuses a bad redirect URI, none, and more than the cap, and stores nothing', async () => {
    await withOAuth(async ({ deps }) => {
      const tooMany = Array.from({ length: OAUTH_MAX_REDIRECT_URIS + 1 }, (_, i) => `https://c${i}.example.test/cb`);
      const results = await Promise.all([
        registerClient(deps, { clientName: 'x', redirectUris: [TEST_REDIRECT_URI, 'http://evil.example.test/cb'] }),
        registerClient(deps, { clientName: 'x', redirectUris: [] }),
        registerClient(deps, { clientName: 'x', redirectUris: tooMany }),
      ]);

      const [total] = await deps.db.select({ total: count() }).from(oauthClients);
      expect(results.map((result) => result.status)).toEqual([
        'invalid_redirect_uri',
        'invalid_redirect_uri',
        'invalid_redirect_uri',
      ]);
      expect(total?.total).toBe(0);
    });
  });

  test.concurrent('sweeps clients that never signed anyone in and keeps the ones that did', async () => {
    await withOAuth(async (context) => {
      const { deps, time } = context;
      const unused = await registerTestClient(deps, { name: 'Unused' });
      const { clientId: used } = await signIn(context);

      time.advance({ hours: 25 });
      await registerTestClient(deps, { name: 'Fresh' });

      expect(await findClient(deps.db, unused)).toBeNull();
      expect(await findClient(deps.db, used)).not.toBeNull();
    });
  });

  test.concurrent('refuses new registrations once the live-client cap is reached', async () => {
    await withOAuth(async ({ deps }) => {
      await deps.db.insert(oauthClients).values(
        Array.from({ length: OAUTH_MAX_LIVE_CLIENTS }, (_, i) => ({
          id: `client-${i}`,
          name: 'filler',
          redirectUris: [TEST_REDIRECT_URI],
          createdAt: deps.clock.nowDate(),
          createdBy: 'test',
        })),
      );

      const result = await registerClient(deps, { clientName: 'late', redirectUris: [TEST_REDIRECT_URI] });

      expect(result.status).toBe('unavailable');
    });
  });
});

describe('registration capacity', () => {
  test.concurrent(
    'a client whose grants are revoked or lapsed is reclaimed after the retention window, not before',
    async () => {
      await withOAuth(async (context) => {
        const { deps, time, alice } = context;
        const revoked = await signIn(context, 'revoked');
        const lapsed = await signIn(context, 'lapsed');
        const live = await signIn(context, 'live');
        const [revokedRow] = await listTokens({ ...deps, access: SYSTEM_ACCESS }, sessionOf(deps, alice)).then((rows) =>
          rows.filter((row) => row.oauthClient?.id === revoked.clientId),
        );
        await revokeToken(
          { ...deps, access: SYSTEM_ACCESS },
          { tokenId: revokedRow?.id ?? '', principal: sessionOf(deps, alice) },
        );
        await deps.db
          .update(oauthGrants)
          .set({ expiresAt: deps.clock.toDate(deps.clock.now().add({ hours: 1 })) })
          .where(eq(oauthGrants.id, lapsed.tokens.grantId));
        time.advance({ hours: 23 });
        await registerTestClient(deps, { name: 'before' });
        const keptEarly = await Promise.all([revoked, lapsed, live].map((one) => findClient(deps.db, one.clientId)));

        time.advance({ hours: 3 });
        await refreshGrant(deps, { clientId: live.clientId, refreshToken: live.tokens.refreshToken, resource: null });
        await registerTestClient(deps, { name: 'after' });
        const afterWindow = await Promise.all([revoked, lapsed, live].map((one) => findClient(deps.db, one.clientId)));

        expect(keptEarly.map((client) => client !== null)).toEqual([true, true, true]);
        expect(afterWindow.map((client) => client !== null)).toEqual([false, false, true]);
      });
    },
  );

  test.concurrent('concurrent registrations cannot pass the cap together', async () => {
    await withOAuth(async ({ deps }) => {
      await deps.db.insert(oauthClients).values(
        Array.from({ length: OAUTH_MAX_LIVE_CLIENTS - 1 }, (_, i) => ({
          id: `client-${i}`,
          name: 'filler',
          redirectUris: [TEST_REDIRECT_URI],
          createdAt: deps.clock.nowDate(),
          createdBy: 'test',
        })),
      );

      await Promise.all(Array.from({ length: 8 }, () => deps.db.execute(sql`select pg_sleep(0.05)`)));

      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          registerClient(deps, { clientName: 'racer', redirectUris: [TEST_REDIRECT_URI] }),
        ),
      );

      const [live] = await deps.db.select({ total: count() }).from(oauthClients).where(isNull(oauthClients.deletedAt));
      expect(results.filter((result) => result.status === 'registered')).toHaveLength(1);
      expect(results.filter((result) => result.status === 'unavailable')).toHaveLength(7);
      expect(live?.total).toBe(OAUTH_MAX_LIVE_CLIENTS);
    });
  });

  test.concurrent(
    'a source holds at most the per-source cap of clients with no grant; another source is unaffected',
    async () => {
      await withOAuth(async ({ deps }) => {
        const input = { clientName: 'x', redirectUris: [TEST_REDIRECT_URI] };
        for (let i = 0; i < OAUTH_MAX_UNVERIFIED_CLIENTS_PER_SOURCE; i += 1) {
          expect((await registerClient(deps, { ...input, source: 'source-a' })).status).toBe('registered');
        }

        const over = await registerClient(deps, { ...input, source: 'source-a' });
        const other = await registerClient(deps, { ...input, source: 'source-b' });
        const anonymous = await registerClient(deps, input);

        expect(over.status).toBe('source_limited');
        expect(other.status).toBe('registered');
        expect(anonymous.status).toBe('registered');
      });
    },
  );

  test.concurrent(
    'a client that signed someone in does not count against its source, and the window frees the rest',
    async () => {
      await withOAuth(async (context) => {
        const { deps, time, alice } = context;
        const input = { clientName: 'x', redirectUris: [TEST_REDIRECT_URI], source: 'source-a' };
        const signedIn = await registerClient(deps, input);
        if (signedIn.status !== 'registered') throw new Error('registration failed');
        const approved = await approveAuthorization(deps, { clientId: signedIn.client.id, person: alice });
        issued(
          await exchangeCode(deps, {
            clientId: signedIn.client.id,
            code: approved.code,
            codeVerifier: approved.verifier,
            redirectUri: approved.redirectUri,
            resource: null,
          }),
        );
        for (let i = 0; i < OAUTH_MAX_UNVERIFIED_CLIENTS_PER_SOURCE; i += 1) await registerClient(deps, input);
        const full = await registerClient(deps, input);

        time.advance({ hours: 25 });
        const freed = await registerClient(deps, input);

        expect(full.status).toBe('source_limited');
        expect(freed.status).toBe('registered');
      });
    },
  );
});

describe('startAuthorization', () => {
  const REQUEST = {
    responseType: 'code',
    state: 'abc',
    resource: null,
    codeChallengeMethod: 'S256',
  } as const;

  test.concurrent('stores only hashes, and answers a request token, a binding token and a cookie name', async () => {
    await withOAuth(async ({ deps }) => {
      const clientId = await registerTestClient(deps);

      const started = await startAuthorization(deps, {
        ...REQUEST,
        clientId,
        redirectUri: TEST_REDIRECT_URI,
        codeChallenge: pkcePair('a').challenge,
      });

      if (started.status !== 'started') throw new Error(`expected started, got ${started.status}`);
      const [row] = await deps.db.select().from(oauthAuthorizations);
      expect(started.requestToken).toMatch(/^oar_[A-Za-z0-9_-]{43}$/);
      expect(started.bindingToken).toMatch(/^oab_[A-Za-z0-9_-]{43}$/);
      expect(started.cookieName).toMatch(/^desk_oauth_[0-9a-f]{16}$/);
      expect(started.cookieName).toBe(bindingCookieName(started.requestToken));
      expect(started.maxAgeSeconds).toBe(AUTHORIZATION_REQUEST_TTL_MINUTES * 60);
      expect(JSON.stringify(row)).not.toContain(started.requestToken);
      expect(JSON.stringify(row)).not.toContain(started.bindingToken);
      expect(row).toMatchObject({ clientId, redirectUri: TEST_REDIRECT_URI, state: 'abc', decision: null });
    });
  });

  test.concurrent(
    'is never redirected for an unknown client or a redirect URI the client did not register',
    async () => {
      await withOAuth(async ({ deps }) => {
        const clientId = await registerTestClient(deps);
        const challenge = pkcePair('a').challenge;

        const unknown = await startAuthorization(deps, {
          ...REQUEST,
          clientId: 'nobody',
          redirectUri: TEST_REDIRECT_URI,
          codeChallenge: challenge,
        });
        const noClient = await startAuthorization(deps, {
          ...REQUEST,
          clientId: null,
          redirectUri: TEST_REDIRECT_URI,
          codeChallenge: challenge,
        });
        const foreign = await startAuthorization(deps, {
          ...REQUEST,
          clientId,
          redirectUri: 'https://evil.example.test/cb',
          codeChallenge: challenge,
        });

        expect([unknown.status, noClient.status, foreign.status]).toEqual([
          'invalid_client',
          'invalid_client',
          'invalid_redirect_uri',
        ]);
      });
    },
  );

  test.concurrent(
    'uses the only registered redirect URI when the request names none, and refuses when there are two',
    async () => {
      await withOAuth(async ({ deps }) => {
        const single = await registerTestClient(deps);
        const pair = await registerTestClient(deps, {
          redirectUris: [TEST_REDIRECT_URI, 'https://client.example.test/cb'],
        });
        const challenge = pkcePair('a').challenge;

        const fromSingle = await startAuthorization(deps, {
          ...REQUEST,
          clientId: single,
          redirectUri: null,
          codeChallenge: challenge,
        });
        const fromPair = await startAuthorization(deps, {
          ...REQUEST,
          clientId: pair,
          redirectUri: null,
          codeChallenge: challenge,
        });

        expect(fromSingle.status).toBe('started');
        expect(fromPair.status).toBe('invalid_redirect_uri');
      });
    },
  );

  test.each([
    ['a missing code_challenge', { codeChallenge: null }, 'invalid_request', 'abc'],
    ['a code_challenge that is not 43 base64url characters', { codeChallenge: 'short' }, 'invalid_request', 'abc'],
    ['the plain method', { codeChallengeMethod: 'plain' }, 'invalid_request', 'abc'],
    ['no method', { codeChallengeMethod: null }, 'invalid_request', 'abc'],
    ['response_type=token', { responseType: 'token' }, 'unsupported_response_type', 'abc'],
    ['a resource that is not this MCP server', { resource: 'https://other.example.test/mcp' }, 'invalid_target', 'abc'],
    ['a state over 512 characters', { state: 'x'.repeat(513) }, 'invalid_request', null],
  ])('redirects %s back with %s and the issuer', async (_label, override, error, state) => {
    await withOAuth(async ({ deps }) => {
      const clientId = await registerTestClient(deps);

      const result = await startAuthorization(deps, {
        ...REQUEST,
        clientId,
        redirectUri: TEST_REDIRECT_URI,
        codeChallenge: pkcePair('a').challenge,
        ...override,
      });

      if (result.status !== 'redirect_error') throw new Error(`expected a redirect, got ${result.status}`);
      const location = new URL(result.location);
      expect(`${location.origin}${location.pathname}`).toBe(TEST_REDIRECT_URI);
      expect(location.searchParams.get('error')).toBe(error);
      expect(location.searchParams.get('state')).toBe(state);
      expect(location.searchParams.get('iss')).toBe(deps.endpoints.issuer);
      expect(location.searchParams.has('code')).toBe(false);
    });
  });
  test.concurrent.each([
    ['state', 'invalid_request'],
    ['resource', 'invalid_request'],
    ['response_type', 'invalid_request'],
    ['code_challenge', 'invalid_request'],
    ['code_challenge_method', 'invalid_request'],
  ])('a repeated %s is %s on a loopback client, redirected without the state', async (name) => {
    await withOAuth(async ({ deps }) => {
      const clientId = await registerTestClient(deps);

      const result = await startAuthorization(deps, {
        ...REQUEST,
        clientId,
        redirectUri: TEST_REDIRECT_URI,
        codeChallenge: pkcePair('a').challenge,
        repeated: [name],
      });

      if (result.status !== 'redirect_error') throw new Error(`expected a redirect, got ${result.status}`);
      const location = new URL(result.location);
      expect(result).toMatchObject({ automatic: true, error: 'invalid_request' });
      expect(location.searchParams.get('error')).toBe('invalid_request');
      expect(location.searchParams.has('state')).toBe(false);
      expect(await deps.db.select().from(oauthAuthorizations)).toHaveLength(0);
    });
  });

  test.concurrent('a repeated client_id or redirect_uri is refused locally, never defaulted', async () => {
    await withOAuth(async ({ deps }) => {
      const clientId = await registerTestClient(deps);
      const base = { ...REQUEST, clientId, redirectUri: null, codeChallenge: pkcePair('a').challenge };

      const client = await startAuthorization(deps, { ...base, repeated: ['client_id'] });
      const redirect = await startAuthorization(deps, { ...base, repeated: ['redirect_uri'] });

      expect([client.status, redirect.status]).toEqual(['invalid_client', 'invalid_redirect_uri']);
      expect(await deps.db.select().from(oauthAuthorizations)).toHaveLength(0);
    });
  });

  test.concurrent.each([
    ['an https site', 'https://client.example.test/cb', false],
    ['an app scheme', 'com.example.app:/cb', false],
    ['a loopback address', TEST_REDIRECT_URI, true],
  ])('an error for %s is redirected automatically only when it is %s', async (_label, uri, automatic) => {
    await withOAuth(async ({ deps }) => {
      const clientId = await registerTestClient(deps, { redirectUris: [uri] });

      const result = await startAuthorization(deps, {
        ...REQUEST,
        clientId,
        redirectUri: uri,
        codeChallenge: pkcePair('a').challenge,
        responseType: 'token',
      });

      expect(result).toMatchObject({
        status: 'redirect_error',
        automatic,
        error: 'unsupported_response_type',
        description: 'Only response_type=code is supported',
      });
    });
  });
});

describe('describeAuthorization and decideAuthorization', () => {
  test.concurrent('shows the client and the redirect only to the browser that holds the binding', async () => {
    await withOAuth(async ({ deps, alice }) => {
      const clientId = await registerTestClient(deps);
      const first = await startAuthorizationRequest(deps, clientId, 'one');
      const second = await startAuthorizationRequest(deps, clientId, 'two');
      const principal = sessionOf(deps, alice);

      const owner = await describeAuthorization(deps, { ...first, principal });
      const noCookie = await describeAuthorization(deps, {
        requestToken: first.requestToken,
        bindingToken: null,
        principal,
      });
      const otherBinding = await describeAuthorization(deps, {
        requestToken: first.requestToken,
        bindingToken: second.bindingToken,
        principal,
      });
      const refused = await decideAuthorization(deps, {
        requestToken: first.requestToken,
        bindingToken: second.bindingToken,
        decision: 'approve',
        principal,
      });
      const stillPending = await describeAuthorization(deps, { ...first, principal });

      expect(owner).toMatchObject({
        status: 'pending',
        authorization: {
          client: { id: clientId, name: 'Claude Code' },
          redirectUri: TEST_REDIRECT_URI,
          redirect: { kind: 'loopback', host: '127.0.0.1' },
        },
      });
      expect(noCookie.status).toBe('not_found');
      expect(otherBinding.status).toBe('not_found');
      expect(refused.status).toBe('not_found');
      expect(stillPending.status).toBe('pending');
    });
  });

  test.concurrent(
    'approving answers the code, the state and the issuer, and stores the code only as a hash',
    async () => {
      await withOAuth(async ({ deps, alice }) => {
        const clientId = await registerTestClient(deps);

        const approved = await approveAuthorization(deps, { clientId, person: alice, state: 'xyz' });

        const location = new URL(approved.redirectTo);
        const [row] = await deps.db.select().from(oauthAuthorizations);
        expect(approved.code).toMatch(/^oac_[A-Za-z0-9_-]{43}$/);
        expect(location.searchParams.get('state')).toBe('xyz');
        expect(location.searchParams.get('iss')).toBe(deps.endpoints.issuer);
        expect(JSON.stringify(row)).not.toContain(approved.code);
        expect(row).toMatchObject({ decision: 'approved', userId: alice.id, role: 'admin' });
      });
    },
  );

  test.concurrent('a request is decided once: a second decision of either kind is refused', async () => {
    await withOAuth(async ({ deps, alice }) => {
      const clientId = await registerTestClient(deps);
      const approved = await approveAuthorization(deps, { clientId, person: alice });

      const again = await decideAuthorization(deps, {
        requestToken: approved.requestToken,
        bindingToken: approved.bindingToken,
        decision: 'deny',
        principal: sessionOf(deps, alice),
      });
      const described = await describeAuthorization(deps, { ...approved, principal: sessionOf(deps, alice) });

      expect(again.status).toBe('decided_already');
      expect(described.status).toBe('decided');
    });
  });

  test.concurrent('an answered request says so without its binding, and nothing else of it', async () => {
    await withOAuth(async ({ deps, alice, bob }) => {
      const clientId = await registerTestClient(deps);
      const approved = await approveAuthorization(deps, { clientId, person: alice });
      const open = await startAuthorizationRequest(deps, clientId, 'open');
      const unbound = { requestToken: approved.requestToken, bindingToken: null, principal: sessionOf(deps, bob) };

      expect(await describeAuthorization(deps, unbound)).toEqual({ status: 'decided' });
      expect(await decideAuthorization(deps, { ...unbound, decision: 'approve' })).toEqual({
        status: 'decided_already',
      });
      expect(await describeAuthorization(deps, { ...unbound, bindingToken: open.bindingToken })).toEqual({
        status: 'decided',
      });
      expect(await describeAuthorization(deps, { ...unbound, requestToken: open.requestToken })).toEqual({
        status: 'not_found',
      });
      expect(await describeAuthorization(deps, { ...unbound, requestToken: `oar_${'x'.repeat(43)}` })).toEqual({
        status: 'not_found',
      });
    });
  });

  test.concurrent('denying redirects with access_denied and the state, and issues no code', async () => {
    await withOAuth(async ({ deps, alice }) => {
      const clientId = await registerTestClient(deps);
      const request = await showAuthorizationRequest(deps, clientId, 'deny', sessionOf(deps, alice));

      const denied = await decideAuthorization(deps, {
        ...request,
        decision: 'deny',
        principal: sessionOf(deps, alice),
      });

      if (denied.status !== 'decided') throw new Error(`expected decided, got ${denied.status}`);
      const location = new URL(denied.redirectTo);
      const [row] = await deps.db.select().from(oauthAuthorizations);
      expect(location.searchParams.get('error')).toBe('access_denied');
      expect(location.searchParams.get('state')).toBe('state-deny');
      expect(location.searchParams.has('code')).toBe(false);
      expect(row?.decision).toBe('denied');
      expect(row?.codeHash).toBeNull();
    });
  });

  test.concurrent('a request older than ten minutes can be neither shown nor decided', async () => {
    await withOAuth(async ({ deps, time, alice }) => {
      const clientId = await registerTestClient(deps);
      const request = await showAuthorizationRequest(deps, clientId, 'late', sessionOf(deps, alice));

      time.advance({ minutes: AUTHORIZATION_REQUEST_TTL_MINUTES, seconds: 1 });

      const described = await describeAuthorization(deps, { ...request, principal: sessionOf(deps, alice) });
      const decided = await decideAuthorization(deps, {
        ...request,
        decision: 'approve',
        principal: sessionOf(deps, alice),
      });

      expect(described.status).toBe('expired');
      expect(decided.status).toBe('expired');
    });
  });
  test.concurrent(
    'the session that first sees a request owns it: another session can neither see nor decide it',
    async () => {
      await withOAuth(async ({ deps, alice, bob }) => {
        const clientId = await registerTestClient(deps);
        const request = await startAuthorizationRequest(deps, clientId, 'swap');

        const first = await describeAuthorization(deps, { ...request, principal: sessionOf(deps, bob) });
        const other = await describeAuthorization(deps, { ...request, principal: sessionOf(deps, alice) });
        const hijack = await decideAuthorization(deps, {
          ...request,
          decision: 'approve',
          principal: sessionOf(deps, alice),
        });
        const [stillOpen] = await deps.db.select().from(oauthAuthorizations);
        const again = await describeAuthorization(deps, { ...request, principal: sessionOf(deps, bob) });
        const own = await decideAuthorization(deps, {
          ...request,
          decision: 'approve',
          principal: sessionOf(deps, bob),
        });

        expect([first.status, other.status, hijack.status, again.status, own.status]).toEqual([
          'pending',
          'session_mismatch',
          'session_mismatch',
          'pending',
          'decided',
        ]);
        expect(stillOpen?.decision).toBeNull();
        expect(stillOpen?.sessionId).toBe(sessionOf(deps, bob).sessionId);
      });
    },
  );

  test.concurrent('a request started with a session is bound to it before anyone is shown it', async () => {
    await withOAuth(async ({ deps, alice, bob }) => {
      const clientId = await registerTestClient(deps);
      const request = await startAuthorizationRequest(deps, clientId, 'bound', sessionOf(deps, bob).sessionId);

      const byAlice = await describeAuthorization(deps, { ...request, principal: sessionOf(deps, alice) });
      const byBob = await describeAuthorization(deps, { ...request, principal: sessionOf(deps, bob) });

      expect(byAlice.status).toBe('session_mismatch');
      expect(byBob.status).toBe('pending');
    });
  });

  test.concurrent('a decision on a request nobody was shown is refused and leaves it open', async () => {
    await withOAuth(async ({ deps, alice }) => {
      const clientId = await registerTestClient(deps);
      const request = await startAuthorizationRequest(deps, clientId, 'blind');

      const blind = await decideAuthorization(deps, {
        ...request,
        decision: 'approve',
        principal: sessionOf(deps, alice),
      });

      const [row] = await deps.db.select().from(oauthAuthorizations);
      expect(blind.status).toBe('session_mismatch');
      expect(row?.decision).toBeNull();
      expect(row?.codeHash).toBeNull();
    });
  });

  test.concurrent('two sessions shown the same request at once: exactly one of them gets it', async () => {
    await withOAuth(async ({ deps, alice, bob }) => {
      const clientId = await registerTestClient(deps);
      const request = await startAuthorizationRequest(deps, clientId, 'race');

      const results = await Promise.all([
        describeAuthorization(deps, { ...request, principal: sessionOf(deps, alice) }),
        describeAuthorization(deps, { ...request, principal: sessionOf(deps, bob) }),
      ]);

      expect(results.map((result) => result.status).sort()).toEqual(['pending', 'session_mismatch']);
    });
  });
});

async function startAuthorizationRequest(
  deps: OAuthContext['deps'],
  clientId: string,
  label: string,
  sessionId: string | null = null,
): Promise<{ requestToken: string; bindingToken: string }> {
  const started = await startAuthorization(deps, {
    clientId,
    redirectUri: TEST_REDIRECT_URI,
    responseType: 'code',
    codeChallenge: pkcePair(label).challenge,
    codeChallengeMethod: 'S256',
    state: `state-${label}`,
    resource: null,
    sessionId,
  });
  if (started.status !== 'started') throw new Error(`authorization did not start: ${started.status}`);
  return { requestToken: started.requestToken, bindingToken: started.bindingToken };
}

async function showAuthorizationRequest(
  deps: OAuthContext['deps'],
  clientId: string,
  label: string,
  principal: SessionPrincipal,
): Promise<{ requestToken: string; bindingToken: string }> {
  const request = await startAuthorizationRequest(deps, clientId, label);
  const shown = await describeAuthorization(deps, { ...request, principal });
  if (shown.status !== 'pending') throw new Error(`authorization was not shown: ${shown.status}`);
  return request;
}

describe('exchangeCode', () => {
  test.concurrent('pkceChallenge is S256 of the verifier (RFC 7636 appendix B)', () => {
    expect(pkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });

  test.concurrent(
    'issues a bearer that the existing verifier accepts, with a grant of 30 days idle and 90 absolute',
    async () => {
      await withOAuth(async (context) => {
        const { deps, alice } = context;
        const { tokens, clientId } = await signIn(context);

        const principal = await verifyToken(deps, tokens.accessToken, MCP_SIGN_IN);

        const [grant] = await deps.db.select().from(oauthGrants);
        const [access] = await deps.db.select().from(apiTokens).where(eq(apiTokens.oauthGrantId, tokens.grantId));
        const now = deps.clock.now();
        expect(tokens.accessToken).toMatch(/^dsk_[A-Za-z0-9_-]{43}$/);
        expect(tokens.refreshToken).toMatch(/^dsr_[A-Za-z0-9_-]{43}$/);
        expect(tokens.expiresIn).toBe(ACCESS_TOKEN_TTL_SECONDS);
        expect(principal).toMatchObject({ via: 'token', userId: alice.id, handle: 'alice', role: 'admin' });
        expect(grant).toMatchObject({ id: tokens.grantId, clientId, userId: alice.id, role: 'admin', revokedAt: null });
        expect(deps.clock.fromDate(grant?.expiresAt ?? new Date(0)).epochMilliseconds).toBeLessThanOrEqual(
          now.add({ hours: 24 * GRANT_IDLE_DAYS }).epochMilliseconds,
        );
        expect(deps.clock.fromDate(grant?.absoluteExpiresAt ?? new Date(0)).epochMilliseconds).toBeLessThanOrEqual(
          now.add({ hours: 24 * GRANT_ABSOLUTE_DAYS }).epochMilliseconds,
        );
        expect(access).toMatchObject({ scopes: ['admin'], name: 'Claude Code', userId: alice.id });
        expect(access?.tokenHash).not.toBe(tokens.accessToken);
      });
    },
  );

  test.concurrent('the access token dies after an hour', async () => {
    await withOAuth(async (context) => {
      const { deps, time } = context;
      const { tokens } = await signIn(context);

      time.advance({ minutes: 59 });
      const early = await verifyToken(deps, tokens.accessToken, MCP_SIGN_IN);
      time.advance({ minutes: 2 });
      const late = await verifyToken(deps, tokens.accessToken, MCP_SIGN_IN);

      expect(early).not.toBeNull();
      expect(late).toBeNull();
    });
  });

  test.concurrent('an access token verifies only for the MCP surface, and only while OAuth sign-in is on', async () => {
    await withOAuth(async (context) => {
      const { deps, alice } = context;
      const { tokens } = await signIn(context);
      const personal = await issueToken(deps, {
        userId: alice.id,
        name: 'laptop',
        scope: 'admin',
        ttlDays: 30,
        errorSourceId: null,
        actor: alice.id,
      });

      expect(await verifyToken(deps, tokens.accessToken, MCP_SIGN_IN)).toMatchObject({ role: 'admin' });
      expect(await verifyToken(deps, tokens.accessToken)).toBeNull();
      expect(await verifyToken(deps, tokens.accessToken, { oauthSignIn: false })).toBeNull();
      for (const admission of [undefined, { oauthSignIn: false }, MCP_SIGN_IN]) {
        expect(await verifyToken(deps, personal.plaintext, admission)).toMatchObject({ role: 'admin' });
      }
    });
  });

  test.concurrent('a wrong verifier is refused and leaves the code usable by the right one', async () => {
    await withOAuth(async ({ deps, alice }) => {
      const clientId = await registerTestClient(deps);
      const approved = await approveAuthorization(deps, { clientId, person: alice });
      const base = { clientId, code: approved.code, redirectUri: approved.redirectUri, resource: null };

      const wrong = await exchangeCode(deps, { ...base, codeVerifier: pkcePair('other').verifier });
      const [afterWrong] = await deps.db.select().from(oauthAuthorizations);
      const right = await exchangeCode(deps, { ...base, codeVerifier: approved.verifier });

      expect(wrong).toMatchObject({ status: 'error', error: 'invalid_grant', event: null });
      expect(afterWrong?.codeConsumedAt).toBeNull();
      expect(right.status).toBe('issued');
    });
  });

  test.concurrent(
    'a spent code is replayed only by a request with the verifier and callback it was bound to',
    async () => {
      await withOAuth(async ({ deps, alice }) => {
        const clientId = await registerTestClient(deps);
        const other = await registerTestClient(deps, { name: 'Other' });
        const approved = await approveAuthorization(deps, { clientId, person: alice });
        const exchange = {
          clientId,
          code: approved.code,
          codeVerifier: approved.verifier,
          redirectUri: approved.redirectUri,
          resource: null,
        };
        const first = issued(await exchangeCode(deps, exchange));

        const wrongVerifier = await exchangeCode(deps, { ...exchange, codeVerifier: pkcePair('other').verifier });
        const wrongRedirect = await exchangeCode(deps, { ...exchange, redirectUri: 'http://127.0.0.1:1/callback' });
        const wrongClient = await exchangeCode(deps, { ...exchange, clientId: other });
        const stillLive = await verifyToken(deps, first.accessToken, MCP_SIGN_IN);
        const [afterBad] = await deps.db.select().from(oauthGrants);
        const replay = await exchangeCode(deps, exchange);

        expect(wrongVerifier).toMatchObject({ status: 'error', error: 'invalid_grant', event: null });
        expect(wrongRedirect).toMatchObject({ status: 'error', error: 'invalid_grant', event: null });
        expect(wrongClient).toMatchObject({ status: 'error', error: 'invalid_grant', event: null });
        expect(stillLive).not.toBeNull();
        expect(afterBad?.revokedAt).toBeNull();
        expect(replay).toMatchObject({ status: 'error', event: 'code_replay', grantId: first.grantId });
        expect(await verifyToken(deps, first.accessToken, MCP_SIGN_IN)).toBeNull();
      });
    },
  );

  test.concurrent('an expired code and a disabled account leave the code unconsumed', async () => {
    await withOAuth(async ({ deps, time, alice, bob }) => {
      const clientId = await registerTestClient(deps);
      const lapsing = await approveAuthorization(deps, { clientId, person: alice, label: 'lapse' });
      const disabled = await approveAuthorization(deps, { clientId, person: bob, label: 'disabled' });
      await deps.db.update(users).set({ disabled: true }).where(eq(users.id, bob.id));
      const base = { clientId, resource: null };

      const refusedAccount = await exchangeCode(deps, {
        ...base,
        code: disabled.code,
        codeVerifier: disabled.verifier,
        redirectUri: disabled.redirectUri,
      });
      time.advance({ seconds: 61 });
      const late = await exchangeCode(deps, {
        ...base,
        code: lapsing.code,
        codeVerifier: lapsing.verifier,
        redirectUri: lapsing.redirectUri,
      });

      const rows = await deps.db.select({ consumed: oauthAuthorizations.codeConsumedAt }).from(oauthAuthorizations);
      expect(refusedAccount).toMatchObject({ status: 'error', error: 'invalid_grant' });
      expect(late).toMatchObject({ status: 'error', error: 'invalid_grant' });
      expect(rows.map((row) => row.consumed)).toEqual([null, null]);
    });
  });

  test.concurrent('a replayed code answers invalid_grant and revokes the grant it produced', async () => {
    await withOAuth(async (context) => {
      const { deps, alice } = context;
      const clientId = await registerTestClient(deps);
      const approved = await approveAuthorization(deps, { clientId, person: alice });
      const exchange = {
        clientId,
        code: approved.code,
        codeVerifier: approved.verifier,
        redirectUri: approved.redirectUri,
        resource: null,
      };
      const first = issued(await exchangeCode(deps, exchange));

      const replay = await exchangeCode(deps, exchange);

      const [grant] = await deps.db.select().from(oauthGrants);
      expect(replay).toMatchObject({
        status: 'error',
        error: 'invalid_grant',
        event: 'code_replay',
        grantId: first.grantId,
      });
      expect(grant?.revokedReason).toBe('code_replay');
      expect(await verifyToken(deps, first.accessToken, MCP_SIGN_IN)).toBeNull();
      expect(await refreshGrant(deps, { clientId, refreshToken: first.refreshToken, resource: null })).toMatchObject({
        status: 'error',
        error: 'invalid_grant',
      });
    });
  });

  test.concurrent('a code is good for 60 seconds', async () => {
    await withOAuth(async ({ deps, time, alice }) => {
      const clientId = await registerTestClient(deps);
      const approved = await approveAuthorization(deps, { clientId, person: alice });

      time.advance({ seconds: 61 });
      const late = await exchangeCode(deps, {
        clientId,
        code: approved.code,
        codeVerifier: approved.verifier,
        redirectUri: approved.redirectUri,
        resource: null,
      });

      expect(late).toMatchObject({
        status: 'error',
        error: 'invalid_grant',
        description: 'The authorization code has expired',
      });
    });
  });

  test.concurrent(
    'refuses another redirect_uri, accepts none, and does not let another client spend the code',
    async () => {
      await withOAuth(async ({ deps, alice }) => {
        const clientId = await registerTestClient(deps);
        const other = await registerTestClient(deps, { name: 'Other' });
        const first = await approveAuthorization(deps, { clientId, person: alice, label: 'a' });
        const second = await approveAuthorization(deps, { clientId, person: alice, label: 'b' });

        const stolen = await exchangeCode(deps, {
          clientId: other,
          code: first.code,
          codeVerifier: first.verifier,
          redirectUri: null,
          resource: null,
        });
        const mismatch = await exchangeCode(deps, {
          clientId,
          code: second.code,
          codeVerifier: second.verifier,
          redirectUri: 'http://127.0.0.1:1/callback',
          resource: null,
        });
        const omitted = await exchangeCode(deps, {
          clientId,
          code: first.code,
          codeVerifier: first.verifier,
          redirectUri: null,
          resource: null,
        });

        expect(stolen).toMatchObject({ status: 'error', error: 'invalid_grant' });
        expect(mismatch).toMatchObject({ status: 'error', error: 'invalid_grant' });
        expect(omitted.status).toBe('issued');
      });
    },
  );

  test.concurrent(
    'a resource for another server and a malformed verifier are refused without burning the code',
    async () => {
      await withOAuth(async ({ deps, alice }) => {
        const clientId = await registerTestClient(deps);
        const approved = await approveAuthorization(deps, { clientId, person: alice });
        const base = { clientId, code: approved.code, redirectUri: approved.redirectUri };

        const target = await exchangeCode(deps, {
          ...base,
          codeVerifier: approved.verifier,
          resource: 'https://other.example.test/mcp',
        });
        const short = await exchangeCode(deps, { ...base, codeVerifier: 'short', resource: null });
        const ok = await exchangeCode(deps, {
          ...base,
          codeVerifier: approved.verifier,
          resource: deps.endpoints.resource,
        });

        expect(target).toMatchObject({ status: 'error', error: 'invalid_target' });
        expect(short).toMatchObject({ status: 'error', error: 'invalid_request' });
        expect(ok.status).toBe('issued');
      });
    },
  );

  test.concurrent('an account disabled between approval and exchange gets no tokens', async () => {
    await withOAuth(async ({ deps, bob }) => {
      const clientId = await registerTestClient(deps);
      const approved = await approveAuthorization(deps, { clientId, person: bob });
      await deps.db.update(users).set({ disabled: true }).where(eq(users.id, bob.id));

      const result = await exchangeCode(deps, {
        clientId,
        code: approved.code,
        codeVerifier: approved.verifier,
        redirectUri: approved.redirectUri,
        resource: null,
      });

      expect(result).toMatchObject({ status: 'error', error: 'invalid_grant' });
    });
  });
});

describe('refreshGrant', () => {
  test.concurrent('rotates the refresh token, slides the grant and soft-deletes the expired access row', async () => {
    await withOAuth(async (context) => {
      const { deps, time } = context;
      const { tokens, clientId } = await signIn(context);
      time.advance({ hours: 24 * 10 });

      const next = issued(await refreshGrant(deps, { clientId, refreshToken: tokens.refreshToken, resource: null }));

      const [grant] = await deps.db.select().from(oauthGrants);
      const used = await deps.db
        .select()
        .from(oauthRefreshTokens)
        .where(and(eq(oauthRefreshTokens.grantId, tokens.grantId), isNull(oauthRefreshTokens.deletedAt)));
      const liveAccess = await deps.db
        .select()
        .from(apiTokens)
        .where(and(eq(apiTokens.oauthGrantId, tokens.grantId), isNull(apiTokens.deletedAt)));
      expect(next.refreshToken).not.toBe(tokens.refreshToken);
      expect(next.grantId).toBe(tokens.grantId);
      expect(await verifyToken(deps, tokens.accessToken, MCP_SIGN_IN)).toBeNull();
      expect(await verifyToken(deps, next.accessToken, MCP_SIGN_IN)).not.toBeNull();
      expect(deps.clock.fromDate(grant?.expiresAt ?? new Date(0)).epochMilliseconds).toBeGreaterThanOrEqual(
        deps.clock
          .now()
          .add({ hours: 24 * GRANT_IDLE_DAYS })
          .subtract({ seconds: 5 }).epochMilliseconds,
      );
      expect(used.filter((row) => row.usedAt !== null)).toHaveLength(1);
      expect(liveAccess).toHaveLength(1);
    });
  });

  test.concurrent('using a refresh token twice revokes the whole grant, the new tokens included', async () => {
    await withOAuth(async (context) => {
      const { deps } = context;
      const { tokens, clientId } = await signIn(context);
      const next = issued(await refreshGrant(deps, { clientId, refreshToken: tokens.refreshToken, resource: null }));

      const reuse = await refreshGrant(deps, { clientId, refreshToken: tokens.refreshToken, resource: null });
      const afterReuse = await refreshGrant(deps, { clientId, refreshToken: next.refreshToken, resource: null });

      const [grant] = await deps.db.select().from(oauthGrants);
      expect(reuse).toMatchObject({
        status: 'error',
        error: 'invalid_grant',
        event: 'refresh_reuse',
        grantId: tokens.grantId,
      });
      expect(grant?.revokedReason).toBe('refresh_reuse');
      expect(afterReuse).toMatchObject({ status: 'error', error: 'invalid_grant', event: null });
      expect(await verifyToken(deps, next.accessToken, MCP_SIGN_IN)).toBeNull();
    });
  });

  test.concurrent(
    'a sign-in idle for 30 days is over; one used every 25 days ends at day 90 and no later',
    async () => {
      await withOAuth(async (context) => {
        const { deps, time } = context;
        const idle = await signIn(context, 'idle');
        time.advance({ hours: 24 * GRANT_IDLE_DAYS, seconds: 1 });
        const lapsed = await refreshGrant(deps, {
          clientId: idle.clientId,
          refreshToken: idle.tokens.refreshToken,
          resource: null,
        });

        const steady = await signIn(context, 'steady');
        let refreshToken = steady.tokens.refreshToken;
        for (let round = 0; round < 3; round += 1) {
          time.advance({ hours: 24 * 25 });
          refreshToken = issued(
            await refreshGrant(deps, { clientId: steady.clientId, refreshToken, resource: null }),
          ).refreshToken;
        }
        const [grant] = await deps.db.select().from(oauthGrants).where(eq(oauthGrants.id, steady.tokens.grantId));
        time.advance({ hours: 24 * 20 });
        const over = await refreshGrant(deps, { clientId: steady.clientId, refreshToken, resource: null });

        expect(lapsed).toMatchObject({ status: 'error', error: 'invalid_grant', description: 'The sign-in expired' });
        expect(grant?.expiresAt.getTime()).toBe(grant?.absoluteExpiresAt.getTime());
        expect(over).toMatchObject({ status: 'error', error: 'invalid_grant', description: 'The sign-in expired' });
      });
    },
  );

  test.concurrent(
    'a used refresh token is still recognised after the rotation that follows it, for as long as the grant lives',
    async () => {
      await withOAuth(async (context) => {
        const { deps, time } = context;
        const { tokens, clientId } = await signIn(context);
        time.advance({ hours: 24 * 20 });
        const second = issued(
          await refreshGrant(deps, { clientId, refreshToken: tokens.refreshToken, resource: null }),
        );
        time.advance({ hours: 24 * 11 });
        const third = issued(await refreshGrant(deps, { clientId, refreshToken: second.refreshToken, resource: null }));
        time.advance({ hours: 24 });

        const reuse = await refreshGrant(deps, { clientId, refreshToken: tokens.refreshToken, resource: null });

        const [grant] = await deps.db.select().from(oauthGrants);
        expect(reuse).toMatchObject({
          status: 'error',
          error: 'invalid_grant',
          event: 'refresh_reuse',
          grantId: tokens.grantId,
        });
        expect(grant?.revokedReason).toBe('refresh_reuse');
        expect(await verifyToken(deps, third.accessToken, MCP_SIGN_IN)).toBeNull();
        expect(await refreshGrant(deps, { clientId, refreshToken: third.refreshToken, resource: null })).toMatchObject({
          status: 'error',
          error: 'invalid_grant',
        });
      });
    },
  );

  test.concurrent(
    'expires_in is what is left of the stored expiry, so a token near the grant cutoff says so',
    async () => {
      await withOAuth(
        async (context) => {
          const { deps, time } = context;
          const { tokens, clientId } = await signIn(context);
          expect(tokens.expiresIn).toBe(ACCESS_TOKEN_TTL_SECONDS);
          let refreshToken = tokens.refreshToken;
          for (let round = 0; round < 3; round += 1) {
            time.advance({ hours: 24 * 25 });
            refreshToken = issued(await refreshGrant(deps, { clientId, refreshToken, resource: null })).refreshToken;
          }
          time.advance({ hours: 24 * 14 + 23, minutes: 50 });

          const last = issued(await refreshGrant(deps, { clientId, refreshToken, resource: null }));

          const [access] = await deps.db
            .select()
            .from(apiTokens)
            .where(eq(apiTokens.tokenHash, hashToken(last.accessToken)));
          const left = ((access?.expiresAt.getTime() ?? 0) - deps.clock.nowMs()) / 1000;
          expect(left).toBe(600);
          expect(last.expiresIn).toBe(left);
          expect(last.scope).toBe('admin');
        },
        { frozenTime: true },
      );
    },
  );

  test.concurrent('another client cannot use the refresh token, and that does not revoke the grant', async () => {
    await withOAuth(async (context) => {
      const { deps } = context;
      const { tokens, clientId } = await signIn(context);
      const other = await registerTestClient(deps, { name: 'Other' });

      const stolen = await refreshGrant(deps, { clientId: other, refreshToken: tokens.refreshToken, resource: null });
      const own = await refreshGrant(deps, { clientId, refreshToken: tokens.refreshToken, resource: null });

      expect(stolen).toMatchObject({ status: 'error', error: 'invalid_grant' });
      expect(own.status).toBe('issued');
    });
  });

  test.concurrent('a malformed token and a resource for another server are refused', async () => {
    await withOAuth(async (context) => {
      const { deps } = context;
      const { tokens, clientId } = await signIn(context);

      const malformed = await refreshGrant(deps, { clientId, refreshToken: 'dsr_short', resource: null });
      const target = await refreshGrant(deps, {
        clientId,
        refreshToken: tokens.refreshToken,
        resource: 'https://other.example.test/mcp',
      });

      expect(malformed).toMatchObject({ status: 'error', error: 'invalid_grant' });
      expect(target).toMatchObject({ status: 'error', error: 'invalid_target' });
    });
  });

  test.concurrent('a disabled account cannot refresh, and its bearer stops working', async () => {
    await withOAuth(async (context) => {
      const { deps, alice } = context;
      const { tokens, clientId } = await signIn(context);
      await deps.db.update(users).set({ disabled: true }).where(eq(users.id, alice.id));

      const refused = await refreshGrant(deps, { clientId, refreshToken: tokens.refreshToken, resource: null });

      expect(refused).toMatchObject({ status: 'error', error: 'invalid_grant' });
      expect(await verifyToken(deps, tokens.accessToken, MCP_SIGN_IN)).toBeNull();
    });
  });

  test.concurrent('a demoted account keeps working at the lower role', async () => {
    await withOAuth(async (context) => {
      const { deps, alice } = context;
      const { tokens, clientId } = await signIn(context);
      await deps.db.update(users).set({ role: 'member' }).where(eq(users.id, alice.id));

      const next = issued(await refreshGrant(deps, { clientId, refreshToken: tokens.refreshToken, resource: null }));

      expect(await verifyToken(deps, next.accessToken, MCP_SIGN_IN)).toMatchObject({ role: 'member' });
    });
  });
});

describe('listing and revoking a sign-in', () => {
  test.concurrent(
    'a sign-in is one row naming its client, with the sign-in expiry, however often it refreshed',
    async () => {
      await withOAuth(async (context) => {
        const { deps, time, alice } = context;
        const { tokens, clientId } = await signIn(context);
        const personal = await issueToken(deps, {
          userId: alice.id,
          name: 'laptop',
          scope: 'admin',
          ttlDays: 30,
          errorSourceId: null,
          actor: alice.id,
        });
        time.advance({ hours: 2 });
        const second = issued(
          await refreshGrant(deps, { clientId, refreshToken: tokens.refreshToken, resource: null }),
        );
        time.advance({ hours: 2 });
        issued(await refreshGrant(deps, { clientId, refreshToken: second.refreshToken, resource: null }));
        await verifyToken(deps, tokens.accessToken, MCP_SIGN_IN);

        const listed = await listTokens({ ...deps, access: SYSTEM_ACCESS }, sessionOf(deps, alice));

        const [grant] = await deps.db.select().from(oauthGrants);
        expect(listed).toHaveLength(2);
        const signInRow = listed.find((row) => row.oauthClient !== null);
        expect(signInRow).toMatchObject({
          oauthClient: { id: clientId, name: 'Claude Code' },
          revokedAt: null,
          name: 'Claude Code',
        });
        expect(signInRow?.expiresAt).toBe(deps.clock.fromDate(grant?.expiresAt ?? new Date(0)).toString());
        expect(listed.find((row) => row.id === personal.row.id)?.oauthClient).toBeNull();
      });
    },
  );

  test.concurrent(
    'revoking the row revokes the grant: bearer and refresh token both stop, and the list shows it revoked',
    async () => {
      await withOAuth(async (context) => {
        const { deps, alice } = context;
        const { tokens, clientId } = await signIn(context);
        const [row] = await listTokens({ ...deps, access: SYSTEM_ACCESS }, sessionOf(deps, alice));
        if (row === undefined) throw new Error('no sign-in listed');

        const revoked = await revokeToken(
          { ...deps, access: SYSTEM_ACCESS },
          { tokenId: row.id, principal: sessionOf(deps, alice) },
        );

        const [grant] = await deps.db.select().from(oauthGrants);
        expect(revoked.status).toBe('revoked');
        expect(grant?.revokedReason).toBe('revoked_by_user');
        expect(await verifyToken(deps, tokens.accessToken, MCP_SIGN_IN)).toBeNull();
        expect(await refreshGrant(deps, { clientId, refreshToken: tokens.refreshToken, resource: null })).toMatchObject(
          {
            status: 'error',
            error: 'invalid_grant',
          },
        );
        const [after] = await listTokens({ ...deps, access: SYSTEM_ACCESS }, sessionOf(deps, alice));
        expect(after?.revokedAt).not.toBeNull();
      });
    },
  );

  test.concurrent("a member cannot revoke another person's sign-in, an admin can", async () => {
    await withOAuth(async (context) => {
      const { deps, alice, bob } = context;
      const clientId = await registerTestClient(deps);
      const approved = await approveAuthorization(deps, { clientId, person: bob });
      const tokens = issued(
        await exchangeCode(deps, {
          clientId,
          code: approved.code,
          codeVerifier: approved.verifier,
          redirectUri: approved.redirectUri,
          resource: null,
        }),
      );
      const [row] = await listTokens({ ...deps, access: SYSTEM_ACCESS }, sessionOf(deps, bob));
      if (row === undefined) throw new Error('no sign-in listed');
      const stranger = { ...sessionOf(deps, bob), userId: 'someone-else' };

      const refused = await revokeToken({ ...deps, access: SYSTEM_ACCESS }, { tokenId: row.id, principal: stranger });
      const stillValid = await verifyToken(deps, tokens.accessToken, MCP_SIGN_IN);
      const byAdmin = await revokeToken(
        { ...deps, access: SYSTEM_ACCESS },
        { tokenId: row.id, principal: sessionOf(deps, alice) },
      );

      expect(refused.status).toBe('not_found');
      expect(stillValid).not.toBeNull();
      expect(byAdmin.status).toBe('revoked');
      expect(await verifyToken(deps, tokens.accessToken, MCP_SIGN_IN)).toBeNull();
    });
  });
});

describe('the address a sign-in asked for', () => {
  const limited = (context: OAuthContext) => `${context.deps.endpoints.resource}?project=desk&read_only=true`;

  async function signInFor(context: OAuthContext, resource: string, person = context.alice): Promise<TokenIssued> {
    const clientId = await registerTestClient(context.deps);
    const approved = await approveAuthorization(context.deps, { clientId, person, resource });
    return issued(
      await exchangeCode(context.deps, {
        clientId,
        code: approved.code,
        codeVerifier: approved.verifier,
        redirectUri: approved.redirectUri,
        resource,
      }),
    );
  }

  test.concurrent.each([
    { query: '', project: null, readOnly: false },
    { query: '?project=desk', project: 'DESK', readOnly: false },
    { query: '?read_only=true', project: null, readOnly: true },
    { query: '?read_only=false&toolsets=all', project: null, readOnly: false },
    { query: '?project=DESK&read_only=true', project: 'DESK', readOnly: true },
  ])('is shown to the person who decides: "$query"', async ({ query, project, readOnly }) => {
    await withOAuth(async (context) => {
      const { deps, alice } = context;
      const clientId = await registerTestClient(deps);
      const pair = pkcePair('asked');
      const started = await startAuthorization(deps, {
        clientId,
        redirectUri: TEST_REDIRECT_URI,
        responseType: 'code',
        codeChallenge: pair.challenge,
        codeChallengeMethod: 'S256',
        state: 'state-1',
        resource: `${deps.endpoints.resource}${query}`,
      });
      if (started.status !== 'started') throw new Error(`did not start: ${started.status}`);

      const shown = await describeAuthorization(deps, {
        requestToken: started.requestToken,
        bindingToken: started.bindingToken,
        principal: sessionOf(deps, alice),
      });

      expect(shown).toMatchObject({ status: 'pending', authorization: { project, readOnly } });
    });
  });

  test.concurrent('is kept with the sign-in and listed with its start and its last day', async () => {
    await withOAuth(async (context) => {
      const { deps, alice } = context;
      await signInFor(context, limited(context));

      const [grant] = await deps.db.select().from(oauthGrants);
      const [row] = await listTokens({ ...deps, access: SYSTEM_ACCESS }, sessionOf(deps, alice));

      expect(grant).toMatchObject({ askedProject: 'DESK', askedReadOnly: true });
      expect(row?.signIn).toEqual({
        since: deps.clock.fromDate(grant?.createdAt ?? new Date(0)).toString(),
        latestExpiresAt: deps.clock.fromDate(grant?.absoluteExpiresAt ?? new Date(0)).toString(),
        project: 'DESK',
        readOnly: true,
      });
      expect(row?.expiresAt).toBe(deps.clock.fromDate(grant?.expiresAt ?? new Date(0)).toString());
      expect(row?.endedBy).toBeNull();
    });
  });

  test.concurrent('keeps the start of the sign-in while its tokens are renewed', async () => {
    await withOAuth(async (context) => {
      const { deps, time, alice } = context;
      const { tokens, clientId } = await signIn(context);
      const [first] = await listTokens({ ...deps, access: SYSTEM_ACCESS }, sessionOf(deps, alice));
      time.advance({ hours: 48 });
      issued(await refreshGrant(deps, { clientId, refreshToken: tokens.refreshToken, resource: null }));

      const [renewed] = await listTokens({ ...deps, access: SYSTEM_ACCESS }, sessionOf(deps, alice));

      expect(renewed?.signIn?.since).toBe(first?.signIn?.since);
      expect(renewed?.signIn?.latestExpiresAt).toBe(first?.signIn?.latestExpiresAt);
      expect(renewed?.createdAt).not.toBe(first?.createdAt);
    });
  });
});

describe('who ended a sign-in or a token', () => {
  const rowOf = async (context: OAuthContext, person: TestPerson = context.alice) => {
    const [row] = await listTokens({ ...context.deps, access: SYSTEM_ACCESS }, sessionOf(context.deps, person));
    if (row === undefined) throw new Error('nothing is listed');
    return row;
  };

  test.concurrent('the person, when they end their own', async () => {
    await withOAuth(async (context) => {
      const { deps, alice } = context;
      await signIn(context);
      const personal = await issueToken(deps, {
        userId: alice.id,
        name: 'laptop',
        scope: 'admin',
        ttlDays: 30,
        errorSourceId: null,
        actor: alice.id,
      });
      const access = { ...deps, access: SYSTEM_ACCESS };
      const signInRow = (await listTokens(access, sessionOf(deps, alice))).find((row) => row.oauthClient !== null);

      const ended = await revokeToken(access, {
        tokenId: signInRow?.id ?? '',
        principal: sessionOf(deps, alice),
      });
      const revoked = await revokeToken(access, { tokenId: personal.row.id, principal: sessionOf(deps, alice) });

      expect([ended, revoked]).toMatchObject([{ token: { endedBy: 'holder' } }, { token: { endedBy: 'holder' } }]);
    });
  });

  test.concurrent('somebody else, when an admin ends it', async () => {
    await withOAuth(async (context) => {
      const { deps, alice, bob } = context;
      const clientId = await registerTestClient(deps);
      const approved = await approveAuthorization(deps, { clientId, person: bob });
      issued(
        await exchangeCode(deps, {
          clientId,
          code: approved.code,
          codeVerifier: approved.verifier,
          redirectUri: approved.redirectUri,
          resource: null,
        }),
      );
      const row = await rowOf(context, bob);

      await revokeToken({ ...deps, access: SYSTEM_ACCESS }, { tokenId: row.id, principal: sessionOf(deps, alice) });

      expect((await rowOf(context, bob)).endedBy).toBe('other');
    });
  });

  test.concurrent('the desk, when a renewal is used twice', async () => {
    await withOAuth(async (context) => {
      const { deps } = context;
      const { tokens, clientId } = await signIn(context);
      issued(await refreshGrant(deps, { clientId, refreshToken: tokens.refreshToken, resource: null }));

      await refreshGrant(deps, { clientId, refreshToken: tokens.refreshToken, resource: null });

      expect(await rowOf(context)).toMatchObject({ endedBy: 'desk', revokedAt: expect.any(String) });
    });
  });
});
