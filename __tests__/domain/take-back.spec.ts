import { releaseEnvironments } from '@desk/database/schemas/release-environments.ts';
import { ticketEnvironmentStates } from '@desk/database/schemas/ticket-environment-states.ts';
import { ticketFixes } from '@desk/database/schemas/ticket-fixes.ts';
import { ticketHistory } from '@desk/database/schemas/ticket-history.ts';
import { tickets } from '@desk/database/schemas/tickets.ts';
import { workflowStatuses } from '@desk/database/schemas/workflow-statuses.ts';
import { ticketsToHarvest, upsertLesson } from '@desk/domain/lessons.ts';
import { SYSTEM_ACCESS } from '@desk/domain/project-access.ts';
import type { ContainmentCheck } from '@desk/domain/release-containment.ts';
import {
  buildTicketHistoryRow,
  createTicketEvents,
  SYSTEM_JOB_ACTOR,
  type TicketActor,
} from '@desk/domain/ticket-context.ts';
import { recordFixes, supersedeAfterMoveBack, supersedeFixes } from '@desk/domain/ticket-fixes.ts';
import { type MoveTicketResult, moveTicket, moveTicketInTx, updateFields } from '@desk/domain/tickets.ts';
import { createReleaseWatch, type ReleaseWatch } from '@desk/scan/release-watch.ts';
import { hold, LOCK_WAIT, waitingLocks } from '@tests/fixtures/lock-hold.ts';
import { silentLog } from '@tests/fixtures/log.ts';
import {
  DEV_URL,
  fakeVersions,
  PRODUCTION_URL,
  RELEASE_REPO,
  type ReleaseHarness,
  type SeededTicket,
  STAGING_URL,
  shaOf,
  withRelease,
} from '@tests/fixtures/release-harness.ts';
import { addReleasedStatus, DEPLOYMENTS, deploy } from '@tests/fixtures/released-status.ts';
import { insertUser } from '@tests/foundation.ts';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { describe, test } from 'vitest';

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const TAKEN_BACK = 'move_taken_back';

type Desk = {
  h: ReleaseHarness;
  alice: TicketActor;
  bob: TicketActor;
  move(actor: TicketActor, key: string, to: string, takeBack?: boolean): Promise<MoveTicketResult>;
  held(key: string): Promise<Record<string, unknown>>;
  fixes(key: string): Promise<[number, Date | null][]>;
  rows(key: string, field: string): Promise<{ id: string; userId: string | null; from: unknown; to: unknown }[]>;
  seen(key: string): Promise<string[]>;
};

async function withDesk(run: (desk: Desk) => Promise<void>): Promise<void> {
  await withRelease(async (h) => {
    h.ticketDeps.events.onStatusChanged(async (event) => {
      await supersedeAfterMoveBack(h.fixDeps, event);
    });
    await h.configure();
    const person = async (login: string): Promise<TicketActor> => {
      const userId = await insertUser(h.auth, { login, role: 'admin' });
      return { kind: 'user', userId, via: 'ui', canForce: true };
    };
    await run({
      h,
      alice: await person('alice'),
      bob: await person('bob'),
      move: async (actor, key, to, takeBack = false) => {
        h.clock.advance(MINUTE_MS);
        const moved = await moveTicket(h.ticketDeps, { key, to, force: true, comment: null, actor, takeBack });
        if (moved.status !== 'moved') throw new Error(`${key} to ${to}: ${moved.status}`);
        return moved;
      },
      held: async (key) => {
        const [row] = await h.db
          .select({
            closedAt: tickets.closedAt,
            statusSince: tickets.statusSince,
            releaseTracking: tickets.releaseTracking,
          })
          .from(tickets)
          .where(eq(tickets.key, key));
        return { status: await h.statusOf(key), ...row };
      },
      fixes: async (key) => {
        const found = await h.db
          .select({ pr: ticketFixes.prNumber, superseded: ticketFixes.supersededAt })
          .from(ticketFixes)
          .innerJoin(tickets, eq(tickets.id, ticketFixes.ticketId))
          .where(eq(tickets.key, key))
          .orderBy(asc(ticketFixes.prNumber));
        return found.map((fix): [number, Date | null] => [fix.pr, fix.superseded]);
      },
      rows: async (key, field) =>
        h.db
          .select({
            id: ticketHistory.id,
            userId: ticketHistory.actorUserId,
            from: ticketHistory.fromValue,
            to: ticketHistory.toValue,
          })
          .from(ticketHistory)
          .innerJoin(tickets, eq(tickets.id, ticketHistory.ticketId))
          .where(and(eq(tickets.key, key), eq(ticketHistory.field, field)))
          .orderBy(asc(ticketHistory.createdAt), asc(ticketHistory.id)),
      seen: async (key) => {
        const found = await h.db
          .select({ environment: releaseEnvironments.key })
          .from(ticketEnvironmentStates)
          .innerJoin(releaseEnvironments, eq(releaseEnvironments.id, ticketEnvironmentStates.releaseEnvironmentId))
          .innerJoin(tickets, eq(tickets.id, ticketEnvironmentStates.ticketId))
          .where(and(eq(tickets.key, key), isNull(ticketEnvironmentStates.deletedAt)))
          .orderBy(asc(releaseEnvironments.position));
        return found.map((state) => state.environment);
      },
    });
  });
}

