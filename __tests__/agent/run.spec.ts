import { reserveTurn, startRun } from '@desk/agent/budget.ts';
import { applyDuplicateVerdict } from '@desk/agent/duplicate-verdict.ts';
import { DEFAULT_AGENT_LIMITS, TASK_BUDGET_BETA, type TriageAgentLimits } from '@desk/agent/request.ts';
import { AGENT_ACTOR, runTriage, type TriageAgentDeps } from '@desk/agent/run.ts';
import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { issuePublications } from '@desk/database/schemas/issue-publications.ts';
import { projects } from '@desk/database/schemas/projects.ts';
import { ticketComments } from '@desk/database/schemas/ticket-comments.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { triageRuns } from '@desk/database/schemas/triage-runs.ts';
import { users } from '@desk/database/schemas/users.ts';
import { attachTicket, detachTicket } from '@desk/domain/canonical-tickets.ts';
import { ingestEvents } from '@desk/domain/ingest.ts';
import { upsertLesson } from '@desk/domain/lessons.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import {
  createTicketEvents,
  type DbExecutor,
  GITHUB_MIRROR_ACTOR,
  SYSTEM_JOB_ACTOR,
  type TicketActor,
} from '@desk/domain/ticket-context.ts';
import { createTicket, getTicket, moveTicket, type TicketFieldsPatch, updateFields } from '@desk/domain/tickets.ts';
import { anthropicTransport } from '@desk/resources/anthropic-transport.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { type PrivacyProfile, redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import {
  createFakeMessagesApi,
  type FakeMessagesApi,
  type ScriptedTurn,
  text,
  toolTurn,
  toolUse,
} from '@tests/agent/fake-messages-api.ts';
import { AGENT_TEST_MODEL, setAgentSettings } from '@tests/fixtures/agent.ts';
import { type ErrorEventFixture, erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { hold, LOCK_WAIT, waitingLocks } from '@tests/fixtures/lock-hold.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { corpusHits, phiAgentOutput, phiMessageEvent } from '@tests/fixtures/phi-corpus.ts';
import { insertProjects } from '@tests/fixtures/projects.ts';
import { clockAt, createTestDatabase, insertErrorSource, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';

const FLOW_FILE = 'apps/backend/flows/realtime-get.ts';
const MODEL = AGENT_TEST_MODEL;

type Harness = {
  deps: TriageAgentDeps;
  api: FakeMessagesApi;
  ticketKey: string;
  fingerprintId: string;
  auth: Awaited<ReturnType<typeof resolveAuthDeps>>;
};

type HarnessOptions = {
  cap?: number;
  limits?: Partial<TriageAgentLimits>;
  events?: ErrorEventFixture[];
  privacy?: PrivacyProfile;
  areaCandidates?: string[];
};

async function withAgent(
  script: ScriptedTurn[],
  run: (harness: Harness) => Promise<void>,
  options: HarnessOptions = {},
): Promise<void> {
  const database = await createTestDatabase('seeded', options.privacy ?? 'healthcare-de');
  const api = createFakeMessagesApi(script);
  const scope = createScope({
    presets: [preset(deskDatabaseUrl, database.url), preset(anthropicTransport, api.client)],
  });
  try {
    const auth = await resolveAuthDeps(scope);
    const events = createTicketEvents({ onListenerError: () => undefined });
    const redact = await scope.resolve(redactUtility);
    await insertErrorSource(auth, 'dev');
    const ingested = await ingestEvents(
      {
        db: auth.db,
        clock: auth.clock,
        ids: auth.ids,
        sourceKinds: auth.sourceKinds,
        events,
        redact,
        fingerprint: await scope.resolve(fingerprintUtility),
        access: SYSTEM_ACCESS,
      },
      { errorSourceKey: 'dev', events: options.events ?? [erroredSpanEvent()] },
    );
    if (ingested.status !== 'ok') throw new Error(`ingest returned ${ingested.status}`);
    const [triage] = ingested.needsTriage;
    if (triage === undefined) throw new Error('ingest asked for no triage run');
    const transport = await scope.resolve(anthropicTransport);
    if (transport === null) throw new Error('preset transport missing');
    const deps: TriageAgentDeps = {
      db: auth.db,
      clock: auth.clock,
      ids: auth.ids,
      events,
      redact,
      transport,
      limits: { ...DEFAULT_AGENT_LIMITS, ...options.limits },
      log: silentLog,
    };
    await setAgentSettings(auth, { dailyUsdCap: options.cap ?? 5 });
    if (options.areaCandidates !== undefined) {
      await auth.db.update(projects).set({ areaLabels: options.areaCandidates });
    }
    await run({ deps, api, ticketKey: triage.ticketKey, fingerprintId: triage.fingerprintId, auth });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

function validOutput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: 'flow.realtime-get: realtime read fails when the KV bucket is missing',
    summary: 'Opening the realtime view fails for every user. The flow returns REALTIME-GET_READ_FAILED.',
    suspectedRootCause: 'The realtime read probably fails because the storage bucket it needs is missing.',
    severity: 'S2',
    severityReason: 'The feature is broken for all users.',
    reproduction: '1. Open the realtime view.\n2. Observe the error toast.',
    expectedResult: 'Opening the realtime view shows the data instead of an error.',
    confidence: 'medium',
    confidenceReason: 'Only one trace was available.',
    ...overrides,
  };
}

const LOOKUPS: ScriptedTurn[] = [
  toolTurn([toolUse('related_tickets', { query: 'REALTIME-GET_READ_FAILED' })], {
    input: 3_000,
    output: 400,
    cacheWrite: 2_000,
  }),
  toolTurn([toolUse('related_tickets', { query: 'flow.realtime-get' })], {
    input: 500,
    output: 300,
    cacheRead: 5_000,
  }),
];

const LEGACY_ANALYSIS = {
  suspectedRootCause: 'The flow at apps/backend/flows/realtime-get.ts:12 maps a missing bucket to a read failure.',
  component: 'c3-201 backend flows',
};

const submitTurn = (output: Record<string, unknown>): ScriptedTurn =>
  toolTurn([toolUse('submit_triage', output)], { input: 200, output: 900, cacheRead: 6_000 });

async function ticketRow(deps: TriageAgentDeps, key: string) {
  const [row] = await deps.db.select().from(tickets).where(eq(tickets.key, key));
  if (row === undefined) throw new Error(`no ticket ${key}`);
  return row;
}

async function onlyRun(deps: TriageAgentDeps) {
  const rows = await deps.db.select().from(triageRuns);
  expect(rows).toHaveLength(1);
  const [row] = rows;
  if (row === undefined) throw new Error('no run');
  return row;
}

async function seedSpend(deps: TriageAgentDeps, ticketKey: string, costUsd: number, startedAt: Date): Promise<void> {
  const ticket = await ticketRow(deps, ticketKey);
  await deps.db.insert(triageRuns).values({
    id: deps.ids.generate(),
    ticketId: ticket.id,
    projectId: ticket.projectId,
    trigger: 'manual',
    model: MODEL,
    status: 'succeeded',
    costUsd,
    startedAt,
    createdAt: startedAt,
    createdBy: 'test',
  });
}

describe('runTriage', () => {
  test.concurrent(
    'a run works from the error data, fills the ticket template through the domain, clears the code fields and records cost',
    async () => {
      await withAgent([...LOOKUPS, submitTurn(validOutput())], async ({ deps, api, ticketKey, fingerprintId }) => {
        const legacy = await updateFields(
          { db: deps.db, clock: deps.clock, ids: deps.ids, events: deps.events, access: SYSTEM_ACCESS },
          {
            key: ticketKey,
            actor: SYSTEM_JOB_ACTOR,
            patch: {
              ...LEGACY_ANALYSIS,
              triageModel: 'claude-opus-4-1',
            },
          },
        );
        expect(legacy.status).toBe('updated');
        const before = await ticketRow(deps, ticketKey);

        const outcome = await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

        expect(outcome).toMatchObject({ status: 'succeeded', error: null });
        const after = await ticketRow(deps, ticketKey);
        expect(after).toMatchObject({
          statusId: before.statusId,
          title: 'flow.realtime-get: realtime read fails when the KV bucket is missing',
          severity: 'S2',
          component: null,
          confidence: 'medium',
          triageModel: MODEL,
          evidence: before.evidence,
        });
        expect(after.suspectedRootCause).toBe(
          'The realtime read probably fails because the storage bucket it needs is missing.',
        );
        expect(after.expectedResult).toBe('Opening the realtime view shows the data instead of an error.');
        expect(after.suggestedFix).toBeNull();
        const comments = await deps.db.select().from(ticketComments).where(eq(ticketComments.ticketId, after.id));
        const agentComment = comments.find((comment) => comment.authorKind === 'agent');
        expect(agentComment?.body).toContain('$0.059000');
        expect(agentComment?.body).toContain('The feature is broken for all users.');
        expect(agentComment?.body).not.toContain('citation');
        const run = await onlyRun(deps);
        expect(run).toMatchObject({
          status: 'succeeded',
          trigger: 'new',
          fingerprintId,
          model: MODEL,
          inputTokens: 3_700,
          outputTokens: 1_600,
          cacheReadTokens: 11_000,
          cacheWriteTokens: 2_000,
          costUsd: 0.059,
          toolCalls: 2,
          error: null,
        });
        expect(run.output).not.toHaveProperty('citations');
        expect(run.output).not.toHaveProperty('component');
        expect(run.output).not.toHaveProperty('droppedCitations');
        expect(run.durationMs).toBeGreaterThanOrEqual(0);
        expect(api.requests).toHaveLength(3);
        expect(api.remaining()).toBe(0);
      });
    },
  );

  test.concurrent('a failed run keeps the earlier successful analysis, component included', async () => {
    await withAgent([{ kind: 'http_error', status: 500 }], async ({ deps, ticketKey, fingerprintId }) => {
      await updateFields(
        { db: deps.db, clock: deps.clock, ids: deps.ids, events: deps.events, access: SYSTEM_ACCESS },
        {
          key: ticketKey,
          actor: SYSTEM_JOB_ACTOR,
          patch: {
            ...LEGACY_ANALYSIS,
          },
        },
      );
      const before = await ticketRow(deps, ticketKey);

      const outcome = await runTriage(deps, { ticketKey, fingerprintId, trigger: 'manual' });

      expect(outcome).toMatchObject({ status: 'failed', error: 'api_error_500' });
      const after = await ticketRow(deps, ticketKey);
      expect(after).toMatchObject({
        suspectedRootCause: before.suspectedRootCause,
        component: 'c3-201 backend flows',
      });
    });
  });

  test.concurrent(
    'the request follows the Tool Runner contract: streaming, two cached system blocks, effort and task budget, no forced tool',
    async () => {
      await withAgent([...LOOKUPS, submitTurn(validOutput())], async ({ deps, api, ticketKey, fingerprintId }) => {
        await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

        const [first, second] = api.requests;
        expect(first).toMatchObject({
          model: MODEL,
          stream: true,
          max_tokens: DEFAULT_AGENT_LIMITS.maxTokens,
          cache_control: { type: 'ephemeral' },
          system: [
            { type: 'text', cache_control: { type: 'ephemeral' } },
            { type: 'text', cache_control: { type: 'ephemeral' } },
          ],
          output_config: {
            effort: DEFAULT_AGENT_LIMITS.effort,
            task_budget: { type: 'tokens', total: DEFAULT_AGENT_LIMITS.taskBudgetTokens },
          },
        });
        expect(first).not.toHaveProperty('tool_choice');
        expect(first).not.toHaveProperty('thread');
        expect(first?.tools).toMatchObject(
          ['related_tickets', 'submit_triage'].map((name) => ({
            name,
            eager_input_streaming: true,
          })),
        );
        expect(first?.tools).toHaveLength(2);
        expect(api.headers[0]?.get('anthropic-beta')).toContain(TASK_BUDGET_BETA);
        expect(JSON.stringify(second?.messages)).toContain('No other tickets match.');
        expect(JSON.stringify(first?.system)).toBe(JSON.stringify(second?.system));
      });
    },
  );

  test.concurrent(
    'a lesson for the same error code lands in the user message, never in the cached system blocks',
    async () => {
      await withAgent(
        [submitTurn(validOutput()), submitTurn(validOutput())],
        async ({ deps, api, ticketKey, fingerprintId }) => {
          await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });
          const earlier = await createTicket(
            { ...deps, events: createTicketEvents({ onListenerError: () => undefined }), access: SYSTEM_ACCESS },
            { source: 'desk', fields: { title: 'Closed with a fix' }, actor: SYSTEM_JOB_ACTOR },
          );
          if (earlier.status !== 'created') throw new Error(`createTicket: ${earlier.status}`);
          await upsertLesson(
            { ...deps, access: SYSTEM_ACCESS },
            {
              ticketId: earlier.ticket.id,
              closedAt: deps.clock.nowDate(),
              triageRunId: null,
              prediction: {
                fingerprintRef: 'ed-aaaaaaaaaaaaaaaa',
                service: 'shop-backend',
                operation: null,
                errorCode: 'REALTIME-GET_READ_FAILED',
                exceptionType: null,
                component: null,
                framePaths: ['apps/frontend/pages/realtime.tsx'],
                predictedArea: 'frontend',
                predictedSeverity: 'S3',
                predictedConfidence: 'low',
              },
              fix: { prNumber: 42, prTitle: 'create the bucket on start', mergedSha: null, paths: [FLOW_FILE] },
            },
          );
          await runTriage(deps, { ticketKey, fingerprintId, trigger: 'manual' });

          const [first, second] = api.requests;
          expect(JSON.stringify(first?.system)).toBe(JSON.stringify(second?.system));
          for (const fromLesson of ['create the bucket on start', 'the stack misled here', 'predictedSeverity']) {
            expect(JSON.stringify(second?.system)).not.toContain(fromLesson);
          }
          expect(JSON.stringify(first?.messages)).not.toContain('lessons_data');
          const [firstMessage] = z.array(z.object({ role: z.string() }).loose()).parse(second?.messages);
          expect(firstMessage?.role).toBe('user');
          const userMessage = JSON.stringify(firstMessage);
          expect(userMessage).toContain('<lessons_data>');
          expect(userMessage).toContain(`the stack misled here: the actual fix touched ${FLOW_FILE}`);
          expect(userMessage).toContain('create the bucket on start');
        },
      );
    },
  );

  test.concurrent('the prompt carries no log text at all, not even a redacted message from a stored row', async () => {
    await withAgent([submitTurn(validOutput())], async ({ deps, api, ticketKey, fingerprintId }) => {
      await deps.db
        .update(errorEvents)
        .set({ messageRedacted: 'lookup failed for patient=Erika Mustermann mail erika@web.de' })
        .where(eq(errorEvents.fingerprintId, fingerprintId));

      await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

      const sent = JSON.stringify(api.requests);
      expect(sent).not.toContain('erika@web.de');
      expect(sent).not.toContain('Mustermann');
      expect(sent).not.toContain('lookup failed for');
      expect(sent).not.toContain('KV read failed');
    });
  });

  test.concurrent(
    'PHI corpus: no request body sent to the Messages API carries a corpus token, including related_tickets results',
    async () => {
      await withAgent(
        [
          toolTurn([toolUse('related_tickets', { query: 'BILLING-SUBMIT_FAILED' })]),
          submitTurn(validOutput({ ...phiAgentOutput(), severity: 'S2', confidence: 'low' })),
        ],
        async ({ deps, api, ticketKey, fingerprintId }) => {
          await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

          expect(api.requests).toHaveLength(2);
          const sent = JSON.stringify(api.requests);
          expect(corpusHits(sent)).toEqual([]);
          expect(sent).not.toMatch(/\\?"(message|excerpt|exceptionMessage|traceId|messageTemplate)\\?":/);
          expect(sent).toContain('flow.billing-submit');
          expect(sent).toContain('shop-backend: BILLING-SUBMIT_FAILED in flow.billing-other');
        },
        {
          events: [
            phiMessageEvent(1),
            phiMessageEvent(2, { operation: 'flow.billing-other', naturalKey: 'phi-other' }),
          ],
        },
      );
    },
  );

  test.concurrent(
    'the system blocks are byte-identical across two runs with different facts (prompt cache)',
    async () => {
      await withAgent(
        [submitTurn(validOutput()), submitTurn(validOutput())],
        async ({ deps, api }) => {
          const keys = (await deps.db.select({ key: tickets.key }).from(tickets)).map((row) => row.key).sort();
          expect(keys).toHaveLength(2);
          for (const key of keys) await runTriage(deps, { ticketKey: key, fingerprintId: null, trigger: 'new' });

          const [first, second] = api.requests;
          expect(JSON.stringify(first?.system)).toBe(JSON.stringify(second?.system));
          expect(JSON.stringify(first?.tools)).toBe(JSON.stringify(second?.tools));
          expect(JSON.stringify(first?.messages)).not.toBe(JSON.stringify(second?.messages));
        },
        {
          events: [erroredSpanEvent(), erroredSpanEvent({ naturalKey: 'n2', operation: 'flow.other-get' })],
          areaCandidates: ['backend'],
        },
      );
    },
  );

  test.concurrent('an area label the model picks is kept only when it is one of the live candidates', async () => {
    await withAgent(
      [submitTurn(validOutput({ areaLabel: 'frontend' })), submitTurn(validOutput({ areaLabel: 'made-up' }))],
      async ({ deps, ticketKey, fingerprintId }) => {
        await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });
        expect((await ticketRow(deps, ticketKey)).labels).toEqual(['frontend']);
        await runTriage(deps, { ticketKey, fingerprintId: null, trigger: 'manual' });
        expect((await ticketRow(deps, ticketKey)).labels).toEqual(['frontend']);
      },
      { areaCandidates: ['backend', 'frontend'] },
    );
  });

  test.concurrent(
    'the labels a run sets are announced to the tracking listeners only after the run committed',
    async () => {
      await withAgent(
        [submitTurn(validOutput({ areaLabel: 'backend' }))],
        async ({ deps, ticketKey, fingerprintId }) => {
          const seen: { ticketKey: string; storedLabels: string[] }[] = [];
          deps.events.onTrackingInputsChanged(async (event) => {
            seen.push({ ticketKey: event.ticketKey, storedLabels: (await ticketRow(deps, event.ticketKey)).labels });
          });

          const outcome = await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

          expect(outcome).toMatchObject({ status: 'succeeded' });
          expect(seen).toEqual([{ ticketKey, storedLabels: ['backend'] }]);
        },
        { areaCandidates: ['backend'] },
      );
    },
  );

  test.concurrent('a succeeded run schedules and wakes nothing for GitHub', async () => {
    await withAgent([submitTurn(validOutput())], async ({ deps, ticketKey, fingerprintId }) => {
      const outcome = await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

      expect(outcome).toMatchObject({ status: 'succeeded' });
      expect(await deps.db.select().from(issuePublications)).toEqual([]);
    });
  });

  test.concurrent(
    'over the daily cap the run is recorded as skipped_budget before any API call; earlier days do not count',
    async () => {
      await withAgent(
        [submitTurn(validOutput())],
        async ({ deps, api, ticketKey, fingerprintId }) => {
          const now = deps.clock.nowDate();
          await seedSpend(deps, ticketKey, 100, new Date(now.getTime() - 26 * 3_600_000));
          await seedSpend(deps, ticketKey, 4.9, now);
          const before = await ticketRow(deps, ticketKey);

          const outcome = await runTriage(deps, { ticketKey, fingerprintId, trigger: 'regression' });

          expect(outcome).toMatchObject({ status: 'skipped_budget' });
          expect(api.requests).toHaveLength(0);
          const after = await ticketRow(deps, ticketKey);
          expect(after.summary).toBe(before.summary);
          const runs = await deps.db.select().from(triageRuns).where(eq(triageRuns.status, 'skipped_budget'));
          expect(runs).toMatchObject([{ trigger: 'regression', costUsd: 0, toolCalls: 0 }]);
        },
        { cap: 5 },
      );
    },
  );

  test.concurrent(
    'a run stops between turns when the next turn could cross the cap, and leaves the ticket alone',
    async () => {
      await withAgent(
        [
          toolTurn([toolUse('related_tickets', { query: 'realtime' })], { input: 100_000, output: 2_000 }),
          submitTurn(validOutput()),
        ],
        async ({ deps, api, ticketKey, fingerprintId }) => {
          const before = await ticketRow(deps, ticketKey);

          const outcome = await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

          expect(outcome).toMatchObject({ status: 'failed', error: 'budget_exhausted' });
          expect(api.requests).toHaveLength(1);
          expect((await ticketRow(deps, ticketKey)).summary).toBe(before.summary);
          expect(await onlyRun(deps)).toMatchObject({ status: 'failed', costUsd: 0.44, error: 'budget_exhausted' });
        },
        { cap: 1 },
      );
    },
  );

  test.concurrent('two runs racing for the last part of the cap: exactly one gets the reservation', async () => {
    await withAgent(
      [],
      async ({ deps, ticketKey }) => {
        const ticket = await ticketRow(deps, ticketKey);
        const start = (runId: string) =>
          startRun(deps, {
            runId,
            ticketId: ticket.id,
            projectId: ticket.projectId,
            fingerprintId: null,
            trigger: 'manual',
            model: MODEL,
            reserveUsd: 0.6,
          });

        const results = await Promise.all([start(deps.ids.generate()), start(deps.ids.generate())]);

        expect([...results].sort()).toEqual(['daily_cap', 'started']);
      },
      { cap: 1 },
    );
  });

  test.concurrent.for(['first', 'next'] as const)(
    'two runs that ask at once for the last of the limit, before their %s request: the second waits for the first',
    async (which, { expect }) => {
      await withAgent(
        [],
        async ({ deps, ticketKey }) => {
          const ticket = await ticketRow(deps, ticketKey);
          const runOf = (runId: string) => ({
            runId,
            ticketId: ticket.id,
            projectId: ticket.projectId,
            fingerprintId: null,
            trigger: 'manual' as const,
            model: MODEL,
          });
          const runs = [deps.ids.generate(), deps.ids.generate()];
          if (which === 'next') {
            for (const runId of runs) await startRun(deps, { ...runOf(runId), reserveUsd: 0.1 });
          }
          const ask = async (runId: string): Promise<boolean> =>
            which === 'first'
              ? (await startRun(deps, { ...runOf(runId), reserveUsd: 0.6 })) === 'started'
              : reserveTurn(deps, { runId, projectId: ticket.projectId, actualUsd: 0.1, reserveUsd: 0.5 });
          const writesHeld = hold(deps.db, async (tx) => {
            await tx.execute(sql`LOCK TABLE triage_runs IN EXCLUSIVE MODE`);
          });
          await writesHeld.ready;
          const asked = Promise.all(runs.map(ask));
          try {
            await expect.poll(() => waitingLocks(deps.db), LOCK_WAIT).toBe(2);
          } finally {
            writesHeld.release();
          }
          await writesHeld.done;

          expect((await asked).sort()).toEqual([false, true]);
        },
        { cap: 1 },
      );
    },
  );

  test.concurrent(
    'output that fails the template schema twice fails the run and leaves the ticket untouched',
    async () => {
      const invalid = validOutput({ severity: 'S9', confidence: 'certain' });
      await withAgent([submitTurn(invalid), submitTurn(invalid)], async ({ deps, api, ticketKey, fingerprintId }) => {
        const before = await ticketRow(deps, ticketKey);

        const outcome = await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

        expect(outcome).toMatchObject({ status: 'failed', error: 'invalid_output' });
        const after = await ticketRow(deps, ticketKey);
        expect(after).toMatchObject({ summary: before.summary, severity: before.severity });
        expect(JSON.stringify(api.requests[1]?.messages)).toContain('"is_error":true');
        expect(await onlyRun(deps)).toMatchObject({ status: 'failed', error: 'invalid_output' });
      });
    },
  );

  test.concurrent(
    'a model that stops without submitting, or refuses, fails the run without touching the ticket',
    async () => {
      await withAgent(
        [
          {
            kind: 'message',
            content: [text('I could not find it.')],
            stopReason: 'end_turn',
            usage: { input: 10, output: 5 },
          },
        ],
        async ({ deps, ticketKey, fingerprintId }) => {
          expect(await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' })).toMatchObject({
            status: 'failed',
            error: 'no_submission',
          });
        },
      );
      await withAgent(
        [{ kind: 'message', content: [], stopReason: 'refusal', usage: { input: 10, output: 0 } }],
        async ({ deps, ticketKey, fingerprintId }) => {
          expect(await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' })).toMatchObject({
            status: 'failed',
            error: 'refusal',
          });
        },
      );
    },
  );

  test.concurrent('an API error fails the run with its status and records it', async () => {
    await withAgent([{ kind: 'http_error', status: 500 }], async ({ deps, ticketKey, fingerprintId }) => {
      const before = await ticketRow(deps, ticketKey);

      const outcome = await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

      expect(outcome).toMatchObject({ status: 'failed', error: 'api_error_500' });
      expect((await ticketRow(deps, ticketKey)).summary).toBe(before.summary);
      expect(await onlyRun(deps)).toMatchObject({ status: 'failed', error: 'api_error_500', costUsd: 0 });
    });
  });

  test.concurrent('a stream that breaks after billing started keeps the turn reservation on the books', async () => {
    await withAgent(
      [{ kind: 'broken_stream', usage: { input: 9_000, output: 0 } }],
      async ({ deps, ticketKey, fingerprintId }) => {
        const outcome = await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

        expect(outcome).toMatchObject({ status: 'failed' });
        const run = await onlyRun(deps);
        expect(run).toMatchObject({ status: 'failed', inputTokens: 9_000 });
        expect(run.costUsd).toBeGreaterThanOrEqual((DEFAULT_AGENT_LIMITS.maxTokens * 20) / 1_000_000);
      },
    );
  });

  test.concurrent('a paused turn is a continuation too: the budget is checked before the API resumes it', async () => {
    await withAgent(
      [
        {
          kind: 'message',
          content: [text('Working.')],
          stopReason: 'pause_turn',
          usage: { input: 100_000, output: 2_000 },
        },
        submitTurn(validOutput()),
      ],
      async ({ deps, api, ticketKey, fingerprintId }) => {
        const outcome = await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

        expect(outcome).toMatchObject({ status: 'failed', error: 'budget_exhausted' });
        expect(api.requests).toHaveLength(1);
      },
      { cap: 1 },
    );
  });

  test.concurrent(
    'a run still in flight across UTC midnight keeps its reservation; a crashed run older than an hour does not',
    async () => {
      await withAgent(
        [submitTurn(validOutput())],
        async ({ deps, api, ticketKey, fingerprintId }) => {
          const midnight = { ...deps, clock: clockAt(deps.clock, deps.clock.parseIso('2026-11-14T00:10:00Z')) };
          const ticket = await ticketRow(deps, ticketKey);
          const running = (costUsd: number, startedAt: string) =>
            deps.db.insert(triageRuns).values({
              id: deps.ids.generate(),
              ticketId: ticket.id,
              projectId: ticket.projectId,
              trigger: 'new',
              model: MODEL,
              status: 'running',
              costUsd,
              startedAt: new Date(startedAt),
              createdAt: new Date(startedAt),
              createdBy: 'test',
            });
          await running(100, '2026-11-11T09:00:00Z');

          const first = await runTriage(midnight, { ticketKey, fingerprintId, trigger: 'new' });
          expect(first).toMatchObject({ status: 'succeeded' });

          await running(4.9, '2026-11-13T23:55:00Z');
          const second = await runTriage(midnight, { ticketKey, fingerprintId, trigger: 'regression' });
          expect(second).toMatchObject({ status: 'skipped_budget' });
          expect(api.requests).toHaveLength(1);
        },
        { cap: 5 },
      );
    },
  );

  test.concurrent(
    'stack frames and operations reach the model by their format alone, with no code checkout',
    async () => {
      const stacktrace = [
        'Error: x',
        `    at run (${FLOW_FILE}:12:3)`,
        '    at other (apps/backend/flows/in-no-repository.ts:4:1)',
        '    at odd (apps/backend/flows/record-12345678.ts:1:1)',
      ].join('\n');
      await withAgent(
        [submitTurn(validOutput())],
        async ({ deps, api, ticketKey, fingerprintId }) => {
          expect(await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' })).toMatchObject({
            status: 'succeeded',
          });

          const sent = JSON.stringify(api.requests[0]?.messages);
          expect(sent).toContain(`\\"path\\": \\"${FLOW_FILE}\\"`);
          expect(sent).toContain('apps/backend/flows/in-no-repository.ts');
          expect(sent).toContain('flow.realtime-get');
          expect(sent).not.toContain('record-12345678');
          const [comment] = await deps.db.select().from(ticketComments);
          expect(comment?.body).toContain(`AI agent run (model ${MODEL}).`);
        },
        { events: [erroredSpanEvent({ stacktrace })] },
      );
    },
  );

  test.concurrent('a failure while applying the output fails the run row and leaves the ticket alone', async () => {
    await withAgent([submitTurn(validOutput())], async ({ deps, ticketKey, fingerprintId }) => {
      const before = await ticketRow(deps, ticketKey);
      const broken: TriageAgentDeps = {
        ...deps,
        redact: {
          ...deps.redact,
          forProfile: (profile) => ({
            ...deps.redact.forProfile(profile),
            redactText: (value) => {
              if (value === validOutput().suspectedRootCause) throw new Error('redaction exploded');
              return deps.redact.forProfile(profile).redactText(value);
            },
          }),
        },
      };

      const outcome = await runTriage(broken, { ticketKey, fingerprintId, trigger: 'new' });

      expect(outcome).toMatchObject({ status: 'failed', error: 'internal_error' });
      expect((await ticketRow(deps, ticketKey)).summary).toBe(before.summary);
      const run = await onlyRun(deps);
      expect(run).toMatchObject({ status: 'failed', error: 'internal_error' });
      expect(run.finishedAt).not.toBeNull();
    });
  });

  test.concurrent('a run that outlives its timeout is aborted and recorded as timed_out', async () => {
    await withAgent(
      [{ kind: 'hang' }],
      async ({ deps, ticketKey, fingerprintId }) => {
        const outcome = await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

        expect(outcome).toMatchObject({ status: 'timed_out', error: 'timeout' });
        expect(await onlyRun(deps)).toMatchObject({ status: 'timed_out', costUsd: 0 });
      },
      { limits: { timeoutMs: 50 } },
    );
  });

  test.concurrent('a model that keeps calling tools past the cap is stopped', async () => {
    const twoLookups = () =>
      toolTurn([toolUse('related_tickets', { query: 'realtime' }), toolUse('related_tickets', { query: 'billing' })], {
        input: 100,
        output: 50,
      });
    await withAgent(
      [twoLookups(), twoLookups(), submitTurn(validOutput())],
      async ({ deps, api, ticketKey, fingerprintId }) => {
        const outcome = await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

        expect(outcome).toMatchObject({ status: 'failed', error: 'tool_call_cap' });
        expect(api.requests).toHaveLength(2);
      },
      { limits: { maxToolCalls: 2, toolCallGrace: 1 } },
    );
  });

  test.concurrent('an unknown ticket is reported without a run row or an API call', async () => {
    await withAgent([], async ({ deps, api }) => {
      expect(await runTriage(deps, { ticketKey: 'DESK-999', fingerprintId: null, trigger: 'manual' })).toEqual({
        status: 'ticket_not_found',
      });
      expect(await deps.db.select().from(triageRuns)).toEqual([]);
      expect(api.requests).toHaveLength(0);
    });
  });

  test.concurrent('a manual retriage of a ticket keeps its status and replaces the earlier agent fields', async () => {
    await withAgent(
      [submitTurn(validOutput()), submitTurn(validOutput({ severity: 'S3', confidence: 'high' }))],
      async ({ deps, ticketKey, fingerprintId }) => {
        await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });
        const outcome = await runTriage(deps, { ticketKey, fingerprintId: null, trigger: 'manual' });

        expect(outcome).toMatchObject({ status: 'succeeded' });
        const detail = await getTicket({ ...deps, access: SYSTEM_ACCESS }, ticketKey);
        expect(detail).toMatchObject({ severity: 'S3', confidence: 'high', status: { key: 'backlog' } });
        expect(await deps.db.select().from(triageRuns)).toHaveLength(2);
      },
    );
  });
});

