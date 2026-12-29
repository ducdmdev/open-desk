import { users } from '@desk/database/schemas/users.ts';
import { everyProject } from '@desk/domain/project-access.ts';
import { createApp } from '@desk/http/app.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { createTestDatabase, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const START = '2026-11-22T10:00:00Z';
const ORIGIN = 'http://localhost:3600';
const SOURCES = '/api/projects/DESK/error-sources';
const STORE = { environmentTag: 'development', payload: 'redacted' };

const PUSH = { key: 'shop-api', displayName: 'Shop API', kind: 'http', environment: 'dev', settings: {} };
const COLLECTOR = { key: 'shop-box', displayName: 'Shop box', kind: 'collector', environment: 'dev', settings: STORE };

type Person = 'alice' | 'farah' | 'bob';

type Reply = { status: number; body: unknown; cache: string | null };

type Harness = {
  clock: MutableClock;
  send(person: Person, method: string, path: string, body?: unknown): Promise<Reply>;
  mintBySession(person: Person, errorSourceKey: string): Promise<Reply>;
  heartbeat(token: string, errorSourceKey?: string): Promise<number>;
  push(token: string): Promise<number>;
  rename(person: Person, displayName: string): Promise<void>;
};

const Source = z.object({
  key: z.string(),
  displayName: z.string(),
  health: z.string(),
  revision: z.number(),
  tokens: z
    .array(
      z.object({
        id: z.string().nonempty(),
        prefix: z.string(),
        lastUsedAt: z.string().nullable(),
        expiresAt: z.string().nullable(),
      }),
    )
    .nullish(),
});
const Listed = z.object({ errorSources: z.array(Source) });
const Issued = z.object({
  issued: z.object({ id: z.string().nonempty(), token: z.string(), expiresAt: z.string().nullable() }).loose(),
});

