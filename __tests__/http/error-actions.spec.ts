import { projects } from '@desk/database/schemas/projects.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { triageRuns } from '@desk/database/schemas/triage-runs.ts';
import { ensureCollectorUser } from '@desk/domain/auth.ts';
import { everyProject, SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { DISABLED_TRIAGE_QUEUE, type TriageJob, type TriageQueue } from '@desk/domain/triage-queue.ts';
import { createApp } from '@desk/http/app.ts';
import { noSession } from '@desk/http/auth-middleware.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { setAgentSettings } from '@tests/fixtures/agent.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { createTestDatabase, insertErrorSource, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const Detail = z.object({
  ticket: z.object({
    key: z.string(),
    muted: z.boolean(),
    canonicalKey: z.string().nullable(),
    status: z.object({ key: z.string() }),
    occurrences: z.object({ count: z.number() }).nullable(),
    comments: z.array(z.unknown()),
    history: z.array(z.object({ field: z.string() })),
  }),
  analysisControl: z
    .object({
      running: z.boolean(),
      cannotStart: z.object({ reason: z.string(), message: z.string() }).nullable(),
      lastProblem: z.string().nullable(),
      lastRun: z.object({ end: z.string(), code: z.string().nullable(), at: z.string() }).nullish(),
    })
    .nullish(),
  grouped: z.array(z.object({ key: z.string(), count: z.number().nullable(), muted: z.boolean() })),
});

const Listed = z.object({ total: z.number(), tickets: z.array(z.object({ key: z.string(), muted: z.boolean() })) });

type Desk = {
  jobs: TriageJob[];
  admin: string;
  member: string;
  collector: string;
  call(method: string, path: string, bearer: string, body?: unknown): Promise<{ status: number; body: unknown }>;
  report(name: keyof typeof ERRORS, occurrence: number): Promise<void>;
  detail(key: string): Promise<z.infer<typeof Detail>>;
  spend(key: string, costUsd: number): Promise<void>;
  skip(key: string, status: 'skipped_budget' | 'skipped' | 'failed' | 'timed_out', error: string): Promise<void>;
  switchAgentOff(): Promise<void>;
  limit(whose: 'desk' | 'project', usd: number): Promise<void>;
};

const ERRORS = {
  payment: { operation: 'flow.payment', errorCode: 'PAYMENT_FAILED', message: 'payment failed', hex: 'a' },
  export: { operation: 'flow.export', errorCode: 'EXPORT_FAILED', message: 'export failed', hex: 'b' },
  login: { operation: 'flow.login', errorCode: 'LOGIN_FAILED', message: 'login failed', hex: 'c' },
};

function queueOf(jobs: TriageJob[]): TriageQueue {
  return {
    enabled: true,
    enqueue: (incoming) => {
      const fresh = incoming.filter((job) => !jobs.some((seen) => seen.ticketKey === job.ticketKey));
      jobs.push(...fresh);
      return fresh.length;
    },
    holds: (ticketKey) => jobs.some((job) => job.ticketKey === ticketKey),
    drain: async () => undefined,
  };
}

async function withDesk(run: (desk: Desk) => Promise<void>, hasApiKey = true): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const deps = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    const jobs: TriageJob[] = [];
    const app = createApp({
      login: UNUSED_LOGIN,
      ...deps,
      version: 'test',
      publicUrl: 'http://localhost:3600',
      bootstrapToken: null,
      resolveSession: noSession,
      ingest: { redact, fingerprint: await scope.resolve(fingerprintUtility) },
      deskTickets: { redact },
      triage: hasApiKey ? queueOf(jobs) : DISABLED_TRIAGE_QUEUE,
      projectAccess: everyProject,
    });
    const errorSourceId = await insertErrorSource(deps, 'dev');
    const collectorUser = await ensureCollectorUser(
      { ...deps, access: SYSTEM_ACCESS },
      { errorSourceKey: 'dev', actor: 'test' },
    );
    if (collectorUser.status !== 'ok') throw new Error('no collector');
    const adminId = await insertUser(deps, { login: 'ann', role: 'admin' });
    const memberId = await insertUser(deps, { login: 'bob', role: 'member' });
    const collector = await mintTokenFor(deps, collectorUser.userId, { errorSourceId });
    const call: Desk['call'] = async (method, path, bearer, body) => {
      const response = await app.request(path, {
        method,
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() };
    };
    const member = await mintTokenFor(deps, memberId);
    await run({
      jobs,
      admin: await mintTokenFor(deps, adminId),
      member,
      collector,
      call,
      report: async (name, occurrence) => {
        const { hex, ...error } = ERRORS[name];
        const id = `${hex.repeat(31)}${occurrence}`;
        const sent = await call('POST', '/api/ingest/events', collector, {
          errorSourceKey: 'dev',
          events: [
            erroredSpanEvent({
              ...error,
              naturalKey: `${name}-${occurrence}`,
              rawDigest: `${hex.repeat(63)}${occurrence}`,
              traceId: id,
              occurredAt: deps.clock.nowIso(),
            }),
          ],
        });
        if (sent.status !== 200) throw new Error(`ingest answered ${sent.status}`);
      },
      detail: async (key) => Detail.parse((await call('GET', `/api/tickets/${key}`, member)).body),
      spend: async (key, costUsd) => {
        const [ticket] = await deps.db
          .select({ id: tickets.id, projectId: tickets.projectId })
          .from(tickets)
          .where(eq(tickets.key, key));
        if (ticket === undefined) throw new Error(`no ticket ${key}`);
        const now = deps.clock.nowDate();
        await deps.db.insert(triageRuns).values({
          id: deps.ids.generate(),
          ticketId: ticket.id,
          projectId: ticket.projectId,
          trigger: 'new',
          model: 'claude-opus-5-5',
          status: 'succeeded',
          inputTokens: 10,
          outputTokens: 20,
          costUsd,
          toolCalls: 4,
          durationMs: 1_500,
          startedAt: now,
          finishedAt: now,
          createdAt: now,
          createdBy: 'agent',
        });
      },
      skip: async (key, status, error) => {
        const [ticket] = await deps.db
          .select({ id: tickets.id, projectId: tickets.projectId })
          .from(tickets)
          .where(eq(tickets.key, key));
        if (ticket === undefined) throw new Error(`no ticket ${key}`);
        const now = deps.clock.nowDate();
        await deps.db.insert(triageRuns).values({
          id: deps.ids.generate(),
          ticketId: ticket.id,
          projectId: ticket.projectId,
          trigger: 'new',
          model: 'claude-opus-5-5',
          status,
          error,
          startedAt: now,
          finishedAt: now,
          createdAt: now,
          createdBy: 'agent',
        });
      },
      switchAgentOff: async () => {
        await deps.db.update(projects).set({ agentEnabled: false });
      },
      limit: async (whose, usd) => {
        if (whose === 'desk') await setAgentSettings(deps, { dailyUsdCap: usd });
        else await deps.db.update(projects).set({ agentDailyUsdCap: usd });
      },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

describe('muting over REST', () => {
  test.concurrent(
    'a muted error still counts but stays closed and asks for no analysis, unmuted it reopens',
    async () => {
      await withDesk(async ({ jobs, admin, member, call, report, detail }) => {
        await report('payment', 1);
        jobs.length = 0;

        expect(await call('PUT', '/api/tickets/DESK-1/mute', member, { muted: true })).toEqual({
          status: 200,
          body: {
            ticketKey: 'DESK-1',
            muted: true,
            changed: true,
            ticket: expect.objectContaining({ key: 'DESK-1', muted: true }),
          },
        });
        expect((await call('PUT', '/api/tickets/DESK-1/mute', member, { muted: true })).body).toEqual({
          ticketKey: 'DESK-1',
          muted: true,
          changed: false,
          ticket: expect.objectContaining({ key: 'DESK-1', muted: true }),
        });
        expect((await detail('DESK-1')).ticket.muted).toBe(true);
        expect(Listed.parse((await call('GET', '/api/tickets?muted=true', member)).body).tickets).toEqual([
          { key: 'DESK-1', muted: true },
        ]);
        expect(Listed.parse((await call('GET', '/api/tickets?muted=false', member)).body).tickets).toEqual([]);

        await call('POST', '/api/tickets/DESK-1/status', admin, { status: 'closed', force: true });
        const closed = (await detail('DESK-1')).ticket;
        await report('payment', 2);
        const quiet = (await detail('DESK-1')).ticket;

        expect(quiet.occurrences?.count).toBe(2);
        expect(quiet.status.key).toBe('closed');
        expect(quiet.comments).toHaveLength(closed.comments.length);
        expect(jobs).toEqual([]);

        expect((await call('PUT', '/api/tickets/DESK-1/mute', member, { muted: false })).body).toEqual({
          ticketKey: 'DESK-1',
          muted: false,
          changed: true,
          ticket: expect.objectContaining({ key: 'DESK-1', muted: false }),
        });
        await report('payment', 3);
        const loud = (await detail('DESK-1')).ticket;

        expect(loud.occurrences?.count).toBe(3);
        expect(loud.status.key).not.toBe('closed');
        expect(loud.history.filter((entry) => entry.field === 'fingerprint_muted')).toHaveLength(2);
        expect(jobs).toMatchObject([{ ticketKey: 'DESK-1', trigger: 'regression' }]);
      });
    },
  );

  test.concurrent('refuses a ticket without an error, an unknown ticket, a wrong body and a collector', async () => {
    await withDesk(async ({ member, collector, call }) => {
      await call('POST', '/api/tickets', member, {
        type: 'task',
        title: 'Filed by hand',
        summary: 'A piece of work',
        acceptanceCriteria: 'The work is merged',
      });

      expect(await call('PUT', '/api/tickets/DESK-1/mute', member, { muted: true })).toEqual({
        status: 409,
        body: { error: 'ticket_has_no_fingerprint' },
      });
      expect((await call('PUT', '/api/tickets/DESK-99/mute', member, { muted: true })).status).toBe(404);
      expect((await call('PUT', '/api/tickets/DESK-1/mute', member, { muted: 'yes' })).status).toBe(400);
      expect((await call('PUT', '/api/tickets/DESK-1/mute', collector, { muted: true })).status).toBe(403);
    });
  });
});

describe('grouping over REST', () => {
  test.concurrent('one ticket goes under another, each keeps its own count, and ungroup undoes it', async () => {
    await withDesk(async ({ jobs, member, call, report, detail }) => {
      await report('payment', 1);
      await report('export', 1);
      jobs.length = 0;

      expect(await call('PUT', '/api/tickets/DESK-2/group', member, { under: 'DESK-1' })).toEqual({
        status: 200,
        body: {
          key: 'DESK-2',
          under: 'DESK-1',
          movedKeys: [],
          changed: true,
          ticket: expect.objectContaining({ key: 'DESK-2', canonicalKey: 'DESK-1' }),
        },
      });
      expect((await call('PUT', '/api/tickets/DESK-2/group', member, { under: 'DESK-1' })).body).toMatchObject({
        changed: false,
      });
      expect((await detail('DESK-2')).ticket.canonicalKey).toBe('DESK-1');
      expect((await detail('DESK-1')).grouped).toEqual([{ key: 'DESK-2', count: 1, muted: false }]);

      await report('payment', 2);
      await report('export', 2);
      await report('export', 3);
      const [kept, grouped] = [await detail('DESK-1'), await detail('DESK-2')];

      expect(kept.ticket.occurrences?.count).toBe(2);
      expect(grouped.ticket.occurrences?.count).toBe(3);
      expect(kept.grouped).toEqual([{ key: 'DESK-2', count: 3, muted: false }]);
      expect(grouped.ticket.status.key).toBe('backlog');
      expect(jobs).toEqual([]);

      expect(await call('DELETE', '/api/tickets/DESK-2/group', member)).toEqual({
        status: 200,
        body: {
          key: 'DESK-2',
          ungrouped: true,
          ticket: expect.objectContaining({ key: 'DESK-2', canonicalKey: null }),
        },
      });
      expect(await call('DELETE', '/api/tickets/DESK-2/group', member)).toEqual({
        status: 409,
        body: { error: 'not_grouped' },
      });
      expect((await detail('DESK-1')).grouped).toEqual([]);
      expect((await detail('DESK-2')).ticket.canonicalKey).toBeNull();
    });
  });

  test.concurrent('says why it refuses, naming the ticket to use instead', async () => {
    await withDesk(async ({ member, collector, call, report }) => {
      await report('payment', 1);
      await report('export', 1);
      await call('POST', '/api/tickets', member, {
        type: 'task',
        title: 'Filed by hand',
        summary: 'A piece of work',
        acceptanceCriteria: 'The work is merged',
      });
      await call('PUT', '/api/tickets/DESK-2/group', member, { under: 'DESK-1' });
      const group = async (key: string, under: string) => call('PUT', `/api/tickets/${key}/group`, member, { under });

      expect(await group('DESK-1', 'DESK-1')).toEqual({ status: 409, body: { error: 'cannot_group_with_self' } });
      expect(await group('DESK-1', 'DESK-2')).toEqual({ status: 409, body: { error: 'would_create_cycle' } });
      expect(await group('DESK-3', 'DESK-1')).toEqual({ status: 409, body: { error: 'not_an_error_ticket' } });
      expect(await group('DESK-1', 'DESK-3')).toEqual({ status: 409, body: { error: 'under_not_an_error_ticket' } });
      expect(await group('DESK-99', 'DESK-1')).toEqual({ status: 404, body: { error: 'ticket_not_found' } });
      expect(await group('DESK-1', 'DESK-99')).toEqual({ status: 404, body: { error: 'under_not_found' } });
      expect((await call('PUT', '/api/tickets/DESK-1/group', collector, { under: 'DESK-2' })).status).toBe(403);
      expect((await call('DELETE', '/api/tickets/DESK-2/group', collector)).status).toBe(403);
    });
  });

  test.concurrent('refuses a grouped ticket, on either side, and names the one it is under', async () => {
    await withDesk(async ({ member, call, report }) => {
      await report('payment', 1);
      await report('export', 1);
      await report('login', 1);
      await call('PUT', '/api/tickets/DESK-2/group', member, { under: 'DESK-1' });

      expect(await call('PUT', '/api/tickets/DESK-3/group', member, { under: 'DESK-2' })).toEqual({
        status: 409,
        body: { error: 'under_is_grouped', under: 'DESK-1' },
      });
      expect(await call('PUT', '/api/tickets/DESK-2/group', member, { under: 'DESK-3' })).toEqual({
        status: 409,
        body: { error: 'already_grouped', under: 'DESK-1' },
      });
    });
  });
});

describe('what the ticket says about a new analysis', () => {
  test.concurrent('says that one runs, then that one can start, and nothing for a ticket filed by hand', async () => {
    await withDesk(async ({ jobs, member, call, report, detail }) => {
      await report('payment', 1);
      expect((await detail('DESK-1')).analysisControl).toMatchObject({ running: true, cannotStart: null });
      jobs.length = 0;
      expect((await detail('DESK-1')).analysisControl).toEqual({
        running: false,
        cannotStart: null,
        lastProblem: null,
      });

      expect((await call('POST', '/api/tickets/DESK-1/retriage', member)).body).toMatchObject({ queued: true });
      expect((await detail('DESK-1')).analysisControl).toMatchObject({ running: true, cannotStart: null });

      await call('POST', '/api/tickets', member, {
        type: 'task',
        title: 'Filed by hand',
        summary: 'A piece of work',
        acceptanceCriteria: 'The work is merged',
      });
      expect((await detail('DESK-2')).analysisControl).toBeUndefined();
    });
  });

  test.concurrent('says why the last run was skipped, also for an error the agent has not read', async () => {
    await withDesk(async ({ jobs, report, detail, skip }) => {
      await report('payment', 1);
      jobs.length = 0;
      await skip('DESK-1', 'skipped_budget', 'project_cap');

      expect((await detail('DESK-1')).analysisControl).toMatchObject({
        running: false,
        cannotStart: null,
        lastProblem: 'the project’s daily limit stopped the run.',
      });
    });
  });

  test.concurrent('carries how the last run ended, for the line of the story', async () => {
    await withDesk(async ({ jobs, report, detail, skip, switchAgentOff }) => {
      await report('payment', 1);
      jobs.length = 0;
      const lastRun = async () => (await detail('DESK-1')).analysisControl?.lastRun ?? null;
      expect(await lastRun()).toBeNull();

      const ends: [Parameters<typeof skip>[1], string, string][] = [
        ['skipped_budget', 'daily_cap', 'daily_cap'],
        ['skipped_budget', 'project_cap', 'project_cap'],
        ['skipped_budget', 'daily_cap_too_low', 'cap_too_low'],
        ['skipped', 'agent_off', 'off'],
        ['skipped', 'unknown_price', 'no_price'],
        ['skipped', 'settings_unreadable', 'unreadable'],
        ['failed', 'budget_exhausted', 'stopped'],
        ['failed', 'api_error_400', 'failed'],
        ['timed_out', 'timed_out', 'too_long'],
      ];
      for (const [status, error, end] of ends) {
        await skip('DESK-1', status, error);
        expect(await lastRun()).toMatchObject({ end, code: error });
      }

      await switchAgentOff();
      expect(await lastRun()).toBeNull();
    });
  });

  test.concurrent('carries no last run while the desk has no key', async () => {
    await withDesk(async ({ report, detail, skip }) => {
      await report('payment', 1);
      await skip('DESK-1', 'failed', 'api_error_400');

      expect((await detail('DESK-1')).analysisControl?.lastRun ?? null).toBeNull();
    }, false);
  });

  test.concurrent('says why none can start: no key', async () => {
    await withDesk(async ({ report, detail }) => {
      await report('payment', 1);

      expect((await detail('DESK-1')).analysisControl).toMatchObject({
        running: false,
        cannotStart: { reason: 'no_api_key', message: 'this desk has no key for the AI agent.' },
      });
    }, false);
  });

  test.concurrent(
    'says why none can start: the agent is off for the project, or the daily limit is used up',
    async () => {
      await withDesk(async ({ jobs, report, detail, spend, switchAgentOff }) => {
        await report('payment', 1);
        jobs.length = 0;
        await spend('DESK-1', 1_000);
        expect((await detail('DESK-1')).analysisControl?.cannotStart?.reason).toBe('daily_cap');

        await switchAgentOff();
        expect((await detail('DESK-1')).analysisControl?.cannotStart?.reason).toBe('agent_off');
      });
    },
  );

  test.concurrent('says that a run costs more than a limit of 0, not that it is used up', async () => {
    await withDesk(async ({ jobs, report, detail, limit }) => {
      await report('payment', 1);
      jobs.length = 0;
      const reason = async () => (await detail('DESK-1')).analysisControl?.cannotStart?.reason;

      await limit('project', 0);
      expect(await reason()).toBe('project_cap_too_low');

      await limit('desk', 0);
      expect(await reason()).toBe('daily_cap_too_low');
    });
  });
});