const TWO_TICKETS = [erroredSpanEvent(), erroredSpanEvent({ naturalKey: 'n2', operation: 'flow.other-get' })];
const THREE_TICKETS = [...TWO_TICKETS, erroredSpanEvent({ naturalKey: 'n3', operation: 'flow.third-get' })];
const LOOKUP_RELATED = toolTurn([toolUse('related_tickets', { query: 'shop-backend' })]);

async function idOf(deps: TriageAgentDeps, key: string): Promise<string> {
  return (await ticketRow(deps, key)).id;
}

async function canonicalKeyOf(deps: TriageAgentDeps, key: string): Promise<string | null> {
  const detail = await getTicket({ ...deps, access: SYSTEM_ACCESS }, key);
  if (detail === null) throw new Error(`no ticket ${key}`);
  return detail.canonicalKey;
}

async function mirrorTicket(deps: TriageAgentDeps, title: string): Promise<string> {
  const created = await createTicket(
    { ...deps, access: SYSTEM_ACCESS },
    {
      source: 'github',
      fields: { title },
      actor: GITHUB_MIRROR_ACTOR,
      github: {
        repo: 'acme/shop',
        issueNumber: 501,
        issueUrl: 'https://github.com/acme/shop/issues/501',
        labels: ['bug'],
        updatedAt: deps.clock.nowDate(),
      },
    },
  );
  if (created.status !== 'created') throw new Error(created.status);
  return created.ticket.key;
}

