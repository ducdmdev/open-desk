import { DEFAULT_AGENT_LIMITS } from '@desk/agent/request.ts';
import { runTriage, type TriageAgentDeps } from '@desk/agent/run.ts';
import { createDeskTicket } from '@desk/domain/desk-tickets.ts';
import { ingestEvents } from '@desk/domain/ingest.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { type AttachmentDeps, addAttachment } from '@desk/domain/ticket-attachments.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR, type TicketActor } from '@desk/domain/ticket-context.ts';
import { addComment, updateFields } from '@desk/domain/tickets.ts';
import { anthropicTransport } from '@desk/resources/anthropic-transport.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { createFakeMessagesApi, toolTurn, toolUse } from '@tests/agent/fake-messages-api.ts';
import { setAgentSettings } from '@tests/fixtures/agent.ts';
import { PNG_1X1, pdfWithComment, toBase64 } from '@tests/fixtures/attachment-files.ts';
import { erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { createFakeAttachmentStore } from '@tests/fixtures/fake-attachment-store.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import { createTestDatabase, insertErrorSource, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { withWatcher } from '@tests/github/harness.ts';
import { describe, expect, test } from 'vitest';

const SENTINEL_NAME = 'SENTINEL-patient-chart-4711';
const SENTINEL_TEXT = 'SENTINEL-bytes-0815';
const MODEL = 'claude-opus-5-5';

const SENTINEL_PDF = pdfWithComment(SENTINEL_TEXT);

async function attachSentinels(
  deps: Omit<AttachmentDeps, 'store' | 'limits'>,
  key: string,
  actor: TicketActor,
): Promise<string[]> {
  const store = createFakeAttachmentStore();
  const full: AttachmentDeps = { ...deps, store, limits: { maxBytes: 1_048_576, perTicket: 5 } };
  const leaks = [SENTINEL_NAME, SENTINEL_TEXT, toBase64(PNG_1X1), toBase64(SENTINEL_PDF), 'attachment_added'];
  for (const [fileName, bytes] of [
    [`${SENTINEL_NAME}.png`, PNG_1X1],
    [`${SENTINEL_NAME}.pdf`, SENTINEL_PDF],
  ] as const) {
    const added = await addAttachment(full, {
      key,
      fileName,
      contentType: null,
      bytes,
      confirmNoPersonalData: true,
      actor,
    });
    if (added.status !== 'created') throw new Error(`attachment was not stored: ${added.status}`);
    leaks.push(added.attachment.id);
  }
  expect(store.objects.size).toBe(2);
  return leaks;
}

function expectNoneOf(sent: string, leaks: readonly string[]): void {
  expect(leaks.filter((leak) => sent.includes(leak))).toEqual([]);
}

describe('a ticket that holds attachments', () => {
  test.concurrent('sends nothing about them in any model request of a triage run', async () => {
    const database = await createTestDatabase('seeded');
    const api = createFakeMessagesApi([
      toolTurn(
        [
          toolUse('submit_triage', {
            title: 'flow.realtime-get: realtime read fails when the KV bucket is missing',
            summary: 'Opening the realtime view fails for every user.',
            suspectedRootCause: 'The realtime read probably fails because the storage bucket it needs is missing.',
            severity: 'S2',
            severityReason: 'The feature is broken for all users.',
            reproduction: '1. Open the realtime view.\n2. Observe the error toast.',
            expectedResult: 'Opening the realtime view shows the data instead of an error.',
            confidence: 'medium',
            confidenceReason: 'Only one trace was available.',
          }),
        ],
        { input: 200, output: 900 },
      ),
    ]);
    const scope = createScope({
      presets: [preset(deskDatabaseUrl, database.url), preset(anthropicTransport, api.client)],
    });
    try {
      const auth = await resolveAuthDeps(scope);
      const redact = await scope.resolve(redactUtility);
      const events = createTicketEvents({ onListenerError: () => undefined });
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
        { errorSourceKey: 'dev', events: [erroredSpanEvent()] },
      );
      if (ingested.status !== 'ok') throw new Error(`ingest returned ${ingested.status}`);
      const [triage] = ingested.needsTriage;
      if (triage === undefined) throw new Error('ingest asked for no triage run');
      const uploader = await insertUser(auth, { login: 'alice', role: 'member' });
      const leaks = await attachSentinels(
        { db: auth.db, clock: auth.clock, ids: auth.ids, redact, access: SYSTEM_ACCESS },
        triage.ticketKey,
        {
          kind: 'user',
          userId: uploader,
          via: 'api',
          canForce: false,
        },
      );
      const transport = await scope.resolve(anthropicTransport);
      if (transport === null) throw new Error('preset transport missing');
      await setAgentSettings(auth, { model: MODEL });
      const deps: TriageAgentDeps = {
        db: auth.db,
        clock: auth.clock,
        ids: auth.ids,
        events,
        redact,
        transport,
        limits: DEFAULT_AGENT_LIMITS,
        log: silentLog,
      };

      const outcome = await runTriage(deps, {
        ticketKey: triage.ticketKey,
        fingerprintId: triage.fingerprintId,
        trigger: 'new',
      });

      expect(outcome).toMatchObject({ status: 'succeeded' });
      const sent = JSON.stringify(api.requests);
      expect(sent).toContain(triage.ticketKey);
      expectNoneOf(sent, leaks);
    } finally {
      await scope.dispose();
      await database.dispose();
    }
  });

  test.concurrent('a ticket that holds them is never written to GitHub, so nothing about them is sent', async () => {
    await withWatcher(async (h) => {
      const filed = await createDeskTicket(
        { db: h.db, clock: h.clock, ids: h.ids, events: h.ingestDeps.events, redact: h.redact, access: SYSTEM_ACCESS },
        {
          type: 'bug',
          title: 'The export button does nothing',
          summary: 'Pressing export on the list changes nothing.',
          reproduction: '1. Open the list. 2. Press export.',
          expectedResult: 'A file is downloaded.',
          environments: ['dev'],
          component: 'billing',
          severity: 'S3',
        },
        SYSTEM_JOB_ACTOR,
      );
      if (filed.status !== 'created') throw new Error(filed.status);
      const key = filed.ticket.key;
      const uploader = await insertUser(h.auth, { login: 'alice', role: 'member' });
      const actor: TicketActor = { kind: 'user', userId: uploader, via: 'api', canForce: false };
      const leaks = await attachSentinels(
        { db: h.db, clock: h.clock, ids: h.ids, redact: h.redact, access: SYSTEM_ACCESS },
        key,
        actor,
      );
      const watcher = h.watcher();
      const ticketDeps = { db: h.db, clock: h.clock, ids: h.ids, events: h.ingestDeps.events, access: SYSTEM_ACCESS };

      await watcher.tick();
      await updateFields(ticketDeps, {
        key,
        patch: { summary: 'Pressing export on the list still changes nothing.' },
        actor,
      });
      await addComment(ticketDeps, { key, body: 'Reproduced on dev.', kind: 'comment', actor });
      h.clock.advance(120_000);
      await watcher.tick();

      expect(h.fake.issues.size).toBe(0);
      expect(h.issueCreates()).toEqual([]);
      expect(h.fake.calls.filter((call) => call.method !== 'GET')).toEqual([]);
      expectNoneOf(JSON.stringify(h.fake.calls), leaks);
    });
  });
});