function fixOf(h: ReleaseHarness, ticket: SeededTicket, prNumber: number) {
  return recordFixes(h.fixDeps, {
    ticketId: ticket.id,
    repo: RELEASE_REPO,
    fixes: [
      { prNumber, mergeSha: shaOf(prNumber), mergedAt: h.clock.nowDate(), source: 'close_commit', backportOfPr: null },
    ],
    actor: SYSTEM_JOB_ACTOR,
  });
}

async function closedThreeDaysAgo(desk: Desk): Promise<SeededTicket & { closed: Date }> {
  const { h } = desk;
  const made = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 100 }] });
  await supersedeFixes(h.fixDeps, { ticketId: made.id, actor: SYSTEM_JOB_ACTOR, reason: 'regression' });
  h.clock.advance(4 * DAY_MS);
  const ticket = await h.adopt(made.key, { status: 'fix-merged', fixes: [{ prNumber: 201 }, { prNumber: 202 }] });
  await desk.move(SYSTEM_JOB_ACTOR, ticket.key, 'closed');
  const closed = h.clock.nowDate();
  h.clock.advance(3 * DAY_MS);
  return { ...ticket, closed };
}

const CONTAINED: ContainmentCheck = async () => ({ status: 'contained', cached: false });

function watchOf(h: ReleaseHarness, containment = CONTAINED, production = '1.130.0'): ReleaseWatch {
  const versions = fakeVersions();
  for (const url of [DEV_URL, STAGING_URL]) versions.set(url, '1.130.0');
  versions.set(PRODUCTION_URL, production);
  return createReleaseWatch(
    {
      db: h.db,
      clock: h.clock,
      ids: h.auth.ids,
      log: silentLog,
      timer: { after: () => () => undefined },
      events: createTicketEvents({ onListenerError: () => undefined }),
      versions,
      containment,
      backports: async () => ({ status: 'ok', data: [] }),
      linkedPulls: async () => ({ status: 'pending' }),
      repos: { paused: () => false },
    },
    {
      intervalMs: MINUTE_MS,
      maxComparesPerTick: 50,
      maxBackportChecksPerTick: 5,
      maxLinkedReadsPerTick: 10,
      backportRecheckMs: DAY_MS,
    },
  );
}

async function pass(h: ReleaseHarness, watch: ReleaseWatch): Promise<void> {
  h.clock.advance(MINUTE_MS);
  await watch.tick();
}

const seenOn = (...environments: string[]) => environments.map((environment) => ({ to: { environment } }));

const deployedTo = (...environments: string[]) =>
  environments.map((environment) => `Deployed to ${environment} in v1.130.0 (fix #203).`);

