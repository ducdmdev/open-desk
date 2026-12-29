import { setupTriageAgent } from '@desk/agent/service.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { settings } from '@desk/database/schemas/settings.ts';
import type { JsonValue } from '@desk/database/schemas/ticket-history.ts';
import { triageRuns } from '@desk/database/schemas/triage-runs.ts';
import { ingestEvents } from '@desk/domain/ingest.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createProject } from '@desk/domain/projects.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { jobsFromIngest } from '@desk/domain/triage-queue.ts';
import { createApp } from '@desk/http/app.ts';
import type { SessionResolver } from '@desk/http/auth-middleware.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createFakeMessagesApi, type ScriptedTurn, toolTurn, toolUse } from '@tests/agent/fake-messages-api.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { createTestDatabase, insertErrorSource, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { asc, eq } from 'drizzle-orm';
import { describe, test } from 'vitest';
import { z } from 'zod';

const PUBLIC_URL = 'https://desk.example.test';

const SUBMISSION = {
  title: 'flow.realtime-get: realtime read fails',
  summary: 'Opening the realtime view fails for every user.',
  suspectedRootCause: 'The store the view reads is probably missing.',
  severity: 'S2',
  severityReason: 'The feature is broken for all users.',
  reproduction: '1. Open the realtime view.',
  expectedResult: 'The view shows its data.',
  confidence: 'medium',
  confidenceReason: 'Only one trace was available.',
};

const submit = (): ScriptedTurn => toolTurn([toolUse('submit_triage', SUBMISSION)], { input: 200, output: 900 });

const PRICE = { input: 100, output: 200, cacheRead: 1, cacheWrite: 125 };

const DEFAULT_SETTINGS = { model: 'claude-opus-5-6', dailyUsdCap: 5, custom: null };

const Overview = z.object({
  hasApiKey: z.boolean(),
  settings: z.object({ model: z.string(), dailyUsdCap: z.number(), custom: z.unknown() }),
  settingsReadable: z.boolean(),
  priceKnown: z.boolean(),
  models: z.array(z.object({ model: z.string() })),
  spentUsd: z.number(),
  projects: z.array(
    z.object({
      key: z.string(),
      agentEnabled: z.boolean(),
      dailyUsdCap: z.number().nullable(),
      spentUsd: z.number(),
      skipped: z.object({
        agent_off: z.number(),
        daily_cap: z.number(),
        project_cap: z.number(),
        daily_cap_too_low: z.number(),
        project_cap_too_low: z.number(),
        unknown_price: z.number(),
        settings_unreadable: z.number(),
      }),
    }),
  ),
});

const Detail = z.object({ analysisGap: z.string().nullish() });

const Sent = z.object({ model: z.string() });

type Caller = { session?: string; bearer?: string; origin?: string };

type Answer = { status: number; body: unknown };

type Desk = {
  api: ReturnType<typeof createFakeMessagesApi>;
  memberToken: string;
  adminToken: string;
  request(method: string, path: string, caller: Caller, body?: unknown): Promise<Answer>;
  overview(): Promise<z.infer<typeof Overview>>;
  save(body: unknown): Promise<Answer>;
  gapOf(key: string): Promise<string | null>;
  report(project: string, errorCode?: string): Promise<string>;
  analyse(): Promise<void>;
  change(project: string, set: { agentEnabled?: boolean; agentDailyUsdCap?: number }): Promise<void>;
  storeSettings(value: JsonValue): Promise<void>;
  runs(): Promise<{ model: string; status: string; error: string | null; costUsd: number }[]>;
};

const ADMIN: Caller = { session: 'alice-session' };

async function withDesk(
  options: { apiKey?: boolean; script?: ScriptedTurn[] },
  run: (desk: Desk) => Promise<void>,
): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const deps = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const fingerprint = await scope.resolve(fingerprintUtility);
    const events = createTicketEvents({ onListenerError: () => undefined });
    const system = { db: deps.db, clock: deps.clock, ids: deps.ids, events, access: SYSTEM_ACCESS };
    const adminId = await insertUser(deps, { login: 'alice', role: 'admin' });
    const memberId = await insertUser(deps, { login: 'bob', role: 'member' });
    const sessions = new Map([
      ['alice-session', { userId: adminId, handle: 'alice', role: 'admin' as const }],
      ['bob-session', { userId: memberId, handle: 'bob', role: 'member' as const }],
    ]);
    const resolveSession: SessionResolver = async (cookie) => {
      const person = sessions.get(cookie);
      if (person === undefined) return null;
      return { via: 'session', sessionId: cookie, ...person, expiresAt: deps.clock.now().add({ hours: 1 }) };
    };
    for (const key of ['APPLE', 'QUOKKA']) {
      const created = await createProject(
        system,
        { key, name: `${key} shop`, description: '', areaLabels: [], privacy: 'off' },
        SYSTEM_JOB_ACTOR,
      );
      if (created.status !== 'created') throw new Error(`createProject ${key}: ${created.status}`);
      await insertErrorSource(deps, `${key.toLowerCase()}-push`, { project: key });
    }
    const api = createFakeMessagesApi(options.script ?? []);
    const agent = setupTriageAgent({
      transport: options.apiKey === false ? null : api.client,
      deps: { db: deps.db, clock: deps.clock, ids: deps.ids, events, redact, log: silentLog },
    });
    const app = createApp({
      login: UNUSED_LOGIN,
      ...deps,
      version: 'test',
      publicUrl: PUBLIC_URL,
      bootstrapToken: null,
      resolveSession,
      deskTickets: { redact },
      triage: agent.queue,
      projectAccess: everyProject,
    });
    const memberToken = await mintTokenFor(deps, memberId);
    const adminToken = await mintTokenFor(deps, adminId);

    const request: Desk['request'] = async (method, path, caller, body) => {
      const headers = new Headers({ 'content-type': 'application/json' });
      if (caller.session !== undefined) headers.set('cookie', `desk_session=${caller.session}`);
      if (caller.bearer !== undefined) headers.set('authorization', `Bearer ${caller.bearer}`);
      headers.set('origin', caller.origin ?? PUBLIC_URL);
      const response = await app.request(`${PUBLIC_URL}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() };
    };
    let reported = 0;

    await run({
      api,
      memberToken,
      adminToken,
      request,
      overview: async () => Overview.parse((await request('GET', '/api/agent', ADMIN)).body),
      save: (body) => request('PUT', '/api/agent', ADMIN, body),
      gapOf: async (key) => {
        const answer = await request('GET', `/api/tickets/${key}`, { session: 'bob-session' });
        return Detail.parse(answer.body).analysisGap ?? null;
      },
      report: async (project, errorCode = 'REALTIME_GET_FAILED') => {
        reported += 1;
        const result = await ingestEvents(
          { ...system, sourceKinds: deps.sourceKinds, redact, fingerprint },
          {
            errorSourceKey: `${project.toLowerCase()}-push`,
            events: [
              erroredSpanEvent({
                naturalKey: `report-${reported}`,
                rawDigest: String(reported).padStart(64, 'a'),
                errorCode,
              }),
            ],
          },
        );
        if (result.status !== 'ok') throw new Error(`ingest returned ${result.status}`);
        const [job] = jobsFromIngest(result.needsTriage);
        if (job === undefined) throw new Error('ingest asked for no triage run');
        return job.ticketKey;
      },
      analyse: async () => {
        const rows = await deps.db.query.tickets.findMany({ columns: { key: true }, orderBy: (t) => asc(t.createdAt) });
        for (const row of rows) {
          await request('POST', `/api/tickets/${row.key}/retriage`, { session: 'bob-session' });
          await agent.queue.drain();
        }
      },
      change: async (project, set) => {
        await deps.db.update(projects).set(set).where(eq(projects.key, project));
      },
      storeSettings: async (value) => {
        const now = deps.clock.nowDate();
        await deps.db.insert(settings).values({ key: 'agent', value, createdAt: now, createdBy: 'test' });
      },
      runs: async () =>
        deps.db
          .select({
            model: triageRuns.model,
            status: triageRuns.status,
            error: triageRuns.error,
            costUsd: triageRuns.costUsd,
          })
          .from(triageRuns)
          .orderBy(asc(triageRuns.startedAt), asc(triageRuns.id)),
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

describe('agent settings over HTTP', () => {
  test.concurrent('an admin reads the defaults, the listed models and both projects', async ({ expect }) => {
    await withDesk({}, async (desk) => {
      const overview = await desk.overview();

      expect(overview.settings).toEqual(DEFAULT_SETTINGS);
      expect(overview).toMatchObject({ hasApiKey: true, settingsReadable: true, priceKnown: true, spentUsd: 0 });
      expect(overview.models.map((entry) => entry.model)).toEqual([
        'claude-fable-5-2',
        'claude-opus-5-6',
        'claude-opus-5-5',
        'claude-sonnet-5-6',
        'claude-sonnet-5-5',
        'claude-haiku-5-5',
      ]);
      expect(overview.projects.filter((project) => project.key !== 'DESK')).toEqual(
        ['APPLE', 'QUOKKA'].map((key) => ({
          key,
          agentEnabled: true,
          dailyUsdCap: null,
          spentUsd: 0,
          skipped: {
            agent_off: 0,
            daily_cap: 0,
            project_cap: 0,
            daily_cap_too_low: 0,
            project_cap_too_low: 0,
            unknown_price: 0,
            settings_unreadable: 0,
          },
        })),
      );
    });
  });

  test.concurrent('a member, a token, a foreign origin and nobody reach neither route', async ({ expect }) => {
    await withDesk({}, async (desk) => {
      const change = { model: 'claude-haiku-5-5', dailyUsdCap: 9 };
      const callers: Caller[] = [
        { session: 'bob-session' },
        { bearer: desk.memberToken },
        { bearer: desk.adminToken },
        {},
      ];

      const read = await Promise.all(callers.map((caller) => desk.request('GET', '/api/agent', caller)));
      const wrote = await Promise.all(callers.map((caller) => desk.request('PUT', '/api/agent', caller, change)));
      const foreign = await desk.request(
        'PUT',
        '/api/agent',
        { ...ADMIN, origin: 'https://other.example.test' },
        change,
      );

      expect(read.map((answer) => answer.status)).toEqual([403, 403, 403, 401]);
      expect(wrote.map((answer) => answer.status)).toEqual([403, 403, 403, 401]);
      expect(foreign.status).toBe(403);
      expect((await desk.overview()).settings).toEqual(DEFAULT_SETTINGS);
    });
  });

  test.concurrent('a strange model, limit or price is refused and saves nothing', async ({ expect }) => {
    await withDesk({}, async (desk) => {
      const listed = { model: 'claude-opus-5-6', dailyUsdCap: 5 };
      const own = { model: 'claude-test-1', dailyUsdCap: 5 };
      const custom = { price: PRICE, effort: false, taskBudget: false };
      const refused: unknown[] = [
        { ...listed, dailyUsdCap: -1 },
        { ...listed, dailyUsdCap: 'five' },
        { ...listed, dailyUsdCap: '5' },
        { ...listed, dailyUsdCap: null },
        { ...listed, dailyUsdCap: 100_001 },
        { model: listed.model },
        { dailyUsdCap: 5 },
        { ...listed, model: '' },
        { ...listed, model: 'gpt-4' },
        { ...listed, model: 'claude-Opus' },
        { ...listed, model: `claude-${'a'.repeat(100)}` },
        { ...listed, model: 'claude-x\u0000y' },
        { ...listed, extra: true },
        { ...own, custom: { ...custom, price: { ...PRICE, output: 0 } } },
        { ...own, custom: { ...custom, price: { ...PRICE, input: -4 } } },
        { ...own, custom: { ...custom, price: { ...PRICE, cacheRead: '1' } } },
        { ...own, custom: { ...custom, price: { input: 1, output: 1, cacheRead: 1 } } },
        { ...own, custom: { ...custom, price: { ...PRICE, cacheWrite: 10_001 } } },
        { ...own, custom: { ...custom, effort: 'yes' } },
        { ...own, custom: { price: PRICE } },
      ];

      const statuses = [];
      for (const body of refused) statuses.push((await desk.save(body)).status);
      const unpriced = await desk.save(own);
      const repriced = await desk.save({ ...listed, custom });

      expect(statuses).toEqual(refused.map(() => 400));
      expect(unpriced).toEqual({ status: 400, body: { error: 'price_required' } });
      expect(repriced).toEqual({ status: 400, body: { error: 'price_is_fixed' } });
      expect((await desk.overview()).settings).toEqual(DEFAULT_SETTINGS);
    });
  });

  test.concurrent('a limit of zero and a model of the admin with four prices are saved', async ({ expect }) => {
    await withDesk({}, async (desk) => {
      const own = { model: 'claude-test-1', dailyUsdCap: 0, custom: { price: PRICE, effort: true, taskBudget: false } };

      expect((await desk.save(own)).status).toBe(200);

      expect(await desk.overview()).toMatchObject({ settings: own, priceKnown: true });
    });
  });

  test.concurrent('a model saved while the desk runs is used by the next run, at its price', async ({ expect }) => {
    await withDesk({ script: [submit(), submit()] }, async (desk) => {
      const first = await desk.report('APPLE');
      await desk.request('POST', `/api/tickets/${first}/retriage`, ADMIN);
      await expect.poll(async () => (await desk.runs()).map((run) => run.status)).toEqual(['succeeded']);

      expect((await desk.save({ model: 'claude-haiku-5-5', dailyUsdCap: 5 })).status).toBe(200);
      const second = await desk.report('QUOKKA');
      await desk.request('POST', `/api/tickets/${second}/retriage`, ADMIN);
      await expect.poll(async () => (await desk.runs()).map((run) => run.status)).toEqual(['succeeded', 'succeeded']);

      expect(desk.api.requests.map((request) => Sent.parse(request).model)).toEqual([
        'claude-opus-5-6',
        'claude-haiku-5-5',
      ]);
      expect(await desk.runs()).toMatchObject([
        { model: 'claude-opus-5-6', costUsd: 0.0188 },
        { model: 'claude-haiku-5-5', costUsd: 0.00047 },
      ]);
      const overview = await desk.overview();
      expect(overview.spentUsd).toBe(0.01927);
      expect(overview.projects.map(({ key, spentUsd }) => [key, spentUsd]).filter(([key]) => key !== 'DESK')).toEqual([
        ['APPLE', 0.0188],
        ['QUOKKA', 0.00047],
      ]);
    });
  });

  test.concurrent('the overview counts what was skipped today and why', async ({ expect }) => {
    await withDesk({}, async (desk) => {
      await desk.change('APPLE', { agentEnabled: false });
      await desk.change('QUOKKA', { agentDailyUsdCap: 0 });
      const off = await desk.report('APPLE');
      const limited = await desk.report('QUOKKA');

      const refused = await desk.request('POST', `/api/tickets/${off}/retriage`, ADMIN);
      expect(refused).toEqual({ status: 409, body: { error: 'agent_off' } });
      await desk.request('POST', `/api/tickets/${limited}/retriage`, ADMIN);
      await expect.poll(async () => (await desk.runs()).map((run) => run.error)).toEqual(['project_cap_too_low']);
      await desk.change('QUOKKA', { agentDailyUsdCap: 5 });
      expect((await desk.save({ model: 'claude-opus-5-6', dailyUsdCap: 0 })).status).toBe(200);
      await desk.request('POST', `/api/tickets/${limited}/retriage`, ADMIN);
      await expect
        .poll(async () => (await desk.runs()).map((run) => run.error))
        .toEqual(['project_cap_too_low', 'daily_cap_too_low']);
      expect(await desk.gapOf(limited)).toBe('the desk’s limit was too low for a run.');

      const overview = await desk.overview();
      expect(overview.projects.find((project) => project.key === 'QUOKKA')?.skipped).toEqual({
        agent_off: 0,
        daily_cap: 0,
        project_cap: 0,
        daily_cap_too_low: 1,
        project_cap_too_low: 1,
        unknown_price: 0,
        settings_unreadable: 0,
      });
      expect(desk.api.requests).toEqual([]);
    });
  });

  test.concurrent('a stored model without a price starts no run and says so', async ({ expect }) => {
    await withDesk({}, async (desk) => {
      await desk.storeSettings({ model: 'claude-retired-1', dailyUsdCap: 5 });
      const key = await desk.report('APPLE');

      const refused = await desk.request('POST', `/api/tickets/${key}/retriage`, ADMIN);

      expect(refused).toEqual({ status: 409, body: { error: 'unknown_price' } });
      expect(await desk.overview()).toMatchObject({ priceKnown: false });
      expect(await desk.gapOf(key)).toBe('the model of the AI agent has no price.');
    });
  });

  test.concurrent('a stored row that cannot be read is not replaced by the defaults', async ({ expect }) => {
    await withDesk({ script: [submit()] }, async (desk) => {
      await desk.storeSettings({ model: 'claude-opus-5-6', dailyUsdCap: 0, surprise: true });
      const key = await desk.report('APPLE');

      const refused = await desk.request('POST', `/api/tickets/${key}/retriage`, ADMIN);

      expect(refused).toEqual({ status: 409, body: { error: 'settings_unreadable' } });
      expect(desk.api.requests).toEqual([]);
      expect(await desk.overview()).toMatchObject({ settingsReadable: false, settings: DEFAULT_SETTINGS });
      expect(await desk.gapOf(key)).toBe('the settings of the AI agent cannot be read.');

      expect((await desk.save({ model: 'claude-opus-5-6', dailyUsdCap: 5 })).status).toBe(200);
      expect(await desk.overview()).toMatchObject({ settingsReadable: true });
      await desk.request('POST', `/api/tickets/${key}/retriage`, ADMIN);
      await expect.poll(async () => (await desk.runs()).map((run) => run.status)).toEqual(['succeeded']);
    });
  });

  test.concurrent('without a key the ticket and the overview say so', async ({ expect }) => {
    await withDesk({ apiKey: false }, async (desk) => {
      const key = await desk.report('APPLE');

      expect(await desk.overview()).toMatchObject({ hasApiKey: false });
      expect(await desk.gapOf(key)).toBe('this desk has no key for the AI agent.');
    });
  });

  test.concurrent('a ticket says why it has no analysis, and nothing once it has one', async ({ expect }) => {
    await withDesk({ script: [submit()] }, async (desk) => {
      const key = await desk.report('APPLE');
      expect(await desk.gapOf(key)).toBe('the AI agent has not run yet.');

      await desk.change('APPLE', { agentEnabled: false });
      expect(await desk.gapOf(key)).toBe('the AI agent is off for this project.');

      await desk.change('APPLE', { agentEnabled: true, agentDailyUsdCap: 0 });
      await desk.request('POST', `/api/tickets/${key}/retriage`, ADMIN);
      await expect.poll(async () => (await desk.runs()).length).toBe(1);
      expect(await desk.gapOf(key)).toBe('the project’s limit was too low for a run.');

      await desk.change('APPLE', { agentDailyUsdCap: 5 });
      await desk.analyse();
      await expect.poll(async () => (await desk.runs()).at(-1)?.status).toBe('succeeded');
      expect(await desk.gapOf(key)).toBeNull();
    });
  });
});