async function storedDuplicate(deps: TriageAgentDeps): Promise<unknown> {
  const run = await onlyRun(deps);
  return z.object({ duplicate: z.unknown() }).parse(run.output).duplicate;
}

describe('runTriage: the duplicate verdict', () => {
  test.concurrent.each([
    ['medium', 'DESK-2'],
    ['high', 'DESK-2'],
  ] as const)(
    'a %s-confidence verdict naming %s, a key related_tickets returned, attaches the ticket to it',
    async (confidence, duplicateOf) => {
      await withAgent(
        [LOOKUP_RELATED, submitTurn(validOutput({ duplicateOf, confidence }))],
        async ({ deps, ticketKey, fingerprintId }) => {
          expect(ticketKey).toBe('DESK-1');
          const outcome = await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

          expect(outcome).toMatchObject({ status: 'succeeded' });
          expect(await canonicalKeyOf(deps, 'DESK-1')).toBe('DESK-2');
          expect(await storedDuplicate(deps)).toEqual({ claimed: 'DESK-2', outcome: 'attached', attachedTo: 'DESK-2' });
          const history = await deps.db.select().from(ticketHistory).where(eq(ticketHistory.field, 'canonical_ticket'));
          expect(history).toHaveLength(1);
          expect(history[0]?.toValue).toEqual({ ticket: 'DESK-2', reason: 'agent_duplicate' });
          expect(history[0]?.actorKind).toBe('agent');
        },
        { events: TWO_TICKETS },
      );
    },
  );

  test.concurrent(
    'related_tickets leaves out a mirrored GitHub issue, so it cannot be named as a duplicate',
    async () => {
      await withAgent(
        [LOOKUP_RELATED, submitTurn(validOutput({ duplicateOf: 'DESK-3' }))],
        async ({ deps, ticketKey, fingerprintId }) => {
          expect(await mirrorTicket(deps, 'shop-backend: a person reported this')).toBe('DESK-3');

          await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

          expect(await canonicalKeyOf(deps, 'DESK-1')).toBeNull();
          expect(await storedDuplicate(deps)).toEqual({ claimed: 'DESK-3', outcome: 'not_returned', attachedTo: null });
        },
        { events: TWO_TICKETS },
      );
    },
  );

  test.concurrent(
    'related_tickets leaves out a ticket of another project, so it cannot be named as a duplicate',
    async () => {
      await withAgent(
        [LOOKUP_RELATED, submitTurn(validOutput({ duplicateOf: 'DESK-2' }))],
        async ({ deps, ticketKey, fingerprintId }) => {
          await insertProjects(deps, [{ key: 'KIOSK', name: 'kiosk', isDefault: false, repos: [] }]);
          const moved = await updateFields(
            { ...deps, access: SYSTEM_ACCESS },
            {
              key: 'DESK-2',
              patch: { project: 'KIOSK' },
              actor: SYSTEM_JOB_ACTOR,
            },
          );
          expect(moved.status).toBe('updated');

          await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

          expect(await canonicalKeyOf(deps, 'DESK-1')).toBeNull();
          expect(await storedDuplicate(deps)).toEqual({ claimed: 'DESK-2', outcome: 'not_returned', attachedTo: null });
        },
        { events: TWO_TICKETS },
      );
    },
  );

  test.concurrent(
    'a verdict that reaches a mirrored ticket, on either side, is refused with an outcome of its own',
    async () => {
      await withAgent(
        [],
        async ({ deps }) => {
          const mirrored = await mirrorTicket(deps, 'A person reported this');
          const verdict = async (ticketKey: string, claimed: string) =>
            applyDuplicateVerdict(
              { ...deps, access: SYSTEM_ACCESS },
              {
                ticketId: await idOf(deps, ticketKey),
                ticketKey,
                claimed,
                confidence: 'high',
                returnedKeys: new Set([claimed]),
                actor: AGENT_ACTOR,
              },
            );

          expect(await verdict('DESK-1', mirrored)).toEqual({
            claimed: mirrored,
            outcome: 'canonical_not_an_error_ticket',
            attachedTo: null,
          });
          expect(await verdict(mirrored, 'DESK-2')).toEqual({
            claimed: 'DESK-2',
            outcome: 'not_an_error_ticket',
            attachedTo: null,
          });
          expect(await canonicalKeyOf(deps, 'DESK-1')).toBeNull();
        },
        { events: TWO_TICKETS },
      );
    },
  );

  test.concurrent('a low-confidence verdict stays text', async () => {
    await withAgent(
      [LOOKUP_RELATED, submitTurn(validOutput({ duplicateOf: 'DESK-2', confidence: 'low' }))],
      async ({ deps, ticketKey, fingerprintId }) => {
        await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

        expect(await canonicalKeyOf(deps, 'DESK-1')).toBeNull();
        expect(await storedDuplicate(deps)).toEqual({ claimed: 'DESK-2', outcome: 'low_confidence', attachedTo: null });
        expect(await agentCommentOf(deps, ticketKey)).toContain('Not grouped with DESK-2. The confidence was low.');
      },
      { events: TWO_TICKETS },
    );
  });

  test.concurrent('no verdict leaves the ticket alone and stores no duplicate record', async () => {
    await withAgent(
      [LOOKUP_RELATED, submitTurn(validOutput({ duplicateOf: null }))],
      async ({ deps, ticketKey, fingerprintId }) => {
        await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });
        expect(await canonicalKeyOf(deps, 'DESK-1')).toBeNull();
        expect(await storedDuplicate(deps)).toBeNull();
      },
      { events: TWO_TICKETS },
    );
  });

  test.concurrent.each([
    ['an existing key related_tickets never returned in this run', 'DESK-2', 'DESK-2', false],
    ['a key that does not exist', 'DESK-999', 'DESK-999', true],
    ['text that is not a key', 'the ticket before this one', 'not_a_ticket_key', true],
  ])('%s is not acted on', async (_name, claimed, recorded, lookup) => {
    await withAgent(
      [...(lookup ? [LOOKUP_RELATED] : []), submitTurn(validOutput({ duplicateOf: claimed }))],
      async ({ deps, ticketKey, fingerprintId }) => {
        const outcome = await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

        expect(outcome).toMatchObject({ status: 'succeeded' });
        expect(await canonicalKeyOf(deps, 'DESK-1')).toBeNull();
        expect(await storedDuplicate(deps)).toEqual({ claimed: recorded, outcome: 'not_returned', attachedTo: null });
      },
      { events: TWO_TICKETS },
    );
  });

  test.concurrent('the ticket itself is refused even though the verdict names a key', async () => {
    await withAgent(
      [LOOKUP_RELATED, submitTurn(validOutput({ duplicateOf: 'DESK-1' }))],
      async ({ deps, ticketKey, fingerprintId }) => {
        await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });
        expect(await canonicalKeyOf(deps, 'DESK-1')).toBeNull();
        expect(await storedDuplicate(deps)).toEqual({ claimed: 'DESK-1', outcome: 'self', attachedTo: null });
      },
      { events: TWO_TICKETS },
    );
  });

  test.concurrent('a closed ticket is not a canonical target', async () => {
    await withAgent(
      [LOOKUP_RELATED, submitTurn(validOutput({ duplicateOf: 'DESK-2' }))],
      async ({ deps, ticketKey, fingerprintId }) => {
        const moved = await moveTicket(
          { db: deps.db, clock: deps.clock, ids: deps.ids, events: deps.events, access: SYSTEM_ACCESS },
          { key: 'DESK-2', to: 'closed', force: true, comment: null, actor: SYSTEM_JOB_ACTOR },
        );
        expect(moved.status).toBe('moved');
        await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

        expect(await canonicalKeyOf(deps, 'DESK-1')).toBeNull();
        expect(await storedDuplicate(deps)).toEqual({
          claimed: 'DESK-2',
          outcome: 'canonical_closed',
          attachedTo: null,
        });
      },
      { events: TWO_TICKETS },
    );
  });

  test.concurrent('a ticket whose fix merged and is rolling out is still a canonical target', async () => {
    await withAgent(
      [LOOKUP_RELATED, submitTurn(validOutput({ duplicateOf: 'DESK-2' }))],
      async ({ deps, ticketKey, fingerprintId }) => {
        const moved = await moveTicket(
          { db: deps.db, clock: deps.clock, ids: deps.ids, events: deps.events, access: SYSTEM_ACCESS },
          { key: 'DESK-2', to: 'fix-merged', force: true, comment: null, actor: SYSTEM_JOB_ACTOR },
        );
        expect(moved.status).toBe('moved');
        await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

        expect(await canonicalKeyOf(deps, 'DESK-1')).toBe('DESK-2');
        expect(await storedDuplicate(deps)).toEqual({
          claimed: 'DESK-2',
          outcome: 'attached',
          attachedTo: 'DESK-2',
        });
      },
      { events: TWO_TICKETS },
    );
  });

  test.concurrent('a cycle (the named ticket is already attached to this one) is refused', async () => {
    await withAgent(
      [LOOKUP_RELATED, submitTurn(validOutput({ duplicateOf: 'DESK-2' }))],
      async ({ deps, ticketKey, fingerprintId }) => {
        await attachTicket(
          { db: deps.db, clock: deps.clock, ids: deps.ids, access: SYSTEM_ACCESS },
          {
            ticketId: await idOf(deps, 'DESK-2'),
            canonicalTicketId: await idOf(deps, 'DESK-1'),
            reason: 'test',
            actor: SYSTEM_JOB_ACTOR,
          },
        );
        await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

        expect(await canonicalKeyOf(deps, 'DESK-1')).toBeNull();
        expect(await canonicalKeyOf(deps, 'DESK-2')).toBe('DESK-1');
        expect(await storedDuplicate(deps)).toEqual({ claimed: 'DESK-2', outcome: 'cycle', attachedTo: null });
      },
      { events: TWO_TICKETS },
    );
  });

  test.concurrent('a named ticket that is itself attached sends the ticket to its canonical root', async () => {
    await withAgent(
      [LOOKUP_RELATED, submitTurn(validOutput({ duplicateOf: 'DESK-2' }))],
      async ({ deps, ticketKey, fingerprintId }) => {
        await attachTicket(
          { db: deps.db, clock: deps.clock, ids: deps.ids, access: SYSTEM_ACCESS },
          {
            ticketId: await idOf(deps, 'DESK-2'),
            canonicalTicketId: await idOf(deps, 'DESK-3'),
            reason: 'test',
            actor: SYSTEM_JOB_ACTOR,
          },
        );
        await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

        expect(await canonicalKeyOf(deps, 'DESK-1')).toBe('DESK-3');
        expect(await storedDuplicate(deps)).toEqual({ claimed: 'DESK-2', outcome: 'attached', attachedTo: 'DESK-3' });
      },
      { events: THREE_TICKETS },
    );
  });

  test.concurrent('a named root that is this ticket attached elsewhere is a cycle, not an attach', async () => {
    await withAgent(
      [LOOKUP_RELATED, submitTurn(validOutput({ duplicateOf: 'DESK-2' }))],
      async ({ deps, ticketKey, fingerprintId }) => {
        const link = (ticket: string, canonical: string) =>
          idOf(deps, ticket).then(async (ticketId) =>
            attachTicket(
              { db: deps.db, clock: deps.clock, ids: deps.ids, access: SYSTEM_ACCESS },
              { ticketId, canonicalTicketId: await idOf(deps, canonical), reason: 'test', actor: SYSTEM_JOB_ACTOR },
            ),
          );
        await link('DESK-3', 'DESK-1');
        await link('DESK-2', 'DESK-1');
        await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

        expect(await canonicalKeyOf(deps, 'DESK-1')).toBeNull();
        expect(await storedDuplicate(deps)).toMatchObject({ claimed: 'DESK-2', outcome: 'cycle', attachedTo: null });
      },
      { events: THREE_TICKETS },
    );
  });

  test.concurrent('a ticket that is already attached keeps its canonical ticket', async () => {
    await withAgent(
      [],
      async ({ deps, ticketKey }) => {
        await attachTicket(
          { db: deps.db, clock: deps.clock, ids: deps.ids, access: SYSTEM_ACCESS },
          {
            ticketId: await idOf(deps, 'DESK-1'),
            canonicalTicketId: await idOf(deps, 'DESK-3'),
            reason: 'trace_correlation',
            actor: SYSTEM_JOB_ACTOR,
          },
        );
        const verdict = await applyDuplicateVerdict(
          { ...deps, access: SYSTEM_ACCESS },
          {
            ticketId: await idOf(deps, ticketKey),
            ticketKey,
            claimed: 'DESK-2',
            confidence: 'high',
            returnedKeys: new Set(['DESK-2']),
            actor: AGENT_ACTOR,
          },
        );

        expect(await canonicalKeyOf(deps, 'DESK-1')).toBe('DESK-3');
        expect(verdict).toEqual({ claimed: 'DESK-2', outcome: 'already_attached', attachedTo: null });
      },
      { events: THREE_TICKETS },
    );
  });

  test.concurrent(
    'the verdict is applied atomically with the triage fields and reported in the ticket comment',
    async () => {
      await withAgent(
        [LOOKUP_RELATED, submitTurn(validOutput({ duplicateOf: 'DESK-2' }))],
        async ({ deps, ticketKey, fingerprintId }) => {
          await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });
          const detail = await getTicket({ ...deps, access: SYSTEM_ACCESS }, ticketKey);
          expect(detail?.severity).toBe('S2');
          const comments = await deps.db.select().from(ticketComments);
          expect(comments.map((row) => row.body).join('\n')).toContain('Grouped with DESK-2 as the same failure.');
        },
        { events: TWO_TICKETS },
      );
    },
  );

  test.concurrent(
    'the output schema offered to the model carries duplicateOf, limited to related_tickets keys',
    async () => {
      await withAgent(
        [submitTurn(validOutput())],
        async ({ deps, api, ticketKey, fingerprintId }) => {
          await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });
          const tools = z
            .array(
              z.object({ name: z.string(), input_schema: z.object({ properties: z.record(z.string(), z.unknown()) }) }),
            )
            .parse(api.requests[0]?.tools);
          const submit = tools.find((tool) => tool.name === 'submit_triage');
          expect(JSON.stringify(submit?.input_schema.properties.duplicateOf)).toContain('related_tickets');
        },
        { events: TWO_TICKETS },
      );
    },
  );
});

