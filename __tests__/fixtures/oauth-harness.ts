import { createHash } from 'node:crypto';
import type { UserRole } from '@desk/database/schemas/users.ts';
import type { SessionPrincipal } from '@desk/domain/auth.ts';
import {
  decideAuthorization,
  describeAuthorization,
  type OAuthDeps,
  startAuthorization,
} from '@desk/domain/oauth-authorizations.ts';
import { registerClient } from '@desk/domain/oauth-clients.ts';
import { oauthEndpoints } from '@desk/domain/oauth-endpoints.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import type { DateUtility } from '@desk/utilities/date.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createTestDatabase, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import type { Temporal } from 'temporal-polyfill';

export const OAUTH_PUBLIC_URL = 'https://desk.example.test';
export const TEST_REDIRECT_URI = 'http://127.0.0.1:53682/callback';

export type MovableClock = { clock: DateUtility; advance(duration: Temporal.DurationLike): void };

export function movableClock(base: DateUtility, frozenAt?: Temporal.Instant): MovableClock {
  let offset = base.now().since(base.now());
  const now = (): Temporal.Instant => (frozenAt ?? base.now()).add(offset);
  return {
    advance: (duration) => {
      offset = offset.add(duration);
    },
    clock: {
      ...base,
      now,
      nowMs: () => now().epochMilliseconds,
      nowIso: () => now().toString(),
      nowDate: () => base.toDate(now()),
    },
  };
}

export type OAuthContext = {
  deps: OAuthDeps;
  time: MovableClock;
  alice: TestPerson;
  bob: TestPerson;
};

export type TestPerson = { id: string; handle: string; role: UserRole };

export async function withOAuth(
  run: (context: OAuthContext) => Promise<void>,
  options: { publicUrl?: string; frozenTime?: boolean } = {},
): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const base = await resolveAuthDeps(scope);
    const time = movableClock(base.clock, options.frozenTime ? base.clock.now() : undefined);
    const deps: OAuthDeps = {
      ...base,
      clock: time.clock,
      endpoints: oauthEndpoints(options.publicUrl ?? OAUTH_PUBLIC_URL),
    };
    const alice = {
      id: await insertUser(deps, { login: 'alice', role: 'admin' }),
      handle: 'alice',
      role: 'admin',
    } as const;
    const bob = {
      id: await insertUser(deps, { login: 'bob', role: 'member' }),
      handle: 'bob',
      role: 'member',
    } as const;
    await run({ deps, time, alice, bob });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

export function sessionOf(deps: OAuthDeps, person: TestPerson): SessionPrincipal {
  return {
    via: 'session',
    userId: person.id,
    handle: person.handle,
    role: person.role,
    expiresAt: deps.clock.now().add({ hours: 1 }),
    sessionId: `session-${person.handle}`,
  };
}

export function pkcePair(label: string): { verifier: string; challenge: string } {
  const verifier = `${label}-`.padEnd(64, 'v');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export async function registerTestClient(
  deps: OAuthDeps,
  options: { name?: string; redirectUris?: string[] } = {},
): Promise<string> {
  const result = await registerClient(deps, {
    clientName: options.name ?? 'Claude Code',
    redirectUris: options.redirectUris ?? [TEST_REDIRECT_URI],
  });
  if (result.status !== 'registered') throw new Error(`client registration failed: ${result.status}`);
  return result.client.id;
}

export type ApprovedAuthorization = {
  clientId: string;
  code: string;
  verifier: string;
  redirectUri: string;
  redirectTo: string;
  requestToken: string;
  bindingToken: string;
};

export async function approveAuthorization(
  deps: OAuthDeps,
  input: {
    clientId: string;
    person: TestPerson;
    label?: string;
    redirectUri?: string;
    state?: string;
    resource?: string;
  },
): Promise<ApprovedAuthorization> {
  const pair = pkcePair(input.label ?? 'verifier');
  const redirectUri = input.redirectUri ?? TEST_REDIRECT_URI;
  const started = await startAuthorization(deps, {
    clientId: input.clientId,
    redirectUri,
    responseType: 'code',
    codeChallenge: pair.challenge,
    codeChallengeMethod: 'S256',
    state: input.state ?? 'state-1',
    resource: input.resource ?? deps.endpoints.resource,
  });
  if (started.status !== 'started') throw new Error(`authorization did not start: ${started.status}`);
  const principal = sessionOf(deps, input.person);
  const shown = await describeAuthorization(deps, {
    requestToken: started.requestToken,
    bindingToken: started.bindingToken,
    principal,
  });
  if (shown.status !== 'pending') throw new Error(`authorization was not shown: ${shown.status}`);
  const decided = await decideAuthorization(deps, {
    requestToken: started.requestToken,
    bindingToken: started.bindingToken,
    decision: 'approve',
    principal,
  });
  if (decided.status !== 'decided') throw new Error(`authorization was not decided: ${decided.status}`);
  const code = new URL(decided.redirectTo).searchParams.get('code');
  if (code === null) throw new Error('approved authorization carries no code');
  return {
    clientId: input.clientId,
    code,
    verifier: pair.verifier,
    redirectUri,
    redirectTo: decided.redirectTo,
    requestToken: started.requestToken,
    bindingToken: started.bindingToken,
  };
}
