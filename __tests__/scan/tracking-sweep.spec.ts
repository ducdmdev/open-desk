import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import { createTicketEvents, SYSTEM_JOB_ACTOR, type TicketDeps } from '@desk/domain/ticket-context.ts';
import { createTicket, moveTicket } from '@desk/domain/tickets.ts';
import { deskDatabaseUrl } from '@desk/resources/drizzle.ts';
import type { WatchTimer } from '@desk/resources/watch-timer.ts';
import { createTrackingSweep } from '@desk/scan/tracking-sweep.ts';
import { createScope, preset } from '@pumped-fn/lite';
import { recordingLog } from '@tests/fixtures/log.ts';
import { createTestDatabase, resolveAuthDeps } from '@tests/foundation.ts';
import { asc, eq, sql } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';

const INTERVAL_MS = 300_000;

type ManualTimer = { timer: WatchTimer; pending: { ms: number; run: () => void }[] };

function manualTimer(): ManualTimer {
  const pending: { ms: number; run: () => void }[] = [];
  return {
    pending,
    timer: {
      after: (ms, run) => {
        const remove = () => {
          const index = pending.indexOf(entry);
          if (index >= 0) pending.splice(index, 1);
        };
        const entry = {
          ms,
          run: () => {
            remove();
            run();
          },
        };
        pending.push(entry);
        return remove;
      },
    },
  };
}

async function withDesk(
  run: (desk: { deps: TicketDeps; recorded: ReturnType<typeof recordingLog>; timers: ManualTimer }) => Promise<void>,
): Promise<void> {
  const database = await createTestDatabase('seeded');
  const scope = createScope({ presets: [preset(deskDatabaseUrl, database.url)] });
  try {
    const auth = await resolveAuthDeps(scope);
    const deps: TicketDeps = {
      db: auth.db,
      clock: auth.clock,
      ids: auth.ids,
      events: createTicketEvents({ onListenerError: () => undefined }),
      access: SYSTEM_ACCESS,
    };
    await run({ deps, recorded: recordingLog(), timers: manualTimer() });
  } finally {
    await scope.dispose();
    await database.dispose();
  }
}

async function untrackedInFixMerged(deps: TicketDeps, count: number): Promise<string[]> {
  const keys: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const made = await createTicket(deps, {
      source: 'desk',
      fields: { title: `Sweep candidate ${index + 1}` },
      actor: SYSTEM_JOB_ACTOR,
    });
    if (made.status !== 'created') throw new Error(made.status);
    const moved = await moveTicket(deps, {
      key: made.ticket.key,
      to: 'fix-merged',
      force: true,
      comment: null,
      actor: SYSTEM_JOB_ACTOR,
    });
    if (moved.status !== 'moved') throw new Error(moved.status);
    await deps.db.update(tickets).set({ releaseTracking: 'untracked' }).where(eq(tickets.id, made.ticket.id));
    keys.push(made.ticket.key);
  }
  return keys;
}

async function refuseComments(deps: TicketDeps, ticketKey: string): Promise<void> {
  const [row] = await deps.db.select({ id: tickets.id }).from(tickets).where(eq(tickets.key, ticketKey));
  if (row === undefined) throw new Error(`no ticket ${ticketKey}`);
  await deps.db.execute(sql`
    CREATE FUNCTION tracking_sweep_refuses() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'refused'; END $$`);
  await deps.db.execute(sql`
    CREATE TRIGGER tracking_sweep_refuses BEFORE INSERT ON ticket_comments
    FOR EACH ROW WHEN (NEW.ticket_id = ${sql.raw(`'${row.id}'`)}) EXECUTE FUNCTION tracking_sweep_refuses()`);
}

async function allowComments(deps: TicketDeps): Promise<void> {
  await deps.db.execute(sql`DROP TRIGGER tracking_sweep_refuses ON ticket_comments`);
}