describe('runTriage: projects', () => {
  test.concurrent('the agent sees only the area labels of the project of the ticket', async () => {
    await withAgent(
      [submitTurn(validOutput({ areaLabel: 'kiosk-screen' }))],
      async ({ deps, api, ticketKey, fingerprintId }) => {
        const [desk] = await deps.db.select().from(projects);
        if (desk === undefined) throw new Error('no default project');
        await deps.db.update(projects).set({ areaLabels: ['checkout-flow'] });
        await deps.db.insert(projects).values({
          id: 'project-kiosk',
          key: 'KIOSK',
          name: 'Kiosk',
          areaLabels: ['kiosk-screen'],
          createdAt: desk.createdAt,
          createdBy: desk.createdBy,
        });

        expect(await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' })).toMatchObject({
          status: 'succeeded',
        });

        const sent = JSON.stringify(api.requests[0]);
        expect(sent).toContain('checkout-flow');
        expect(sent).not.toContain('kiosk-screen');
        expect((await ticketRow(deps, ticketKey)).labels).toEqual([]);
      },
    );
  });
});

type Written =
  | 'title'
  | 'summary'
  | 'suspectedRootCause'
  | 'severity'
  | 'reproduction'
  | 'expectedResult'
  | 'component'
  | 'confidence'
  | 'labels';