async function movedAsBefore(desk: Desk, ticket: SeededTicket, step: { from: string; to: string }): Promise<void> {
  const { h, alice } = desk;
  h.clock.advance(MINUTE_MS);
  const now = h.clock.nowDate();
  const [status] = await h.db
    .select({ id: workflowStatuses.id })
    .from(workflowStatuses)
    .where(eq(workflowStatuses.key, step.to));
  await h.db
    .update(tickets)
    .set({ statusId: status?.id ?? '', statusSince: now, closedAt: null })
    .where(eq(tickets.id, ticket.id));
  const change = { field: 'status', ...step };
  await h.db
    .insert(ticketHistory)
    .values(buildTicketHistoryRow(h.ticketDeps, { ticketId: ticket.id, actor: alice, change, now }));
  await supersedeFixes(h.fixDeps, { ticketId: ticket.id, actor: alice, reason: 'moved_back_on_board' });
}

const restoredRows = async (desk: Desk, key: string) =>
  (await desk.rows(key, 'fixes')).filter((row) => JSON.stringify(row.to).includes(TAKEN_BACK));

describe('a move that is taken back', () => {
  test.concurrent('brings back the closing time, how long it stood and the fixes of that move', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { h, alice } = desk;
      const ticket = await closedThreeDaysAgo(desk);
      const [older] = await desk.fixes(ticket.key);
      await desk.move(alice, ticket.key, 'in-progress');
      expect(await desk.fixes(ticket.key)).toEqual([older, [201, h.clock.nowDate()], [202, h.clock.nowDate()]]);
      const before = await desk.rows(ticket.key, 'fixes');
      const dropped = before.at(-1);

      await desk.move(alice, ticket.key, 'closed', true);

      expect(await desk.held(ticket.key)).toMatchObject({
        status: 'closed',
        closedAt: ticket.closed,
        statusSince: ticket.closed,
      });
      expect(await desk.fixes(ticket.key)).toEqual([older, [201, null], [202, null]]);
      expect((await desk.rows(ticket.key, 'fixes')).slice(before.length)).toEqual([
        {
          id: expect.any(String),
          userId: alice.userId,
          from: { live: [] },
          to: { live: ['acme/shop#201', 'acme/shop#202'], reason: TAKEN_BACK, undoes: dropped?.id },
        },
      ]);
      expect(await desk.rows(ticket.key, 'closedAt')).toEqual([
        { id: expect.any(String), userId: alice.userId, from: h.clock.fromDate(ticket.closed).toString(), to: null },
      ]);
    });
  });

  test.concurrent('keeps a fix that was merged in between', async ({ expect }) => {
    await withDesk(async (desk) => {
      const ticket = await closedThreeDaysAgo(desk);
      const [older] = await desk.fixes(ticket.key);
      await desk.move(desk.alice, ticket.key, 'in-progress');
      await fixOf(desk.h, ticket, 203);

      await desk.move(desk.alice, ticket.key, 'closed', true);

      expect(await desk.fixes(ticket.key)).toEqual([older, [201, null], [202, null], [203, null]]);
      expect((await restoredRows(desk, ticket.key)).map((row) => row.to)).toEqual([
        expect.objectContaining({ live: ['acme/shop#201', 'acme/shop#202', 'acme/shop#203'] }),
      ]);
    });
  });

  test.concurrent('is an ordinary move when somebody else moved it in between', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { h, alice, bob } = desk;
      const ticket = await closedThreeDaysAgo(desk);
      await desk.move(alice, ticket.key, 'in-progress');
      const dropped = await desk.fixes(ticket.key);
      await desk.move(bob, ticket.key, 'ready');

      await desk.move(alice, ticket.key, 'closed', true);

      expect(await desk.held(ticket.key)).toMatchObject({
        closedAt: h.clock.nowDate(),
        statusSince: h.clock.nowDate(),
      });
      expect(await desk.fixes(ticket.key)).toEqual(dropped);
      expect(await desk.rows(ticket.key, 'status_taken_back')).toEqual([]);
      expect(await restoredRows(desk, ticket.key)).toEqual([]);
    });
  });

  test.concurrent('is not taken back again: that is an ordinary move', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { h, alice } = desk;
      const ticket = await closedThreeDaysAgo(desk);
      await desk.move(alice, ticket.key, 'in-progress');
      await desk.move(alice, ticket.key, 'closed', true);

      await desk.move(alice, ticket.key, 'in-progress', true);

      expect(await desk.rows(ticket.key, 'status_taken_back')).toHaveLength(1);
      expect(await desk.held(ticket.key)).toMatchObject({ closedAt: null, statusSince: h.clock.nowDate() });
      expect((await desk.fixes(ticket.key)).slice(1)).toEqual([
        [201, h.clock.nowDate()],
        [202, h.clock.nowDate()],
      ]);
    });
  });

  test.concurrent('counts the time from before an earlier move that was taken back', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { h, alice } = desk;
      const ticket = await h.ticket({ status: 'in-review' });
      const entered = h.clock.nowDate();
      h.clock.advance(DAY_MS);
      await desk.move(alice, ticket.key, 'ready');
      await desk.move(alice, ticket.key, 'in-review', true);
      expect(await desk.held(ticket.key)).toMatchObject({ statusSince: entered });
      await desk.move(alice, ticket.key, 'in-progress');

      await desk.move(alice, ticket.key, 'in-review', true);

      expect(await desk.held(ticket.key)).toMatchObject({ status: 'in-review', statusSince: entered });
    });
  });

  test.concurrent('sets the closing time to now when the move did not write the old one down', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { h, alice } = desk;
      const ticket = await closedThreeDaysAgo(desk);
      await movedAsBefore(desk, ticket, { from: 'closed', to: 'in-progress' });

      await desk.move(alice, ticket.key, 'closed', true);

      expect(await desk.held(ticket.key)).toMatchObject({ closedAt: h.clock.nowDate() });
      expect((await desk.fixes(ticket.key)).slice(1)).toEqual([
        [201, null],
        [202, null],
      ]);
    });
  });

  test.concurrent('finds the old time only where a person moved out of a closed status', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { h, alice } = desk;
      const ticket = await h.ticket({ status: 'closed' });
      await desk.move(SYSTEM_JOB_ACTOR, ticket.key, 'in-progress');
      await desk.move(alice, ticket.key, 'closed');
      const closed = h.clock.nowDate();
      await desk.move(alice, ticket.key, 'archived');
      await desk.move(alice, ticket.key, 'closed', true);
      expect(await desk.held(ticket.key)).toMatchObject({ closedAt: closed, statusSince: closed });
      expect(await desk.rows(ticket.key, 'closedAt')).toEqual([]);

      await desk.move(alice, ticket.key, 'ready');

      expect(await desk.rows(ticket.key, 'closedAt')).toEqual([
        { id: expect.any(String), userId: alice.userId, from: h.clock.fromDate(closed).toString(), to: null },
      ]);
    });
  });

  test.concurrent('puts back the release tracking the move turned on', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { h, alice } = desk;
      const ticket = await h.ticket({ status: 'in-progress' });
      await updateFields(h.ticketDeps, { key: ticket.key, patch: { releaseTracking: 'untracked' }, actor: alice });
      await desk.move(alice, ticket.key, 'fix-merged');
      expect(await desk.held(ticket.key)).toMatchObject({ releaseTracking: 'tracked' });

      await desk.move(alice, ticket.key, 'in-progress', true);

      expect(await desk.held(ticket.key)).toMatchObject({ releaseTracking: 'untracked' });
      expect((await desk.rows(ticket.key, 'releaseTracking')).at(-1)).toMatchObject({
        from: 'tracked',
        to: 'untracked',
      });
    });
  });

  test.concurrent('returns to a released status with the fixes that prove it', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { h, alice } = desk;
      await addReleasedStatus(h);
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 203 }] });
      for (const [environment, version] of DEPLOYMENTS) await deploy(h, ticket, environment, version, 'apply');
      expect(await h.statusOf(ticket.key)).toBe('released');
      await desk.move(alice, ticket.key, 'in-progress');

      await desk.move(alice, ticket.key, 'released', true);

      expect(await desk.held(ticket.key)).toMatchObject({ status: 'released' });
      expect(await desk.fixes(ticket.key)).toEqual([[203, null]]);
    });
  });

  test.concurrent('is followed to its release as if nothing had happened', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { h, alice } = desk;
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 203 }] });
      await desk.move(alice, ticket.key, 'in-progress');
      await desk.move(alice, ticket.key, 'fix-merged', true);

      await watchOf(h).tick();

      expect(await h.statusOf(ticket.key)).toBe('closed');
    });
  });

  test.concurrent('does not have the lesson of the ticket harvested again', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { h, alice } = desk;
      await h.addErrorSource('dev');
      const key = await h.occurrence('dev', h.clock.nowIso(), 'first');
      const ticket = await h.adopt(key, { status: 'closed' });
      const lessonDeps = { db: h.db, clock: h.clock, ids: h.auth.ids, access: SYSTEM_ACCESS };
      await upsertLesson(lessonDeps, {
        ticketId: ticket.id,
        closedAt: h.clock.nowDate(),
        triageRunId: null,
        fix: null,
        prediction: {
          fingerprintRef: 'ed-bbbbbbbbbbbbbbbb',
          service: 'shop-backend',
          operation: 'stock.get',
          errorCode: 'STOCK-GET_NOT_FOUND',
          exceptionType: null,
          component: null,
          framePaths: [],
          predictedArea: 'backend',
          predictedSeverity: 'S2',
          predictedConfidence: 'high',
        },
      });
      expect(await ticketsToHarvest(h.db, SYSTEM_ACCESS)).toEqual([]);
      h.clock.advance(DAY_MS);
      await desk.move(alice, key, 'ready');

      await desk.move(alice, key, 'closed', true);

      expect(await ticketsToHarvest(h.db, SYSTEM_ACCESS)).toEqual([]);
    });
  });

  test.concurrent('takes the ticket row before it touches a fix', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { h, alice } = desk;
      const ticket = await closedThreeDaysAgo(desk);
      await desk.move(alice, ticket.key, 'in-progress');
      const holder = hold(h.db, async (tx) => {
        await tx.select({ id: tickets.id }).from(tickets).where(eq(tickets.id, ticket.id)).for('no key update');
      });
      await holder.ready;
      const back = desk.move(alice, ticket.key, 'closed', true);
      try {
        await expect.poll(() => waitingLocks(h.db), LOCK_WAIT).toBe(1);
        const free = await h.db.transaction((tx) =>
          tx.select().from(ticketFixes).where(eq(ticketFixes.ticketId, ticket.id)).for('update', { noWait: true }),
        );
        expect(free).toHaveLength(3);
      } finally {
        holder.release();
        await holder.done;
        await back;
      }
      expect((await desk.fixes(ticket.key)).slice(1)).toEqual([
        [201, null],
        [202, null],
      ]);
    });
  });
});

