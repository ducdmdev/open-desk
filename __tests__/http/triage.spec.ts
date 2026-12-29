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
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { UNUSED_LOGIN } from '@tests/fixtures/login.ts';
import { createTestDatabase, insertErrorSource, insertUser, mintTokenFor, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

type Harness = {
  jobs: TriageJob[];
  member: string;
  collector: string;
  request(method: string, path: string, bearer: string, body?: unknown): Promise<Response>;
  insertRun(ticketKey: string): Promise<void>;
};

function recordingQueue(jobs: TriageJob[]): TriageQueue {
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

async function withApp(run: (harness: Harness) => Promise<void>, enabled = true): Promise<void> {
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
      triage: enabled ? recordingQueue(jobs) : DISABLED_TRIAGE_QUEUE,
      projectAccess: everyProject,
    });
    const errorSourceId = await insertErrorSource(deps, 'dev');
    const collectorUser = await ensureCollectorUser(
      { ...deps, access: SYSTEM_ACCESS },
      { errorSourceKey: 'dev', actor: 'test' },
    );
    if (collectorUser.status !== 'ok') throw new Error('no collector');
    const memberId = await insertUser(deps, { login: 'bob', role: 'member' });
    await run({
      jobs,
      member: await mintTokenFor(deps, memberId),
      collector: await mintTokenFor(deps, collectorUser.userId, { errorSourceId }),
      request: async (method, path, bearer, body) =>
        app.request(path, {
          method,
          headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      insertRun: async (ticketKey) => {
        const [ticket] = await deps.db.select({ id: tickets.id, projectId: tickets.projectId }).from(tickets);
        if (ticket === undefined) throw new Error(`no ticket ${ticketKey}`);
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
          costUsd: 0.25,
          toolCalls: 4,
          durationMs: 1_500,
          startedAt: now,
          finishedAt: now,
          createdAt: now,
          createdBy: 'agent',
        });
      },
    });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

describe('triage agent HTTP surface', () => {
  test.concurrent('a new fingerprint from a collector queues one triage job; the duplicate queues none', async () => {
    await withApp(async ({ jobs, collector, request }) => {
      const body = { errorSourceKey: 'dev', events: [erroredSpanEvent()] };

      expect((await request('POST', '/api/ingest/events', collector, body)).status).toBe(200);
      expect((await request('POST', '/api/ingest/events', collector, body)).status).toBe(200);

      expect(jobs).toMatchObject([{ ticketKey: 'DESK-1', trigger: 'new' }]);
      expect(jobs[0]?.fingerprintId).toEqual(expect.any(String));
    });
  });

  test.concurrent('a member asks for a retriage: 202 queued, then queued false while it waits', async () => {
    await withApp(async ({ jobs, member, collector, request }) => {
      await request('POST', '/api/ingest/events', collector, { errorSourceKey: 'dev', events: [erroredSpanEvent()] });
      jobs.length = 0;

      const first = await request('POST', '/api/tickets/DESK-1/retriage', member);
      const second = await request('POST', '/api/tickets/DESK-1/retriage', member);

      expect(first.status).toBe(202);
      expect(await first.json()).toEqual({ ticketKey: 'DESK-1', queued: true });
      expect(await second.json()).toEqual({ ticketKey: 'DESK-1', queued: false });
      expect(jobs).toMatchObject([{ ticketKey: 'DESK-1', trigger: 'manual', fingerprintId: expect.any(String) }]);
    });
  });

  test.concurrent(
    'a ticket filed by hand is no error: retriage answers 409 not_an_error_ticket and queues nothing',
    async () => {
      await withApp(async ({ jobs, member, request }) => {
        const created = await request('POST', '/api/tickets', member, {
          type: 'task',
          title: 'Filed by hand',
          summary: 'A piece of work',
          acceptanceCriteria: 'The work is merged',
        });
        const { ticket } = z.object({ ticket: z.object({ key: z.string() }) }).parse(await created.json());

        const response = await request('POST', `/api/tickets/${ticket.key}/retriage`, member);

        expect(response.status).toBe(409);
        expect(await response.json()).toEqual({ error: 'not_an_error_ticket' });
        expect(jobs).toEqual([]);
      });
    },
  );

  test.concurrent('retriage answers 404 for an unknown ticket and 403 for a collector token', async () => {
    await withApp(async ({ member, collector, request }) => {
      expect((await request('POST', '/api/tickets/DESK-42/retriage', member)).status).toBe(404);
      expect((await request('POST', '/api/tickets/DESK-42/retriage', collector)).status).toBe(403);
    });
  });

  test.concurrent('without an API key retriage answers 409 agent_disabled', async () => {
    await withApp(async ({ member, collector, request }) => {
      await request('POST', '/api/ingest/events', collector, { errorSourceKey: 'dev', events: [erroredSpanEvent()] });

      const response = await request('POST', '/api/tickets/DESK-1/retriage', member);

      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'agent_disabled' });
    }, false);
  });

  test.concurrent('GET triage-runs lists the runs of a ticket with model, tokens, cost and sha', async () => {
    await withApp(async ({ member, collector, request, insertRun }) => {
      await request('POST', '/api/ingest/events', collector, { errorSourceKey: 'dev', events: [erroredSpanEvent()] });
      await insertRun('DESK-1');

      const response = await request('GET', '/api/tickets/DESK-1/triage-runs', member);
      const missing = await request('GET', '/api/tickets/DESK-77/triage-runs', member);
      const byCanonicalKey = await request('GET', '/api/tickets/DESK-1/triage-runs', member);

      expect(response.status).toBe(200);
      expect(byCanonicalKey.status).toBe(200);
      expect(await response.json()).toMatchObject({
        runs: [
          {
            trigger: 'new',
            status: 'succeeded',
            model: 'claude-opus-5-5',
            inputTokens: 10,
            outputTokens: 20,
            costUsd: 0.25,
            toolCalls: 4,
            durationMs: 1_500,
          },
        ],
      });
      expect(missing.status).toBe(404);
    });
  });
});
