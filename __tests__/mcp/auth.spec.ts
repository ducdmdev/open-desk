import { verifyToken } from '@desk/domain/auth.ts';
import { exchangeCode } from '@desk/domain/oauth-tokens.ts';
import { createTokenVerifier, principalFromAuthInfo } from '@desk/mcp/auth.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { OAuthError, OAuthErrorCode } from '@modelcontextprotocol/server';
import { createScope, preset } from '@pumped-fn/lite';
import { approveAuthorization, registerTestClient, withOAuth } from '@tests/fixtures/oauth-harness.ts';
import { createTestDatabase, insertErrorSource, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the promise to reject');
}

describe('MCP token verifier', () => {
  test.concurrent(
    'a member token becomes AuthInfo with expiresAt in epoch seconds and round-trips to a principal',
    async () => {
      const database = await createTestDatabase('seeded');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const deps = await resolveAuthDeps(scope);
        const userId = await insertUser(deps, { login: 'bob', role: 'member' });
        const token = await mintTokenFor(deps, userId, { ttlDays: 7 });
        const expected = await verifyToken(deps, token);
        if (expected === null) throw new Error('fresh token did not verify');

        const authInfo = await createTokenVerifier(deps).verifyAccessToken(token);
        expect(authInfo.token).toBe(token);
        expect(authInfo.clientId).toBe('bob');
        expect(authInfo.scopes).toEqual(['member']);
        expect(authInfo.expiresAt).toBe(Math.floor(expected.expiresAt.epochMilliseconds / 1000));

        const principal = principalFromAuthInfo(deps.clock, authInfo);
        expect(principal).toMatchObject({
          via: 'token',
          userId,
          handle: 'bob',
          role: 'member',
          tokenId: expected.tokenId,
          errorSourceId: null,
        });
        expect(principal?.expiresAt.epochMilliseconds).toBe(expected.expiresAt.epochMilliseconds);
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
  );

  test.concurrent('an OAuth access token verifies only when the endpoint offers OAuth sign-in', async () => {
    await withOAuth(async ({ deps, alice }) => {
      const clientId = await registerTestClient(deps);
      const approved = await approveAuthorization(deps, { clientId, person: alice });
      const tokens = await exchangeCode(deps, {
        clientId,
        code: approved.code,
        codeVerifier: approved.verifier,
        redirectUri: approved.redirectUri,
        resource: null,
      });
      if (tokens.status !== 'issued') throw new Error(`expected tokens, got ${tokens.error}`);

      const withoutSignIn = await rejection(createTokenVerifier(deps).verifyAccessToken(tokens.accessToken));
      const explicitlyOff = await rejection(
        createTokenVerifier(deps, { oauthSignIn: false }).verifyAccessToken(tokens.accessToken),
      );
      const withSignIn = await createTokenVerifier(deps, { oauthSignIn: true }).verifyAccessToken(tokens.accessToken);

      expect(withoutSignIn).toMatchObject({ code: OAuthErrorCode.InvalidToken });
      expect(explicitlyOff).toMatchObject({ code: OAuthErrorCode.InvalidToken });
      expect(withSignIn.scopes).toEqual(['admin']);
    });
  });

  test.concurrent('unknown tokens throw invalid_token and collector tokens throw insufficient_scope', async () => {
    const database = await createTestDatabase('seeded');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const deps = await resolveAuthDeps(scope);
      const verifier = createTokenVerifier(deps);
      const unknown = await rejection(verifier.verifyAccessToken('dsk_nope'));
      expect(unknown).toBeInstanceOf(OAuthError);
      expect(unknown).toMatchObject({ code: OAuthErrorCode.InvalidToken });

      const errorSourceId = await insertErrorSource(deps, 'staging');
      const collectorId = await insertUser(deps, { login: 'collector-staging', role: 'collector' });
      const collector = await mintTokenFor(deps, collectorId, { scope: 'collector', errorSourceId });
      const refused = await rejection(verifier.verifyAccessToken(collector));
      expect(refused).toMatchObject({ code: OAuthErrorCode.InsufficientScope });
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });

  test.concurrent('principalFromAuthInfo refuses AuthInfo without the desk principal payload', async () => {
    const database = await createTestDatabase('empty');
    const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
    try {
      const { clock } = await resolveAuthDeps(scope);
      expect(principalFromAuthInfo(clock, undefined)).toBeNull();
      expect(principalFromAuthInfo(clock, { token: 't', clientId: 'x', scopes: ['member'], expiresAt: 1 })).toBeNull();
      expect(
        principalFromAuthInfo(clock, {
          token: 't',
          clientId: 'x',
          scopes: ['collector'],
          expiresAt: 1,
          extra: { desk: { userId: 'u', handle: 'x', role: 'collector', tokenId: 't', errorSourceId: null } },
        }),
      ).toBeNull();
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });
});