describe('what the release watch saw while a ticket was away', () => {
  test.concurrent('closes the ticket at the next pass, each sighting said once', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { h, alice } = desk;
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 203 }] });
      const watch = watchOf(h);
      await desk.move(alice, ticket.key, 'closed');
      await pass(h, watch);
      await desk.move(alice, ticket.key, 'fix-merged', true);

      await pass(h, watch);

      expect(await h.statusOf(ticket.key)).toBe('closed');
      expect(await h.historyOf(ticket.key, 'environment_state')).toMatchObject(seenOn('dev', 'staging', 'production'));
      expect(await h.historyOf(ticket.key, 'release_completed')).toHaveLength(1);
      expect(await h.commentsOf(ticket.key)).toEqual(deployedTo('Dev', 'Staging', 'Production'));
    });
  });

  test.concurrent('moves it on again without repeating what the desk wrote', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { h, alice } = desk;
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 203 }] });
      const contained: ContainmentCheck = async ({ version }) => ({
        status: version === '1.130.0' ? 'contained' : 'not_contained',
        cached: false,
      });
      const watch = watchOf(h, contained, '1.129.0');
      await desk.move(alice, ticket.key, 'ready-on-staging');
      await pass(h, watch);
      await desk.move(alice, ticket.key, 'fix-merged', true);

      await pass(h, watch);

      expect(await h.statusOf(ticket.key)).toBe('ready-on-staging');
      expect(await h.historyOf(ticket.key, 'environment_state')).toMatchObject(seenOn('dev', 'staging'));
      expect(await h.commentsOf(ticket.key)).toEqual(deployedTo('Dev', 'Staging'));
    });
  });

  test.concurrent('says once that an environment has both fixes it saw one after the other', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { h, alice } = desk;
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 201 }, { prNumber: 202 }] });
      let deployed = [shaOf(201)];
      const contained: ContainmentCheck = async ({ sha, version }) => ({
        status: version === '1.130.0' && deployed.includes(sha) ? 'contained' : 'not_contained',
        cached: false,
      });
      const watch = watchOf(h, contained, '1.129.0');
      await desk.move(alice, ticket.key, 'ready-on-staging');
      await pass(h, watch);
      deployed = [shaOf(201), shaOf(202)];
      await pass(h, watch);
      const said = await h.commentsOf(ticket.key);
      await desk.move(alice, ticket.key, 'fix-merged', true);

      await pass(h, watch);

      expect(await h.statusOf(ticket.key)).toBe('ready-on-staging');
      expect(await h.commentsOf(ticket.key)).toEqual(said);
      expect(said).toHaveLength(2);
    });
  });

  test.concurrent('keeps what was seen before the move', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { h, alice } = desk;
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 203 }] });
      await deploy(h, ticket, 'dev', '1.130.0', 'apply');
      await desk.move(alice, ticket.key, 'closed');
      await deploy(h, ticket, 'production', '1.130.0', 'record_only');

      await desk.move(alice, ticket.key, 'ready-on-dev', true);

      expect(await desk.seen(ticket.key)).toEqual(['dev']);
    });
  });

  test.concurrent('closes it too when it was closed by mistake twice', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { h, alice } = desk;
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 203 }] });
      const watch = watchOf(h);
      for (let mistake = 0; mistake < 2; mistake += 1) {
        await desk.move(alice, ticket.key, 'closed');
        await pass(h, watch);
        await desk.move(alice, ticket.key, 'fix-merged', true);
      }

      await pass(h, watch);

      expect(await h.statusOf(ticket.key)).toBe('closed');
      expect(await h.historyOf(ticket.key, 'environment_state')).toMatchObject(seenOn('dev', 'staging', 'production'));
      expect(await h.commentsOf(ticket.key)).toEqual(deployedTo('Dev', 'Staging', 'Production'));
    });
  });

  test.concurrent('writes nothing for a ticket that came back while the watch was comparing', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { h, alice } = desk;
      const ticket = await h.ticket({ status: 'fix-merged', fixes: [{ prNumber: 203 }] });
      for (const environment of ['dev', 'staging']) await deploy(h, ticket, environment, '1.130.0', 'apply');
      await desk.move(alice, ticket.key, 'closed');
      let back: Promise<unknown> | null = null;
      const watch = watchOf(h, async () => {
        back ??= desk.move(alice, ticket.key, 'ready-on-staging', true);
        await back;
        return { status: 'contained', cached: false };
      });

      await pass(h, watch);
      await pass(h, watch);

      expect(await h.statusOf(ticket.key)).toBe('closed');
      expect(await h.historyOf(ticket.key, 'environment_state')).toMatchObject(seenOn('dev', 'staging', 'production'));
    });
  });
});

