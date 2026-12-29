import { releaseEnvironments } from '@desk/database/schemas/release-environments.ts';
import { ticketEnvironmentStates } from '@desk/database/schemas/ticket-environment-states.ts';
import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { runsLong } from '@desk/http/long-requests.ts';
import { createReleaseVersionHttp } from '@desk/resources/release-version-http.ts';
import { withDeskPair } from '@tests/fixtures/desk-pair.ts';
import { DEV_URL, fakeVersions, RELEASE_REPO, type ReleaseHarness } from '@tests/fixtures/release-harness.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const ENVIRONMENTS = '/api/projects/DESK/environments';
const READ_DEV = `${ENVIRONMENTS}/dev/read-now`;

const Environment = z.object({
  key: z.string(),
  versionUrl: z.string().nullable(),
  versionField: z.string(),
  repo: z.string(),
  isClosing: z.boolean(),
  statusKey: z.string().nullable(),
  graceMs: z.number(),
  pollIntervalMs: z.number(),
  enabled: z.boolean(),
  name: z.string(),
  lastVersion: z.string().nullable(),
  lastPollError: z.string().nullable(),
  lastPolledAt: z.string().nullable(),
  lastGoodAt: z.string().nullable(),
  lastPollMissing: z
    .object({ field: z.string(), present: z.boolean(), found: z.array(z.string()), more: z.boolean() })
    .nullable(),
});
const Listed = z.object({ revision: z.number(), environments: z.array(Environment) });
const Read = z.object({ environment: Environment });

async function recordFixOn(h: ReleaseHarness, status: string): Promise<string> {
  const ticket = await h.ticket({ status });
  const now = h.clock.nowDate();
  const fixId = h.auth.ids.generate();
  const audit = { createdAt: now, createdBy: 'test' };
  await h.db
    .insert(ticketFixes)
    .values({ id: fixId, ticketId: ticket.id, repo: RELEASE_REPO, prNumber: 1, source: 'manual', ...audit });
  await h.db.insert(ticketEnvironmentStates).values({
    id: h.auth.ids.generate(),
    ticketId: ticket.id,
    releaseEnvironmentId: h.environmentIds.staging ?? '',
    fixId,
    version: '1.0.0',
    deployedAt: now,
    ...audit,
  });
  return ticket.key;
}

describe('removing an environment that tickets need', () => {
  test.concurrent('says how many tickets have a fix there and names ten of them', async () => {
    await withDeskPair(async ({ h, adminToken, json }) => {
      await h.configure();
      const keys: string[] = [];
      for (let number = 0; number < 12; number += 1) keys.push(await recordFixOn(h, 'backlog'));
      const before = (await json(ENVIRONMENTS, { bearer: adminToken })).body;
      const current = Listed.parse(before);

      const refused = await json(ENVIRONMENTS, {
        method: 'PUT',
        bearer: adminToken,
        body: {
          revision: current.revision,
          environments: current.environments.filter((environment) => environment.key !== 'staging'),
        },
      });

      expect(refused).toEqual({
        status: 409,
        body: { error: 'environment_in_use', keys: ['staging'], count: 12, tickets: keys.slice(0, 10) },
      });
      expect((await json(ENVIRONMENTS, { bearer: adminToken })).body).toEqual(before);
    });
  });
});

describe('a save of environments that somebody else was faster than', () => {
  test.concurrent('names who saved first and when, and stores nothing', async () => {
    await withDeskPair(async ({ adminToken, json }) => {
      const read = Listed.parse((await json(ENVIRONMENTS, { bearer: adminToken })).body);
      const save = () => json(ENVIRONMENTS, { method: 'PUT', bearer: adminToken, body: read });
      expect((await save()).status).toBe(200);
      const after = (await json(ENVIRONMENTS, { bearer: adminToken })).body;

      const stale = await save();

      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({
        error: 'project_changed',
        project: { key: 'DESK', revision: read.revision + 1 },
        changedBy: 'alice',
        changedAt: expect.any(String),
      });
      expect((await json(ENVIRONMENTS, { bearer: adminToken })).body).toEqual(after);
    });
  });
});