async function withDesk(run: (desk: Harness) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const clock = mutableClock(auth.clock, auth.clock.parseIso(START));
    const deps = { ...auth, clock };
    const ids = new Map<Person, string>();
    for (const person of ['alice', 'farah', 'bob'] as const) {
      ids.set(person, await insertUser(deps, { login: person, role: person === 'bob' ? 'member' : 'admin' }));
    }
    const idOf = (person: Person) => ids.get(person) ?? '';
    const app = createApp({
      login: UNUSED_LOGIN,
      ...deps,
      version: 'test',
      publicUrl: ORIGIN,
      bootstrapToken: null,
      resolveSession: async (cookie) =>
        cookie === 'alice' || cookie === 'farah'
          ? {
              via: 'session',
              sessionId: `session-${cookie}`,
              userId: idOf(cookie),
              handle: cookie,
              role: 'admin',
              expiresAt: clock.now().add({ hours: 1 }),
            }
          : null,
      ingest: {
        redact: await scope.resolve(redactUtility),
        fingerprint: await scope.resolve(fingerprintUtility),
      },
      projectAccess: everyProject,
    });
    const tokens = new Map<Person, string>();
    for (const person of ['alice', 'farah', 'bob'] as const) {
      tokens.set(person, await mintTokenFor(deps, idOf(person)));
    }
    const reply = async (response: Response): Promise<Reply> => ({
      status: response.status,
      body: await response.json(),
      cache: response.headers.get('cache-control'),
    });
    const request = (path: string, bearer: string, method: string, body: unknown) =>
      app.request(path, {
        method,
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    await run({
      clock,
      send: async (person, method, path, body) => reply(await request(path, tokens.get(person) ?? '', method, body)),
      mintBySession: async (person, errorSourceKey) =>
        reply(
          await app.request('/api/tokens', {
            method: 'POST',
            headers: { cookie: `desk_session=${person}`, origin: ORIGIN, 'content-type': 'application/json' },
            body: JSON.stringify({ name: 'by hand', ttlDays: 30, scopes: ['collector'], errorSourceKey }),
          }),
        ),
      heartbeat: async (token, errorSourceKey = COLLECTOR.key) => {
        const response = await request('/api/ingest/heartbeat', token, 'POST', {
          errorSourceKey,
          collectorVersion: '1.0.0',
          environmentTag: 'development',
          payload: 'redacted',
          intervalMs: 60_000,
          sources: [],
        });
        return response.status;
      },
      push: async (token) =>
        (await request('/api/ingest/errors', token, 'POST', { message: 'boom', type: 'TypeError' })).status,
      rename: async (person, displayName) => {
        await deps.db
          .update(users)
          .set({ displayName })
          .where(eq(users.id, idOf(person)));
      },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

const listed = async (desk: Harness, person: Person = 'alice') =>
  Listed.parse((await desk.send(person, 'GET', SOURCES)).body).errorSources;

const only = async (desk: Harness, key: string, person: Person = 'alice') =>
  (await listed(desk, person)).find((source) => source.key === key);

const issuedBy = (reply: Reply) => Issued.parse(reply.body).issued;

describe('a change of an error source names the revision it was made on', () => {
  test.concurrent('somebody else first is named, and nothing is stored', async () => {
    await withDesk(async (desk) => {
      await desk.rename('farah', 'Farah Haddad');
      const created = await desk.send('alice', 'POST', SOURCES, PUSH);
      const token = issuedBy(created).token;
      const first = await desk.send('farah', 'PATCH', `${SOURCES}/shop-api`, { revision: 1, displayName: 'Farah API' });
      const changed = await desk.send('alice', 'PATCH', `${SOURCES}/shop-api`, { revision: 1, enabled: false });
      const removed = await desk.send('alice', 'DELETE', `${SOURCES}/shop-api?revision=1`);

      expect(first).toMatchObject({ status: 200, body: { errorSource: { revision: 2 } } });
      for (const refused of [changed, removed]) {
        expect(refused).toMatchObject({
          status: 409,
          body: {
            error: 'error_source_changed',
            changedBy: 'Farah Haddad',
            changedAt: START,
            errorSource: { key: 'shop-api', displayName: 'Farah API', enabled: true, revision: 2 },
          },
        });
      }
      expect(await only(desk, 'shop-api')).toMatchObject({ displayName: 'Farah API', revision: 2 });
      expect(await desk.push(token)).toBe(202);
    });
  });

  test.concurrent('without a revision nothing is changed or deleted, and a save of the same keeps it', async () => {
    await withDesk(async (desk) => {
      await desk.send('alice', 'POST', SOURCES, PUSH);
      const unnamed = [
        await desk.send('alice', 'PATCH', `${SOURCES}/shop-api`, { displayName: 'x' }),
        await desk.send('alice', 'DELETE', `${SOURCES}/shop-api`),
        await desk.send('alice', 'PATCH', `${SOURCES}/shop-api`, { revision: 1 }),
      ];
      const same = await desk.send('alice', 'PATCH', `${SOURCES}/shop-api`, { revision: 1, displayName: 'Shop API' });

      expect(unnamed.map((reply) => reply.status)).toEqual([400, 400, 400]);
      expect(same).toMatchObject({ status: 200, body: { errorSource: { revision: 1 } } });
    });
  });

  test.concurrent('of two admins who save at once, one is told about the other', async () => {
    await withDesk(async (desk) => {
      await desk.send('alice', 'POST', SOURCES, PUSH);

      const both = await Promise.all([
        desk.send('alice', 'PATCH', `${SOURCES}/shop-api`, { revision: 1, displayName: 'by alice' }),
        desk.send('farah', 'PATCH', `${SOURCES}/shop-api`, { revision: 1, displayName: 'by farah' }),
      ]);

      expect(both.map((reply) => reply.status).sort()).toEqual([200, 409]);
      const winner = both[0]?.status === 200 ? 'alice' : 'farah';
      expect(both.find((reply) => reply.status === 409)?.body).toMatchObject({ changedBy: winner });
      expect(await only(desk, 'shop-api')).toMatchObject({ displayName: `by ${winner}`, revision: 2 });
    });
  });
});

describe('the tokens of a collector source', () => {
  test.concurrent('a new collector answers with its token, which admins see by its first characters', async () => {
    await withDesk(async (desk) => {
      const created = await desk.send('alice', 'POST', SOURCES, COLLECTOR);
      const { token, expiresAt } = issuedBy(created);
      const before = await only(desk, 'shop-box', 'farah');
      const beat = await desk.heartbeat(token);
      const after = await only(desk, 'shop-box', 'farah');
      const member = await only(desk, 'shop-box', 'bob');

      expect([created.status, created.cache]).toEqual([201, 'no-store']);
      expect(token).toMatch(/^dsk_[A-Za-z0-9_-]{43}$/);
      expect(expiresAt).toBe('2027-11-22T10:00:00Z');
      expect(Object.keys(issuedBy(created)).sort()).not.toContain('curl');
      expect(before).toMatchObject({
        health: 'waiting',
        tokens: [{ prefix: token.slice(0, 8), lastUsedAt: null, expiresAt }],
      });
      expect(beat).toBe(200);
      expect(after?.tokens?.[0]?.lastUsedAt).toBe(START);
      expect(member).not.toHaveProperty('tokens');
      expect(JSON.stringify([before, after, member])).not.toContain(token);
    });
  });

  test.concurrent('at most two work at once, and one nobody used can be replaced', async () => {
    await withDesk(async (desk) => {
      const first = issuedBy(await desk.send('alice', 'POST', SOURCES, COLLECTOR));
      await desk.heartbeat(first.token);
      const second = issuedBy(await desk.send('alice', 'POST', `${SOURCES}/shop-box/tokens`, {}));
      const third = await desk.send('alice', 'POST', `${SOURCES}/shop-box/tokens`, {});
      const byHand = await desk.mintBySession('alice', 'shop-box');
      const replaced = await desk.send('alice', 'POST', `${SOURCES}/shop-box/tokens`, { replaceUnused: true });
      const afterReplacing = [await desk.heartbeat(first.token), await desk.heartbeat(second.token)];
      const fourth = await desk.send('alice', 'POST', `${SOURCES}/shop-box/tokens`, {});

      expect(third).toMatchObject({ status: 409, body: { error: 'too_many_source_tokens' } });
      expect(byHand).toMatchObject({ status: 409, body: { error: 'too_many_source_tokens' } });
      expect(replaced.status).toBe(201);
      expect(afterReplacing).toEqual([200, 401]);
      expect(fourth.status).toBe(409);
      expect((await only(desk, 'shop-box'))?.tokens).toHaveLength(2);
    });
  });

  test.concurrent('two admins at once get one token between them when one place is free', async () => {
    await withDesk(async (desk) => {
      await desk.send('alice', 'POST', SOURCES, COLLECTOR);

      const both = await Promise.all([
        desk.send('alice', 'POST', `${SOURCES}/shop-box/tokens`, {}),
        desk.send('farah', 'POST', `${SOURCES}/shop-box/tokens`, {}),
      ]);

      expect(both.map((reply) => reply.status).sort()).toEqual([201, 409]);
      expect((await only(desk, 'shop-box'))?.tokens).toHaveLength(2);
    });
  });

  test.concurrent('a revoked one is refused at once, and without a working one the source says so', async () => {
    await withDesk(async (desk) => {
      const first = issuedBy(await desk.send('alice', 'POST', SOURCES, COLLECTOR));
      const byMember = await desk.send('bob', 'DELETE', `${SOURCES}/shop-box/tokens/${first.id}`);
      const revoked = await desk.send('farah', 'DELETE', `${SOURCES}/shop-box/tokens/${first.id}`);
      const again = await desk.send('farah', 'DELETE', `${SOURCES}/shop-box/tokens/${first.id}`);
      const beat = await desk.heartbeat(first.token);
      const source = await only(desk, 'shop-box');
      const status = await desk.send('bob', 'GET', `${SOURCES}/shop-box/status`);

      expect(byMember.status).toBe(403);
      expect(revoked).toMatchObject({ status: 200, body: { revoked: true } });
      expect(again).toMatchObject({ status: 404, body: { error: 'token_not_found' } });
      expect(beat).toBe(401);
      expect(source).toMatchObject({ health: 'no_token', tokens: [] });
      expect(status.body).toMatchObject({ state: 'no_token' });
    });
  });

  test.concurrent('a token ends within a year, and an ended one is listed and does not count', async () => {
    await withDesk(async (desk) => {
      const first = issuedBy(await desk.send('alice', 'POST', SOURCES, COLLECTOR));
      await desk.send('alice', 'DELETE', `${SOURCES}/shop-box/tokens/${first.id}`);
      const ask = (expiresAt: string) => desk.send('alice', 'POST', `${SOURCES}/shop-box/tokens`, { expiresAt });
      const past = await ask('2026-11-22T09:00:00Z');
      const tooFar = await ask('2027-11-24T10:00:00Z');
      const soon = await ask('2026-11-23T10:00:00Z');
      desk.clock.advance(2 * 24 * 3_600_000);
      const ended = await only(desk, 'shop-box');
      const room = [await ask('2027-11-23T23:59:59Z'), await ask('2027-11-23T23:59:59Z')];

      expect(past.body).toEqual({
        error: 'invalid_request',
        issues: [{ path: ['expiresAt'], code: 'not_in_the_future' }],
      });
      expect(tooFar.body).toEqual({
        error: 'invalid_request',
        issues: [{ path: ['expiresAt'], code: 'too_far_ahead' }],
      });
      expect(soon.status).toBe(201);
      expect(ended).toMatchObject({ health: 'no_token', tokens: [{ expiresAt: '2026-11-23T10:00:00Z' }] });
      expect(room.map((reply) => reply.status)).toEqual([201, 201]);
    });
  });

  test.concurrent('deleting the source or changing its kind ends them', async () => {
    await withDesk(async (desk) => {
      const boxed = issuedBy(await desk.send('alice', 'POST', SOURCES, COLLECTOR));
      const other = { ...COLLECTOR, key: 'old-box' };
      const old = issuedBy(await desk.send('alice', 'POST', SOURCES, other));
      const changed = await desk.send('alice', 'PATCH', `${SOURCES}/shop-box`, {
        revision: 1,
        kind: 'http',
        settings: {},
      });
      await desk.send('alice', 'DELETE', `${SOURCES}/old-box?revision=1`);

      expect(changed.status).toBe(200);
      expect([await desk.heartbeat(boxed.token), await desk.heartbeat(old.token, 'old-box')]).toEqual([401, 401]);
    });
  });

  test.concurrent('a push source keeps its own tokens, which members see as before', async () => {
    await withDesk(async (desk) => {
      await desk.send('alice', 'POST', SOURCES, PUSH);
      const member = await only(desk, 'shop-api', 'bob');

      expect(member?.tokens).toHaveLength(1);
      expect(member?.tokens?.[0]?.prefix).toMatch(/^dsp_/);
    });
  });
});

describe('a key that is never free again', () => {
  test.concurrent('stands beside the list once its source is deleted, so nobody is offered it', async () => {
    await withDesk(async (desk) => {
      const Retired = z.object({ retiredKeys: z.array(z.string()) });
      const retired = async () => Retired.parse((await desk.send('bob', 'GET', SOURCES)).body).retiredKeys;
      await desk.send('alice', 'POST', SOURCES, PUSH);
      const before = await retired();

      await desk.send('alice', 'DELETE', `${SOURCES}/shop-api?revision=1`);
      const again = await desk.send('alice', 'POST', SOURCES, PUSH);

      expect(before).toEqual([]);
      expect(await retired()).toEqual(['shop-api']);
      expect(again).toMatchObject({ status: 409, body: { error: 'error_source_key_taken', reason: 'retired' } });
    });
  });
});

describe('the kinds say more about themselves', () => {
  test.concurrent('a sentence below each offer and below each choice, and what is folded away', async () => {
    await withDesk(async (desk) => {
      const Kinds = z.object({
        kinds: z.array(
          z.object({
            kind: z.string(),
            offer: z.string(),
            offerHint: z.string().nullable(),
            fields: z.array(
              z.object({
                name: z.string(),
                label: z.string(),
                hint: z.string().nullish(),
                advanced: z.boolean().nullish(),
                choices: z.array(z.object({ value: z.string(), label: z.string(), hint: z.string() })).nullish(),
              }),
            ),
          }),
        ),
      });
      const { kinds } = Kinds.parse((await desk.send('bob', 'GET', SOURCES)).body);

      expect(kinds.map((kind) => [kind.kind, kind.offerHint])).toEqual([
        ['victoria', 'The desk reads them every minute.'],
        ['collector', 'For logs that the desk cannot reach.'],
        ['http', 'You get a token and a line to paste. No library needed.'],
        ['otlp', 'You get a token and 3 variables to set.'],
      ]);
      const folded = kinds.map((kind) => [
        kind.kind,
        kind.fields.filter((field) => field.advanced === true).map((field) => field.name),
      ]);
      expect(folded).toEqual([
        [
          'victoria',
          ['environmentTag', 'tracesUiUrl', 'grafana.url', 'grafana.logsDatasourceUid', 'grafana.tracesDatasourceUid'],
        ],
        ['collector', ['environmentTag', 'tracesUiUrl']],
        ['http', ['origins']],
        ['otlp', ['origins']],
      ]);
      expect(kinds[1]?.fields.find((field) => field.name === 'payload')).toMatchObject({
        label: 'What it sends',
        choices: [
          { value: 'redacted', label: 'Messages', hint: 'Personal data is hidden before they leave your network.' },
          { value: 'structured', label: 'No messages', hint: 'Only fields, such as service, error code and version.' },
        ],
      });
      expect(kinds[0]?.fields[0]?.label).toBe('VictoriaLogs address');
      expect(kinds[0]?.fields.slice(0, 3).map((field) => [field.name, field.hint])).toEqual([
        ['logsUrl', 'As the desk reaches it. 1 address is enough.'],
        ['tracesUrl', '1 address is enough.'],
        ['environmentTag', 'Change it if your logs use another name.'],
      ]);
    });
  });

  test.concurrent('a source that reads one store is called by that store', async () => {
    await withDesk(async (desk) => {
      const environmentTag = 'development';
      const logsUrl = 'http://logs.internal:9428';
      const tracesUrl = 'http://traces.internal:10428';
      const stores = { logs: { logsUrl }, traces: { tracesUrl }, both: { logsUrl, tracesUrl } };
      for (const [key, addresses] of Object.entries(stores)) {
        const body = { ...PUSH, key: `shop-${key}`, kind: 'victoria', settings: { environmentTag, ...addresses } };
        expect((await desk.send('alice', 'POST', SOURCES, body)).status).toBe(201);
      }
      expect((await desk.send('alice', 'POST', SOURCES, PUSH)).status).toBe(201);

      const Named = z.object({
        errorSources: z.array(z.object({ key: z.string(), kindLabel: z.string().nullable() })),
      });
      const { errorSources } = Named.parse((await desk.send('bob', 'GET', SOURCES)).body);

      expect(Object.fromEntries(errorSources.map((source) => [source.key, source.kindLabel]))).toMatchObject({
        'shop-logs': 'VictoriaLogs',
        'shop-traces': 'VictoriaTraces',
        'shop-both': 'VictoriaLogs and VictoriaTraces',
        'shop-api': 'HTTP request',
      });
    });
  });

  test.concurrent('a short name for a row, and what a program sends with one of its tokens', async () => {
    await withDesk(async (desk) => {
      const Kinds = z.object({
        kinds: z.array(z.object({ kind: z.string(), label: z.string(), protocol: z.enum(['http', 'otlp']) })),
      });
      const { kinds } = Kinds.parse((await desk.send('bob', 'GET', SOURCES)).body);

      expect(kinds.map((kind) => [kind.kind, kind.label, kind.protocol])).toEqual([
        ['victoria', 'VictoriaLogs and VictoriaTraces', 'http'],
        ['collector', 'Collector', 'http'],
        ['http', 'HTTP request', 'http'],
        ['otlp', 'OpenTelemetry', 'otlp'],
      ]);
    });
  });
});