describe('a take back that comes while the move is still being followed up', () => {
  test.concurrent('keeps the fixes of the restored ticket', async ({ expect }) => {
    await withRelease(async (h) => {
      await h.configure();
      const userId = await insertUser(h.auth, { login: 'alice', role: 'admin' });
      const alice: TicketActor = { kind: 'user', userId, via: 'mcp', canForce: true };
      const ticket = await h.ticket({ status: 'closed', fixes: [{ prNumber: 203 }] });
      const move = async (to: string, takeBack: boolean) => {
        h.clock.advance(MINUTE_MS);
        await moveTicket(h.ticketDeps, { key: ticket.key, to, force: true, comment: null, actor: alice, takeBack });
      };
      let pressed = false;
      h.ticketDeps.events.onStatusChanged(async (event) => {
        if (pressed || event.actor.userId !== userId) return;
        pressed = true;
        await move('closed', true);
      });
      h.ticketDeps.events.onStatusChanged(async (event) => {
        await supersedeAfterMoveBack(h.fixDeps, event);
      });

      await move('in-progress', false);

      expect(await h.statusOf(ticket.key)).toBe('closed');
      expect(await h.db.select({ superseded: ticketFixes.supersededAt }).from(ticketFixes)).toEqual([
        { superseded: null },
      ]);
    });
  });
});

