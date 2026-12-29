import { apiTokens } from '@desk/database/schemas/api-tokens.ts';
import { oauthGrants } from '@desk/database/schemas/oauth-grants.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { releaseEnvironments } from '@desk/database/schemas/release-environments.ts';
import { sourceCursors } from '@desk/database/schemas/source-cursors.ts';
import { sourceTokens } from '@desk/database/schemas/source-tokens.ts';
import { users } from '@desk/database/schemas/users.ts';
import { recordPoll } from '@desk/domain/environment-polling.ts';
import { ingestEvents } from '@desk/domain/ingest.ts';
import { oauthEndpoints } from '@desk/domain/oauth-endpoints.ts';
import { exchangeCode } from '@desk/domain/oauth-tokens.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { loadSetup } from '@desk/domain/setup.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { createScope } from '@pumped-fn/lite';
import { type DeskPair, withDeskPair } from '@tests/fixtures/desk-pair.ts';
import { holdRepos } from '@tests/fixtures/environments.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { approveAuthorization, registerTestClient } from '@tests/fixtures/oauth-harness.ts';
import { insertErrorSource, insertUser, mintTokenFor } from '@tests/foundation.ts';
import { and, eq, ne } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const Setup = z.object({
  setup: z.object({
    project: z.object({ key: z.string(), name: z.string() }).nullable(),
    source: z.object({ project: z.string(), key: z.string(), kind: z.string() }).nullable(),
    firstTicket: z.object({ key: z.string(), title: z.string(), project: z.string() }).nullable(),
    closed: z.boolean(),
    admins: z.array(z.string()),
    aiClientUsed: z.boolean(),
    have: z.object({
      repositories: z.array(z.string()),
      people: z.boolean(),
      aiClient: z.boolean(),
      tickets: z.boolean(),
    }),
  }),
});

const Overview = z.object({
  githubApp: z.boolean(),
  projects: z.array(
    z.object({
      key: z.string(),
      openTickets: z.number(),
      agentEnabled: z.boolean(),
      repositories: z.number(),
      sources: z.array(
        z.object({
          key: z.string(),
          health: z.string(),
          createdAt: z.string(),
          lastErrorAt: z.string().nullable(),
          problem: z.object({ code: z.string(), stream: z.string().nullable(), since: z.string() }).nullable(),
        }),
      ),
    }),
  ),
});

const Sources = z.object({
  errorSources: z.array(
    z.object({ key: z.string(), health: z.string(), problem: z.object({ code: z.string() }).nullable() }),
  ),
  kinds: z.array(z.object({ kind: z.string(), offer: z.string() })),
});

const Status = z.object({
  ticketCount: z.number(),
  firstTicket: z.object({ key: z.string(), title: z.string() }).nullable(),
});

const Environments = z.object({
  environments: z.array(z.object({ key: z.string(), lastGoodAt: z.string().nullable() })),
});

async function get(desk: DeskPair, path: string, bearer: string = desk.adminToken) {
  return desk.json(path, { bearer });
}

async function setupState(desk: DeskPair, bearer: string = desk.adminToken) {
  return Setup.parse((await get(desk, '/api/setup', bearer)).body).setup;
}

async function createShop(desk: DeskPair): Promise<void> {
  const created = await desk.json('/api/projects', {
    method: 'POST',
    bearer: desk.adminToken,
    body: { key: 'SHOP', name: 'Shop', isDefault: true },
  });
  expect(created.status).toBe(201);
}

async function report(desk: DeskPair, source: string, count: number): Promise<void> {
  const scope = createScope();
  try {
    const result = await ingestEvents(
      {
        ...desk.h.ticketDeps,
        sourceKinds: desk.h.auth.sourceKinds,
        redact: desk.h.redact,
        fingerprint: await scope.resolve(fingerprintUtility),
      },
      {
        errorSourceKey: source,
        events: Array.from({ length: count }, (_, index) =>
          erroredSpanEvent({
            naturalKey: `${source}-${index}`,
            rawDigest: `${index}`.padStart(64, '0'),
            occurredAt: desk.h.clock.now().toString(),
            operation: `flow.step${index}`,
            errorCode: `STEP_${index}_FAILED`,
            message: 'step failed',
            traceId: null,
            spanId: null,
          }),
        ),
      },
    );
    expect(result.status).toBe('ok');
  } finally {
    await scope.dispose();
  }
}