const AREAS = ['realtime', 'storage'];

const PERSON_VALUES: [Written, TicketFieldsPatch][] = [
  ['title', { title: 'Realtime view, in our own words' }],
  ['summary', { summary: 'Our own words about what happens.' }],
  ['suspectedRootCause', { suspectedRootCause: 'We know it: the bucket was renamed.' }],
  ['severity', { severity: 'S1' }],
  ['reproduction', { reproduction: 'Open the view twice.' }],
  ['expectedResult', { expectedResult: 'The view opens.' }],
  ['component', { component: 'realtime view' }],
  ['confidence', { confidence: 'high' }],
  ['labels', { labels: ['realtime'] }],
];

const MOMENTS = ['before the run', 'while the run works'] as const;

async function personNamed(auth: Harness['auth'], login: string): Promise<TicketActor> {
  const userId = await insertUser(auth, { login, role: 'admin' });
  return { kind: 'user', userId, via: 'ui', canForce: true };
}

async function change(
  deps: TriageAgentDeps,
  key: string,
  actor: TicketActor,
  patch: TicketFieldsPatch,
  db: DbExecutor = deps.db,
): Promise<void> {
  const result = await updateFields(
    { db, clock: deps.clock, ids: deps.ids, events: deps.events, access: SYSTEM_ACCESS },
    { key, patch, actor },
  );
  expect(result.status).toBe('updated');
}