async function statusesOf(deps: TicketDeps): Promise<string[]> {
  const rows = await deps.db
    .select({ status: workflowStatuses.key })
    .from(tickets)
    .innerJoin(workflowStatuses, eq(workflowStatuses.id, tickets.statusId))
    .orderBy(asc(tickets.number));
  return rows.map((row) => row.status);
}

describe('the tracking sweep', () => {
  test.concurrent(
    'works through the untracked tickets a page at a time and starts over after a short page',
    async () => {
      await withDesk(async ({ deps, recorded, timers }) => {
        const [stuck] = await untrackedInFixMerged(deps, 3);
        await refuseComments(deps, stuck ?? '');
        const sweep = createTrackingSweep(
          { ...deps, log: recorded.log, timer: timers.timer },
          { intervalMs: INTERVAL_MS, batchSize: 2 },
        );

        await sweep.tick();
        expect(await statusesOf(deps)).toEqual(['fix-merged', 'closed', 'fix-merged']);
        await sweep.tick();
        expect(await statusesOf(deps)).toEqual(['fix-merged', 'closed', 'closed']);
        await allowComments(deps);
        await sweep.tick();

        expect(await statusesOf(deps)).toEqual(['closed', 'closed', 'closed']);
        expect(recorded.lines).toHaveLength(1);
      });
    },
  );

  test.concurrent('runs on the timer after each interval until it is stopped', async () => {
    await withDesk(async ({ deps, recorded, timers }) => {
      await untrackedInFixMerged(deps, 1);
      const sweep = createTrackingSweep(
        { ...deps, log: recorded.log, timer: timers.timer },
        { intervalMs: INTERVAL_MS, batchSize: 10 },
      );

      sweep.start();
      expect(timers.pending.map((entry) => entry.ms)).toEqual([INTERVAL_MS]);
      timers.pending[0]?.run();
      await sweep.tick();
      expect(await statusesOf(deps)).toEqual(['closed']);
      expect(timers.pending.map((entry) => entry.ms)).toEqual([INTERVAL_MS]);

      await sweep.stop();

      expect(timers.pending).toEqual([]);
    });
  });

  test.concurrent('a ticket that cannot be closed is one error line until it closes, with no text of it', async () => {
    await withDesk(async ({ deps, recorded, timers }) => {
      await untrackedInFixMerged(deps, 1);
      await refuseComments(deps, 'DESK-1');
      const sweep = createTrackingSweep(
        { ...deps, log: recorded.log, timer: timers.timer },
        { intervalMs: INTERVAL_MS, batchSize: 10 },
      );

      await sweep.tick();
      await sweep.tick();

      expect(recorded.lines).toEqual([
        {
          level: 'error',
          msg: 'desk tracking sweep could not close an untracked ticket',
          attributes: {
            'error.source': 'release.tracking-sweep',
            'exception.type': expect.any(String),
            ticketKey: 'DESK-1',
          },
        },
      ]);
      expect(await statusesOf(deps)).toEqual(['fix-merged']);

      await allowComments(deps);
      await sweep.tick();

      expect(await statusesOf(deps)).toEqual(['closed']);
      expect(recorded.lines).toHaveLength(1);
    });
  });

  test.concurrent('a failed read is one error line and the next tick works again', async () => {
    await withDesk(async ({ deps, recorded, timers }) => {
      await untrackedInFixMerged(deps, 1);
      const sweep = createTrackingSweep(
        { ...deps, log: recorded.log, timer: timers.timer },
        { intervalMs: INTERVAL_MS, batchSize: 10 },
      );
      await deps.db.execute(sql`ALTER TABLE workflow_statuses RENAME TO workflow_statuses_gone`);

      await sweep.tick();

      expect(recorded.lines).toEqual([
        {
          level: 'error',
          msg: 'desk tracking sweep could not read untracked tickets',
          attributes: { 'error.source': 'release.tracking-sweep', 'exception.type': expect.any(String) },
        },
      ]);
      await deps.db.execute(sql`ALTER TABLE workflow_statuses_gone RENAME TO workflow_statuses`);

      await sweep.tick();

      expect(await statusesOf(deps)).toEqual(['closed']);
    });
  });
});
