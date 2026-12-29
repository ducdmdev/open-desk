import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { releaseEnvironments } from '@desk/database/schemas/release-environments.ts';
import { recordPoll } from '@desk/domain/environment-polling.ts';
import { ingestEvents } from '@desk/domain/ingest.ts';
import { linkPull } from '@desk/domain/pr-links.ts';
import { type ProjectAccess, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { listReleaseEnvironments } from '@desk/domain/release-environments.ts';
import { recordDeployment } from '@desk/domain/release-rollout.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { liveFixes } from '@desk/domain/ticket-fixes.ts';
import { createTicket, findTicketId } from '@desk/domain/tickets.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { inputOf, saveEnvironments } from '@tests/fixtures/environments.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { type MutableClock, mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { defaultProjectId, insertProjects } from '@tests/fixtures/projects.ts';
import {
  createTestDatabase,
  insertErrorSource,
  insertUser,
  mintTokenFor,
  resolveAuthDeps,
  type TestDeps,
} from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { Temporal } from 'temporal-polyfill';
import { describe, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'https://desk.example.test';
const REPO = 'acme/shop';
const NOW = Temporal.Instant.from('2026-11-20T12:30:00Z');

type Env = 'dev' | 'staging' | 'production';

type World = {
  deps: TicketDeps;
  clock: MutableClock;
  at(hoursBeforeNow: number): Temporal.Instant;
  poll(environment: Env, version: string | null, hoursBeforeNow: number): Promise<void>;
  report(version: string, hoursBeforeNow: number, source?: Env): Promise<string>;
  get(path: string): Promise<unknown>;
  switchOff(environment: Env): Promise<void>;
  onlyShop(): Promise<void>;
};

async function insertSecretEnvironment(auth: TestDeps, deps: TicketDeps): Promise<void> {
  const [quokka] = await auth.db.select({ id: projects.id }).from(projects).where(eq(projects.key, 'ZZQ'));
  if (quokka === undefined) throw new Error('no project ZZQ');
  await auth.db.insert(releaseEnvironments).values({
    id: auth.ids.generate(),
    projectId: quokka.id,
    key: 'quokka-live',
    name: 'Quokka live',
    position: 0,
    versionField: 'version',
    repo: '',
    graceMs: 0,
    pollIntervalMs: 60_000,
    createdAt: deps.clock.nowDate(),
    createdBy: 'test',
  });
}

async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const fingerprint = await scope.resolve(fingerprintUtility);
    const clock = mutableClock(auth.clock, NOW);
    const events = createTicketEvents({ onListenerError: () => undefined });
    const deps: TicketDeps = { db: auth.db, clock, ids: auth.ids, events, access: SYSTEM_ACCESS };
    await auth.db.update(projects).set({ repos: [REPO] });
    const listed = await listReleaseEnvironments(deps);
    const saved = await saveEnvironments(
      deps,
      listed.map((view) => ({
        ...inputOf(view),
        versionUrl: `https://${view.key}.acme.test/v`,
        repo: REPO,
        enabled: true,
      })),
    );
    if (saved.status !== 'ok') throw new Error(saved.status);
    for (const key of ['dev', 'staging', 'production']) await insertErrorSource({ ...auth, clock }, key);
    const alice = await insertUser({ ...auth, clock }, { login: 'alice', role: 'admin', internalTeam: true });
    let access: ProjectAccess = SYSTEM_ACCESS;
    const app = createApp({
      login: UNUSED_LOGIN,
      ...auth,
      clock,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: null,
      resolveSession: noSession,
      deskTickets: { redact },
      projectAccess: async () => access,
    });
    const token = await mintTokenFor({ ...auth, clock }, alice);
    const environmentId = async (key: Env): Promise<string> => {
      const [row] = await auth.db.select().from(releaseEnvironments).where(eq(releaseEnvironments.key, key));
      if (row === undefined) throw new Error(`no environment ${key}`);
      return row.id;
    };
    const ingestDeps = { ...deps, redact, fingerprint, sourceKinds: auth.sourceKinds };
    let reports = 0;
    const at = (hoursBeforeNow: number) => NOW.subtract({ milliseconds: Math.round(hoursBeforeNow * 3_600_000) });
    await run({
      deps,
      clock,
      at,
      poll: async (environment, version, hoursBeforeNow) => {
        clock.set(at(hoursBeforeNow));
        await recordPoll(deps, {
          environmentId: await environmentId(environment),
          result: { version, error: version === null ? 'timeout' : null },
        });
        clock.set(NOW);
      },
      report: async (version, hoursBeforeNow, source = 'dev') => {
        reports += 1;
        const hex = reports.toString(16).padStart(32, '0');
        const result = await ingestEvents(ingestDeps, {
          errorSourceKey: source,
          events: [
            erroredSpanEvent({
              naturalKey: `report-${reports}`,
              traceId: hex,
              spanId: hex.slice(16),
              serviceVersion: version,
              environment: source,
              occurredAt: at(hoursBeforeNow).toString(),
            }),
          ],
        });
        if (result.status !== 'ok' || result.failed > 0) throw new Error(`ingest: ${result.status}`);
        return 'DESK-1';
      },
      get: async (path) => {
        const response = await app.request(`${PUBLIC_URL}${path}`, { headers: { authorization: `Bearer ${token}` } });
        if (response.status !== 200) throw new Error(`${path} answered ${response.status}`);
        return response.json();
      },
      switchOff: async (key) => {
        await auth.db.update(releaseEnvironments).set({ enabled: false }).where(eq(releaseEnvironments.key, key));
      },
      onlyShop: async () => {
        await insertProjects({ ...deps, ids: auth.ids }, [{ key: 'ZZQ', name: 'quokka', isDefault: false, repos: [] }]);
        await insertSecretEnvironment(auth, deps);
        access = { kind: 'projects', projectIds: new Set([await defaultProjectId(auth.db)]) };
      },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

const Environment = z.object({
  key: z.string(),
  runningSince: z.string().nullable(),
  lastVersion: z.string().nullable(),
});

async function runningSince(world: World): Promise<Record<string, string | null>> {
  const listed = z
    .object({ environments: z.array(Environment) })
    .parse(await world.get('/api/projects/DESK/environments'));
  return Object.fromEntries(listed.environments.map((environment) => [environment.key, environment.runningSince]));
}

describe('somebody who sees one project', () => {
  test.concurrent('gets the environments of that project only', async ({ expect }) => {
    await withWorld(async (world) => {
      await world.onlyShop();

      const overview = await world.get('/api/project-overview');
      const environments = await world.get('/api/release-environments');

      expect(JSON.stringify([overview, environments])).not.toContain('Quokka');
      expect(JSON.stringify(overview)).toContain('Production');
    });
  });
});

describe('since when a version runs', () => {
  test.concurrent('the stay counts, also when the environment goes back to an older version', async ({ expect }) => {
    await withWorld(async (world) => {
      await world.poll('dev', '1.0.0', 5);
      const first = await runningSince(world);
      await world.poll('dev', '1.0.0', 4);
      await world.poll('dev', '1.1.0', 3);
      const next = await runningSince(world);
      await world.poll('dev', '1.0.0', 2);
      await world.poll('dev', '1.0.0', 1);
      const back = await runningSince(world);

      expect([first.dev, next.dev, back.dev]).toEqual([5, 3, 2].map((hours) => world.at(hours).toString()));
      const all = z.object({ environments: z.array(Environment) }).parse(await world.get('/api/release-environments'));
      expect(all.environments.find((environment) => environment.key === 'dev')?.runningSince).toBe(back.dev);
    });
  });

  test.concurrent('is unknown when never read, after a failed read and while switched off', async ({ expect }) => {
    await withWorld(async (world) => {
      await world.poll('staging', '2.0.0', 3);
      await world.poll('staging', null, 1);
      await world.poll('production', '2.0.0', 3);
      await world.switchOff('production');

      expect(await runningSince(world)).toEqual({ dev: null, staging: null, production: null });
    });
  });

  test.concurrent('is named in the overview with the environments of each project', async ({ expect }) => {
    await withWorld(async (world) => {
      await world.poll('dev', '1.0.0', 5);
      await world.poll('staging', '1.0.0', 4);
      await world.poll('staging', null, 1);

      const overview = z
        .object({ projects: z.array(z.object({ key: z.string(), environments: z.array(z.unknown()) })) })
        .parse(await world.get('/api/project-overview'));

      const environment = (key: Env, name: string, fields: object) => ({
        key,
        name,
        closing: key === 'production',
        enabled: true,
        version: null,
        runningSince: null,
        pollError: null,
        tags: [key],
        ...fields,
      });
      expect(overview.projects).toEqual([
        expect.objectContaining({
          key: 'DESK',
          environments: [
            environment('dev', 'Dev', { version: '1.0.0', runningSince: world.at(5).toString() }),
            environment('staging', 'Staging', { version: '1.0.0', pollError: 'timeout' }),
            environment('production', 'Production', {}),
          ],
        }),
      ]);
    });
  });
});

async function fixed(world: World): Promise<string> {
  const made = await createTicket(world.deps, {
    source: 'desk',
    fields: { title: 'Export fails' },
    actor: SYSTEM_JOB_ACTOR,
  });
  if (made.status !== 'created') throw new Error(made.status);
  const { key } = made.ticket;
  await linkPull(world.deps, {
    repo: REPO,
    number: 7,
    url: `https://github.com/${REPO}/pull/7`,
    state: 'merged',
    headSha: 'a'.repeat(40),
    targets: [],
    ticketRefs: [{ key, fixing: true }],
    merge: { mergeSha: 'c'.repeat(40), mergedAt: world.deps.clock.nowDate() },
  });
  return key;
}

async function deploy(world: World, key: string, environment: Env, version: string, hoursBeforeNow: number) {
  await world.poll(environment, version, hoursBeforeNow);
  const id = await findTicketId(world.deps, key);
  const [row] = await world.deps.db.select().from(releaseEnvironments).where(eq(releaseEnvironments.key, environment));
  if (id === null || row === undefined) throw new Error('nothing to deploy');
  world.clock.set(world.at(hoursBeforeNow));
  await recordDeployment(world.deps, {
    ticketId: id,
    environmentId: row.id,
    version,
    deployedAt: world.clock.nowDate(),
    fixIds: (await liveFixes(world.deps.db, id)).map((fix) => fix.id),
    mode: 'apply',
  });
  world.clock.set(NOW);
}

describe('an environment of a ticket that lost the fix', () => {
  test.concurrent(
    'says the version that runs there and since when, on the ticket and in the list',
    async ({ expect }) => {
      await withWorld(async (world) => {
        const key = await fixed(world);
        await deploy(world, key, 'dev', '2.15.0', 5);
        await world.poll('dev', '2.14.0', 2);

        const lifecycle = z
          .object({ lifecycle: z.object({ environments: z.array(z.record(z.string(), z.unknown())) }) })
          .parse(await world.get(`/api/tickets/${key}/lifecycle`));
        const list = z
          .object({
            tickets: z.array(
              z.object({ key: z.string(), lifecycle: z.object({ environments: z.array(z.unknown()) }) }),
            ),
          })
          .parse(await world.get('/api/tickets'));

        expect(lifecycle.lifecycle.environments[0]).toMatchObject({
          key: 'dev',
          runningVersion: '2.14.0',
          runningSince: world.at(2).toString(),
          lapsed: { version: '2.15.0' },
        });
        const summary = (env: Env, name: string, fields: object) => ({
          key: env,
          name,
          fixed: false,
          lapsed: false,
          covered: 0,
          total: 1,
          runningVersion: null,
          runningSince: null,
          ...fields,
        });
        expect(list.tickets.find((ticket) => ticket.key === key)?.lifecycle.environments).toEqual([
          summary('dev', 'Dev', {
            lapsed: true,
            statusKey: 'ready-on-dev',
            isClosing: false,
            runningVersion: '2.14.0',
            runningSince: world.at(2).toString(),
          }),
          summary('staging', 'Staging', { statusKey: 'ready-on-staging', isClosing: false }),
          summary('production', 'Production', { statusKey: null, isClosing: true }),
        ]);
      });
    },
  );
});

const Releases = z.object({
  ticket: z.object({
    activity: z.object({
      releases: z.array(z.object({ environment: z.string(), version: z.string(), at: z.string() })),
      hours: z.object({ from: z.string(), counts: z.array(z.number()) }),
      days: z.array(z.object({ day: z.string(), count: z.number() })),
    }),
  }),
});

async function activityOf(world: World, key = 'DESK-1') {
  return Releases.parse(await world.get(`/api/tickets/${key}`)).ticket.activity;
}

async function releasesOf(world: World): Promise<string[]> {
  return (await activityOf(world)).releases.map((release) => `${release.environment} ${release.version}`);
}

describe('the releases beside the errors of a ticket', () => {
  test.concurrent(
    'are the arrivals of versions the errors name, a leading v making no difference',
    async ({ expect }) => {
      await withWorld(async (world) => {
        await world.report('v1.1.0', 10);
        await world.report('1.2.0', 8);
        await world.poll('dev', '1.0.0', 12);
        await world.poll('dev', '1.1.0', 11);
        await world.poll('dev', '1.2.0', 9);
        await world.poll('dev', '1.3.0', 7);
        await world.poll('staging', '1.1.0', 6);

        const activity = await activityOf(world);

        expect(activity.releases).toEqual([
          { environment: 'dev', version: '1.1.0', at: world.at(11).toString() },
          { environment: 'dev', version: '1.2.0', at: world.at(9).toString() },
        ]);
      });
    },
  );

  test.concurrent('are none for a service with versions of its own', async ({ expect }) => {
    await withWorld(async (world) => {
      await world.report('worker-7', 10);
      await world.report('7.0.0', 9);
      await world.poll('dev', '1.0.0', 11);
      await world.poll('dev', '1.1.0', 5);

      expect(await releasesOf(world)).toEqual([]);
    });
  });

  test.concurrent('start 6 hours before the first error', async ({ expect }) => {
    await withWorld(async (world) => {
      await world.report('1.0.0', 20);
      await world.report('0.9.0', 1);
      await world.poll('dev', '0.9.0', 26.5);
      await world.poll('dev', '1.0.0', 25.5);
      await world.poll('dev', '0.9.0', 3);

      expect(await releasesOf(world)).toEqual(['dev 1.0.0', 'dev 0.9.0']);
    });
  });

  test.concurrent('are at most the newest 20, the oldest first', async ({ expect }) => {
    await withWorld(async (world) => {
      for (let index = 0; index < 25; index += 1) {
        await world.report(`1.0.${index}`, 30 - index);
        await world.poll('dev', `1.0.${index}`, 30.5 - index);
      }

      const releases = await releasesOf(world);

      expect(releases).toEqual(Array.from({ length: 20 }, (_, index) => `dev 1.0.${index + 5}`));
    });
  });

  test.concurrent(
    'come from the environment with the most errors of the last 14 days, else of all time',
    async ({ expect }) => {
      await withWorld(async (world) => {
        const month = 30 * 24;
        for (const hours of [month, month - 1, month - 2]) await world.report('1.0.0', hours);
        await world.report('1.0.0', month - 3, 'staging');
        await world.poll('dev', '1.0.0', month - 1);
        await world.poll('staging', '1.0.0', month - 2);
        const old = await releasesOf(world);

        await world.report('1.0.0', 3, 'staging');

        expect([old, await releasesOf(world)]).toEqual([['dev 1.0.0'], ['staging 1.0.0']]);
      });
    },
  );
});

describe('the errors per hour of a ticket', () => {
  test.concurrent(
    'count the counted errors of the last 14 days, 336 hours up to the current one',
    async ({ expect }) => {
      await withWorld(async (world) => {
        const window = 335 + 0.5;
        await world.report('1.0.0', 0.25);
        await world.report('1.0.0', 0.5);
        await world.report('1.0.0', window);
        await world.report('1.0.0', window + 1 / 3600);
        await world.report('1.0.0', 30);
        await world.report('1.0.0', 31);
        await world.report('1.0.0', 54);
        const occurred = (hours: number) => eq(errorEvents.occurredAt, world.deps.clock.toDate(world.at(hours)));
        await world.deps.db.update(errorEvents).set({ counted: false }).where(occurred(31));
        await world.deps.db.update(errorEvents).set({ deletedAt: world.clock.nowDate() }).where(occurred(54));

        const { hours, days } = await activityOf(world);

        expect(hours.from).toBe('2026-11-06T13:00:00Z');
        expect(hours.counts).toHaveLength(336);
        expect([hours.counts[0], hours.counts[335]]).toEqual([1, 2]);
        expect(hours.counts.reduce((sum, count) => sum + count, 0)).toBe(4);
        const perDay = days.map(({ day }) => {
          const first = Temporal.Instant.from(`${day}T00:00:00Z`)
            .since(Temporal.Instant.from(hours.from))
            .total('hours');
          return hours.counts.slice(first, first + 24).reduce((sum, count) => sum + count, 0);
        });
        expect(perDay).toEqual(days.map((entry) => entry.count));
      });
    },
  );
});