function submitAfter(output: Record<string, unknown>, before: () => Promise<void>): ScriptedTurn {
  return {
    kind: 'message',
    content: [toolUse('submit_triage', output)],
    stopReason: 'tool_use',
    usage: { input: 200, output: 900, cacheRead: 6_000 },
    before,
  };
}

async function agentCommentOf(deps: TriageAgentDeps, key: string): Promise<string> {
  const { id } = await ticketRow(deps, key);
  const comments = await deps.db.select().from(ticketComments).where(eq(ticketComments.ticketId, id));
  return comments.find((comment) => comment.authorKind === 'agent')?.body ?? '';
}

async function agentFields(deps: TriageAgentDeps, key: string): Promise<string[]> {
  const { id } = await ticketRow(deps, key);
  const rows = await deps.db.select().from(ticketHistory).where(eq(ticketHistory.ticketId, id));
  return rows.filter((row) => row.actorKind === 'agent').map((row) => row.field);
}

describe('runTriage: what a person decided stays', () => {
  test.concurrent.each(
    PERSON_VALUES.flatMap(([field, patch]) => MOMENTS.map((moment) => [field, moment, patch] as const)),
  )('the %s a person set %s is not replaced', async (field, moment, patch) => {
    let meanwhile: () => Promise<void> = async () => undefined;
    await withAgent(
      [submitAfter(validOutput({ areaLabel: 'storage' }), () => meanwhile())],
      async ({ deps, auth, api, ticketKey, fingerprintId }) => {
        const alice = await personNamed(auth, 'alice');
        const decide = () => change(deps, ticketKey, alice, patch);
        if (moment === 'before the run') await decide();
        else meanwhile = decide;

        const outcome = await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

        expect(outcome).toMatchObject({ status: 'succeeded' });
        expect(api.remaining()).toBe(0);
        const after = await ticketRow(deps, ticketKey);
        expect(after[field]).toEqual(patch[field]);
        expect(after.triageModel).toBe(MODEL);
        expect(await agentFields(deps, ticketKey)).not.toContain(field);
      },
      { areaCandidates: AREAS },
    );
  });

  test.concurrent('a change a person has not committed yet when the run writes still wins', async ({ expect }) => {
    await withAgent([submitTurn(validOutput())], async ({ deps, auth, api, ticketKey, fingerprintId }) => {
      const alice = await personNamed(auth, 'alice');
      const held = hold(deps.db, (tx) => change(deps, ticketKey, alice, { severity: 'S1' }, tx));
      await held.ready;
      const running = runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });
      try {
        await expect.poll(() => waitingLocks(deps.db), LOCK_WAIT).toBe(1);
        expect(api.remaining()).toBe(0);
      } finally {
        held.release();
        await held.done;
      }

      expect(await running).toMatchObject({ status: 'succeeded' });
      expect((await ticketRow(deps, ticketKey)).severity).toBe('S1');
    });
  });

  test.concurrent('a field a person emptied stays empty', async () => {
    await withAgent(
      [submitTurn(validOutput({ areaLabel: 'storage' }))],
      async ({ deps, auth, ticketKey, fingerprintId }) => {
        const alice = await personNamed(auth, 'alice');
        await change(deps, ticketKey, SYSTEM_JOB_ACTOR, {
          summary: 'Desk summary.',
          suspectedRootCause: 'Desk cause.',
          severity: 'S4',
          reproduction: 'Desk steps.',
          expectedResult: 'Desk result.',
          component: 'desk part',
          confidence: 'low',
          labels: ['realtime'],
        });
        const emptied = {
          summary: null,
          suspectedRootCause: null,
          severity: null,
          reproduction: null,
          expectedResult: null,
          component: null,
          confidence: null,
          labels: [],
        };
        await change(deps, ticketKey, alice, emptied);

        await runTriage(deps, { ticketKey, fingerprintId, trigger: 'regression' });

        expect(await ticketRow(deps, ticketKey)).toMatchObject(emptied);
        const comment = await agentCommentOf(deps, ticketKey);
        expect(comment).toContain('Severity stays empty, cleared by alice. The AI agent suggests S2: ');
        expect(comment).toContain('No area label, as alice left it. The AI agent suggests storage.');
      },
      { areaCandidates: AREAS },
    );
  });

  test.concurrent(
    'a run asked for by hand keeps them too, and its comment says what it would have written',
    async () => {
      await withAgent(
        [submitTurn(validOutput({ areaLabel: 'storage' }))],
        async ({ deps, auth, ticketKey, fingerprintId }) => {
          const alice = await personNamed(auth, 'alice');
          await change(deps, ticketKey, SYSTEM_JOB_ACTOR, { reproduction: 'Desk steps.' });
          await change(deps, ticketKey, alice, {
            title: 'Our title',
            summary: 'Our summary.',
            suspectedRootCause: 'Our cause.',
            severity: 'S1',
            reproduction: null,
            component: 'realtime view',
            confidence: 'high',
            labels: ['realtime'],
          });

          await runTriage(deps, { ticketKey, fingerprintId, trigger: 'manual' });

          expect(await ticketRow(deps, ticketKey)).toMatchObject({
            title: 'Our title',
            severity: 'S1',
            reproduction: null,
            expectedResult: 'Opening the realtime view shows the data instead of an error.',
          });
          const comment = await agentCommentOf(deps, ticketKey);
          expect(comment.split('\n')).toEqual(
            expect.arrayContaining([
              'Severity stays S1, set by alice. The AI agent suggests S2: The feature is broken for all users.',
              'Confidence stays high, set by alice. The AI agent suggests medium: Only one trace was available.',
              'Title stays "Our title", set by alice. The AI agent suggests "flow.realtime-get: realtime read fails when the KV bucket is missing".',
              'Summary stays as alice wrote it. The AI agent suggests:',
              'Opening the realtime view fails for every user. The flow returns REALTIME-GET_READ_FAILED.',
              'Likely cause stays as alice wrote it. The AI agent suggests:',
              'Reproduction stays empty, cleared by alice. The AI agent suggests:',
              '1. Open the realtime view.',
              'Component stays realtime view, set by alice.',
              'Area label stays realtime, set by alice. The AI agent suggests storage.',
            ]),
          );
          expect(comment).not.toContain('Severity S2');
          expect(comment).not.toContain('Expected result stays');
        },
        { areaCandidates: AREAS },
      );
    },
  );

  test.concurrent('a suggestion that agrees with the person is not reported as kept', async () => {
    await withAgent([submitTurn(validOutput())], async ({ deps, auth, ticketKey, fingerprintId }) => {
      const alice = await personNamed(auth, 'alice');
      await change(deps, ticketKey, alice, { severity: 'S2' });

      await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

      const comment = await agentCommentOf(deps, ticketKey);
      expect(comment).toContain('Severity S2: The feature is broken for all users.');
      expect(comment).not.toContain('stays');
    });
  });

  test.concurrent('under healthcare-de the comment on a kept field follows the privacy rules', async () => {
    await withAgent(
      [submitTurn(validOutput({ ...phiAgentOutput(), severity: 'S2' }))],
      async ({ deps, auth, ticketKey, fingerprintId }) => {
        const alice = await personNamed(auth, 'alice');
        await change(deps, ticketKey, alice, { title: 'Our title', summary: 'Our summary.', severity: 'S1' });

        await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

        const comment = await agentCommentOf(deps, ticketKey);
        expect(comment).toContain('Summary stays as alice wrote it. The AI agent suggests:');
        expect(comment).toContain('Severity stays S1, set by alice. The AI agent suggests S2: Betrifft');
        expect(comment).toContain('Patientin <name> (geb. <dob>, KVNR <kvnr>) kann nicht abgerechnet werden.');
        expect(comment).not.toContain('A123456789');
        expect(comment).not.toContain('12.04.1980');
      },
    );
  });

  test.concurrent(
    'a value the desk or an earlier run wrote is replaced, also over an older change by a person',
    async () => {
      await withAgent(
        [submitTurn(validOutput({ areaLabel: 'storage' }))],
        async ({ deps, auth, ticketKey, fingerprintId }) => {
          const alice = await personNamed(auth, 'alice');
          await change(deps, ticketKey, alice, { title: 'Our title' });
          await change(deps, ticketKey, SYSTEM_JOB_ACTOR, { title: 'A desk title' });
          await change(deps, ticketKey, AGENT_ACTOR, { severity: 'S4', labels: ['realtime'] });
          await change(deps, ticketKey, alice, { labels: ['realtime', 'urgent'] });

          await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

          expect(await ticketRow(deps, ticketKey)).toMatchObject({
            title: 'flow.realtime-get: realtime read fails when the KV bucket is missing',
            severity: 'S2',
            labels: ['storage', 'urgent'],
          });
        },
        { areaCandidates: AREAS },
      );
    },
  );

  test.concurrent('an area label a person removed is not put back', async () => {
    await withAgent(
      [submitTurn(validOutput({ areaLabel: 'realtime' }))],
      async ({ deps, auth, ticketKey, fingerprintId }) => {
        const alice = await personNamed(auth, 'alice');
        await change(deps, ticketKey, AGENT_ACTOR, { labels: ['realtime'] });
        await change(deps, ticketKey, alice, { labels: ['urgent'] });

        await runTriage(deps, { ticketKey, fingerprintId, trigger: 'manual' });

        expect((await ticketRow(deps, ticketKey)).labels).toEqual(['urgent']);
      },
      { areaCandidates: AREAS },
    );
  });
});