describe('reading an environment once on demand', () => {
  test.concurrent('asks the address, records the answer and moves no ticket', async () => {
    const versions = fakeVersions();
    versions.set(DEV_URL, '2.0.0');
    await withDeskPair(
      async ({ h, adminToken, json }) => {
        await h.configure();
        const waiting = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 1 }] });

        const read = await json(READ_DEV, { method: 'POST', bearer: adminToken });
        const listed = Listed.parse((await json(ENVIRONMENTS, { bearer: adminToken })).body);

        expect(read.status).toBe(200);
        expect(Read.parse(read.body).environment).toEqual(listed.environments[0]);
        expect(Read.parse(read.body).environment).toMatchObject({
          key: 'dev',
          lastVersion: '2.0.0',
          lastPollError: null,
          lastPolledAt: h.clock.nowIso(),
          lastGoodAt: h.clock.nowIso(),
        });
        expect(versions.reads).toEqual([{ url: DEV_URL, field: 'appVersion' }]);
        expect(await h.statusOf(waiting.key)).toBe('fix-merged');
      },
      { versions },
    );
  });

  test.concurrent('records why an address does not answer', async () => {
    const versions = fakeVersions();
    await withDeskPair(
      async ({ h, adminToken, json }) => {
        await h.configure();

        const read = await json(READ_DEV, { method: 'POST', bearer: adminToken });

        expect(Read.parse(read.body).environment).toMatchObject({
          lastVersion: null,
          lastPollError: 'network',
          lastGoodAt: null,
        });
      },
      { versions },
    );
  });

  test.concurrent('keeps the field it looked for and the ones it found, until the field is read', async () => {
    const versions = fakeVersions();
    const missing = { field: 'appVersion', present: false, found: ['version', 'commit'], more: false };
    versions.set(DEV_URL, { kind: 'unreachable', code: 'field_missing', missing });
    await withDeskPair(
      async ({ h, adminToken, json }) => {
        await h.configure();
        const read = async () => Read.parse((await json(READ_DEV, { method: 'POST', bearer: adminToken })).body);
        const listed = async () => Listed.parse((await json(ENVIRONMENTS, { bearer: adminToken })).body);

        expect((await read()).environment).toMatchObject({ lastPollError: 'field_missing', lastPollMissing: missing });
        const before = (await json(ENVIRONMENTS, { bearer: adminToken })).body;
        const echoed = await json(ENVIRONMENTS, { method: 'PUT', bearer: adminToken, body: before });
        expect(echoed.status).toBe(200);
        expect((await listed()).environments[0]?.lastPollMissing).toEqual(missing);

        versions.set(DEV_URL, '2.0.0');
        expect((await read()).environment).toMatchObject({ lastPollError: null, lastPollMissing: null });
      },
      { versions },
    );
  });

  test.concurrent('gives the overview of the projects the field it needs to say why', async () => {
    const versions = fakeVersions();
    const missing = { field: 'appVersion', present: false, found: ['version', 'commit'], more: false };
    versions.set(DEV_URL, { kind: 'unreachable', code: 'field_missing', missing });
    await withDeskPair(
      async ({ h, adminToken, memberToken, json }) => {
        await h.configure();
        await json(READ_DEV, { method: 'POST', bearer: adminToken });
        const Overview = z.object({
          projects: z.array(z.object({ environments: z.array(z.looseObject({ key: z.string() })) })),
        });

        const overview = Overview.parse((await json('/api/project-overview', { bearer: memberToken })).body);
        const found = overview.projects[0]?.environments ?? [];

        expect(found.find(({ key }) => key === 'dev')).toMatchObject({
          pollError: 'field_missing',
          pollMissing: missing,
        });
        expect(found.find(({ key }) => key === 'production')).not.toHaveProperty('pollMissing');
      },
      { versions },
    );
  });

  test.concurrent('keeps no field name the privacy rules of the project would change', async () => {
    const answer = { ghp_abcdefghijklmnopqrstuvwxyz0123456789: 'x', DE89370400440532013000: 'y', commit: 'abc' };
    const versions = createReleaseVersionHttp(async (url) =>
      url.endsWith('/api/config') ? Response.json(answer) : new Response('not here', { status: 404 }),
    );
    await withDeskPair(
      async ({ h, adminToken, memberToken, json }) => {
        await h.configure();
        const read = await json(READ_DEV, { method: 'POST', bearer: adminToken });
        const listed = Listed.parse((await json(ENVIRONMENTS, { bearer: memberToken })).body);
        const [stored] = await h.db
          .select({ missing: releaseEnvironments.lastPollMissing })
          .from(releaseEnvironments)
          .where(eq(releaseEnvironments.id, h.environmentIds.dev ?? ''));

        const masked = { field: 'appVersion', present: false, found: ['commit'], more: true };
        expect(Read.parse(read.body).environment.lastPollMissing).toEqual(masked);
        expect(listed.environments.find((environment) => environment.key === 'dev')?.lastPollMissing).toEqual(masked);
        expect(stored?.missing).toEqual(masked);
      },
      { versions },
    );
  });

  test.concurrent('masks field names that were stored before', async () => {
    await withDeskPair(async ({ h, adminToken, json }) => {
      await h.configure();
      const missing = {
        field: 'appVersion',
        present: false,
        found: ['ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'commit'],
        more: false,
      };
      await h.db
        .update(releaseEnvironments)
        .set({ lastPollError: 'field_missing', lastPollMissing: missing })
        .where(eq(releaseEnvironments.id, h.environmentIds.dev ?? ''));

      const listed = Listed.parse((await json(ENVIRONMENTS, { bearer: adminToken })).body);

      expect(listed.environments.find((environment) => environment.key === 'dev')?.lastPollMissing).toEqual({
        ...missing,
        found: ['commit'],
        more: true,
      });
    });
  });

  test.concurrent('forgets the missing field when the field name changes', async () => {
    const versions = fakeVersions();
    const missing = { field: 'appVersion', present: false, found: [], more: false };
    versions.set(DEV_URL, { kind: 'unreachable', code: 'field_missing', missing });
    await withDeskPair(
      async ({ h, adminToken, json }) => {
        await h.configure();
        await json(READ_DEV, { method: 'POST', bearer: adminToken });
        const listed = Listed.parse((await json(ENVIRONMENTS, { bearer: adminToken })).body);
        const environments = listed.environments.map((environment) =>
          environment.key === 'dev' ? { ...environment, versionField: 'version' } : environment,
        );

        const saved = await json(ENVIRONMENTS, {
          method: 'PUT',
          bearer: adminToken,
          body: { revision: listed.revision, environments },
        });

        expect(Listed.parse(saved.body).environments[0]).toMatchObject({
          lastPollError: null,
          lastPollMissing: null,
        });
      },
      { versions },
    );
  });

  test.concurrent('starts a new address without the good answers of the old one', async () => {
    const versions = fakeVersions();
    versions.set(DEV_URL, '2.0.0');
    await withDeskPair(
      async ({ h, adminToken, json }) => {
        await h.configure();
        await json(READ_DEV, { method: 'POST', bearer: adminToken });
        const listed = Listed.parse((await json(ENVIRONMENTS, { bearer: adminToken })).body);
        const environments = listed.environments.map((environment) =>
          environment.key === 'dev' ? { ...environment, versionUrl: 'https://new.example.test/version' } : environment,
        );
        const moved = await json(ENVIRONMENTS, {
          method: 'PUT',
          bearer: adminToken,
          body: { revision: listed.revision, environments },
        });

        const read = await json(READ_DEV, { method: 'POST', bearer: adminToken });

        expect(listed.environments[0]?.lastGoodAt).toBe(h.clock.nowIso());
        expect(moved.status).toBe(200);
        expect(Read.parse(read.body).environment).toMatchObject({
          lastVersion: null,
          lastPollError: 'network',
          lastGoodAt: null,
        });
      },
      { versions },
    );
  });

  test.concurrent('is for admins, only of enabled environments, and asks no paused address', async () => {
    const versions = fakeVersions();
    await withDeskPair(
      async ({ h, adminToken, memberToken, json }) => {
        await h.configure({ dev: { enabled: false } });
        const post = (path: string, bearer = adminToken) => json(path, { method: 'POST', bearer });

        const paused = await post(READ_DEV);
        const byMember = await post(`${ENVIRONMENTS}/staging/read-now`, memberToken);
        const unknown = await post(`${ENVIRONMENTS}/nowhere/read-now`);
        const elsewhere = await post('/api/projects/NOPE/environments/dev/read-now');

        expect(paused).toEqual({ status: 409, body: { error: 'environment_paused' } });
        expect(byMember.status).toBe(403);
        expect(unknown).toEqual({ status: 404, body: { error: 'environment_not_found' } });
        expect(elsewhere).toEqual({ status: 404, body: { error: 'project_not_found' } });
        expect(versions.reads).toEqual([]);
      },
      { versions },
    );
  });

  test.concurrent('reads one address once at a time', async () => {
    const versions = fakeVersions();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = {
      ...versions,
      read: async (input: { url: string; field: string }) => {
        await held;
        return versions.read(input);
      },
    };
    await withDeskPair(
      async ({ h, adminToken, json }) => {
        await h.configure();
        const post = () => json(READ_DEV, { method: 'POST', bearer: adminToken });

        const both = [post(), post()];
        const refused = await Promise.race(both);
        release();

        expect(refused).toEqual({ status: 409, body: { error: 'read_in_progress' } });
        expect((await Promise.all(both)).map((answer) => answer.status).sort()).toEqual([200, 409]);
        expect((await post()).status).toBe(200);
      },
      { versions: slow },
    );
  });

  test.concurrent('is refused where nothing reads versions, and may take longer than an idle request', async () => {
    await withDeskPair(async ({ h, adminToken, json }) => {
      await h.configure();

      const refused = await json(READ_DEV, { method: 'POST', bearer: adminToken });

      expect(refused).toEqual({ status: 409, body: { error: 'read_not_configured' } });
      expect(runsLong(new Request(`https://desk.example.test${READ_DEV}`, { method: 'POST' }))).toBe(true);
    });
  });
});
