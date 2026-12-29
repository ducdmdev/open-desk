import { loadTriageFacts } from '@desk/agent/facts.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { getErrorDetail, getEvidence, searchErrors } from '@desk/domain/errors.ts';
import { ingestEvents } from '@desk/domain/ingest.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents } from '@desk/domain/ticket-context.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { type PrivacyProfile, redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { backendLogEvent } from '@tests/fixtures/error-events.ts';
import { createTestDatabase, insertErrorSource, resolveAuthDeps } from '@tests/foundation.ts';
import { asc } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const CHECKOUT = backendLogEvent({
  naturalKey: 'checkout',
  service: 'web-shop',
  operation: 'POST /checkout',
  exceptionType: 'TypeError',
  message: 'Cannot read the price of a basket',
  traceId: null,
  spanId: null,
});

const BACKUP = backendLogEvent({
  naturalKey: 'backup',
  service: 'backup',
  operation: 'nightly.backup',
  exceptionType: 'BackupFailed',
  message: 'The copy did not finish',
  traceId: null,
  spanId: null,
});

async function answersUnder(profile: PrivacyProfile) {
  const database = await createTestDatabase('seeded', profile);
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const redact = await scope.resolve(redactUtility);
    await insertErrorSource(auth, 'dev');
    const ingestDeps = {
      ...auth,
      events: createTicketEvents({ onListenerError: () => undefined }),
      redact,
      fingerprint: await scope.resolve(fingerprintUtility),
      access: SYSTEM_ACCESS,
    };
    await ingestEvents(ingestDeps, { errorSourceKey: 'dev', events: [CHECKOUT] });
    await ingestEvents(ingestDeps, { errorSourceKey: 'dev', events: [BACKUP] });
    const deps = { db: auth.db, clock: auth.clock, access: SYSTEM_ACCESS, sourceKinds: auth.sourceKinds };
    const stored = await auth.db.select().from(tickets).orderBy(asc(tickets.number));
    const listed = await searchErrors(deps, { state: 'all', limit: 10 });
    const answers = [];
    for (const ticket of stored) {
      const detail = await getErrorDetail(deps, ticket.key);
      const evidence = await getEvidence(deps, ticket.key);
      const facts = await loadTriageFacts(
        { db: auth.db, clock: auth.clock, redact },
        { ticketId: ticket.id, trigger: 'new' },
      );
      if (detail.kind !== 'found' || evidence.kind !== 'found' || facts === null) throw new Error('no answer');
      answers.push({
        ticket,
        row: listed.find((row) => row.key === ticket.key),
        detail: detail.value,
        evidence: evidence.value,
        facts,
      });
    }
    return answers;
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

describe('what lists, detail, evidence and the agent say about an error', () => {
  test.concurrent.each(['standard', 'off'] as const)('is what the ticket says under %s', async (profile) => {
    const [checkout, backup] = await answersUnder(profile);

    expect(checkout?.ticket.title).toBe('POST /checkout: TypeError');
    expect(backup?.ticket.title).toBe('nightly.backup: BackupFailed');
    for (const answer of [checkout, backup]) {
      const facts = {
        operation: answer?.ticket.title.split(':')[0],
        exceptionType: answer?.ticket.evidence?.exceptionType,
      };
      expect(answer?.row).toMatchObject({ title: answer?.ticket.title, facts });
      expect(answer?.detail).toMatchObject({ title: answer?.ticket.title, facts });
      expect(answer?.evidence).toMatchObject({ exceptionType: facts.exceptionType });
      expect(answer?.facts.fingerprint).toMatchObject(facts);
      expect(answer?.facts.events[0]).toMatchObject(facts);
    }
    expect(backup?.row?.facts).toMatchObject({ service: 'backup', exceptionType: 'BackupFailed' });
    expect(backup?.facts.fingerprint?.service).toBe('backup');
  });

  test.concurrent('keeps to the known technical forms under healthcare-de, while the ticket has the text', async () => {
    const [checkout, backup] = await answersUnder('healthcare-de');

    expect(checkout?.ticket.title).toBe('POST /checkout: TypeError');
    expect(checkout?.row).toMatchObject({
      title: 'web-shop: TypeError in unknown-operation',
      facts: { operation: null, exceptionType: 'TypeError' },
    });
    expect(backup?.ticket.evidence?.exceptionType).toBe('BackupFailed');
    expect(backup?.row).toMatchObject({
      title: 'backup: error in nightly.backup',
      facts: { operation: 'nightly.backup', exceptionType: null },
    });
    expect(backup?.detail.facts.exceptionType).toBeNull();
    expect(backup?.facts.fingerprint?.exceptionType).toBeNull();
    expect(checkout?.facts.events[0]?.operation).toBeNull();
  });
});
