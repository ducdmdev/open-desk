import { logRunOutcome, setupTriageAgent, type TriageAgentServiceDeps } from '@desk/agent/service.ts';
import { triageRuns } from '@desk/database/schemas/triage-runs.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { DISABLED_TRIAGE_QUEUE } from '@desk/domain/triage-queue.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createFakeMessagesApi } from '@tests/agent/fake-messages-api.ts';
import { type LoggedLine, recordingLog } from '@tests/fixtures/log.ts';
import { createTestDatabase, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';

async function withDeps(run: (deps: TriageAgentServiceDeps, logs: LoggedLine[]) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('migrated');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const recorded = recordingLog();
    await run(
      {
        db: auth.db,
        clock: auth.clock,
        ids: auth.ids,
        events: createTicketEvents({ onListenerError: () => undefined }),
        redact: await scope.resolve(redactUtility),
        log: recorded.log,
      },
      recorded.lines,
    );
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

describe('triage agent setup', () => {
  test.concurrent('without an API key the agent is disabled, logged once, and its queue accepts nothing', async () => {
    await withDeps(async (deps, logs) => {
      const setup = setupTriageAgent({ transport: null, deps });

      expect(setup).toMatchObject({ status: 'no_api_key' });
      expect(setup.queue).toBe(DISABLED_TRIAGE_QUEUE);
      expect(logs).toEqual([
        {
          level: 'info',
          msg: 'AI agent disabled',
          attributes: { reason: 'no_api_key', detail: 'ANTHROPIC_API_KEY is not set' },
        },
      ]);
    });
  });

  test.concurrent('with a key the queue runs triage jobs', async () => {
    await withDeps(async (deps, logs) => {
      const api = createFakeMessagesApi([]);
      const setup = setupTriageAgent({ transport: api.client, deps });

      expect(setup.status).toBe('enabled');
      expect(setup.queue.enabled).toBe(true);

      expect(setup.queue.enqueue([{ ticketKey: 'DESK-404', fingerprintId: null, trigger: 'manual' }])).toBe(1);
      await setup.queue.drain();

      expect(logs).toEqual([
        { level: 'info', msg: 'AI agent enabled', attributes: {} },
        {
          level: 'info',
          msg: 'AI agent run finished',
          attributes: { ticketKey: 'DESK-404', status: 'ticket_not_found' },
        },
      ]);
      expect(api.requests).toEqual([]);
      expect(await deps.db.select().from(triageRuns)).toEqual([]);
    });
  });
});

describe('triage agent run log lines', () => {
  test.concurrent(
    'a run the daily cap stops between turns logs a warn line, so the desk files no incident about itself',
    () => {
      const recorded = recordingLog();

      logRunOutcome(recorded.log, 'DESK-1', { status: 'failed', runId: 'r1', error: 'budget_exhausted' });

      expect(recorded.lines).toEqual([
        {
          level: 'warn',
          msg: 'AI agent run stopped: daily cap reached',
          attributes: { ticketKey: 'DESK-1', status: 'failed', code: 'budget_exhausted' },
        },
      ]);
    },
  );

  test.concurrent(
    'every other failed run stays an error naming agent.run; a run skipped at the cap stays a warn',
    () => {
      const recorded = recordingLog();

      logRunOutcome(recorded.log, 'DESK-1', { status: 'failed', runId: 'r1', error: 'invalid_output' });
      logRunOutcome(recorded.log, 'DESK-2', { status: 'skipped_budget', runId: 'r2', error: 'daily_cap' });

      expect(recorded.lines).toEqual([
        {
          level: 'error',
          msg: 'AI agent run failed',
          attributes: { ticketKey: 'DESK-1', status: 'failed', code: 'invalid_output', 'error.source': 'agent.run' },
        },
        {
          level: 'warn',
          msg: 'AI agent run skipped',
          attributes: { ticketKey: 'DESK-2', status: 'skipped_budget', code: 'daily_cap' },
        },
      ]);
    },
  );
});
