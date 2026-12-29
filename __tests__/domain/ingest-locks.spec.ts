import { errorEvents } from '@desk/database/schemas/error-events.ts';
import { fingerprints } from '@desk/database/schemas/fingerprints.ts';
import { ticketLinks } from '@desk/database/schemas/ticket-links.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { lockWithCanonicals } from '@desk/domain/canonical-tickets.ts';
import { INGEST_CONNECTIONS, type IngestDeps, type IngestResult, ingestEvents } from '@desk/domain/ingest.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { MAX_TRANSACTION_RETRIES, TRANSACTION_RUN_AGAIN } from '@desk/domain/retried-transaction.ts';
import { createTicketEvents, type StatusChangedEvent, SYSTEM_JOB_ACTOR } from '@desk/domain/ticket-context.ts';
import { moveTicket, moveTicketInTx } from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import { fingerprintUtility } from '@desk/utilities/fingerprint.ts';
import { redactUtility } from '@desk/utilities/redact.ts';
import { createSlots } from '@desk/utilities/slots.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { hold, LOCK_WAIT, waitingLocks } from '@tests/fixtures/lock-hold.ts';
import { type LoggedLine, recordingLog } from '@tests/fixtures/log.ts';
import { mutableClock } from '@tests/fixtures/mutable-clock.ts';
import { createTestDatabase, insertErrorSource, resolveAuthDeps } from '@tests/foundation.ts';
import { sql } from 'drizzle-orm';
import { describe, test } from 'vitest';

type Desk = { deps: IngestDeps; lines: LoggedLine[]; moves: StatusChangedEvent[] };

async function withDesk(run: (desk: Desk) => Promise<void>): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const { log, lines } = recordingLog();
    const moves: StatusChangedEvent[] = [];
    const events = createTicketEvents({ onListenerError: () => undefined });
    events.onStatusChanged((event) => {
      moves.push(event);
    });
    const deps: IngestDeps = {
      db: auth.db,
      clock: mutableClock(auth.clock, auth.clock.parseIso('2026-11-13T10:00:00Z')),
      ids: auth.ids,
      sourceKinds: auth.sourceKinds,
      events,
      redact: await scope.resolve(redactUtility),
      fingerprint: await scope.resolve(fingerprintUtility),
      access: SYSTEM_ACCESS,
      newTicketsPerHour: 1_000_000,
      log,
      slots: createSlots(INGEST_CONNECTIONS),
    };
    await insertErrorSource(deps, 'staging', {
      environmentTag: 'development',
      environment: 'staging',
      payload: 'redacted',
    });
    await run({ deps, lines, moves });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

type Report = {
  label: string;
  kind: 'log' | 'span';
  trace?: number;
  type?: string;
  message: string;
  at?: string;
};

const hex = (value: number, width: number): string => value.toString(16).padStart(width, '0');

function eventOf(report: Report) {
  const { trace } = report;
  return {
    source: report.kind === 'log' ? 'logs' : 'traces',
    kind: report.kind,
    naturalKey: report.label,
    rawDigest: 'c'.repeat(64),
    occurredAt: report.at ?? '2026-11-13T09:59:00Z',
    service: 'shop',
    environment: 'development',
    level: 'error',
    operation: report.kind === 'span' ? `POST /${report.type ?? 'work'}` : null,
    exceptionType: report.type ?? null,
    message: report.message,
    traceId: trace === undefined ? null : hex(trace, 32),
    spanId: trace === undefined ? null : hex(trace, 16),
  };
}

function send(deps: IngestDeps, report: Report): Promise<IngestResult> {
  return ingestEvents(deps, { errorSourceKey: 'staging', events: [eventOf(report)] });
}

async function accept(deps: IngestDeps, report: Report): Promise<void> {
  const result = await send(deps, report);
  if (result.status !== 'ok' || result.accepted !== 1) throw new Error(JSON.stringify(result));
}

const ACCEPTED = { status: 'ok', accepted: 1, failed: 0, rejected: [] };

const retries = (lines: readonly LoggedLine[]) => lines.filter((line) => line.msg === TRANSACTION_RUN_AGAIN);