describe('runTriage: the fix of the run before', () => {
  const OLD_FIX = 'Load the basket again in placeOrder.';
  const TWO_RUNS = () => [
    submitTurn(validOutput()),
    submitTurn(validOutput({ suspectedRootCause: 'A second guess.' })),
  ];

  async function ranTwice({ deps, ticketKey, fingerprintId }: Harness, between: () => Promise<void>): Promise<void> {
    await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });
    await between();
    await runTriage(deps, { ticketKey, fingerprintId, trigger: 'manual' });
  }

  test.concurrent('goes with the old cause when a later run writes a new one', async () => {
    await withAgent(TWO_RUNS(), async (harness) => {
      const { deps, ticketKey } = harness;
      await ranTwice(harness, () => change(deps, ticketKey, AGENT_ACTOR, { suggestedFix: OLD_FIX }));

      expect(await ticketRow(deps, ticketKey)).toMatchObject({
        suspectedRootCause: 'A second guess.',
        suggestedFix: null,
      });
    });
  });

  test.concurrent.each(['ui', 'mcp'] as const)('stays when a person wrote it, via %s', async (via) => {
    await withAgent(TWO_RUNS(), async (harness) => {
      const { deps, auth, ticketKey } = harness;
      const alice = await personNamed(auth, 'alice');
      await ranTwice(harness, () => change(deps, ticketKey, { ...alice, via }, { suggestedFix: OLD_FIX }));

      expect(await ticketRow(deps, ticketKey)).toMatchObject({
        suspectedRootCause: 'A second guess.',
        suggestedFix: OLD_FIX,
      });
    });
  });

  test.concurrent('stays with a cause a person wrote, which the run does not replace', async () => {
    await withAgent(TWO_RUNS(), async (harness) => {
      const { deps, auth, ticketKey } = harness;
      const alice = await personNamed(auth, 'alice');
      await ranTwice(harness, async () => {
        await change(deps, ticketKey, AGENT_ACTOR, { suggestedFix: OLD_FIX });
        await change(deps, ticketKey, alice, { suspectedRootCause: 'Our cause.' });
      });

      expect(await ticketRow(deps, ticketKey)).toMatchObject({
        suspectedRootCause: 'Our cause.',
        suggestedFix: OLD_FIX,
      });
    });
  });
});

