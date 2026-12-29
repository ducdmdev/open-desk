import Anthropic from '@anthropic-ai/sdk';
import { DEFAULT_AGENT_LIMITS } from '@desk/agent/request.ts';
import { runTriage } from '@desk/agent/run.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { triageRuns } from '@desk/database/schemas/triage-runs.ts';
import { ingestEvents } from '@desk/domain/ingest.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { setAgentSettings } from '@tests/fixtures/agent.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { createTestDatabase, insertErrorSource, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const API_KEY = process.env.ANTHROPIC_API_KEY ?? '';
const MODEL = 'claude-opus-5-5';
const LIVE_CAP_USD = 1;

describe('triage agent against the real Messages API', () => {
  test.runIf(API_KEY !== '')(
    'one run fills the ticket template from the error data and records its usage',
    async () => {
      const database = await createTestDatabase('seeded');
      const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
      try {
        const auth = await resolveAuthDeps(scope);
        const events = createTicketEvents({ onListenerError: () => undefined });
        const redact = await scope.resolve(redactUtility);
        await insertErrorSource(auth, 'dev');
        const ingested = await ingestEvents(
          { ...auth, events, redact, fingerprint: await scope.resolve(fingerprintUtility), access: SYSTEM_ACCESS },
          { errorSourceKey: 'dev', events: [erroredSpanEvent()] },
        );
        if (ingested.status !== 'ok') throw new Error(`ingest returned ${ingested.status}`);
        const [job] = ingested.needsTriage;
        if (job === undefined) throw new Error('no triage request');
        await setAgentSettings(auth, { model: MODEL, dailyUsdCap: LIVE_CAP_USD });

        const outcome = await runTriage(
          {
            ...auth,
            events,
            redact,
            transport: new Anthropic({ apiKey: API_KEY, authToken: null }),
            limits: { ...DEFAULT_AGENT_LIMITS, effort: 'medium' },
            log: { info: console.log, warn: console.warn, error: console.error },
          },
          job,
        );

        const [run] = await auth.db.select().from(triageRuns);
        console.log('live triage run', JSON.stringify(run));
        expect(outcome).toMatchObject({ status: 'succeeded' });
        expect(run?.costUsd).toBeLessThanOrEqual(LIVE_CAP_USD);
        const [ticket] = await auth.db.select().from(tickets).where(eq(tickets.key, job.ticketKey));
        expect(ticket).toMatchObject({ component: null });
        expect(ticket?.suspectedRootCause ?? '').not.toBe('');
      } finally {
        await scope.dispose();
        await database.dispose();
      }
    },
    600_000,
  );
});
