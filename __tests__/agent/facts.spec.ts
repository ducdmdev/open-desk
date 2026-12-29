import { loadTriageFacts } from '@desk/agent/facts.ts';
import { buildRunMessage } from '@desk/agent/prompt.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { type IngestDeps, ingestEvents, sanitizeErrorEvent } from '@desk/domain/ingest.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { LOG_SERVICE_NAME } from '@desk/utilities/log.ts';
import { PRIVACY_PROFILES, type PrivacyProfile, redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { backendLogEvent, erroredSpanEvent } from '@tests/fixtures/error-events.ts';
import { corpusHits, phiMessageEvent } from '@tests/fixtures/phi-corpus.ts';
import { emitStructured } from '@tests/fixtures/structured.ts';
import { createTestDatabase, insertErrorSource, resolveAuthDeps } from '@tests/foundation.ts';
import { describe, expect, test } from 'vitest';

const REPO_FILE = 'apps/backend/flows/realtime-get.ts';

type Loaded = NonNullable<Awaited<ReturnType<typeof loadTriageFacts>>>;

function structuredOf(deps: Pick<IngestDeps, 'redact' | 'fingerprint'>, raw: Record<string, unknown>) {
  const sanitised = sanitizeErrorEvent(deps.redact.forProfile('healthcare-de'), raw);
  if (sanitised.status !== 'ok') throw new Error('fixture did not sanitize');
  return emitStructured(deps, sanitised.event, { environmentTag: 'dev' });
}

async function factsFor(
  events: Record<string, unknown>[],
  options: {
    profile?: PrivacyProfile;
    structured?: boolean;
    services?: string[];
  } = {},
): Promise<Loaded> {
  const database = await createTestDatabase('seeded', options.profile ?? 'healthcare-de');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    await insertErrorSource(auth, 'dev', {
      payload: options.structured === true ? 'structured' : null,
      ...(options.services === undefined ? {} : { services: options.services }),
    });
    const deps = {
      ...auth,
      events: createTicketEvents({ onListenerError: () => undefined }),
      redact,
      fingerprint: await scope.resolve(fingerprintUtility),
      access: SYSTEM_ACCESS,
    };
    const sent = options.structured === true ? events.map((raw) => structuredOf(deps, raw)) : events;
    const result = await ingestEvents(deps, {
      errorSourceKey: 'dev',
      events: sent,
      ...(options.structured === true ? { payload: 'structured' as const } : {}),
    });
    if (result.status !== 'ok' || result.accepted === 0) throw new Error('nothing ingested');
    const [ticket] = await auth.db.select({ id: tickets.id }).from(tickets);
    if (ticket === undefined) throw new Error('no ticket');
    const facts = await loadTriageFacts(
      { db: auth.db, clock: auth.clock, redact },
      { ticketId: ticket.id, trigger: 'new' },
    );
    if (facts === null) throw new Error('no facts');
    return facts;
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

const NARROWED_AWAY = {
  operation: 'GET /patients/A123456789?name=Erika Mustermann&dob=12.04.1980',
  errorCode: 'E11.9',
  exceptionType: 'Mustermann',
  failureKind: 'Mustermann',
  setupStep: 'Versichertennummer',
  serviceVersion: 'Geburtsdatum',
  traceId: 'A123456789',
  spanId: 'B987654321',
};

describe('loadTriageFacts', () => {
  test.concurrent('PHI corpus: facts and the rendered run message carry no corpus token', async () => {
    const facts = await factsFor([phiMessageEvent(1)]);
    const message = buildRunMessage(facts);

    expect(corpusHits(JSON.stringify(facts))).toEqual([]);
    expect(corpusHits(message)).toEqual([]);
    expect(facts.fingerprint).toMatchObject({
      service: 'shop-backend',
      operation: 'flow.billing-submit',
      errorCode: 'BILLING-SUBMIT_FAILED',
    });
  });

  test.concurrent('frames are paths in the repository path format, with no function names or frame text', async () => {
    const facts = await factsFor([phiMessageEvent(1)]);
    expect(facts.events[0]?.frames).toEqual([{ path: REPO_FILE, line: 12 }]);
  });

  test.concurrent('a healthcare-de project sends no message, even for a clean one', async () => {
    const facts = await factsFor([erroredSpanEvent({ message: 'KV bucket missing for tenant 42' })]);
    const message = buildRunMessage(facts);

    expect(message).not.toContain('"message"');
    expect(message).not.toContain('KV bucket');
  });

  test.concurrent.each(PRIVACY_PROFILES)('a %s project sends no message template', async (profile) => {
    const facts = await factsFor([erroredSpanEvent({ message: 'KV bucket missing for tenant 42' })], { profile });

    expect(facts.fingerprint).not.toHaveProperty('messageTemplate');
    expect(buildRunMessage(facts)).not.toContain('messageTemplate');
  });

  test.concurrent.each([
    ['standard', 'login failed for <email> with password=<secret>'],
    ['off', 'login failed for max.mustermann@example.de with password=<secret>'],
  ] as const)('a %s project sends the message in its own form, secrets masked', async (profile, sent) => {
    const message = 'login failed for max.mustermann@example.de with password=hunter2-Tr0ub4dor';

    const facts = await factsFor([erroredSpanEvent({ message })], { profile });

    expect(facts.events[0]?.message).toBe(sent);
    expect(buildRunMessage(facts)).not.toContain('hunter2');
  });

  test.concurrent('a desk self-report keeps its lowercase code and its desk operation', async () => {
    const facts = await factsFor(
      [
        backendLogEvent({
          service: LOG_SERVICE_NAME,
          errorCode: 'collector_silent',
          operation: 'scan.after-tick-hook',
          message: 'desk collector silent',
        }),
      ],
      { services: [LOG_SERVICE_NAME] },
    );

    expect(facts.events[0]).toMatchObject({
      service: LOG_SERVICE_NAME,
      errorCode: 'collector_silent',
      operation: 'scan.after-tick-hook',
    });
    expect(facts.fingerprint).toMatchObject({
      service: LOG_SERVICE_NAME,
      errorCode: 'collector_silent',
      operation: 'scan.after-tick-hook',
    });
  });

  test.concurrent(
    'a structured ticket whose operation and codes were narrowed away reads as unknown, never as undefined or null text',
    async () => {
      const facts = await factsFor([phiMessageEvent(1, NARROWED_AWAY)], { structured: true });
      const message = buildRunMessage(facts);

      expect(facts.fingerprint).toMatchObject({
        service: 'shop-backend',
        operation: null,
        errorCode: null,
        exceptionType: null,
      });
      expect(facts.events[0]).toMatchObject({ operation: null, errorCode: null, exceptionType: null });
      expect(message).not.toMatch(/undefined|null null|"operation": ""/);
      expect(corpusHits(message)).toEqual([]);
    },
  );

  test.concurrent(
    'a structured ticket under standard carries its names and frames and nothing of the data',
    async () => {
      const facts = await factsFor([phiMessageEvent(1)], { profile: 'standard', structured: true });
      const message = buildRunMessage(facts);

      expect(facts.fingerprint).toMatchObject({
        service: 'shop-backend',
        operation: 'flow.billing-submit',
        errorCode: 'BILLING-SUBMIT_FAILED',
      });
      expect(facts.events[0]?.frames).toEqual([{ path: REPO_FILE, line: 12 }]);
      expect(message).not.toContain('undefined');
      expect(corpusHits(message)).toEqual([]);
    },
  );
});
