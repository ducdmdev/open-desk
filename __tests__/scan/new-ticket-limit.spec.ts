import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { errorSources } from '@desk/database/schemas/error-sources.ts';
import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import {
  claimNewTicket,
  NEW_TICKETS_PER_HOUR,
  sourcesAtTheirLimit,
  TOO_MANY_NEW_ERRORS,
} from '@desk/domain/new-ticket-limit.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { createScope, preset } from '@pumped-fn/lite';
import type { FakeLogRecord } from '@scripts/fake-victoria.ts';
import { withCollector } from '@tests/fixtures/collector-harness.ts';
import { logRecord, withVictoriaScan } from '@tests/fixtures/victoria-scan.ts';
import { createTestDatabase, insertErrorSource, resolveAuthDeps } from '@tests/foundation.ts';
import { Temporal } from 'temporal-polyfill';
import { test } from 'vitest';

const HOUR = 3_600_000;
const FIRST_AT = Temporal.Instant.from('2026-11-13T07:00:00Z').epochMilliseconds;

function kindName(index: number): string {
  const letter = (value: number) => String.fromCharCode('a'.charCodeAt(0) + value);
  return `Kind${letter(Math.floor(index / 26))}${letter(index % 26)}Error`;
}

function distinctRecords(amount: number): FakeLogRecord[] {
  return Array.from({ length: amount }, (_, index) => logRecord(index, 'A different failure', kindName(index)));
}

test.concurrent('a read source opens its limit of tickets an hour and loses no error', async ({ expect }) => {
  await withVictoriaScan({ logs: distinctRecords(10), newTicketsPerHour: 3 }, async (scan) => {
    const first = await scan.pass();
    expect(first.opened).toBe(3);
    expect(first.logs).toMatchObject({ status: 'ok', limited: true, error: null });
    expect(first.cursor?.lastError).toBe('too_many_new_errors');
    expect(first.cursor?.watermarkAt?.getTime()).toBeLessThan(FIRST_AT);

    const opened: number[] = [];
    for (let hour = 0; hour < 3; hour += 1) {
      scan.clock.advance(HOUR);
      opened.push((await scan.pass()).opened);
    }
    expect(opened).toEqual([6, 9, 10]);

    scan.clock.advance(HOUR);
    const done = await scan.pass();
    expect(done.opened).toBe(10);
    expect(done.logs).toMatchObject({ status: 'ok', error: null });
    expect(done.logs?.limited ?? false).toBe(false);
    expect(done.cursor?.lastError).toBeNull();
    expect(done.cursor?.watermarkAt?.getTime()).toBeGreaterThan(first.cursor?.watermarkAt?.getTime() ?? 0);
    expect(await scan.db.select({ id: errorEvents.id }).from(errorEvents)).toHaveLength(10);
    expect(scan.lines.filter((line) => line.msg.includes('limit of new tickets')).length).toBeGreaterThan(0);
  });
});

test.concurrent('a collector holds back what the desk would not take and sends it again later', async ({ expect }) => {
  await withCollector(
    async (h) => {
      h.fake.setLogs(distinctRecords(8));
      const run = h.build({ tracesUrl: null });

      await run.collector.tick();

      expect(await h.counts()).toMatchObject({ events: 5, tickets: 5 });
      expect(h.eventsRequests().map((request) => request.status)).toEqual([429]);

      await run.tickAfter(HOUR);

      expect(await h.counts()).toMatchObject({ events: 8, tickets: 8 });
      expect(h.eventsRequests().at(-1)?.status).toBe(200);
    },
    undefined,
    [],
    { newTicketsPerHour: 5 },
  );
});

test.concurrent('with no value handed in, a source opens 60 new tickets an hour', async ({ expect }) => {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    await insertErrorSource(auth, 'dev');
    const [source] = await auth.db.select().from(errorSources);
    if (source === undefined) throw new Error('no error source');
    const now = auth.clock.nowDate();
    const openedTicket = (index: number) => ({
      id: auth.ids.generate(),
      projectId: source.projectId,
      hash: `opened-${index}`,
      keyParts: { service: 'shop', kind: 'log' as const, codeOrType: null, operation: null, messageTemplate: 'x' },
      firstSeenAt: now,
      lastSeenAt: now,
      ticketSourceId: source.id,
      ticketOpenedAt: now,
      createdAt: now,
      createdBy: 'test',
    });
    await auth.db.insert(fingerprints).values(Array.from({ length: 59 }, (_, index) => openedTicket(index)));
    const deps = { clock: auth.clock, access: SYSTEM_ACCESS };
    const claim = () => auth.db.transaction((tx) => claimNewTicket({ ...deps, tx }, source.id));
    const atLimit = () => sourcesAtTheirLimit({ ...deps, db: auth.db }, [source.id]);

    await expect(claim()).resolves.toBeUndefined();
    expect(await atLimit()).toEqual(new Set());

    await auth.db.insert(fingerprints).values(openedTicket(59));

    await expect(claim()).rejects.toThrow(TOO_MANY_NEW_ERRORS);
    expect(await atLimit()).toEqual(new Set([source.id]));
    expect(NEW_TICKETS_PER_HOUR).toBe(60);
  } finally {
    await scope.dispose();
    await database.dispose();
  }
});