describe('when the first-run guide counts an AI client as connected', () => {
  const connected = async (desk: DeskPair) => (await loadSetup(desk.h.ticketDeps, null)).have.aiClient;
  const use = async (desk: DeskPair, bearer: string) => {
    expect((await desk.json('/api/me', { bearer })).status).toBe(200);
  };

  test.concurrent('not for a token that somebody made and never used', async () => {
    await withDeskPair(async (desk) => {
      await desk.h.auth.db.delete(apiTokens);
      const token = await mintTokenFor(desk.h.auth, await insertUser(desk.h.auth, { login: 'carol', role: 'member' }));
      expect(await connected(desk)).toBe(false);

      expect((await desk.tool(token, 'whoami')).isError).toBe(false);

      expect(await connected(desk)).toBe(true);
    });
  });

  test.concurrent('never for a collector or a source token, however much it is used', async () => {
    await withDeskPair(async (desk) => {
      const { db } = desk.h.auth;
      await db.delete(apiTokens);
      const errorSourceId = await insertErrorSource(desk.h.auth, 'collected', { environmentTag: 'lab' });
      const collectorId = await insertUser(desk.h.auth, { login: 'collector-collected', role: 'collector' });
      await mintTokenFor(desk.h.auth, collectorId, { errorSourceId });
      await db.update(apiTokens).set({ lastUsedAt: desk.h.clock.nowDate() });
      await db.insert(sourceTokens).values({
        id: desk.h.auth.ids.generate(),
        errorSourceId,
        tokenHash: 'a'.repeat(64),
        prefix: 'dsp_abcd',
        lastUsedAt: desk.h.clock.nowDate(),
        createdAt: desk.h.clock.nowDate(),
        createdBy: 'test',
      });

      expect(await connected(desk)).toBe(false);
    });
  });

  test.concurrent('also for one that was used and has been revoked, rotated or ended since', async () => {
    await withDeskPair(async (desk) => {
      const { db } = desk.h.auth;
      const carolId = await insertUser(desk.h.auth, { login: 'carol', role: 'member' });
      const ended = async (change: Partial<typeof apiTokens.$inferInsert>) => {
        await db.delete(apiTokens);
        await use(desk, await mintTokenFor(desk.h.auth, carolId));
        await db.update(apiTokens).set(change);
        return connected(desk);
      };
      const past = desk.h.clock.toDate(desk.h.clock.now().subtract({ hours: 1 }));

      expect(await ended({ revokedAt: past })).toBe(true);
      expect(await ended({ deletedAt: past, deletedBy: 'oauth' })).toBe(true);
      expect(await ended({ expiresAt: past })).toBe(true);
    });
  });
});

describe('a client that signed in counts before it has asked anything', () => {
  const signIn = async (desk: DeskPair) => {
    const deps = { ...desk.h.auth, clock: desk.h.clock, endpoints: oauthEndpoints('https://desk.example.test') };
    const clientId = await registerTestClient(deps);
    const bob = { id: desk.memberId, handle: 'bob', role: 'member' } as const;
    const approved = await approveAuthorization(deps, { clientId, person: bob });
    const issued = await exchangeCode(deps, {
      clientId,
      code: approved.code,
      codeVerifier: approved.verifier,
      redirectUri: approved.redirectUri,
      resource: deps.endpoints.resource,
    });
    expect(issued.status).toBe('issued');
  };
  const seen = async (desk: DeskPair, userId: string) => {
    const state = await loadSetup(desk.h.ticketDeps, userId);
    return { mine: state.aiClientUsed, anybodys: state.have.aiClient };
  };

  test.concurrent('for its own person and for the desk', async () => {
    await withDeskPair(async (desk) => {
      await desk.h.auth.db.delete(apiTokens);

      await signIn(desk);

      expect(await seen(desk, desk.memberId)).toEqual({ mine: true, anybodys: true });
      expect(await seen(desk, desk.adminId)).toEqual({ mine: false, anybodys: true });
    });
  });

  test.concurrent.for(['ended', 'ran out'] as const)('but not once it was %s unused', async (how, { expect }) => {
    await withDeskPair(async (desk) => {
      await desk.h.auth.db.delete(apiTokens);
      await signIn(desk);
      const past = desk.h.clock.toDate(desk.h.clock.now().subtract({ hours: 1 }));

      await desk.h.auth.db.update(oauthGrants).set(how === 'ended' ? { revokedAt: past } : { expiresAt: past });

      expect(await seen(desk, desk.memberId)).toEqual({ mine: false, anybodys: false });
    });
  });
});