async function counts(deps: IngestDeps): Promise<Record<string, number>> {
  const rows = await deps.db.select({ type: fingerprints.exceptionType, count: fingerprints.count }).from(fingerprints);
  return Object.fromEntries(rows.map((row) => [row.type ?? 'none', row.count]));
}

const PAY_TEXT = 'payment declined by bank';
const STOCK_TEXT = 'stock check: payment declined by bank';
const SHORT_TEXT = 'declined by bank';

async function conflictOn(deps: IngestDeps, when: string, times: number, state: string): Promise<void> {
  await deps.db.execute(sql`create sequence forced_conflicts`);
  await deps.db.execute(
    sql.raw(`create function force_conflict() returns trigger language plpgsql as $$
      begin
        if nextval('forced_conflicts') <= ${times} then
          raise exception 'forced conflict' using errcode = '${state}';
        end if;
        return new;
      end $$`),
  );
  await deps.db.execute(sql.raw(`create trigger force_conflict ${when} execute function force_conflict()`));
}

describe('the order of what ingest locks', () => {
  test.concurrent('two traces that take each other over wait for one another', async ({ expect }) => {
    await withDesk(async ({ deps, lines }) => {
      await accept(deps, { label: 'pay', kind: 'span', trace: 9, type: 'PayError', message: PAY_TEXT });
      await accept(deps, { label: 'pay log', kind: 'log', trace: 9, message: PAY_TEXT });
      await accept(deps, { label: 'stock', kind: 'span', trace: 8, type: 'StockError', message: STOCK_TEXT });
      await accept(deps, { label: 'stock log', kind: 'log', trace: 8, message: SHORT_TEXT });
      await accept(deps, { label: 'lone 1', kind: 'log', trace: 1, message: PAY_TEXT });
      await accept(deps, { label: 'lone 2', kind: 'log', trace: 2, message: SHORT_TEXT });
      expect(await counts(deps)).toEqual({ PayError: 2, StockError: 2 });

      const tickets_ = hold(deps.db, async (tx) => {
        await tx.select({ id: tickets.id }).from(tickets).for('no key update');
      });
      await tickets_.ready;
      const stock = send(deps, { label: 'late 1', kind: 'span', trace: 1, type: 'StockError', message: STOCK_TEXT });
      await expect.poll(() => waitingLocks(deps.db), LOCK_WAIT).toBe(1);
      const pay = send(deps, { label: 'late 2', kind: 'span', trace: 2, type: 'PayError', message: PAY_TEXT });
      await expect.poll(() => waitingLocks(deps.db), LOCK_WAIT).toBe(2);
      tickets_.release();
      await tickets_.done;

      expect(await stock).toMatchObject(ACCEPTED);
      expect(await pay).toMatchObject(ACCEPTED);
      expect(retries(lines)).toEqual([]);
      expect(await counts(deps)).toEqual({ PayError: 2, StockError: 2 });
    });
  });

  test.concurrent('a report waits for a ticket that is being moved and lands on it', async ({ expect }) => {
    await withDesk(async ({ deps }) => {
      const report: Report = { label: 'first', kind: 'log', type: 'PayError', message: PAY_TEXT };
      await accept(deps, report);
      const [ticket] = await deps.db.select({ key: tickets.key }).from(tickets);
      if (ticket === undefined) throw new Error('no ticket');

      const move = hold(deps.db, async (tx) => {
        await moveTicketInTx(tx, deps, {
          key: ticket.key,
          to: 'in-progress',
          force: true,
          comment: null,
          actor: SYSTEM_JOB_ACTOR,
        });
      });
      await move.ready;
      const again = send(deps, { ...report, label: 'second' });
      await expect.poll(() => waitingLocks(deps.db), LOCK_WAIT).toBe(1);
      move.release();
      await move.done;

      expect(await again).toMatchObject(ACCEPTED);
      expect(await counts(deps)).toEqual({ PayError: 2 });
      expect(await deps.db.select({ key: tickets.key }).from(tickets)).toEqual([ticket]);
    });
  });

  test.concurrent('a held ticket row does not stop a row that refers to it', async ({ expect }) => {
    await withDesk(async ({ deps }) => {
      await accept(deps, { label: 'first', kind: 'log', type: 'PayError', message: PAY_TEXT });
      const [ticket] = await deps.db.select({ id: tickets.id }).from(tickets);
      if (ticket === undefined) throw new Error('no ticket');

      const held = hold(deps.db, (tx) => lockWithCanonicals(tx, [ticket.id]));
      await held.ready;
      const referred = deps.db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '2s'`);
        await tx.insert(ticketLinks).values({
          id: deps.ids.generate(),
          ticketId: ticket.id,
          kind: 'pr',
          url: 'https://github.com/acme/shop/pull/1',
          number: 1,
          state: 'open',
          createdAt: deps.clock.nowDate(),
          createdBy: 'test',
        });
      });

      try {
        await expect(referred).resolves.toBeUndefined();
      } finally {
        held.release();
        await held.done;
      }
    });
  });

  test.concurrent('reports that wait for one lock leave connections for everyone else', async ({ expect }) => {
    await withDesk(async ({ deps }) => {
      const report: Report = { label: 'first', kind: 'log', type: 'PayError', message: PAY_TEXT };
      await accept(deps, report);
      const held = hold(deps.db, async (tx) => {
        await tx.select({ id: tickets.id }).from(tickets).for('no key update');
      });
      await held.ready;
      const waiting = Array.from({ length: 20 }, (_, index) => send(deps, { ...report, label: `again ${index}` }));
      await expect.poll(() => waitingLocks(deps.db), LOCK_WAIT).toBe(INGEST_CONNECTIONS);

      expect(await deps.db.select({ id: tickets.id }).from(tickets)).toHaveLength(1);
      expect(await waitingLocks(deps.db)).toBe(INGEST_CONNECTIONS);

      held.release();
      await held.done;
      for (const result of await Promise.all(waiting)) expect(result).toMatchObject(ACCEPTED);
      expect(await counts(deps)).toEqual({ PayError: 21 });
    });
  });
});

describe('a transaction that loses a conflict is run again', () => {
  test.concurrent.for(['40P01', '40001'])(
    'the report is stored once and its events are sent once after %s',
    async (state, { expect }) => {
      await withDesk(async ({ deps, lines, moves }) => {
        const report: Report = { label: 'first', kind: 'log', type: 'PayError', message: PAY_TEXT };
        await accept(deps, report);
        const [ticket] = await deps.db.select({ key: tickets.key }).from(tickets);
        if (ticket === undefined) throw new Error('no ticket');
        await moveTicket(deps, {
          key: ticket.key,
          to: 'closed',
          force: true,
          comment: null,
          actor: SYSTEM_JOB_ACTOR,
        });
        moves.length = 0;
        await conflictOn(deps, 'before update of regressed_at on tickets for each row', 2, state);

        const result = await send(deps, { ...report, label: 'second', at: '2026-11-13T10:05:00Z' });

        expect(result).toMatchObject(ACCEPTED);
        expect(retries(lines).map((line) => line.attributes)).toEqual([
          { code: state, attempt: 1 },
          { code: state, attempt: 2 },
        ]);
        expect(moves.map((move) => move.to.key)).toEqual(['backlog']);
        expect(await counts(deps)).toEqual({ PayError: 2 });
        expect(await deps.db.select().from(errorEvents)).toHaveLength(2);
      });
    },
  );

  test.concurrent.for([
    { state: '40P01', expected: MAX_TRANSACTION_RETRIES },
    { state: '55000', expected: 0 },
  ])('it gives up on $state after $expected more tries', async ({ state, expected }, { expect }) => {
    await withDesk(async ({ deps, lines }) => {
      await conflictOn(deps, 'before insert on error_events for each row', 100, state);

      const result = await send(deps, { label: 'first', kind: 'log', type: 'PayError', message: PAY_TEXT });

      expect(result).toMatchObject({ status: 'ok', accepted: 0, failed: 1 });
      expect(retries(lines)).toHaveLength(expected);
      expect(await deps.db.select().from(errorEvents)).toEqual([]);
    });
  });
});
