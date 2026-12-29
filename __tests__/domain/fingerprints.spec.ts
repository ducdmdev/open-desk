import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { setFingerprintMuted } from '@desk/domain/fingerprints.ts';
import { type IngestDeps, ingestEvents } from '@desk/domain/ingest.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, type TicketActor } from '@desk/domain/ticket-context.ts';
import { createTicket, getTicket, moveTicket } from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { backendLogEvent } from '@tests/fixtures/error-events.ts';
import { createTestDatabase, insertErrorSource, insertUser, resolveAuthDeps } from '@tests/foundation.ts';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

async function withDeps(run: (deps: IngestDeps, actor: TicketActor) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const deps: IngestDeps = {
      db: auth.db,
      clock: auth.clock,
      ids: auth.ids,
      sourceKinds: auth.sourceKinds,
      events: createTicketEvents({ onListenerError: () => undefined }),
      redact: await scope.resolve(redactUtility),
      fingerprint: await scope.resolve(fingerprintUtility),
      access: SYSTEM_ACCESS,
    };
    await insertErrorSource(auth, 'dev');
    const userId = await insertUser(auth, { login: 'bob', role: 'member' });
    await run(deps, { kind: 'user', userId, via: 'mcp', canForce: false });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

describe('setFingerprintMuted', () => {
  test.concurrent('mutes a ticket fingerprint once, audits it, and later occurrences never reopen it', async () => {
    await withDeps(async (deps, actor) => {
      const first = await ingestEvents(deps, { errorSourceKey: 'dev', events: [backendLogEvent()] });
      if (first.status !== 'ok') throw new Error('ingest failed');
      const [request] = first.needsTriage;
      if (request === undefined) throw new Error('no ticket opened');

      const muted = await setFingerprintMuted(deps, { key: request.ticketKey, muted: true, actor });
      const again = await setFingerprintMuted(deps, { key: request.ticketKey, muted: true, actor });
      expect(muted).toEqual({
        status: 'updated',
        ticketKey: request.ticketKey,
        fingerprintId: request.fingerprintId,
        muted: true,
      });
      expect(again).toMatchObject({ status: 'unchanged', muted: true });
      expect(await setFingerprintMuted(deps, { key: request.ticketKey, muted: true, actor })).toMatchObject({
        status: 'unchanged',
        ticketKey: request.ticketKey,
      });

      const [row] = await deps.db.select().from(fingerprints).where(eq(fingerprints.id, request.fingerprintId));
      expect(row).toMatchObject({ muted: true, updatedBy: actor.userId });
      const history = await deps.db.select().from(ticketHistory).where(eq(ticketHistory.field, 'fingerprint_muted'));
      expect(history.map((entry) => [entry.fromValue, entry.toValue, entry.via, entry.actorUserId])).toEqual([
        [false, true, 'mcp', actor.userId],
      ]);

      await moveTicket(deps, {
        key: request.ticketKey,
        to: 'closed',
        force: true,
        comment: null,
        actor: { ...actor, canForce: true },
      });
      const later = await ingestEvents(deps, {
        errorSourceKey: 'dev',
        events: [backendLogEvent({ naturalKey: 'later', occurredAt: deps.clock.now().add({ hours: 1 }).toString() })],
      });
      expect(later).toMatchObject({ status: 'ok', accepted: 1, needsTriage: [] });
      expect((await getTicket(deps, request.ticketKey))?.status.key).toBe('closed');

      expect(await setFingerprintMuted(deps, { key: request.ticketKey, muted: false, actor })).toMatchObject({
        status: 'updated',
        muted: false,
      });
    });
  });

  test.concurrent('a missing ticket or a ticket without a fingerprint cannot be muted', async () => {
    await withDeps(async (deps, actor) => {
      const manual = await createTicket(deps, { source: 'desk', actor, fields: { title: 'Filed by hand' } });
      if (manual.status !== 'created') throw new Error('ticket not created');
      expect(await setFingerprintMuted(deps, { key: manual.ticket.key, muted: true, actor })).toEqual({
        status: 'no_fingerprint',
      });
      expect(await setFingerprintMuted(deps, { key: 'DESK-999', muted: true, actor })).toEqual({ status: 'not_found' });
    });
  });
});