describe('what the settings pages and the first run read', () => {
  test.concurrent('the setup state says what is there already: repositories, people and an AI client', async () => {
    await withDeskPair(async (desk) => {
      await createShop(desk);
      const { db } = desk.h.auth;
      await db.delete(apiTokens);
      await db.update(users).set({ disabled: true }).where(ne(users.handle, 'alice'));
      const [alice] = await db.select({ id: users.id }).from(users).where(eq(users.handle, 'alice'));
      const have = async () => (await loadSetup(desk.h.ticketDeps, null)).have;

      const nothing = await have();
      await holdRepos(db, ['acme/shop'], { key: 'SHOP' });
      await insertUser(desk.h.auth, { login: 'carol', role: 'member' });
      await get(desk, '/api/me', await mintTokenFor(desk.h.auth, alice?.id ?? ''));

      expect(nothing).toEqual({ repositories: [], people: false, aiClient: false, tickets: false });
      expect(await have()).toEqual({ repositories: ['SHOP'], people: true, aiClient: true, tickets: false });
      expect(await setupState(desk, await mintTokenFor(desk.h.auth, alice?.id ?? ''))).toHaveProperty('have');
    });
  });

  test.concurrent('the setup state says for the person who asks whether their own AI client was used', async () => {
    await withDeskPair(async (desk) => {
      await desk.h.auth.db.delete(apiTokens);
      const bob = await mintTokenFor(desk.h.auth, desk.memberId);
      const seen = async (userId: string) => {
        const state = await loadSetup(desk.h.ticketDeps, userId);
        return { mine: state.aiClientUsed, anybodys: state.have.aiClient };
      };
      const before = await seen(desk.memberId);

      expect((await desk.tool(bob, 'whoami')).isError).toBe(false);

      expect(before).toEqual({ mine: false, anybodys: false });
      expect(await seen(desk.memberId)).toEqual({ mine: true, anybodys: true });
      expect(await seen(desk.adminId)).toEqual({ mine: false, anybodys: true });
      expect((await setupState(desk, bob)).aiClientUsed).toBe(true);
    });
  });

  test.concurrent('the setup state says whether any ticket is there that the person may see', async () => {
    await withDeskPair(async (desk) => {
      await createShop(desk);
      const tickets = async () => (await setupState(desk)).have.tickets;
      const shop = await desk.h.auth.db.select({ id: projects.id }).from(projects).where(eq(projects.key, 'SHOP'));
      const limited = (projectIds: string[]) =>
        loadSetup({ ...desk.h.ticketDeps, access: { kind: 'projects', projectIds: new Set(projectIds) } }, null);
      const none = await tickets();

      const made = await desk.json('/api/tickets', {
        method: 'POST',
        bearer: desk.adminToken,
        body: { project: 'SHOP', type: 'task', title: 'Filed by hand', summary: 'why', acceptanceCriteria: 'done' },
      });

      expect(none).toBe(false);
      expect(made.status).toBe(201);
      expect(await tickets()).toBe(true);
      expect((await setupState(desk)).firstTicket).toBeNull();
      expect((await limited([])).have.tickets).toBe(false);
      expect((await limited(shop.map((project) => project.id))).have.tickets).toBe(true);
    });
  });

  test.concurrent('the first run follows the real state and can be closed for good', async () => {
    await withDeskPair(async (desk) => {
      expect(await setupState(desk)).toMatchObject({
        project: null,
        source: null,
        firstTicket: null,
        closed: false,
        admins: ['alice'],
      });
      await createShop(desk);
      expect((await setupState(desk)).project).toEqual({ key: 'SHOP', name: 'Shop' });
      await insertErrorSource(desk.h.auth, 'shop-errors', { project: 'SHOP' });
      expect((await setupState(desk)).source).toMatchObject({ project: 'SHOP', key: 'shop-errors' });
      await report(desk, 'shop-errors', 2);
      const reported = await setupState(desk, desk.memberToken);
      expect(reported.firstTicket).toMatchObject({ project: 'SHOP' });
      const refused = await desk.json('/api/setup/closed', { method: 'PUT', bearer: desk.memberToken });
      expect(refused.status).toBe(403);
      expect((await desk.json('/api/setup/closed', { method: 'PUT', bearer: desk.adminToken })).status).toBe(200);
      expect((await setupState(desk)).closed).toBe(true);
    });
  });

  test.concurrent('a source tells its first ticket and how many tickets its errors are in', async () => {
    await withDeskPair(async (desk) => {
      await createShop(desk);
      await insertErrorSource(desk.h.auth, 'shop-errors', { project: 'SHOP' });
      const path = '/api/projects/SHOP/error-sources/shop-errors/status';
      expect(Status.parse((await get(desk, path)).body)).toEqual({ ticketCount: 0, firstTicket: null });
      await report(desk, 'shop-errors', 3);
      const status = Status.parse((await get(desk, path)).body);
      expect(status.ticketCount).toBe(3);
      expect(status.firstTicket?.key).toBe('SHOP-1');
    });
  });

  test.concurrent('the overview shows open tickets and why a source cannot be read', async () => {
    await withDeskPair(async (desk) => {
      await createShop(desk);
      const sourceId = await insertErrorSource(desk.h.auth, 'shop-logs', { project: 'SHOP', kind: 'victoria' });
      await insertErrorSource(desk.h.auth, 'shop-errors', { project: 'SHOP' });
      await report(desk, 'shop-errors', 2);
      const now = desk.h.clock.nowDate();
      await desk.h.auth.db.insert(sourceCursors).values({
        id: desk.h.auth.ids.generate(),
        errorSourceId: sourceId,
        source: 'logs',
        watermarkAt: now,
        lastRunAt: now,
        lastError: 'victoria_network_error',
        seenKeysWindow: [],
        createdAt: now,
        createdBy: 'test',
      });
      const overview = Overview.parse((await get(desk, '/api/project-overview', desk.memberToken)).body);
      const shop = overview.projects.find((project) => project.key === 'SHOP');
      expect(shop?.openTickets).toBe(2);
      expect(shop?.sources.find((source) => source.key === 'shop-logs')?.problem).toMatchObject({
        code: 'victoria_network_error',
        stream: 'logs',
      });
      expect(shop?.sources.find((source) => source.key === 'shop-errors')?.problem).toBeNull();
      const listed = Sources.parse((await get(desk, '/api/projects/SHOP/error-sources')).body);
      expect(listed.kinds.map((kind) => kind.offer)).toContain('My program uses OpenTelemetry');
    });
  });

  test.concurrent('an environment tells when its version address last answered', async () => {
    await withDeskPair(async (desk) => {
      const path = '/api/projects/DESK/environments';
      const [row] = await desk.h.auth.db
        .select({ id: releaseEnvironments.id })
        .from(releaseEnvironments)
        .where(and(eq(releaseEnvironments.key, 'dev')));
      if (row === undefined) throw new Error('no seeded environment');
      const deps = { db: desk.h.auth.db, clock: desk.h.clock, ids: desk.h.auth.ids, access: SYSTEM_ACCESS };
      await recordPoll(deps, { environmentId: row.id, result: { version: '1.2.3', error: null } });
      const answeredAt = desk.h.clock.now().toString();
      await recordPoll(deps, { environmentId: row.id, result: { version: null, error: 'timeout' } });
      const listed = Environments.parse((await get(desk, path)).body);
      const dev = listed.environments.find((environment) => environment.key === 'dev');
      expect(dev?.lastGoodAt).toBe(answeredAt);
    });
  });
});