describe('a take back that is never an ordinary move', () => {
  const only = (desk: Desk, actor: TicketActor, key: string, to: string) => {
    desk.h.clock.advance(MINUTE_MS);
    return moveTicket(desk.h.ticketDeps, { key, to, force: true, comment: 'Sorry', actor, takeBackOnly: true });
  };

  test.concurrent('moves nothing when somebody else moved the ticket since', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { h, alice, bob } = desk;
      const ticket = await closedThreeDaysAgo(desk);
      await desk.move(alice, ticket.key, 'in-progress');
      await desk.move(bob, ticket.key, 'ready');
      const before = [await desk.held(ticket.key), await desk.fixes(ticket.key)];

      expect(await only(desk, alice, ticket.key, 'closed')).toEqual({ status: 'nothing_to_take_back', from: 'ready' });

      expect([await desk.held(ticket.key), await desk.fixes(ticket.key)]).toEqual(before);
      expect(await h.commentsOf(ticket.key)).toEqual([]);
      expect(await desk.rows(ticket.key, 'status_taken_back')).toEqual([]);
    });
  });

  test.concurrent('moves nothing where the last move came from elsewhere or was taken back', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { alice } = desk;
      const ticket = await closedThreeDaysAgo(desk);
      await desk.move(alice, ticket.key, 'in-progress');

      expect(await only(desk, alice, ticket.key, 'ready')).toEqual({
        status: 'nothing_to_take_back',
        from: 'in-progress',
      });
      expect(await only(desk, alice, ticket.key, 'closed')).toMatchObject({ status: 'moved' });
      expect(await only(desk, alice, ticket.key, 'in-progress')).toEqual({
        status: 'nothing_to_take_back',
        from: 'closed',
      });
      expect(await only(desk, alice, ticket.key, 'closed')).toMatchObject({ status: 'unchanged' });
    });
  });

  test.concurrent('looks at the last move under the lock of the ticket', async ({ expect }) => {
    await withDesk(async (desk) => {
      const { h, alice, bob } = desk;
      const ticket = await closedThreeDaysAgo(desk);
      await desk.move(alice, ticket.key, 'in-progress');
      h.clock.advance(MINUTE_MS);
      const holder = hold(h.db, async (tx) => {
        const move = { key: ticket.key, to: 'ready', force: true, comment: null, actor: bob };
        await moveTicketInTx(tx, h.ticketDeps, move);
      });
      await holder.ready;
      const back = only(desk, alice, ticket.key, 'closed');
      try {
        await expect.poll(() => waitingLocks(h.db), LOCK_WAIT).toBe(1);
      } finally {
        holder.release();
        await holder.done;
      }
      expect(await back).toEqual({ status: 'nothing_to_take_back', from: 'ready' });
    });
  });
});