describe('runTriage: who kept a value', () => {
  test.concurrent('is told by their name, not by their login', async () => {
    await withAgent([submitTurn(validOutput())], async ({ deps, auth, ticketKey, fingerprintId }) => {
      const alice = await personNamed(auth, 'alice');
      await deps.db.update(users).set({ displayName: 'Alice Novak' });
      await change(deps, ticketKey, alice, { severity: 'S1' });

      await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

      expect(await agentCommentOf(deps, ticketKey)).toContain('Severity stays S1, set by Alice Novak.');
    });
  });
});

describe('runTriage: an Ungroup by a person stands', () => {
  async function groupedThenParted(harness: Harness, child: string, parent: string, reason: string): Promise<void> {
    const { deps, auth } = harness;
    const alice = await personNamed(auth, 'alice');
    const canonical = { db: deps.db, clock: deps.clock, ids: deps.ids, access: SYSTEM_ACCESS };
    const ticketId = await idOf(deps, child);
    const attached = await attachTicket(canonical, {
      ticketId,
      canonicalTicketId: await idOf(deps, parent),
      reason: 'manual',
      actor: alice,
    });
    expect(attached.status).toBe('attached');
    const detached = await detachTicket(canonical, { ticketId, reason, actor: alice });
    expect(detached.status).toBe('detached');
  }

  test.concurrent.each([
    ['the ticket a person ungrouped is not grouped again', 'DESK-1', 'DESK-2'],
    ['nor the other way round, under the ticket a person took out from under it', 'DESK-2', 'DESK-1'],
  ])('%s', async (_name, child, parent) => {
    await withAgent(
      [LOOKUP_RELATED, submitTurn(validOutput({ duplicateOf: 'DESK-2' }))],
      async (harness) => {
        const { deps, ticketKey, fingerprintId } = harness;
        await groupedThenParted(harness, child, parent, 'manual');

        await runTriage(deps, { ticketKey, fingerprintId, trigger: 'manual' });

        expect(await canonicalKeyOf(deps, 'DESK-1')).toBeNull();
        expect(await storedDuplicate(deps)).toEqual({
          claimed: 'DESK-2',
          outcome: 'ungrouped_by_person',
          attachedTo: null,
        });
        expect(await agentCommentOf(deps, ticketKey)).toContain('Not grouped with DESK-2. Somebody ungrouped them.');
      },
      { events: TWO_TICKETS },
    );
  });

  test.concurrent('a ticket that came apart because it moved to another project is not an Ungroup', async () => {
    await withAgent(
      [LOOKUP_RELATED, submitTurn(validOutput({ duplicateOf: 'DESK-2' }))],
      async (harness) => {
        const { deps, ticketKey, fingerprintId } = harness;
        await groupedThenParted(harness, 'DESK-1', 'DESK-2', 'moved_project');

        await runTriage(deps, { ticketKey, fingerprintId, trigger: 'new' });

        expect(await canonicalKeyOf(deps, 'DESK-1')).toBe('DESK-2');
      },
      { events: TWO_TICKETS },
    );
  });
});
